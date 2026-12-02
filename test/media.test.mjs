import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../lib/store.mjs';
import { MediaEngine, genericImageSize } from '../lib/media.mjs';
import { digest } from '../lib/store.mjs';
import { ALICE, BOB, PNG, MP4, setup, until } from './helpers.mjs';

test('Grok、Seedance、Kling 请求分流、首帧图、无 URL 完成态与 MP4 保存', async t => {
  const { engine, gateway } = await setup(t);
  const cases = [
    { model: 'grok-imagine-video', duration: 2, resolution: '480p', expectedPath: '/v1/videos/generations', fields: { duration: 2, aspect_ratio: '16:9' } },
    { model: 'seedance-2.0-mini-y', duration: 4, resolution: '720p', image: `data:image/png;base64,${PNG.toString('base64')}`, expectedPath: '/v1/videos', fields: { seconds: '4', aspect_ratio: '16:9', first_frame_image_url: `data:image/png;base64,${PNG.toString('base64')}` } },
    { model: 'kling-video-v3-omni-y', duration: 3, resolution: '1080p', image: 'https://example.org/frame.png', expectedPath: '/v1/videos', fields: { seconds: '3', aspect_ratio: '16:9', input_reference: 'https://example.org/frame.png' } },
  ];
  for (const [index, item] of cases.entries()) {
    const { expectedPath, fields, ...input } = item;
    const task = await engine.submit('video', ALICE, { operation_id: `video-${index}`, credential: 'video', prompt: '海浪', ...input });
    const done = await until(() => engine.get(ALICE, task.task_id), result => result.state === 'completed');
    const request = gateway.requests.filter(request => request.method === 'POST').at(-1);
    assert.equal(request.path, expectedPath);
    for (const [key, value] of Object.entries(fields)) assert.deepEqual(request.body[key], value);
    assert.equal(request.body.metadata, undefined);
    assert.deepEqual(await readFile(done.files[0].path), MP4);
    assert.equal((await stat(done.files[0].path)).mode & 0o777, 0o600);
  }
});

test('Grok 图片按张、Midjourney 固定四张与 PNG 扩展名', async t => {
  const { engine, gateway } = await setup(t);
  for (const model of ['grok-imagine-image', 'midjourney-v8.2-y']) {
    const task = await engine.submit('image', ALICE, { operation_id: model, model, credential: 'grok', prompt: '黑色礁石', aspect_ratio: '16:9' });
    const done = await until(() => engine.get(ALICE, task.task_id), result => result.state === 'completed');
    assert.equal(done.files.length, model.startsWith('midjourney') ? 4 : 1);
    for (const file of done.files) { assert.match(file.path, /\.png$/); assert.deepEqual(await readFile(file.path), PNG); }
  }
  const requests = gateway.requests.filter(item => item.method === 'POST');
  assert.equal(requests[0].body.response_format, 'b64_json');
  assert.equal(requests[1].body.size, '1344x756');
  assert.equal(requests[1].body.n, undefined);
});

test('相同 operation_id 并发和重试只生成一次、改参数拒绝、跨用户不可查询', async t => {
  const { engine, gateway } = await setup(t);
  const input = { operation_id: 'same', model: 'seedance-2.0-mini-y', credential: 'video', prompt: '海浪' };
  const [a, b] = await Promise.all([engine.submit('video', ALICE, input), engine.submit('video', ALICE, input)]);
  assert.equal(a.task_id, b.task_id);
  await until(async () => engine.store.data.tasks[a.task_id], task => task.state === 'pending');
  await Promise.all(Array.from({ length: 5 }, () => engine.get(ALICE, a.task_id)));
  await until(() => engine.get(ALICE, a.task_id), result => result.state === 'completed');
  assert.equal((await engine.submit('video', ALICE, input)).task_id, a.task_id);
  assert.equal(gateway.requests.filter(item => item.method === 'POST').length, 1);
  assert.equal(gateway.requests.filter(item => item.path.endsWith('/content')).length, 1);
  await assert.rejects(engine.submit('video', ALICE, { ...input, prompt: '新需求' }), /其他参数/);
  await assert.rejects(engine.get(BOB, a.task_id), /不属于/);
  assert.ok(!JSON.stringify(await engine.models(ALICE)).includes(ALICE[0].key));
});

