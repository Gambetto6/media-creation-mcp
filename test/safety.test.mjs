import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable, PassThrough } from 'node:stream';
import { createServer } from 'node:http';
import { readdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { downloadAttachment, publicAddress, publicTarget } from '../lib/attachment-download.mjs';
import { receiveUploads, UPLOAD_FILE_BYTES } from '../lib/uploads.mjs';
import { createHttpApp } from '../lib/server.mjs';
import { Store } from '../lib/store.mjs';
import { MediaEngine } from '../lib/media.mjs';
import { ALICE, PNG, setup, until } from './helpers.mjs';

const response = (statusCode, body, headers = {}) => Object.assign(Readable.from([body]), { statusCode, headers });
test('附件拒绝私网、映射地址、特殊地址及混合 DNS，连接使用首次核验的公网地址', async () => {
  for (const address of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '172.16.0.1', '192.168.1.1', '100.64.1.1', '0.0.0.0', '224.0.0.1', '::1', '::ffff:127.0.0.1', 'fc00::1', 'fe80::1', '2001:db8::1', '64:ff9b::a00:1']) assert.equal(publicAddress(address), false, address);
  for (const url of ['http://example.org/a', 'https://a:b@example.org/a', 'https://example.org:8080/a', 'https://127.1/a', 'https://[::1]/a']) await assert.rejects(publicTarget(url));
  await assert.rejects(publicTarget('https://image.example/a', async () => [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }]), /公网/);
  let queries = 0;
  const bytes = await downloadAttachment('https://image.example/a', {
    resolve: async () => [{ address: ++queries === 1 ? '8.8.8.8' : '127.0.0.1', family: 4 }],
    connect: async target => { assert.equal(target.url.hostname, 'image.example'); assert.equal(target.address, '8.8.8.8'); return response(200, PNG); },
  });
  assert.deepEqual(bytes, PNG);
  assert.equal(queries, 1);
});

test('附件逐跳验证，禁止 HTTPS 降级和跳转内网；无长度头也严格限制流量', async () => {
  const resolve = async () => [{ address: '8.8.8.8', family: 4 }];
  for (const location of ['http://example.org/a', 'https://127.0.0.1/a', 'https://[::ffff:10.0.0.1]/a']) {
    let connections = 0;
    await assert.rejects(downloadAttachment('https://image.example/a', { resolve, connect: async () => { connections++; return response(302, '', { location }); } }));
    assert.equal(connections, 1);
  }
  await assert.rejects(downloadAttachment('https://image.example/a', { resolve, maxBytes: 1, connect: async () => response(200, PNG) }), /超过/);
  let count = 0;
  const bytes = await downloadAttachment('https://image.example/a', { resolve, connect: async target => ++count === 1 ? response(302, '', { location: '/b' }) : (assert.equal(target.url.pathname, '/b'), response(200, PNG)) });
  assert.deepEqual(bytes, PNG);
  await assert.rejects(downloadAttachment('https://image.example/a', { timeout: 5, resolve: () => new Promise(resolve => setTimeout(() => resolve([{ address: '8.8.8.8', family: 4 }]), 30)), connect: async () => { throw new Error('connection must not start'); } }), { name: 'TimeoutError' });
});

test('上传服从全局空间底线和生成预约，验证失败不写入文件', async t => {
  const { engine } = await setup(t, { publicUrl: 'https://mcp.example', minFreeBytes: 1024, maxArtifactBytes: 2048, capacityProbe: async () => ({ free: 0, used: 0 }) });
  const { upload_id: id } = await engine.createUpload(ALICE);
  const upload = engine.store.data.uploads[id];
  await assert.rejects(engine.addUploads(upload, [PNG]), /存储容量/);
  assert.deepEqual(await readdir(engine.artifactDir), []);
  engine.capacityProbe = async () => ({ free: 1e9, used: 0 });
  await assert.rejects(engine.addUploads(upload, [PNG, Buffer.from('invalid')]), /JPEG/);
  assert.deepEqual(await readdir(engine.artifactDir), []);
  engine.store.data.tasks.reserved = { kind: 'image', state: 'submitting' };
  await assert.rejects(engine.addUploads(upload, [PNG]), /存储容量/);
  delete engine.store.data.tasks.reserved;
});

