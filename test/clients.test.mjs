import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer as createHttpServer } from 'node:http';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHttpApp } from '../lib/server.mjs';
import { ALICE, BOB, PNG, setup, until } from './helpers.mjs';

const content = result => { assert.equal(result.isError, undefined, JSON.stringify(result)); return result.structuredContent; };
const executable = process.env.MEDIA_MCP_TEST_PACKAGE_DIR ? join(process.env.MEDIA_MCP_TEST_PACKAGE_DIR, 'media-creation-mcp.mjs') : fileURLToPath(new URL('../media-creation-mcp.mjs', import.meta.url));

test('官方 MCP SDK 通过 stdio 初始化、列素材能力、传多图编辑并续查完成', async t => {
  const { directory, gateway } = await setup(t);
  const transport = new StdioClientTransport({ command: process.execPath, args: [executable], env: { MEDIA_API_KEYS: JSON.stringify(ALICE), MEDIA_API_BASE_URL: gateway.baseUrl, MEDIA_MCP_DATA_DIR: join(directory, 'stdio') }, stderr: 'pipe' });
  const client = new Client({ name: 'stdio-interoperability-test', version: '1.0' });
  t.after(() => client.close());
  await client.connect(transport);
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map(item => item.name), ['list_media_models', 'prepare_story_shot', 'generate_image', 'generate_video', 'get_task']);
  assert.equal(tools.tools.find(item => item.name === 'get_task').annotations.readOnlyHint, false);
  assert.equal(tools.tools.find(item => item.name === 'generate_image').inputSchema.additionalProperties, false);
  assert.ok(tools.tools.find(item => item.name === 'generate_video').inputSchema.properties.video);
  assert.deepEqual((await client.listPrompts()).prompts.map(item => item.name), ['make_short_video']);
  const guide = (await client.getPrompt({ name: 'make_short_video', arguments: { idea: '30 秒竖屏咖啡广告' } })).messages[0].content.text;
  assert.match(guide, /30 秒竖屏咖啡广告/);
  assert.match(guide, /等我明确同意/);
  assert.match((await client.getPrompt({ name: 'make_short_video', arguments: {} })).messages[0].content.text, /先问清/);
  const available = content(await client.callTool({ name: 'list_media_models', arguments: {} }));
  assert.equal(available.credentials.length, 2);
  assert.equal(available.credentials[0].models.some(item => item.model === 'gpt-6-sol'), false);
  const reference_images = ['https://example.org/person.png', `data:image/png;base64,${PNG.toString('base64')}`];
  const task = content(await client.callTool({ name: 'generate_image', arguments: { operation_id: 'stdio-image', credential: 'grok', model: 'grok-imagine-image', prompt: '海浪', reference_images } }));
  const done = await until(async () => content(await client.callTool({ name: 'get_task', arguments: { task_id: task.task_id } })), value => value.state === 'completed');
  assert.match(done.files[0].path, /\.png$/);
  assert.ok(!JSON.stringify(done).includes('sk-test'));
  const request = gateway.requests.find(item => item.method === 'POST');
  assert.equal(request.path, '/v1/images/edits');
  assert.deepEqual(request.body.images.map(item => item.url), reference_images);
});

async function httpSetup(t, options = {}) {
  const setupResult = await setup(t, { local: false, ...options });
  const server = createHttpServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  setupResult.engine.publicUrl = base;
  const http = createHttpApp({ engine: setupResult.engine, store: setupResult.store, publicUrl: base });
  server.on('request', http.app);
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return { ...setupResult, ...http, base };
}