test('不支持的参数和缺首帧图在发起生成前被拒绝', async t => {
  const { engine, gateway } = await setup(t);
  const input = { operation_id: 'invalid', model: 'seedance-2.0-mini-y', credential: 'video', prompt: '海浪' };
  await assert.rejects(engine.submit('video', ALICE, { ...input, resolution: '1080p' }), /不受/);
  await assert.rejects(engine.submit('video', ALICE, { ...input, model: 'kling-video-v3-omni-y' }), /首帧/);
  await assert.rejects(engine.submit('video', ALICE, { ...input, duration: 2 }), /时长/);
  assert.equal(gateway.requests.filter(item => item.method === 'POST').length, 0);
});

test('密钥别名和顺序变化后仍用原密钥查询，重试原操作不重复生成，重启后身份保持', async t => {
  const { engine, gateway, store } = await setup(t);
  const input = { operation_id: 'stable-credential', model: 'grok-imagine-video', credential: 'video', prompt: '海浪' };
  const task = await engine.submit('video', ALICE, input);
  await until(() => store.data.tasks[task.task_id], value => value.state === 'pending');
  const renamed = ALICE.toReversed().map((item, index) => ({ ...item, alias: `key${index + 1}` }));
  const next = new MediaEngine({ store, baseUrl: gateway.baseUrl, local: true });
  assert.equal((await next.submit('video', renamed, { ...input, credential: 'key1' })).task_id, task.task_id);
  await assert.rejects(next.submit('video', renamed, { ...input, credential: 'key2' }), /其他参数/);
  await until(() => next.get(renamed, task.task_id), value => value.state === 'completed');
  const lookups = gateway.requests.filter(item => item.method === 'GET' && item.path.startsWith('/v1/videos/'));
  assert.ok(lookups.length >= 2 && lookups.every(item => item.key === ALICE[1].key));
  assert.equal(gateway.requests.filter(item => item.method === 'POST').length, 1);
  assert.equal(store.data.tasks[task.task_id].credentialId, digest(ALICE[1].key));
  assert.equal(JSON.stringify(store.data.tasks).includes(ALICE[1].key), false);
  await assert.rejects(next.get(BOB, task.task_id), /不属于/);
});

test('旧版仅保存别名的任务通过受网关鉴权的状态查询找回原密钥，并保留原操作墓碑', async t => {
  const { engine, gateway, store } = await setup(t);
  const input = { operation_id: 'legacy-credential', model: 'grok-imagine-video', credential: 'video', prompt: '海浪' };
  const task = await engine.submit('video', ALICE, input);
  await until(() => store.data.tasks[task.task_id], value => value.state === 'pending');
  await store.update(data => {
    const legacy = data.tasks[task.task_id];
    delete legacy.credentialId; delete legacy.inputHashVersion;
    legacy.inputHash = digest(JSON.stringify({ kind: 'video', credential: 'video', duration: 5, resolution: '720p', aspect_ratio: '16:9', ...input }));
  });
  const renamed = ALICE.map((item, index) => ({ ...item, alias: `changed${index}` }));
  assert.equal((await engine.submit('video', renamed, { ...input, credential: 'changed1' })).task_id, task.task_id);
  await until(() => engine.get(renamed, task.task_id), value => value.state === 'completed');
  assert.equal(store.data.tasks[task.task_id].credentialId, digest(ALICE[1].key));
  const lookups = gateway.requests.filter(item => item.method === 'GET' && item.path.startsWith('/v1/videos/'));
  assert.equal(lookups[0].key, ALICE[0].key);
  assert.equal(lookups.at(-1).key, ALICE[1].key);
  assert.equal(gateway.requests.filter(item => item.method === 'POST').length, 1);
});