test('并发上传不突破张数，提交失败清理文件，旧孤立文件可回收', async t => {
  const { engine } = await setup(t, { publicUrl: 'https://mcp.example' });
  const { upload_id: id } = await engine.createUpload(ALICE);
  const upload = engine.store.data.uploads[id];
  await engine.addUploads(upload, Array(13).fill(PNG));
  const results = await Promise.allSettled([engine.addUploads(upload, [PNG]), engine.addUploads(upload, [PNG])]);
  assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(upload.files.length, 14);
  assert.equal((await readdir(engine.artifactDir)).length, 14);
  const path = join(engine.artifactDir, `${randomUUID()}.png`);
  await writeFile(path, PNG);
  await utimes(path, 1, 1);
  await engine.cleanup();
  assert.equal((await readdir(engine.artifactDir)).length, 14);
  assert.equal(engine.uploadsInProgress.size, 0);
  assert.deepEqual(await readdir(engine.uploadDirectory), []);
});

test('通用多图保留成功作品及逐张未知状态，混合拒绝／超时不能标为确定失败', async t => {
  const { engine } = await setup(t);
  const original = engine.api.bind(engine);
  let posts = 0;
  engine.api = async (key, method, path, body) => {
    if (method === 'POST' && ++posts % 2 === 0) throw new DOMException('synthetic timeout', 'TimeoutError');
    return original(key, method, path, body);
  };
  const input = { credential: 'grok', model: 'vendor-image-x', prompt: 'sea', n: 2 };
  const created = await engine.submit('image', ALICE, { ...input, operation_id: 'partial-unknown' });
  const done = await until(() => engine.get(ALICE, created.task_id), result => result.state === 'uncertain');
  assert.equal(done.files.length, 1);
  assert.deepEqual(done.images.map(item => item.state), ['completed', 'uncertain']);
  assert.doesNotMatch(done.message, /未扣费/);
  assert.match(done.message, /可能已扣费/);
  assert.equal((await engine.submit('image', ALICE, { ...input, operation_id: 'partial-unknown' })).task_id, created.task_id);
  assert.equal(posts, 2);
  posts = 0;
  engine.api = async (_key, method, path, body) => {
    if (method !== 'POST') return original(_key, method, path, body);
    throw ++posts === 1 ? Object.assign(new Error('synthetic 402'), { status: 402 }) : new DOMException('timeout', 'TimeoutError');
  };
  const mixed = await engine.submit('image', ALICE, { ...input, operation_id: 'mixed-unknown' });
  const result = await until(() => engine.get(ALICE, mixed.task_id), item => item.state === 'uncertain');
  assert.deepEqual(result.images.map(item => item.state), ['failed', 'uncertain']);
  assert.match(result.message, /明确拒绝 1 张，结果未知 1 张/);
});

test('真实 HTTP multipart 接受两张各 8 MiB、恰好 10 MiB 和 14 张，整批非法文件不留下作品', async t => {
  const { engine, store } = await setup(t, { local: false });
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  engine.publicUrl = base;
  server.on('request', createHttpApp({ engine, store, publicUrl: base }).app);
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const padded = size => { const bytes = Buffer.alloc(size); PNG.copy(bytes); return bytes; };
  const send = async (link, buffers) => {
    const form = new FormData();
    for (const bytes of buffers) form.append('images', new Blob([bytes], { type: 'image/png' }), 'image.png');
    return fetch(link.upload_url, { method: 'POST', body: form });
  };
  const large = await engine.createUpload(ALICE);
  let result = await send(large, [padded(8 * 1024**2), padded(8 * 1024**2)]);
  assert.equal(result.status, 200, await result.text());
  assert.equal(store.data.uploads[large.upload_id].files.length, 2);
  result = await send(large, [padded(UPLOAD_FILE_BYTES)]);
  assert.equal(result.status, 200, await result.text());
  result = await send(large, [PNG, Buffer.from('invalid')]);
  assert.equal(result.status, 400);
  assert.equal(store.data.uploads[large.upload_id].files.length, 3);
  result = await send(large, [padded(UPLOAD_FILE_BYTES + 1)]);
  assert.equal(result.status, 413);
  const fourteen = await engine.createUpload(ALICE);
  result = await send(fourteen, Array(14).fill(PNG));
  assert.equal(result.status, 200, await result.text());
  const fifteen = await engine.createUpload(ALICE);
  result = await send(fifteen, Array(15).fill(PNG));
  assert.equal(result.status, 400);
  assert.equal(store.data.uploads[fifteen.upload_id].files.length, 0);
  assert.equal((await readdir(engine.artifactDir)).length, 17);
  assert.deepEqual(await readdir(engine.uploadDirectory), []);
  assert.equal(engine.uploadsInProgress.size, 0);
});