async function register(base, redirectUri = 'http://127.0.0.1:9999/callback') {
  const response = await fetch(`${base}/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'MCP compatibility test', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }) });
  assert.equal(response.status, 201, await response.clone().text());
  return { ...(await response.json()), redirectUri };
}

async function authorize(base, client, credentials, t) {
  const verifier = 'a'.repeat(50);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const params = new URLSearchParams({ client_id: client.client_id, redirect_uri: client.redirectUri, response_type: 'code', scope: 'media:create', code_challenge_method: 'S256', code_challenge: challenge, state: 'test-state', resource: `${base}/mcp` });
  const start = await fetch(`${base}/authorize?${params}`, { redirect: 'manual' });
  assert.equal(start.status, 302, await start.clone().text());
  const cookie = start.headers.get('set-cookie').split(';')[0];
  const consentUrl = new URL(start.headers.get('location'), base);
  const page = await fetch(consentUrl);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('referrer-policy'), 'same-origin');
  assert.match(page.headers.get('content-security-policy'), new RegExp(`form-action 'self' ${new URL(client.redirectUri).origin};`));
  assert.match(await page.text(), /费用/);
  assert.equal((await fetch(`${base}/assets/mcp-ui-20261116.css`)).headers.get('content-type'), 'text/css; charset=utf-8');
  const id = consentUrl.searchParams.get('id');
  const paramsBody = new URLSearchParams({ id, decision: 'allow', keys: credentials.map(item => `${item.alias}=${item.key}`).join('\n') });
  if (t) {
    const csrfFailure = await fetch(`${base}/consent`, { method: 'POST', body: paramsBody, headers: { Origin: base }, redirect: 'manual' });
    assert.equal(csrfFailure.status, 400);
    const originFailure = await fetch(`${base}/consent`, { method: 'POST', body: paramsBody, headers: { Cookie: cookie, Origin: 'https://attacker.example' }, redirect: 'manual' });
    assert.equal(originFailure.status, 400);
  }
  const allowed = await fetch(`${base}/consent`, { method: 'POST', body: paramsBody, headers: { Cookie: cookie, Origin: base }, redirect: 'manual' });
  assert.equal(allowed.status, 302, await allowed.clone().text());
  const callback = new URL(allowed.headers.get('location'));
  assert.equal(callback.searchParams.get('state'), 'test-state');
  assert.equal(callback.searchParams.get('iss'), base);
  const code = callback.searchParams.get('code');
  const tokenBody = new URLSearchParams({ grant_type: 'authorization_code', client_id: client.client_id, redirect_uri: client.redirectUri, code, code_verifier: verifier, resource: `${base}/mcp` });
  if (t) {
    const wrongPkce = new URLSearchParams(tokenBody); wrongPkce.set('code_verifier', 'b'.repeat(50));
    assert.equal((await fetch(`${base}/token`, { method: 'POST', body: wrongPkce })).status, 400);
    const wrongAudience = new URLSearchParams(tokenBody); wrongAudience.set('resource', `${base}/another-resource`);
    assert.equal((await fetch(`${base}/token`, { method: 'POST', body: wrongAudience })).status, 400);
    const wrongCallback = new URLSearchParams(tokenBody); wrongCallback.set('redirect_uri', 'http://127.0.0.1:9999/other');
    assert.equal((await fetch(`${base}/token`, { method: 'POST', body: wrongCallback })).status, 400);
  }
  const exchange = await fetch(`${base}/token`, { method: 'POST', body: tokenBody });
  assert.equal(exchange.status, 200, await exchange.clone().text());
  if (t) assert.equal((await fetch(`${base}/token`, { method: 'POST', body: tokenBody })).status, 400);
  return exchange.json();
}

test('HTTP OAuth：发现、DCR、PKCE、CSRF、资源绑定、SDK 工具调用、隔离、链接、刷新与撤销', async t => {
  const { base, gateway, provider, store } = await httpSetup(t);
  const authMetadata = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
  const protectedMetadata = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.equal(authMetadata.issuer, protectedMetadata.authorization_servers[0]);
  assert.equal(authMetadata.authorization_response_iss_parameter_supported, true);
  assert.deepEqual(authMetadata.code_challenge_methods_supported, ['S256']);
  const anonymous = await fetch(`${base}/mcp`, { method: 'POST' });
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.headers.get('www-authenticate'), /resource_metadata=/);
  assert.equal((await fetch(`${base}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${ALICE[0].key}` } })).status, 401);
  const rejectedRegistration = await fetch(`${base}/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['https://attacker.example/callback'], token_endpoint_auth_method: 'none' }) });
  assert.equal(rejectedRegistration.status, 400);
  const registration = await register(base);
  const tokens = await authorize(base, registration, ALICE, t);
  assert.notEqual(tokens.access_token, ALICE[0].key);
  const client = new Client({ name: 'http-interoperability-test', version: '1.0' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } } }));
  const tools = (await client.listTools()).tools;
  assert.equal(tools.length, 7);
  for (const name of ['generate_image', 'generate_video']) assert.deepEqual(tools.find(tool => tool.name === name)._meta, { 'openai/fileParams': ['image_file', 'reference_files'] });
  assert.deepEqual(tools.find(tool => tool.name === 'generate_image').inputSchema.properties.image_file.required, ['download_url', 'file_id']);
  const prepared = content(await client.callTool({ name: 'prepare_story_shot', arguments: { operation_id: 'prepared-only', model: 'grok-imagine-video-1.5', prompt: '走入房间', duration: 6, characters: [{ name: '林', description: '红衣短发', reference_images: ['https://example.org/person.png'] }], end_state: '站在门旁' } }));
  assert.equal(prepared.tool, 'generate_video');
  assert.equal(prepared.next_shot_context.start_state, '站在门旁');
  assert.equal(prepared.generation.duration, 6);
  assert.match(prepared.generation.prompt, /林 \(reference images 1\)/);
  assert.equal(gateway.requests.filter(item => item.method === 'POST').length, 0);
  const input = { operation_id: 'http-image', credential: 'grok', model: 'grok-imagine-image', prompt: '海浪' };
  const task = content(await client.callTool({ name: 'generate_image', arguments: input }));
  const done = await until(async () => content(await client.callTool({ name: 'get_task', arguments: { task_id: task.task_id } })), result => result.state === 'completed');
  assert.equal(done.files[0].path, undefined);
  assert.deepEqual(Buffer.from(await (await fetch(done.files[0].url)).arrayBuffer()), PNG);
  const anotherClient = await register(base);
  const bob = await authorize(base, anotherClient, BOB);
  const bobInfo = await provider.verifyAccessToken(bob.access_token);
  const other = new Client({ name: 'other-account-test', version: '1.0' });
  t.after(() => other.close());
  await other.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${bob.access_token}` } } }));
  assert.equal((await other.callTool({ name: 'get_task', arguments: { task_id: task.task_id } })).isError, true);
  assert.deepEqual(bobInfo.extra.credentials, BOB);
  const refreshBody = new URLSearchParams({ grant_type: 'refresh_token', client_id: registration.client_id, refresh_token: tokens.refresh_token, resource: `${base}/mcp` });
  const refreshed = await fetch(`${base}/token`, { method: 'POST', body: refreshBody });
  assert.equal(refreshed.status, 200);
  const nextTokens = await refreshed.json();
  assert.notEqual(nextTokens.refresh_token, tokens.refresh_token);
  assert.equal((await fetch(`${base}/token`, { method: 'POST', body: refreshBody })).status, 400);
  const revoked = await fetch(`${base}/revoke`, { method: 'POST', body: new URLSearchParams({ client_id: registration.client_id, token: nextTokens.refresh_token, token_type_hint: 'refresh_token' }) });
  assert.equal(revoked.status, 200);
  await assert.rejects(provider.verifyAccessToken(tokens.access_token));
  await assert.rejects(provider.verifyAccessToken(nextTokens.access_token));
  await provider.verifyAccessToken(bob.access_token);
  assert.equal(gateway.requests.filter(item => item.method === 'POST').length, 1);
  const grant = Object.values(store.data.grants).find(item => item.clientId === anotherClient.client_id);
  await store.update(() => { grant.expires = 0; });
  await provider.cleanup();
  await assert.rejects(provider.verifyAccessToken(bob.access_token));
  assert.ok(!JSON.stringify(store.data.grants).includes(BOB[0].key));
});

test('HTTP SDK 完整传递多图和视频素材，未知或不支持字段拒绝而不静默丢弃素材', async t => {
  const { base, gateway } = await httpSetup(t, { allowVideoEdits: true });
  const tokens = await authorize(base, await register(base), ALICE);
  const client = new Client({ name: 'http-material-input-test', version: '1.0' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } } }));
  const common = { credential: 'grok', model: 'grok-imagine-video', prompt: '海浪' };
  for (const fields of [{ images: ['https://example.org/reference.png'] }, { videos: ['https://example.org/source.mp4'] }, { reference_images: [] }, { model: 'seedance-2.0-mini-y', reference_images: Array(10).fill('https://example.org/reference.png') }]) {
    const result = await client.callTool({ name: 'generate_video', arguments: { ...common, operation_id: 'rejected-http-material', ...fields } });
    assert.equal(result.isError, true);
  }
  assert.equal(gateway.requests.filter(item => item.method === 'POST').length, 0);
  const cases = [
    { reference_images: ['https://example.org/person.png', 'https://example.org/scene.png'] },
    { video: 'https://example.org/source.mp4' },
  ];
  for (const [index, fields] of cases.entries()) {
    const task = content(await client.callTool({ name: 'generate_video', arguments: { ...common, operation_id: `http-material-${index}`, ...fields } }));
    const done = await until(async () => content(await client.callTool({ name: 'get_task', arguments: { task_id: task.task_id } })), result => result.state === 'completed');
    assert.equal(done.files[0].path, undefined);
    assert.equal((await fetch(done.files[0].url)).status, 200);
    const request = gateway.requests.filter(item => item.method === 'POST').at(-1);
    assert.equal(request.path, index === 0 ? '/v1/videos/generations' : '/v1/videos/edits');
    if (index === 0) assert.deepEqual(request.body.reference_images, fields.reference_images.map(url => ({ url })));
    else assert.deepEqual(request.body, { model: common.model, prompt: common.prompt, video: { url: fields.video } });
  }
  assert.equal(gateway.requests.filter(item => item.method === 'POST').length, 2);
});

test('远程程序实际启动、健康／鉴权端点、SIGTERM 和原私有状态重开', async t => {
  const { directory, gateway } = await setup(t);
  const reserve = createHttpServer();
  await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve));
  const port = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const { Store } = await import('../lib/store.mjs');
  const storageKey = Buffer.alloc(32, 9).toString('base64');
  const daemonDir = join(directory, 'daemon');
  const child = spawn(process.execPath, [executable, '--http'], { env: { PATH: process.env.PATH, MEDIA_MCP_DATA_DIR: daemonDir, MEDIA_MCP_STORAGE_KEY: storageKey, MEDIA_API_BASE_URL: gateway.baseUrl, MEDIA_MCP_PUBLIC_URL: base, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  t.after(async () => { if (child.exitCode === null) child.kill('SIGKILL'); await closed; });
  await until(async () => { try { return (await fetch(`${base}/health`)).ok; } catch { return false; } }, Boolean);
  assert.equal((await fetch(`${base}/mcp`, { method: 'POST' })).status, 401);
  child.kill('SIGTERM');
  assert.deepEqual(await closed, { code: 0, signal: null });
  const reopened = await Store.open(daemonDir, storageKey);
  assert.equal(reopened.data.version, 1);
  await reopened.close();
});

test('HTTP 上传页：根地址转帮助中心，网页多选上传后 Agent 用 upload: 引用生成', async t => {
  const { base, gateway } = await httpSetup(t);
  const root = await fetch(`${base}/`, { redirect: 'manual' });
  assert.equal(root.status, 302);
  assert.equal(root.headers.get('location'), 'https://example.com/docs/mcp');
  const tokens = await authorize(base, await register(base), ALICE);
  const client = new Client({ name: 'http-upload-test', version: '1.0' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } } }));
  const link = content(await client.callTool({ name: 'create_upload_link', arguments: {} }));
  assert.equal(new URL(link.upload_url).origin, base);
  assert.equal((await fetch(link.upload_url.replace('signature=', 'signature=x'))).status, 404);
  const page = await fetch(link.upload_url);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /multipart\/form-data/);
  const form = new FormData();
  form.append('images', new Blob([PNG], { type: 'image/png' }), 'a.png');
  form.append('images', new Blob([PNG], { type: 'image/png' }), 'b.png');
  const uploaded = await fetch(link.upload_url, { method: 'POST', body: form });
  assert.equal(uploaded.status, 200, await uploaded.clone().text());
  assert.match(await uploaded.text(), /已上传 2 张/);
  const bad = new FormData();
  bad.append('images', new Blob(['plain text'], { type: 'image/png' }), 'c.png');
  assert.equal((await fetch(link.upload_url, { method: 'POST', body: bad })).status, 400);
  const files = content(await client.callTool({ name: 'get_upload', arguments: { upload_id: link.upload_id } })).files;
  assert.equal(files.length, 2);
  const task = content(await client.callTool({ name: 'generate_image', arguments: { operation_id: 'http-upload', credential: 'grok', model: 'grok-imagine-image', prompt: '合成', reference_images: files.map(item => item.ref) } }));
  await until(async () => content(await client.callTool({ name: 'get_task', arguments: { task_id: task.task_id } })), result => result.state === 'completed');
  const request = gateway.requests.filter(item => item.method === 'POST').at(-1);
  assert.equal(request.path, '/v1/images/edits');
  assert.equal(request.body.images.length, 2);
  assert.match(request.body.images[0].url, /^data:image\/png;base64,/);
});