test('多图编辑复用 images/edits，URL、data URL 与本地文件按原顺序传入，素材参与幂等', async t => {
  const { engine, gateway, directory } = await setup(t);
  const local = join(directory, 'reference.png');
  await writeFile(local, PNG);
  const dataUrl = `data:image/png;base64,${PNG.toString('base64')}`;
  const references = ['https://example.org/person.png', dataUrl, local];
  const input = { operation_id: 'multi-edit', model: 'grok-imagine-image', credential: 'grok', prompt: '将图一人物放在图二场景中，采用图三画风', reference_images: references };
  const task = await engine.submit('image', ALICE, input);
  const done = await until(() => engine.get(ALICE, task.task_id), result => result.state === 'completed');
  assert.deepEqual(await readFile(done.files[0].path), PNG);
  const request = gateway.requests.find(item => item.method === 'POST');
  assert.equal(request.path, '/v1/images/edits');
  assert.deepEqual(request.body.images, [references[0], dataUrl, dataUrl].map(url => ({ type: 'image_url', url })));
  assert.equal(request.body.image, undefined);
  assert.equal(request.body.reference_images, undefined);
  assert.equal((await engine.submit('image', ALICE, input)).task_id, task.task_id);
  await assert.rejects(engine.submit('image', ALICE, { ...input, reference_images: references.toReversed() }), /其他参数/);
  assert.equal(gateway.requests.filter(item => item.method === 'POST').length, 1);
  assert.ok(!JSON.stringify(engine.store.data.tasks).includes('example.org'));
  const single = await engine.submit('image', ALICE, { ...input, operation_id: 'single-edit', reference_images: undefined, image: references[0] });
  await until(() => engine.get(ALICE, single.task_id), result => result.state === 'completed');
  assert.equal(gateway.requests.filter(item => item.method === 'POST').at(-1).path, '/v1/images/edits');
});

test('Grok 参考图视频区分参考与首帧，1.5 可仅用参考图或结合首帧', async t => {
  const { engine, gateway } = await setup(t);
  for (const [index, model] of ['grok-imagine-video', 'grok-imagine-video-1.5', 'grok-imagine-video-1.5'].entries()) {
    const reference_images = Array.from({ length: index === 0 ? 7 : 14 }, (_, i) => `https://example.org/reference-${i}.png`);
    const input = { operation_id: `reference-video-${index}`, credential: 'grok', model, prompt: '使用这些人物和场景创作视频', reference_images, ...(index === 2 ? { image: 'https://example.org/first.png' } : {}) };
    const task = await engine.submit('video', ALICE, input);
    const done = await until(() => engine.get(ALICE, task.task_id), result => result.state === 'completed');
    assert.deepEqual(await readFile(done.files[0].path), MP4);
    const request = gateway.requests.filter(item => item.method === 'POST').at(-1);
    assert.equal(request.path, '/v1/videos/generations');
    assert.deepEqual(request.body.reference_images, reference_images.map(url => ({ url })));
    assert.deepEqual(request.body.image, index === 2 ? { url: input.image } : undefined);
  }
  const available = (await engine.models(ALICE)).credentials[0].models;
  assert.equal(available.find(item => item.model === 'grok-imagine-image').inputs.reference_images_max, 3);
  assert.equal(available.find(item => item.model === 'grok-imagine-video').inputs.video_edit.max_seconds, 8.7);
  assert.equal(available.find(item => item.model === 'grok-imagine-video-1.5').inputs.reference_images_max, 14);
  assert.equal(available.find(item => item.model === 'grok-imagine-video-1.5').needs_frame, false);
  assert.equal(available.find(item => item.model === 'grok-imagine-video-1.5').needs_visual_input, true);
  assert.equal(available.find(item => item.model === 'kling-video-v3-y').inputs.reference_images_max, 0);
});