test('无长度头、畸形或中断的 multipart 均回收临时文件与预约，提交落盘失败可重试原链接', { timeout: 5000 }, async t => {
  const { engine, store } = await setup(t, { publicUrl: 'https://mcp.example' });
  const { upload_id: id } = await engine.createUpload(ALICE);
  const upload = store.data.uploads[id];
  const start = Buffer.from('--boundary\r\nContent-Disposition: form-data; name="images"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n');
  const end = Buffer.from('\r\n--boundary--\r\n');
  const request = chunks => Object.assign(Readable.from(chunks), { headers: { 'content-type': 'multipart/form-data; boundary=boundary' } });
  assert.equal(await receiveUploads(request([start, PNG, end]), engine, upload), 1);
  const oversized = Buffer.alloc(UPLOAD_FILE_BYTES + 1); PNG.copy(oversized);
  await assert.rejects(receiveUploads(request([start, oversized, end]), engine, upload), /10 MB/);
  await assert.rejects(receiveUploads(request([start, PNG]), engine, upload), /中断|不完整/);
  const aborted = Object.assign(new PassThrough(), { headers: { 'content-type': 'multipart/form-data; boundary=boundary' } });
  const receiving = receiveUploads(aborted, engine, upload);
  aborted.write(start); aborted.write(PNG);
  await until(() => engine.uploadsInProgress.size, value => value === 1);
  aborted.destroy(new Error('synthetic disconnect'));
  await assert.rejects(receiving, /中断|不完整/);
  const malformed = request([]);
  malformed.headers['content-type'] = 'multipart/form-data';
  await assert.rejects(receiveUploads(malformed, engine, upload), /无法读取/);
  const original = store.update.bind(store);
  store.update = async () => { throw new Error('synthetic store failure'); };
  await assert.rejects(receiveUploads(request([start, PNG, end]), engine, upload), /store failure/);
  store.update = original;
  assert.equal(upload.files.length, 1);
  assert.equal((await readdir(engine.artifactDir)).length, 1);
  assert.deepEqual(await readdir(engine.uploadDirectory), []);
  assert.equal(engine.uploadsInProgress.size, 0);
  assert.equal(await receiveUploads(request([start, PNG, end]), engine, upload), 2);
});

test('正在接收的上传参与生成空间检查；作品上限也约束实际上传', async t => {
  const MB = 1024**2;
  const { engine, gateway } = await setup(t, { publicUrl: 'https://mcp.example', maxArtifactBytes: 100 * MB, capacityProbe: async () => ({ free: 1e9, used: 0 }) });
  const link = await engine.createUpload(ALICE);
  const upload = engine.store.data.uploads[link.upload_id];
  const ticket = await engine.beginUpload(upload, 50 * MB);
  await assert.rejects(engine.submit('image', ALICE, { operation_id: 'capacity-upload', credential: 'grok', model: 'grok-imagine-image', prompt: 'sea' }), /存储容量/);
  assert.equal(gateway.requests.filter(item => item.method === 'POST').length, 0);
  await engine.finishUpload(ticket);
  engine.capacityProbe = async () => ({ free: 1e9, used: 100 * MB });
  await assert.rejects(engine.addUploads(upload, [PNG]), /存储容量/);
});

test('已完成图片在进程重开后仍可下载，未回来的单项标未知并保留幂等；已知模型缺图同样保留成功结果', async t => {
  const { engine, store, directory, gateway } = await setup(t);
  const original = engine.api.bind(engine);
  engine.api = async (key, method, path, body) => {
    if (method === 'POST') return new Response(JSON.stringify({ data: [{ b64_json: PNG.toString('base64') }] }));
    return original(key, method, path, body);
  };
  const input = { operation_id: 'known-partial', credential: 'grok', model: 'grok-imagine-image', prompt: 'sea', n: 2 };
  const task = await engine.submit('image', ALICE, input);
  const result = await until(() => engine.get(ALICE, task.task_id), value => value.state === 'uncertain');
  assert.equal(result.files.length, 1);
  assert.deepEqual(result.images.map(item => item.state), ['completed', 'uncertain']);
  await until(() => engine.running.size, value => value === 0);
  await store.update(data => { data.tasks[task.task_id].state = 'submitting'; data.tasks[task.task_id].images[1].state = 'submitting'; });
  await store.close();
  const reopened = await Store.open(directory);
  try {
    const recovered = new MediaEngine({ store: reopened, baseUrl: gateway.baseUrl, local: true });
    await recovered.recover();
    const restored = await recovered.submit('image', ALICE, input);
    assert.equal(restored.state, 'uncertain');
    assert.equal(restored.files.length, 1);
    assert.deepEqual(restored.images.map(item => item.state), ['completed', 'uncertain']);
    assert.match(restored.message, /可能已扣费/);
  } finally { await reopened.close(); }
});
