import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../lib/store.mjs';
import { MediaEngine } from '../lib/media.mjs';

export const ALICE = [{ alias: 'grok', key: 'sk-test-alice-grok' }, { alias: 'video', key: 'sk-test-alice-video' }];
export const BOB = [{ alias: 'video', key: 'sk-test-bob-video' }];
export const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=', 'base64');
export const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(20)]);
export const models = ['grok-imagine-image', 'grok-imagine-video', 'grok-imagine-video-1.5', 'seedance-2.0-mini-y', 'seedance-2.5-y', 'kling-video-v3-y', 'kling-video-v3-omni-y', 'midjourney-v8.2-y', 'gpt-image-2-y', 'gpt-6-sol', 'vendor-image-x', 'vendor-image-token'];

export const plazaGroup = {
  id: 51, rate_multiplier: 1, user_rate_multiplier: 0.5, image_rate_independent: true, image_rate_multiplier: 1, video_rate_independent: false,
  models: [
    { name: 'midjourney-v8.2-y', pricing: { billing_mode: 'image', per_request_price: 0.3 } },
    { name: 'gpt-image-2-y', pricing: { billing_mode: 'image', per_request_price: 0.1 } },
    { name: 'grok-imagine-image', pricing: { billing_mode: 'image', intervals: [{ tier_label: '1K', per_request_price: 0.1 }, { tier_label: '2K', per_request_price: 0.2 }] } },
    { name: 'seedance-2.0-mini-y', pricing: { billing_mode: 'video', per_request_price: 0.32 } },
    { name: 'vendor-image-x', pricing: { billing_mode: 'image', intervals: [{ tier_label: '1K', per_request_price: 0.01 }, { tier_label: '4K', per_request_price: 0.03 }] } },
    { name: 'vendor-image-token', pricing: { billing_mode: 'token', input_price: 5e-6 } },
    { name: 'seedance-2.5-y', pricing: { billing_mode: 'video', intervals: [{ tier_label: '480p', per_request_price: 0.64 }, { tier_label: '720p', per_request_price: 1.06 }] } },
  ],
};

export async function mockGateway(t) {
  const requests = [];
  const tasks = new Map();
  const server = createServer(async (req, res) => {
    const key = String(req.headers.authorization || '').replace('Bearer ', '');
    let body = '';
    for await (const chunk of req) body += chunk;
    const data = body ? JSON.parse(body) : undefined;
    requests.push({ method: req.method, path: req.url, key, body: data });
    // 模拟 ChatGPT 附件的临时下载地址：无需网关密钥。
    if (req.url === '/attachments/photo.png') { res.setHeader('Content-Type', 'image/png'); return res.end(PNG); }
    if (req.url === '/attachments/expired.png') { res.statusCode = 403; return res.end(); }
    res.setHeader('Content-Type', 'application/json');
    if (!['sk-test-alice-grok', 'sk-test-alice-video', 'sk-test-bob-video', 'sk-test-network'].includes(key)) { res.statusCode = 401; return res.end('{}'); }
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: models.map(id => ({ id })) }));
    if (req.url === '/v1/sub2api/model-plaza') return res.end(JSON.stringify({ code: 0, data: { group: plazaGroup } }));
    if (req.method === 'POST') {
      if (key === 'sk-test-network') { req.socket.destroy(); return; }
      if (data.model === 'vendor-image-x' && data.prompt === 'flaky' && requests.filter(item => item.body?.prompt === 'flaky').length === 2) { res.statusCode = 503; return res.end('{}'); }
      if (['/v1/images/generations', '/v1/images/edits'].includes(req.url)) return res.end(JSON.stringify({ data: Array.from({ length: data.model.startsWith('midjourney') ? 4 : data.n }, () => ({ b64_json: PNG.toString('base64') })) }));
      if (!['/v1/videos', '/v1/videos/generations', '/v1/videos/edits'].includes(req.url)) { res.statusCode = 404; return res.end('{}'); }
      const id = `upstream-${tasks.size + 1}`;
      tasks.set(id, key);
      return res.end(JSON.stringify(req.url.endsWith('/generations') ? { request_id: id } : { id }));
    }
    const match = /^\/v1\/videos\/([^/]+)(\/content)?$/.exec(req.url);
    if (match && tasks.get(match[1]) === key) {
      if (match[2]) { res.setHeader('Content-Type', 'video/mp4'); return res.end(MP4); }
      // 同时验证适配器不需要上游给出可下载 URL。
      return res.end(JSON.stringify({ status: 'completed' }));
    }
    res.statusCode = 404; res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, requests, tasks };
}

export async function setup(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'media-mcp-test-'));
  const store = await Store.open(directory);
  const gateway = await mockGateway(t);
  const engine = new MediaEngine({ store, baseUrl: gateway.baseUrl, local: true, ...options });
  await engine.recover();
  t.after(async () => { await Promise.allSettled([...engine.checking.values()]); while (engine.running.size) await new Promise(resolve => setTimeout(resolve, 10)); await store.close(); await rm(directory, { recursive: true, force: true }); });
  return { directory, store, engine, gateway };
}

export async function until(get, predicate, timeout = 4000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await get();
    if (predicate(result)) return result;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  throw new Error('模拟任务未在预期时间内完成');
}