test('单段视频素材调用 edits，不发送生成默认参数，续查与下载仍走原任务且不重提', async t => {
  const { engine, gateway } = await setup(t, { allowVideoEdits: true });
  const input = { operation_id: 'source-video', credential: 'grok', model: 'grok-imagine-video', prompt: '将衣服改成红色，保留其他内容', video: 'https://example.org/source.mp4?signature=example' };
  const task = await engine.submit('video', ALICE, input);
  const done = await until(() => engine.get(ALICE, task.task_id), result => result.state === 'completed');
  const request = gateway.requests.find(item => item.method === 'POST');
  assert.equal(request.path, '/v1/videos/edits');
  assert.deepEqual(request.body, { model: input.model, prompt: input.prompt, video: { url: input.video } });
  assert.deepEqual(await readFile(done.files[0].path), MP4);
  assert.equal((await engine.submit('video', ALICE, input)).task_id, task.task_id);
  await assert.rejects(engine.submit('video', ALICE, { ...input, video: 'https://example.org/other.mp4' }), /其他参数/);
  assert.equal(gateway.requests.filter(item => item.method === 'POST').length, 1);
});

test('超量、不支持及混用素材在付费请求前拒绝，保留 Seedance/Kling 单首帧协议', async t => {
  const { engine, gateway } = await setup(t, { allowVideoEdits: true });
  const input = { operation_id: 'unsupported-material', credential: 'grok', prompt: '海浪' };
  const image = 'https://example.org/source.png';
  for (const [kind, fields, message] of [
    ['image', { model: 'grok-imagine-image', reference_images: Array(4).fill(image) }, /最多支持 3/],
    ['image', { model: 'midjourney-v8.2-y', reference_images: Array(11).fill(image) }, /最多支持 10/],
    ['image', { model: 'grok-imagine-image', image, reference_images: [image] }, /同时传入/],
    ['video', { model: 'seedance-2.0-mini-y', reference_images: Array(10).fill(image) }, /最多支持 9/],
    ['video', { model: 'kling-video-v3-y', video: 'https://example.org/source.mp4' }, /不支持视频素材/],
    ['video', { model: 'grok-imagine-video-1.5', video: 'https://example.org/source.mp4' }, /不支持视频素材/],
    ['video', { model: 'grok-imagine-video', reference_images: Array(8).fill(image) }, /最多支持 7/],
    ['video', { model: 'grok-imagine-video', reference_images: [image], image }, /不能同时/],
    ['video', { model: 'grok-imagine-video', reference_images: [image], duration: 11 }, /时长/],
    ['video', { model: 'grok-imagine-video', video: '/tmp/source.mp4' }, /HTTPS/],
    ['video', { model: 'grok-imagine-video', video: 'https://user:password@example.org/source.mp4' }, /HTTPS/],
    ['video', { model: 'grok-imagine-video', video: 'https://example.org/source.mp4', duration: 5 }, /不能混用/],
    ['video', { model: 'grok-imagine-video', video: 'https://example.org/source.mp4', resolution: '720p' }, /不能混用/],
    ['video', { model: 'grok-imagine-video', video: 'https://example.org/source.mp4', image }, /不能混用/],
  ]) await assert.rejects(engine.submit(kind, ALICE, { ...input, ...fields }), message);
  assert.equal(gateway.requests.filter(item => item.method === 'POST').length, 0);
  assert.equal(Object.keys(engine.store.data.tasks).length, 0);
});

