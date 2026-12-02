import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createOAuthMetadata, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { z } from 'zod';
import { MediaOAuthProvider } from './oauth.mjs';
import { prepareStoryShot } from './continuity.mjs';
import { UPLOAD_LIMIT } from './media.mjs';
import { receiveUploads } from './uploads.mjs';
import { CSS, STYLESHEET, actionLink, escapeHtml, page } from './pages.mjs';

export function createServer(engine, credentials) {
  const server = new McpServer({ name: 'media-creation', version: '1.0.0-rc.13' }, {
    instructions: '使用用户自己的 API 密钥生成图片或视频。先 list_media_models 查看模型、单价与密钥别名，生成前告诉用户预计费用；用户在聊天里附加的图片：ChatGPT 用 image_file／reference_files 直接传入，其他客户端用 create_upload_link 让用户上传后传 upload: 引用；用户明确要求创作后再提交。多镜头短片：先列分镜与全片预计费用，等用户确认后再逐镜 prepare_story_shot → 生成 → get_task，每镜给用户看过再做下一镜；保存人物基准、brief 和 next_shot_context 逐镜复用。完整流程见 make_short_video 提示。每项创作生成一个唯一 operation_id，重试须原样复用；任务较慢时用 get_task 续查，禁止自动新建请求。费用按现行上游网关价格结算。uncertain 表示可能已提交，须核对控制台，不能自动重提。',
  });
  const wrap = action => async args => {
    try {
      const result = await action(args);
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
    } catch (error) { return { content: [{ type: 'text', text: error.message || '操作失败' }], isError: true }; }
  };
  const generation = {
    operation_id: z.string().min(1).max(100).describe('本次创作唯一标识，例如 UUID。重试同一请求须复用原值，防止重复提交；新的用户需求才用新值'),
    model: z.string().min(1).describe('先从 list_media_models 选择可用模型'),
    credential: z.string().optional().describe('密钥别名；多把密钥时必填，不能传密钥本身'),
    prompt: z.string().min(1).max(16000).describe('用户希望生成的内容'),
    aspect_ratio: z.string().optional().describe('模型支持的比例；图片默认 1:1，视频默认 16:9'),
    resolution: z.string().optional().describe('模型支持的清晰度；以 list_media_models 为准'),
    image: z.string().min(1).max(14 * 1024 * 1024).optional().describe(engine.local ? '视频首帧或单张编辑参考图：HTTPS、JPEG/PNG/WebP data URL 或本地图片路径' : '视频首帧或单张编辑参考图：HTTPS、JPEG/PNG/WebP data URL，或 get_upload 返回的 upload: 引用；不能直接读取客户端附件或本机路径'),
    reference_images: z.array(z.string().min(1).max(14 * 1024 * 1024)).min(1).max(14).optional().describe('有序参考图片列表；格式同 image，素材合计不超过 14 MB。Grok 图片最多 3 张，视频经典版 7／1.5 版 14 张；已适配 Seedance 2.0 最多 9／2.5 最多 14 张、Kling Omni 7 张、Midjourney 10 张、部分 GPT Image 14 张。准确型号与首帧组合限制以 list_media_models.inputs 为准'),
  };
  // ChatGPT 通过 openai/fileParams 把聊天附件作为 { download_url, file_id } 传入；服务端下载后按图片素材处理。
  const fileObject = z.strictObject({ download_url: z.string().url(), file_id: z.string().min(1).max(200), mime_type: z.string().optional(), file_name: z.string().optional() });
  const attachments = {
    image_file: fileObject.optional().describe('ChatGPT 聊天中附加的单张图片，作用同 image；其他客户端请用 create_upload_link'),
    reference_files: z.array(fileObject).min(1).max(14).optional().describe('ChatGPT 聊天中附加的多张参考图，按顺序追加在 reference_images 之后'),
  };
  const fileParams = { 'openai/fileParams': ['image_file', 'reference_files'] };
  const annotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true };
  server.registerTool('list_media_models', {
    title: '查看 AI 创作模型', description: '只读查询各密钥分组中当前可用的图片、视频模型及参数限制，不产生生成费用。', inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, wrap(() => engine.models(credentials)));
  server.registerTool('prepare_story_shot', {
    title: '准备人物与分镜衔接', description: '不收费、不生成：按 AI 创作网页的规则，把项目设定、人物基准图、起止状态合并成下一镜生成参数。将返回的 next_shot_context 保存到本地项目文件并在后续镜头传回，避免依赖聊天记忆；素材不兼容时明确报错，不丢弃人物图。',
    inputSchema: z.strictObject({ ...generation,
      brief: z.string().max(4000).optional().describe('各镜头共同的故事、画风、场景设定'),
      characters: z.array(z.strictObject({ name: z.string().min(1).max(100), description: z.string().max(2000), reference_images: z.array(z.string().min(1).max(14 * 1024 * 1024)).min(1).max(14) })).max(8).optional().describe('本镜出场人物；沿用同一组基准图和外观描述'),
      start_state: z.string().max(4000).optional().describe('继承上一镜的结束状态，包括人物位置、道具、朝向'),
      end_state: z.string().max(4000).optional().describe('这一镜结束时的状态，返回为下一镜的 start_state'),
      duration: z.number().int().min(1).max(15).optional().describe('视频秒数，原样带入返回的生成参数'),
      n: z.number().int().min(1).max(4).optional().describe('图片张数，原样带入返回的生成参数'),
    }), annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, wrap(args => prepareStoryShot(args)));
  server.registerTool('generate_image', {
    title: '生成图片', description: '用 Grok Imagine、Midjourney 或分组中其他按张计价的图片模型生成图片，会产生上游模型调用费用，返回 estimated_cost_usd。已适配型号可用 reference_images 编辑或融合图片，先查 list_media_models 的素材上限；部分 GPT Image 已接入多图。立即返回 task_id，用 get_task 取结果。Midjourney 按当前每次 4 张估价，实际扣费以使用记录为准；其他图片模型可选 1–4 张。只有用户明确要求创作时调用。',
    inputSchema: z.strictObject({ ...generation, ...attachments, n: z.number().int().min(1).max(4).optional().describe('Grok 默认 1 张；Midjourney 固定 4 张') }), annotations, _meta: fileParams,
  }, wrap(args => engine.submit('image', credentials, args)));
  server.registerTool('generate_video', {
    title: '生成视频', description: '用 Grok Imagine、Seedance 或 Kling 生成视频，会产生上游模型调用费用，返回 estimated_cost_usd。image 表示首帧；reference_images 表示不固定首帧的参考图。Grok、已适配 Seedance 与 Kling Omni 支持多参考图，数量和组合限制先查 list_media_models；Seedance 首帧与普通参考图不能混用。' + (engine.allowVideoEdits ? '传 video 则编辑已有视频，仅支持 grok-imagine-video，不能混传图片或自定义时长、比例、分辨率。' : '视频素材编辑暂未开放，上游编辑端点实测返回 HTTP 404；不要调用 video。') + '长片先 prepare_story_shot，逐镜复用人物和衔接设定。立即返回 task_id，每约 5 秒用 get_task 续查。只有用户明确要求创作时调用。',
    inputSchema: z.strictObject({ ...generation, ...attachments, duration: z.number().int().min(1).max(15).optional().describe('生成视频秒数，默认 5；视频编辑不得传入'), video: z.string().min(1).max(8192).optional().describe('待编辑的单段 HTTPS MP4 视频链接，最长 8.7 秒；不支持本地路径、视频 data URL、多段混剪或视频延长。输出沿用源时长和比例，最高 720p') }), annotations, _meta: fileParams,
  }, wrap(args => engine.submit('video', credentials, args)));
  if (engine.publicUrl) {
    server.registerTool('create_upload_link', {
      title: '上传自己的图片', description: '不收费：生成 30 分钟有效的网页上传链接，用户在浏览器上传最多 14 张 JPEG/PNG/WebP（每张 10 MB 内），图片保留 24 小时。适用于 Claude 等无法把聊天附件传给工具的客户端；ChatGPT 可直接用 image_file／reference_files。',
      inputSchema: {}, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    }, wrap(() => engine.createUpload(credentials)));
    server.registerTool('get_upload', {
      title: '查看已上传图片', description: '不收费：用户确认上传后，返回各图片的 upload: 引用，按顺序填入 image 或 reference_images。',
      inputSchema: { upload_id: z.string().uuid() }, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, wrap(args => engine.getUpload(credentials, args.upload_id)));
  }
  server.registerPrompt('make_short_video', {
    title: '制作多镜头短片', description: '按分镜 → 估价确认 → 人物基准 → 逐镜生成与检查 → 交付的顺序，用多模态模型制作多镜头短片。只给出流程，不会自动生成或收费。',
    argsSchema: { idea: z.string().max(4000).optional().describe('想做的片子：内容、时长、画幅、风格，可留空') },
  }, ({ idea }) => ({ messages: [{ role: 'user', content: { type: 'text', text: shortVideoPrompt(idea) } }] }));
  server.registerTool('get_task', {
    title: '查询创作任务', description: '查询已有 task_id，返回状态和作品的本地路径或限时下载链接。视频完成后查询可能触发现有网关的一次性结算；不创建新生成任务。重复查询不会重复提交。',
    inputSchema: { task_id: z.string().uuid() }, annotations,
  }, wrap(args => engine.get(credentials, args.task_id)));
  return server;
}

export function shortVideoPrompt(idea) {
  return [
    '请用网关的图片／视频模型帮我制作一部多镜头短片，按以下步骤进行，每一步完成再进入下一步。',
    idea?.trim() ? `片子要求：${idea.trim()}` : '先问清片子内容、总时长、画幅和风格。',
    '1. 规划：写出共同设定（故事、画风、场景）、出场人物（名字、外观）和分镜表（每镜画面、动作、时长、开始与结束状态）。能写文件时保存为本地项目文件，否则在对话中完整列出。先给我确认，这一步不生成。',
    '2. 估价：调用 list_media_models，按画幅、时长和参考图上限选图片与视频模型，用返回的单价算出全片预计费用（人物图＋每镜视频），告诉我并等我明确同意。',
    '3. 人物基准：我没有人物图时，为每个人物用 generate_image 生成一张清晰、正面、无遮挡的基准图给我确认；我有图时，ChatGPT 直接用附件，其他客户端用 create_upload_link 让我上传。',
    '4. 逐镜生成：每镜先调用 prepare_story_shot（传 brief、characters、start_state、end_state），把返回的 generation 原样交给对应生成工具，并使用新的 operation_id；保存 next_shot_context，下一镜传回。一次只提交一镜，用 get_task 查到完成再继续。',
    '5. 检查：每镜完成后给我看，说明人物、动作和衔接是否符合分镜。不满意时说明原因，经我同意再用新的 operation_id 重做；失败或 uncertain 不要自动重提。',
    '6. 交付：按 shot-01、shot-02… 的顺序列出每镜选用的作品及下载链接或本地路径，提醒我链接限时、及时下载。MCP 不合成长片，片段需导入剪映等剪辑软件拼接；需要尾帧续镜、统一配音或剪辑包时，可使用 AI 创作网页的项目创作。',
  ].join('\n');
}

const invalidUpload = () => page({ title: '上传链接无效或已过期', eyebrow: '无法继续', tone: 'error', body: '<p class="message">上传链接无效或已过期。请回到对话，让 AI 重新生成上传链接。</p>' });
const uploadFailed = message => page({ title: '上传失败', eyebrow: '上传失败', tone: 'error', body: `<p class="message">${escapeHtml(message)}</p>`, lead: '本次图片未保存，请返回后重试。' });

export function createHttpApp({ engine, store, publicUrl, redirectOrigins }) {
  const issuer = publicUrl.replace(/\/$/, '');
  const url = new URL(issuer);
  if (url.pathname !== '/' || url.search || url.hash || url.username || url.password || (url.protocol !== 'https:' && !['127.0.0.1', 'localhost'].includes(url.hostname))) throw new Error('公开地址须为独立 HTTPS 域名根地址；本地测试可用回环 HTTP');
  const provider = new MediaOAuthProvider({ store, engine, issuer, redirectOrigins });
  const app = express();
  app.disable('x-powered-by');
  // 服务只监听回环，前置代理必须覆盖 X-Forwarded-For。
  app.set('trust proxy', 'loopback');
  app.use((req, res, next) => {
    if (req.get('host') !== url.host) return res.status(421).end();
    // no-referrer 会让浏览器提交同意表单时发送 Origin: null，被 /consent 来源校验拒绝。
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'Content-Security-Policy': "default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" });
    next();
  });
  app.use('/.well-known', (_req, res, next) => { res.set('Access-Control-Allow-Origin', '*'); next(); });
  const options = { provider, issuerUrl: url, scopesSupported: ['media:create'], resourceServerUrl: new URL(`${issuer}/mcp`), resourceName: 'Media Creation' };
  app.get('/.well-known/oauth-authorization-server', (_req, res) => res.json({ ...createOAuthMetadata(options), issuer, authorization_response_iss_parameter_supported: true }));
  // 根 URL 的 URL.href 会自动加斜杠；显式统一 issuer，避免 OAuth 回调混淆检查失败。
  app.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'], (_req, res) => res.json({ resource: `${issuer}/mcp`, authorization_servers: [issuer], scopes_supported: ['media:create'], bearer_methods_supported: ['header'], resource_name: 'Media Creation' }));
  app.use(mcpAuthRouter(options));
  app.get(STYLESHEET, (_req, res) => res.type('css').set('Cache-Control', 'public, max-age=86400').send(CSS));
  app.get('/health', (_req, res) => res.json({ ok: true, service: 'media-creation-mcp' }));
  // 浏览器直接打开子域名时转到帮助中心的接入说明。
  app.get('/', (_req, res) => res.redirect(302, 'https://example.com/docs/mcp'));
  app.get('/upload/:id', (req, res) => {
    const upload = engine.signedUpload(req.params.id, req.query.expires, req.query.signature);
    if (!upload) return res.status(404).type('html').send(invalidUpload());
    const used = upload.files.length;
    res.type('html').send(page({
      title: '上传参考图',
      eyebrow: '上传参考图',
      heading: '把图片交给 AI 创作',
      lead: '上传后回到对话，告诉 AI“图片已上传”，它会读取并使用这些图片。',
      body: `<div class="progress"><div class="progress-head"><span>已上传</span><span class="mono">${used} / ${UPLOAD_LIMIT}</span></div><progress value="${used}" max="${UPLOAD_LIMIT}">${used} / ${UPLOAD_LIMIT}</progress></div>`
        + `<form method="post" enctype="multipart/form-data"><label class="drop" for="images"><strong>选择图片</strong><span>JPEG、PNG、WebP，每张不超过 10 MB，可多选</span><input type="file" id="images" name="images" accept="image/png,image/jpeg,image/webp" multiple required></label>`
        + `<div class="actions"><button class="primary" type="submit">上传</button></div></form>`
        + `<p class="note">图片保留 24 小时，仅当前连接可用；上传不收费。</p>`,
    }));
  });
  app.post('/upload/:id', async (req, res, next) => {
    const upload = engine.signedUpload(req.params.id, req.query.expires, req.query.signature);
    if (!upload) return res.status(404).type('html').send(invalidUpload());
    try {
      const total = await receiveUploads(req, engine, upload);
      res.type('html').send(page({ title: '上传完成', eyebrow: '上传完成', tone: 'success', heading: `已上传 ${total} 张`, lead: '回到对话，告诉 AI“图片已上传”，它会读取并使用这些图片。', body: actionLink(req.originalUrl, '继续上传') }));
    } catch (error) {
      if (error.uploadError) return res.status(error.status).type('html').send(uploadFailed(error.message));
      if (error instanceof TypeError) return res.status(400).type('html').send(uploadFailed('无法读取上传内容。'));
      if (error.message?.startsWith('请') || error.message?.startsWith('每个')) return res.status(400).type('html').send(uploadFailed(error.message));
      next(error);
    }
  });
  app.get('/consent', (req, res) => provider.consentPage(req, res));
  app.post('/consent', express.urlencoded({ extended: false, limit: '16kb' }), (req, res, next) => provider.consent(req, res).catch(next));
  app.get('/files/:id', (req, res, next) => {
    const file = engine.signedFile(req.params.id, req.query.expires, req.query.signature);
    if (!file) return res.status(404).end();
    res.type(file.mime).set('Content-Disposition', 'inline');
    res.sendFile(file.path, error => { if (error) next(error); });
  });
  app.use('/mcp', (req, res, next) => {
    res.set({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, MCP-Protocol-Version, MCP-Session-Id', 'Access-Control-Expose-Headers': 'WWW-Authenticate', 'Access-Control-Allow-Methods': 'POST, OPTIONS' });
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  });
  app.use('/mcp', requireBearerAuth({ verifier: provider, requiredScopes: ['media:create'], resourceMetadataUrl: `${issuer}/.well-known/oauth-protected-resource/mcp`, expectedResource: new URL(`${issuer}/mcp`) }));
  app.post('/mcp', express.json({ limit: '15mb' }), async (req, res, next) => {
    const server = createServer(engine, req.auth.extra.credentials);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
    try { await server.connect(transport); await transport.handleRequest(req, res, req.body); }
    catch (error) { next(error); }
  });
  app.all('/mcp', (_req, res) => res.status(405).set('Allow', 'POST').end());
  // 不输出请求体、密钥、令牌、上游错误或用户提示词。
  app.use((error, _req, res, _next) => {
    if (!res.headersSent) res.status(error.status === 413 ? 413 : 500).json({ error: '请求无法完成，请稍后重试或联系支持' });
  });
  return { app, provider };
}