test('视频编辑默认关闭，模型发现明确说明原因，不向网关发送付费请求', async t => {
  const { engine, gateway } = await setup(t);
  const spec = (await engine.models(ALICE)).credentials[0].models.find(item => item.model === 'grok-imagine-video');
  assert.equal(spec.inputs.video_edit.enabled, false);
  assert.match(spec.inputs.video_edit.unavailable_reason, /HTTP 404/);
  await assert.rejects(engine.submit('video', ALICE, { operation_id: 'closed-video-edit', credential: 'grok', model: 'grok-imagine-video', prompt: '修改衣服颜色', video: 'https://example.org/source.mp4' }), /暂未开放/);
  assert.equal(gateway.requests.filter(item => item.method === 'POST').length, 0);
});

test('远程参考图拒绝客户端路径与无效 URL，限制单图和多图总量', async t => {
  const { engine, gateway } = await setup(t, { local: false });
  const input = { operation_id: 'invalid-material', credential: 'grok', model: 'grok-imagine-image', prompt: '海浪' };
  await assert.rejects(engine.submit('image', ALICE, { ...input, reference_images: ['/tmp/client.png'] }), /HTTPS/);
  await assert.rejects(engine.submit('image', ALICE, { ...input, reference_images: ['https://'] }), /HTTPS/);
  await assert.rejects(engine.submit('image', ALICE, { ...input, reference_images: ['data:image/png;base64,???'] }), /图片/);
  const oversized = `data:image/png;base64,${Buffer.alloc(10 * 1024 * 1024 + 1).toString('base64')}`;
  await assert.rejects(engine.submit('image', ALICE, { ...input, reference_images: [oversized] }), /图片/);
  const medium = `data:image/png;base64,${Buffer.alloc(6 * 1024 * 1024).toString('base64')}`;
  await assert.rejects(engine.submit('image', ALICE, { ...input, reference_images: [medium, medium] }), /合计/);
  assert.equal(gateway.requests.filter(item => item.method === 'POST').length, 0);
});

test('多个用户同时提交时，全局并发包含尚在持久化的预约', async t => {
  const { engine } = await setup(t);
  // 不发送付费生成；让后台执行停在可控位置，观察预约与并发准入。
  const callbacks = [];
  engine.perform = () => new Promise(resolve => callbacks.push(resolve));
  try {
    const jobs = await Promise.allSettled([
      engine.submit('image', ALICE, { operation_id: 'capacity-alice', credential: 'grok', model: 'grok-imagine-image', prompt: '海浪' }),
      engine.submit('image', BOB, { operation_id: 'capacity-bob', model: 'grok-imagine-image', prompt: '海浪' }),
      engine.submit('image', [{ alias: 'other', key: 'sk-test-alice-grok' }], { operation_id: 'capacity-other', model: 'grok-imagine-image', prompt: '海浪' }),
    ]);
    assert.equal(jobs.filter(item => item.status === 'fulfilled').length, 2);
    assert.equal(jobs.filter(item => item.status === 'rejected').length, 1);
    assert.match(jobs.find(item => item.status === 'rejected').reason.message, /并发上限/);
  } finally { callbacks.forEach(resolve => resolve()); }
});

test('磁盘底线与作品限额在付费提交前拒绝，并计入并发待完成作品', async t => {
  const MB = 1024 * 1024;
  const snapshot = { free: (4096 + 180) * MB, used: 0 };
  const { engine, gateway } = await setup(t, { minFreeBytes: 4096 * MB, maxArtifactBytes: 256 * MB, capacityProbe: async () => snapshot });
  const callbacks = [];
  engine.perform = () => new Promise(resolve => callbacks.push(resolve));
  try {
    const first = await engine.submit('video', ALICE, { operation_id: 'disk-one', credential: 'video', model: 'grok-imagine-video', prompt: '海浪' });
    await assert.rejects(engine.submit('video', BOB, { operation_id: 'disk-two', model: 'grok-imagine-video', prompt: '海浪' }), /存储容量/);
    assert.equal(Object.keys(engine.store.data.tasks).length, 1);
    snapshot.free = 10 * 1024 * MB;
    snapshot.used = 129 * MB;
    await assert.rejects(engine.submit('video', BOB, { operation_id: 'disk-three', model: 'grok-imagine-video', prompt: '海浪' }), /存储容量/);
    assert.equal(first.state, 'submitting');
    assert.equal(gateway.requests.filter(item => item.method === 'POST').length, 0);
  } finally { callbacks.forEach(resolve => resolve()); }
});

test('上游收件后连接断开：uncertain 不重提，重启后保留幂等记录', async t => {
  const { store, directory, engine, gateway } = await setup(t);
  const credentials = [{ alias: 'default', key: 'sk-test-network' }];
  const input = { operation_id: 'network', model: 'seedance-2.0-mini-y', prompt: '海浪' };
  const task = await engine.submit('video', credentials, input);
  await until(() => engine.get(credentials, task.task_id), result => result.state === 'uncertain');
  await store.close();
  const reopened = await Store.open(directory);
  const nextEngine = new MediaEngine({ store: reopened, baseUrl: gateway.baseUrl, local: true });
  await nextEngine.recover();
  assert.equal((await nextEngine.submit('video', credentials, input)).task_id, task.task_id);
  assert.equal(gateway.requests.filter(item => item.method === 'POST').length, 1);
  assert.equal((await stat(store.file)).mode & 0o777, 0o600);
  await reopened.close();
});

test('限时作品链接校验签名、过期、结果清理后相同 operation_id 不会再生成', async t => {
  const { engine, store } = await setup(t, { publicUrl: 'https://mcp.example.org', local: false });
  const input = { operation_id: 'links', model: 'grok-imagine-image', credential: 'grok', prompt: '海浪' };
  const task = await engine.submit('image', ALICE, input);
  const done = await until(() => engine.get(ALICE, task.task_id), result => result.state === 'completed');
  assert.equal(done.files[0].path, undefined);
  const url = new URL(done.files[0].url);
  const id = url.pathname.split('/').at(-1);
  assert.ok(engine.signedFile(id, url.searchParams.get('expires'), url.searchParams.get('signature')));
  assert.equal(engine.signedFile(id, url.searchParams.get('expires'), 'wrong'), undefined);
  assert.equal(engine.signedFile(id, '1', url.searchParams.get('signature')), undefined);
  await store.update(data => { data.tasks[task.task_id].createdAt = 0; });
  await engine.cleanup();
  assert.equal((await engine.submit('image', ALICE, input)).state, 'expired');
  assert.equal(engine.signedFile(id, url.searchParams.get('expires'), url.searchParams.get('signature')), undefined);
  await assert.rejects(engine.frame('/etc/passwd'), /HTTPS/);
});

test('授权与密钥加密落盘，错误存储密钥不会覆盖原文件', async t => {
  const { directory, store } = await setup(t);
  await store.update(data => { data.grants.example = { credentials: ALICE, expires: Date.now() }; });
  const before = await readFile(join(directory, 'vault.json.enc'), 'utf8');
  assert.ok(!before.includes('sk-test'));
  await assert.rejects(Store.open(directory), /already being held/);
  await store.close();
  await assert.rejects(Store.open(directory, Buffer.alloc(32, 1).toString('base64')), /不会覆盖/);
  assert.equal(await readFile(store.file, 'utf8'), before);
});

test('模型列表返回分组单价，提交结果给出预计费用；Midjourney 按每次 4 张报价', async t => {
  const { engine } = await setup(t);
  const listed = (await engine.models([ALICE[0]])).credentials[0].models;
  const price = model => listed.find(item => item.model === model).price;
  assert.deepEqual(price('midjourney-v8.2-y'), { currency: 'USD', unit: 'image', amount: 0.3, images_per_request: 4, per_request: 1.2 });
  assert.deepEqual(price('grok-imagine-image').by_resolution, { '1k': 0.1, '2k': 0.2 });
  assert.deepEqual(price('seedance-2.0-mini-y'), { currency: 'USD', unit: 'second', amount: 0.16 });
  assert.equal(price('kling-video-v3-y'), undefined);
  const image = await engine.submit('image', ALICE, { operation_id: 'priced-image', credential: 'grok', model: 'grok-imagine-image', prompt: '海', n: 3, resolution: '2k' });
  assert.equal(image.estimated_cost_usd, 0.6);
  await until(() => engine.get(ALICE, image.task_id), result => result.state === 'completed');
  const mj = await engine.submit('image', ALICE, { operation_id: 'priced-mj', credential: 'grok', model: 'midjourney-v8.2-y', prompt: '海' });
  assert.equal(mj.estimated_cost_usd, 1.2);
  await until(() => engine.get(ALICE, mj.task_id), result => result.state === 'completed');
  const video = await engine.submit('video', ALICE, { operation_id: 'priced-video', credential: 'video', model: 'seedance-2.0-mini-y', prompt: '海', duration: 5 });
  assert.equal(video.estimated_cost_usd, 0.8);
});

test('ChatGPT 附件按 file_id 幂等，服务端下载为图片素材；过期附件在生成前拒绝', async t => {
  const { engine, gateway } = await setup(t, { local: false });
  const origin = 'https://files.example';
  const file = path => ({ download_url: `${origin}/attachments/${path}`, file_id: 'file_photo', mime_type: 'image/png', file_name: 'photo.png' });
  // Download boundary has its own DNS/redirect tests; inject only image bytes here.
  engine.downloadImage = async url => {
    if (url.includes('expired')) throw new Error('附件已过期');
    return `data:image/png;base64,${PNG.toString('base64')}`;
  };
  const input = { operation_id: 'chatgpt-file', credential: 'grok', model: 'grok-imagine-image', prompt: '换成水彩', image_file: file('photo.png') };
  const task = await engine.submit('image', ALICE, input);
  await until(() => engine.get(ALICE, task.task_id), result => result.state === 'completed');
  const request = gateway.requests.filter(item => item.method === 'POST').at(-1);
  assert.equal(request.path, '/v1/images/edits');
  assert.deepEqual(request.body.images, [{ type: 'image_url', url: `data:image/png;base64,${PNG.toString('base64')}` }]);
  const retried = await engine.submit('image', ALICE, { ...input, image_file: { ...file('photo.png'), download_url: `${origin}/attachments/photo.png?signed=2` } });
  assert.equal(retried.task_id, task.task_id);
  await assert.rejects(engine.submit('image', ALICE, { ...input, operation_id: 'expired-file', image_file: { ...file('expired.png'), file_id: 'file_old' } }), /过期/);
  await assert.rejects(engine.submit('video', ALICE, { operation_id: 'chatgpt-refs', credential: 'grok', model: 'grok-imagine-video', prompt: '海', image: 'https://example.org/a.png', image_file: file('photo.png') }), /只能传一个/);
  assert.equal(gateway.requests.filter(item => item.method === 'POST').length, 1);
});

test('上传链接签名、过期与归属校验，upload: 引用按顺序转为素材并随结果清理', async t => {
  const { engine, gateway } = await setup(t, { local: false, publicUrl: 'https://mcp.example' });
  const created = await engine.createUpload(ALICE);
  const url = new URL(created.upload_url);
  const [expires, signature] = [url.searchParams.get('expires'), url.searchParams.get('signature')];
  assert.equal(engine.signedUpload(created.upload_id, expires, signature + 'x'), undefined);
  assert.equal(engine.signedUpload(created.upload_id, String(Number(expires) + 1), signature), undefined);
  const upload = engine.signedUpload(created.upload_id, expires, signature);
  assert.equal(engine.getUpload(ALICE, created.upload_id).state, 'waiting');
  await assert.rejects(engine.addUploads(upload, [Buffer.from('not an image')]), /JPEG/);
  assert.equal(await engine.addUploads(upload, [PNG, PNG]), 2);
  const refs = engine.getUpload(ALICE, created.upload_id).files.map(item => item.ref);
  assert.deepEqual(refs, [`upload:${created.upload_id}:1`, `upload:${created.upload_id}:2`]);
  assert.throws(() => engine.getUpload(BOB, created.upload_id), /不属于/);
  await assert.rejects(engine.submit('video', BOB, { operation_id: 'stolen', model: 'grok-imagine-video', prompt: '海', image: refs[0] }), /不属于当前连接/);
  const task = await engine.submit('video', ALICE, { operation_id: 'uploaded-refs', credential: 'grok', model: 'grok-imagine-video', prompt: '海', reference_images: refs });
  await until(() => engine.get(ALICE, task.task_id), result => result.state === 'completed');
  const request = gateway.requests.filter(item => item.method === 'POST').at(-1);
  assert.deepEqual(request.body.reference_images, refs.map(() => ({ url: `data:image/png;base64,${PNG.toString('base64')}` })));
  await engine.store.update(data => { data.uploads[created.upload_id].createdAt = 0; data.uploads[created.upload_id].expiresAt = 1; });
  assert.equal(engine.signedUpload(created.upload_id, expires, signature), undefined);
  await engine.cleanup();
  assert.throws(() => engine.getUpload(ALICE, created.upload_id), /不存在/);
});

test('有分档定价时只允许定价档位，未定价或上游不支持的分辨率在提交前拒绝', async t => {
  const { engine, gateway } = await setup(t);
  const listed = (await engine.models([ALICE[1]])).credentials[0].models.find(item => item.model === 'seedance-2.5-y');
  assert.deepEqual(listed.tiers, ['480p', '720p']);
  await assert.rejects(engine.submit('video', ALICE, { operation_id: 'unpriced-tier', credential: 'video', model: 'seedance-2.5-y', prompt: '海', duration: 4, resolution: '1080p' }), /480p、720p/);
  assert.equal(gateway.requests.filter(item => item.method === 'POST').length, 0);
  const task = await engine.submit('video', ALICE, { operation_id: 'priced-tier', credential: 'video', model: 'seedance-2.5-y', prompt: '海', duration: 4, resolution: '720p' });
  assert.equal(task.estimated_cost_usd, 2.12); // 1.06 × 专属倍率 0.5 × 4 秒
});

test('按张定价的未知图片模型按通用格式逐张生成，按 token 计价的不展示', async t => {
  const { engine, gateway } = await setup(t);
  const listed = (await engine.models([ALICE[0]])).credentials[0].models;
  const generic = listed.find(item => item.model === 'vendor-image-x');
  assert.equal(generic.family, 'generic');
  assert.deepEqual(generic.tiers, ['1k', '4k']);
  assert.equal(listed.find(item => item.model === 'vendor-image-token'), undefined);
  await assert.rejects(engine.submit('image', ALICE, { operation_id: 'generic-ref', credential: 'grok', model: 'vendor-image-x', prompt: '海', reference_images: ['https://example.org/a.png'] }), /参考图/);
  const task = await engine.submit('image', ALICE, { operation_id: 'generic-3', credential: 'grok', model: 'vendor-image-x', prompt: 'flaky', n: 3, resolution: '4k', aspect_ratio: '16:9' });
  assert.equal(task.estimated_cost_usd, 0.09);
  const done = await until(() => engine.get(ALICE, task.task_id), result => result.state === 'uncertain');
  assert.equal(done.files.length, 2);
  assert.match(done.message, /2／3/);
  const posts = gateway.requests.filter(item => item.method === 'POST');
  assert.equal(posts.length, 3);
  assert.deepEqual(posts[0].body, { model: 'vendor-image-x', prompt: 'flaky', n: 1, size: '3840x2160', resolution: '4K', response_format: 'b64_json' });
  assert.deepEqual(['1:1', '16:9', '4:3'].map(ratio => genericImageSize('1k', ratio)), ['1024x1024', '1360x768', '1184x880']);
});
