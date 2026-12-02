import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { digest } from './store.mjs';
import { downloadAttachment } from './attachment-download.mjs';
import { UPLOAD_LIMIT, UPLOAD_FILE_BYTES, UPLOAD_TOTAL_BYTES, uploadError } from './uploads.mjs';

const MB = 1024 * 1024;
const DONE = new Set(['done', 'completed', 'succeeded', 'success']);
const FAILED = new Set(['failed', 'error', 'expired', 'cancelled', 'canceled', 'rejected']);
const MJ_SIZES = { '1:1': '1024x1024', '3:2': '1536x1024', '2:3': '1024x1536', '4:3': '1152x864', '3:4': '864x1152', '16:9': '1344x756', '9:16': '756x1344', '21:9': '1344x576' };
export { UPLOAD_LIMIT } from './uploads.mjs';
// 不属于已知模型族、但分组按张定价的图片模型：OpenAI Images 兼容格式，逐张请求，暂只文生图（与网页一致）。
const GENERIC_IMAGE = { kind: 'image', family: 'generic', tiers: ['1k'], ratios: ['1:1', '16:9', '9:16', '4:3', '3:4'], inputs: { reference_images_max: 0 } };
const TIER_PIXELS = { '1k': 1024 * 1024, '2k': 2048 * 2048, '4k': 8294400 };

/** 按档位像素面积与比例换算尺寸（16 的倍数、不超过档位面积），与网页及中转 1K/2K/4K 划档一致。 */
export function genericImageSize(tier, ratio) {
  const [w, h] = ratio.split(':').map(Number);
  const area = TIER_PIXELS[String(tier).toLowerCase()] ?? TIER_PIXELS['1k'];
  const snap = value => Math.max(16, Math.round(value / 16) * 16);
  let width = snap(Math.sqrt(area * w / h));
  let height = snap(Math.sqrt(area * h / w));
  while (width * height > area) { if (width >= height) width -= 16; else height -= 16; }
  return `${width}x${height}`;
}
const UPLOAD_TTL = 30 * 60_000;

export function imageMime(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
}

/** 与网页 unitPrice 相同口径：图片按张、视频按秒，乘分组独立倍率或（专属）分组倍率。 */
export function priceFor(group, model, spec) {
  const pricing = group?.models?.find(item => item.name === model)?.pricing;
  if (!pricing || pricing.billing_mode !== spec.kind) return undefined;
  const groupRate = group.user_rate_multiplier ?? group.rate_multiplier;
  const rate = spec.kind === 'image' ? (group.image_rate_independent ? group.image_rate_multiplier : groupRate) : (group.video_rate_independent ? (group.video_rate_multiplier ?? 1) : groupRate);
  const usd = value => Math.round(value * rate * 1e6) / 1e6;
  const levels = (pricing.intervals || []).filter(item => item.per_request_price != null && item.tier_label);
  if (!levels.length && pricing.per_request_price == null) return undefined;
  return {
    currency: 'USD', unit: spec.kind === 'image' ? 'image' : 'second',
    ...(levels.length ? { by_resolution: Object.fromEntries(levels.map(item => [item.tier_label.toLowerCase(), usd(item.per_request_price)])) } : { amount: usd(pricing.per_request_price) }),
    ...(spec.count ? { images_per_request: spec.count, per_request: Math.round(usd(pricing.per_request_price ?? levels[0].per_request_price) * spec.count * 1e6) / 1e6 } : {}),
  };
}

function estimate(price, args, spec) {
  const unit = price?.by_resolution ? price.by_resolution[String(args.resolution).toLowerCase()] : price?.amount;
  if (unit == null || args.video) return undefined;
  return Math.round(unit * (spec.kind === 'image' ? (spec.count || args.n) : args.duration) * 1e6) / 1e6;
}
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

export function modelSpec(model, allowVideoEdits = false) {
  if (model.endsWith('-preview')) return undefined;
  if (['gpt-image-2-y', 'gpt-image-2.5-flare-t', 'gpt-image-2.5-sunburst-t'].includes(model)) return { ...GENERIC_IMAGE, inputs: { reference_images_max: 14 } };
  if (/^gpt-image-(?:2-t|2\.5-(?:flare|sunburst)-y|2\.6-(?:flare|sunburst)-t)$/.test(model)) return { ...GENERIC_IMAGE, inputs: { reference_images_max: 1 } };
  if (/^grok-imagine-image/i.test(model)) return { kind: 'image', family: 'grok', tiers: ['1k', '2k'], ratios: ['1:1', '16:9', '9:16', '4:3', '3:4'], inputs: { reference_images_max: 3 } };
  if (/^midjourney/i.test(model)) return { kind: 'image', family: 'midjourney', tiers: [], ratios: Object.keys(MJ_SIZES), count: 4, inputs: { reference_images_max: /^midjourney-(v7|v8\.1|v8\.2)-y$/.test(model) ? 10 : 0 } };
  if (/^grok-imagine-video/i.test(model)) return {
    kind: 'video', family: 'grok', tiers: ['480p', '720p'], ratios: ['16:9', '9:16', '1:1'], duration: [1, 15], needs_frame: /-1\.5/.test(model) && model !== 'grok-imagine-video-1.5', needs_visual_input: model === 'grok-imagine-video-1.5',
    inputs: {
      first_frame: true, reference_images_max: model === 'grok-imagine-video' ? 7 : model === 'grok-imagine-video-1.5' ? 14 : 0,
      combine_frame_and_references: model === 'grok-imagine-video-1.5', reference_duration_max: model === 'grok-imagine-video' ? 10 : 15, reference_resolutions: ['480p', '720p'],
      video_edit: model === 'grok-imagine-video' ? { enabled: allowVideoEdits, max_videos: 1, max_seconds: 8.7, format: 'HTTPS MP4', output: '保留源视频时长和比例，分辨率上限 720p；不能自定义 duration、aspect_ratio、resolution', ...(!allowVideoEdits ? { unavailable_reason: '上游视频编辑端点实测返回 HTTP 404，暂未开放' } : {}) } : undefined,
    },
  };
  if (/seedance/i.test(model)) return { kind: 'video', family: 'seedance', tiers: /2[-_.]0.*(mini|fast)/i.test(model) ? ['720p'] : ['480p', '720p', '1080p'], ratios: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'], duration: /seedance[-_.]?1/i.test(model) ? [2, 12] : model === 'seedance-2.0-t' ? [5, 15] : [4, 15], inputs: { first_frame: true, reference_images_max: /^seedance-(2\.0(?:-fast|-mini)?|2\.5(?:-draft)?)-(y|t)$/.test(model) ? (model.startsWith('seedance-2.0') ? 9 : 14) : 0 } };
  if (/kling/i.test(model)) return { kind: 'video', family: 'kling', tiers: ['720p', '1080p'], ratios: ['16:9', '9:16', '1:1'], duration: [3, 15], needs_frame: /omni/i.test(model) && model !== 'kling-video-v3-omni-y', needs_visual_input: model === 'kling-video-v3-omni-y', inputs: { first_frame: true, reference_images_max: model === 'kling-video-v3-omni-y' ? 7 : 0, combine_frame_and_references: model === 'kling-video-v3-omni-y' } };
}

export function parseCredentials(value) {
  const credentials = Array.isArray(value) ? value : [{ alias: 'default', key: value }];
  if (!credentials.length || credentials.length > 8) throw new Error('请提供 1–8 把自己的 API 密钥');
  const aliases = new Set();
  return credentials.map(item => {
    const alias = String(item.alias || 'default').trim();
    const key = String(item.key || '').trim();
    if (!/^[\p{L}\p{N}_.-]{1,40}$/u.test(alias) || aliases.has(alias)) throw new Error('密钥别名须唯一，只能包含文字、数字、点、下划线或短横线');
    if (!/^sk-[\w-]{6,512}$/.test(key)) throw new Error('请提供 sk- 开头的有效 API 密钥');
    aliases.add(alias);
    return { alias, key };
  });
}

export const ownerFor = credentials => digest(credentials.map(item => digest(item.key)).sort().join(':'));

export class MediaEngine {
  constructor({ store, baseUrl = 'https://api.example.com/v1', publicUrl, local = false, timeout = 180_000, retentionMs = 24 * 3600_000, minFreeBytes = 0, maxArtifactBytes = 0, capacityProbe, allowVideoEdits = false }) {
    const base = new URL(baseUrl);
    if (base.username || base.password || base.search || base.hash || (base.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname))) throw new Error('网关地址须为 HTTPS（本地测试允许回环 HTTP），不能包含凭据或查询参数');
    this.store = store;
    this.base = base.href.replace(/\/+$/, '');
    this.publicUrl = publicUrl;
    this.local = local;
    this.allowVideoEdits = allowVideoEdits;
    this.timeout = timeout;
    this.retentionMs = retentionMs;
    this.artifactDir = join(store.directory, 'artifacts');
    this.running = new Set();
    this.checking = new Map();
    this.uploadsInProgress = new Map();
    this.storageOperations = Promise.resolve();
    this.uploadDirectory = join(store.directory, 'upload-staging');
    this.minFreeBytes = minFreeBytes;
    this.maxArtifactBytes = maxArtifactBytes;
    this.capacityProbe = capacityProbe || (async () => {
      const volume = await statfs(this.artifactDir);
      const files = await readdir(this.artifactDir);
      const sizes = await Promise.all(files.map(async name => (await stat(join(this.artifactDir, name))).size));
      return { free: volume.bavail * volume.bsize, used: sizes.reduce((sum, size) => sum + size, 0) };
    });
  }

  reservation(task) { return (task.kind === 'video' ? 128 : 60) * MB; }

  async capacitySnapshot() { return this.minFreeBytes || this.maxArtifactBytes ? this.capacityProbe() : undefined; }

  assertCapacity(snapshot, candidate, excludeId) {
    if (!snapshot) return;
    const reserved = Object.values(this.store.data.tasks).filter(task => task.id !== excludeId && ['submitting', 'pending'].includes(task.state)).reduce((sum, task) => sum + this.reservation(task), 0);
    const needed = reserved + this.reservation(candidate) + [...this.uploadsInProgress.values()].reduce((bytes, upload) => bytes + upload.reservedBytes, 0);
    if (snapshot.free - needed < this.minFreeBytes || (this.maxArtifactBytes && snapshot.used + needed > this.maxArtifactBytes)) throw new Error('创作服务暂时没有足够的存储容量，请稍后再试；不会重复提交原任务');
  }

  async recover() {
    await mkdir(this.artifactDir, { recursive: true, mode: 0o700 });
    // Only called before accepting requests; interrupted multipart files are not
    // committed artifacts and may be removed without touching saved results.
    await rm(this.uploadDirectory, { recursive: true, force: true });
    await mkdir(this.uploadDirectory, { mode: 0o700 });
    await this.store.update(data => {
      data.uploads ??= {};
      for (const task of Object.values(data.tasks)) {
        if (task.state === 'submitting') {
          task.state = 'uncertain';
          for (const image of task.images || []) if (image.state === 'submitting') image.state = 'uncertain';
        }
      }
    });
    for (const task of Object.values(this.store.data.tasks)) if (task.state === 'uncertain' && task.images) await this.finishImages(task);
    await this.cleanup();
  }

  async cleanup() {
    const expired = Object.values(this.store.data.tasks).filter(task => Date.now() - task.createdAt > this.retentionMs);
    for (const task of expired) {
      if (this.running.has(task.id) || this.checking.has(task.id)) continue;
      for (const file of task.files || []) await rm(join(this.artifactDir, file.name), { force: true });
      // 保留 operation_id 的墓碑：结果过期、重启后也不能因此重提收费请求。
      await this.store.update(data => { data.tasks[task.id].files = []; data.tasks[task.id].state = 'expired'; });
    }
    for (const upload of Object.values(this.store.data.uploads || {}).filter(item => Date.now() - item.createdAt > this.retentionMs)) {
      if ([...this.uploadsInProgress.values()].some(item => item.uploadId === upload.id)) continue;
      for (const file of upload.files) await rm(join(this.artifactDir, file.name), { force: true });
      await this.store.update(data => { delete data.uploads[upload.id]; });
    }
    // Recover untracked files left by older versions or an interrupted commit.
    // Skip while any writer is active; never race a result awaiting registration.
    if (!this.running.size && !this.checking.size && !this.uploadsInProgress.size) {
      const referenced = new Set([...Object.values(this.store.data.tasks), ...Object.values(this.store.data.uploads || {})].flatMap(item => (item.files || []).map(file => file.name)));
      for (const name of await readdir(this.artifactDir)) {
        if (!referenced.has(name) && /^[0-9a-f-]{36}\.(png|jpg|webp|mp4)$/.test(name)) {
          const path = join(this.artifactDir, name);
          if (Date.now() - (await stat(path)).mtimeMs > 3600_000) await rm(path, { force: true });
        }
      }
    }
  }

  async api(key, method, path, body) {
    const response = await fetch(this.base + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(this.timeout),
      headers: { Authorization: `Bearer ${key}`, ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}) },
      body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) {
      // 不透传可能含上游余额、账号、URL 或密钥的错误正文。
      const error = new Error(response.status === 401 ? 'API 密钥无效或已停用' : response.status === 402 ? '余额或密钥额度不足' : response.status === 429 ? '请求受到限流，请稍后查询原任务' : `生成网关返回 HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return response;
  }

  async models(credentials) {
    const results = await Promise.all(credentials.map(async credential => {
      try {
        const [data, group] = await Promise.all([
          this.api(credential.key, 'GET', '/models').then(response => response.json()),
          // 价目只用于报价；读取失败不影响生成，结果仍以控制台扣费为准。
          this.api(credential.key, 'GET', '/sub2api/model-plaza').then(response => response.json()).then(body => body?.data?.group).catch(() => undefined),
        ]);
        const models = (data.data || []).map(item => {
          const priced = group?.models?.find(model => model.name === String(item.id))?.pricing;
          const spec = modelSpec(String(item.id), this.allowVideoEdits) ?? (priced?.billing_mode === 'image' ? GENERIC_IMAGE : undefined);
          const price = spec && priceFor(group, String(item.id), spec);
          // 有分档定价时以定价档位为可选分辨率，与网页一致；避免上游不支持或未定价的档位。
          return { model: item.id, ...spec, ...(price ? { price } : {}), ...(price?.by_resolution ? { tiers: Object.keys(price.by_resolution).filter(tier => spec?.kind !== 'video' || ['480p', '720p', '1080p'].includes(tier)) } : {}) };
        }).filter(item => item.kind);
        return { credential: credential.alias, models };
      } catch (error) { return { credential: credential.alias, models: [], error: error.message }; }
    }));
    return { credentials: results, pricing: 'price 为所选密钥分组的现行单价（美元；图片按张、视频按秒，已含分组或专属倍率，不含高峰时段加价），实际扣费以控制台用量记录为准。缺少 price 时请到控制台模型广场查看。生成工具要求明确选择 model，不自动创建密钥或切换分组。' };
  }

  async frame(value, owner, downloads) {
    if (!value) return undefined;
    if (value.startsWith('upload:')) return this.uploadedImage(value, owner);
    if (downloads?.has(value)) return this.downloadImage(downloads.get(value));
    if (/^https:\/\//i.test(value)) return this.materialUrl(value);
    if (!value.startsWith('data:')) {
      if (!this.local) throw new Error('远程接入不能读取客户端附件或本机路径：ChatGPT 请直接附加图片；其他客户端请先调用 create_upload_link 上传，再传入 upload: 引用；也可提供 HTTPS 链接');
      const path = resolve(value);
      const mime = MIME[extname(path).toLowerCase()];
      if (!mime || (await stat(path)).size > 10 * MB) throw new Error('图片仅支持不超过 10 MB 的 JPEG、PNG、WebP');
      value = `data:${mime};base64,${(await readFile(path)).toString('base64')}`;
    }
    if (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(value) || Buffer.byteLength(value) > 14 * MB || Buffer.from(value.split(',')[1], 'base64').length > 10 * MB) throw new Error('图片须为不超过 10 MB 的 JPEG、PNG、WebP');
    return value;
  }

  materialUrl(value) {
    let url;
    try { url = new URL(value); } catch { throw new Error('素材须为有效的 HTTPS 链接'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('素材须为不含用户名、密码或片段的 HTTPS 链接');
    return value;
  }

  async submit(kind, credentials, input) {
    if (this.stopping) throw new Error('服务正在停止，请稍后检查原任务；本次未提交');
    const owner = ownerFor(credentials);
    // ChatGPT 附件以临时下载链接传入；幂等记录只用稳定的 file_id，重试时链接变化不算换参数。
    const downloads = new Map();
    const fileRef = file => { const ref = `openai-file:${file.file_id}`; downloads.set(ref, file.download_url); return ref; };
    const { image_file: imageFile, reference_files: referenceFiles, ...plain } = input;
    if (imageFile && plain.image) throw new Error('image 与 image_file 只能传一个');
    input = { ...plain, ...(imageFile ? { image: fileRef(imageFile) } : {}), ...(referenceFiles?.length ? { reference_images: [...(plain.reference_images || []), ...referenceFiles.map(fileRef)] } : {}) };
    const credential = input.credential ? credentials.find(item => item.alias === input.credential) : credentials.length === 1 ? credentials[0] : undefined;
    let spec = modelSpec(input.model, this.allowVideoEdits);
    if (!spec && credential && kind === 'image') spec = (await this.models([credential])).credentials[0].models.find(item => item.model === input.model && item.family === 'generic');
    if (!spec || spec.kind !== kind) throw new Error('该模型暂不在 AI 创作适配范围，请先调用 list_media_models');
    if (!credential) throw new Error('请明确选择 list_media_models 返回的 credential 别名');
    const editing = input.video !== undefined;
    const references = input.reference_images || [];
    if (!Array.isArray(references) || references.some(value => typeof value !== 'string' || !value.trim()) || (input.reference_images && !references.length)) throw new Error('reference_images 须为非空图片列表');
    if (input.image !== undefined && (typeof input.image !== 'string' || !input.image.trim())) throw new Error('image 须为有效图片');
    const imageCount = references.length + (kind === 'image' && input.image ? 1 : 0);
    if (imageCount > spec.inputs.reference_images_max) throw new Error(`该模型最多支持 ${spec.inputs.reference_images_max} 张参考图；请调用 list_media_models 查看素材能力`);
    if (kind === 'image' && input.image && references.length) throw new Error('单图使用 image，多图使用 reference_images，请勿同时传入');
    if (kind === 'video' && input.image && references.length && !spec.inputs.combine_frame_and_references) throw new Error('该模型不能同时接收首帧图和多张参考图');
    if (editing) {
      if (!spec.inputs.video_edit) throw new Error('该模型当前不支持视频素材编辑，请调用 list_media_models 查看素材能力');
      if (!spec.inputs.video_edit.enabled) throw new Error(spec.inputs.video_edit.unavailable_reason);
      if (typeof input.video !== 'string' || !input.video.trim()) throw new Error('video 须为一段不超过 8.7 秒的 HTTPS MP4 视频链接');
      this.materialUrl(input.video);
      if (input.image || references.length || ['duration', 'aspect_ratio', 'resolution'].some(field => input[field] !== undefined)) throw new Error('视频编辑不能混用图片、duration、aspect_ratio 或 resolution；输出沿用源视频规格，最高 720p');
    }
    const defaults = editing ? {} : kind === 'image'
      ? { n: spec.count || 1, resolution: spec.tiers[0], aspect_ratio: '1:1' }
      : { duration: Math.max(5, spec.duration[0]), resolution: spec.tiers.includes('720p') ? '720p' : spec.tiers[0], aspect_ratio: '16:9' };
    const args = { ...defaults, ...input };
    if (!args.prompt?.trim() || args.prompt.length > 16000) throw new Error('prompt 须为 1–16000 字符');
    if (!/^[\w.-]{1,100}$/.test(args.operation_id || '')) throw new Error('operation_id 须为 1–100 位字母、数字、点、下划线或短横线；重试同一请求须复用它');
    if (!editing && !spec.ratios.includes(args.aspect_ratio)) throw new Error('所选比例不受该模型支持，请先调用 list_media_models');
    if (kind === 'image' && (!Number.isInteger(args.n) || args.n < 1 || args.n > 4 || (spec.count && args.n !== spec.count))) throw new Error(spec.count ? '该模型每次固定返回 4 张图' : '图片张数须为 1–4');
    const maxDuration = Math.min(spec.duration?.[1] || Infinity, references.length ? spec.inputs.reference_duration_max || Infinity : Infinity);
    if (kind === 'video' && !editing && (!Number.isInteger(args.duration) || args.duration < spec.duration[0] || args.duration > maxDuration)) throw new Error(`该模型当前输入的视频时长须为 ${spec.duration[0]}–${maxDuration} 秒`);
    if (references.length && spec.inputs.reference_resolutions && !spec.inputs.reference_resolutions.includes(String(args.resolution).toLowerCase())) throw new Error(`本型号参考图视频只支持 ${spec.inputs.reference_resolutions.join('、')}`);
    if ((spec.needs_frame || spec.needs_visual_input) && !args.image && !references.length) throw new Error('该模型需要首帧图或支持的参考图，请提供 image 或 reference_images');
    const credentialId = digest(credential.key);
    const inputHash = digest(JSON.stringify({ kind, ...args, credential: credentialId }));
    const sameInput = task => task.inputHashVersion === 2 ? task.inputHash === inputHash
      : task.inputHash === digest(JSON.stringify({ kind, credential: task.credential, ...args, ...(Object.hasOwn(args, 'credential') ? { credential: task.credential } : {}) })) && (!task.credentialId || task.credentialId === credentialId);
    const existing = Object.values(this.store.data.tasks).find(task => task.owner === owner && task.operationId === args.operation_id);
    if (existing) {
      if (!sameInput(existing)) throw new Error('相同 operation_id 已用于其他参数；请续查原任务，新的创作需求须使用新 operation_id');
      return this.describe(existing);
    }
    const image = await this.frame(args.image, owner, downloads);
    const referenceImages = [];
    let materialBytes = Buffer.byteLength(image || '');
    for (const value of references) {
      const reference = await this.frame(value, owner, downloads);
      materialBytes += Buffer.byteLength(reference);
      if (materialBytes > 14 * MB) throw new Error('图片素材合计不能超过 14 MB，请减少大小或改用 HTTPS 链接');
      referenceImages.push(reference);
    }
    const available = await this.models([credential]);
    const listed = available.credentials[0].models.find(item => item.model === args.model);
    if (!listed) throw new Error('所选密钥当前没有该模型，或暂时无法读取模型；请调用 list_media_models 检查');
    if (!editing && listed.tiers.length && !listed.tiers.includes(String(args.resolution).toLowerCase())) throw new Error(`所选分辨率不受该模型支持，可选 ${listed.tiers.join('、')}；请先调用 list_media_models`);
    const estimatedCost = estimate(listed.price, args, spec);
    const capacity = await this.capacitySnapshot();
    // 模型查询和读首帧图期间另一次相同提交可能已完成预约。
    const duplicate = Object.values(this.store.data.tasks).find(task => task.owner === owner && task.operationId === args.operation_id);
    if (duplicate) {
      if (!sameInput(duplicate)) throw new Error('相同 operation_id 已用于其他参数');
      return this.describe(duplicate);
    }
    const active = Object.values(this.store.data.tasks).filter(task => ['submitting', 'pending'].includes(task.state));
    const reserved = active.filter(task => task.state === 'submitting').length;
    if (active.filter(task => task.owner === owner).length >= 2 || Math.max(reserved, this.running.size) + this.checking.size >= 2) throw new Error('创作任务已达并发上限，请先查询已有任务；本次未提交');
    const id = randomUUID();
    const task = { id, owner, credential: credential.alias, credentialId, operationId: args.operation_id, inputHash, inputHashVersion: 2, kind, model: args.model, state: 'submitting', createdAt: Date.now(), files: [], ...(estimatedCost != null ? { estimatedCost } : {}) };
    // 在写入预约前同步核对全部待完成任务，避免并发提交重复使用同一份磁盘余量。
    this.assertCapacity(capacity, task);
    await this.store.update(data => { data.tasks[id] = task; });
    this.running.add(id);
    this.perform(task, credential.key, args, spec, image, referenceImages).catch(() => {}).finally(() => this.running.delete(id));
    return this.describe(task);
  }

  async perform(task, key, args, spec, image, referenceImages) {
    try {
      if (task.kind === 'image') await this.store.update(data => { data.tasks[task.id].images = Array.from({ length: args.n }, () => ({ state: 'submitting' })); });
      if (task.kind === 'image' && spec.family === 'generic') {
        // A rejected transport does not prove that a paid request was rejected.
        const body = { model: args.model, prompt: args.prompt, n: 1, size: genericImageSize(args.resolution, args.aspect_ratio), resolution: String(args.resolution).toUpperCase(), response_format: 'b64_json' };
        const sources = image ? [image] : referenceImages;
        let payload = body;
        if (sources.length && sources.every(source => source.startsWith('data:image/'))) {
          payload = new FormData();
          for (const [name, value] of Object.entries(body)) payload.set(name, String(value));
          for (const source of sources) {
            const [header, encoded] = source.split(',');
            const type = header.slice(5, -7);
            payload.append('image[]', new Blob([Buffer.from(encoded, 'base64')], { type }), `reference.${type.split('/')[1]}`);
          }
        } else if (sources.length) body.images = sources.map(image_url => ({ image_url }));
        await Promise.all(Array.from({ length: args.n }, (_, index) => this.recordImage(task, index, async () => {
          const data = await this.readJson(await this.api(key, 'POST', sources.length ? '/images/edits' : '/images/generations', payload), 40 * MB);
          if (data.data?.length !== 1) throw new Error('图片结果不完整');
          return data.data[0];
        })));
        await this.finishImages(task);
      } else if (task.kind === 'image') {
        const body = spec.family === 'midjourney'
          ? { model: args.model, prompt: args.prompt, size: MJ_SIZES[args.aspect_ratio], response_format: 'b64_json' }
          : { model: args.model, prompt: args.prompt, n: args.n, resolution: args.resolution, aspect_ratio: args.aspect_ratio, response_format: 'b64_json' };
        const sources = image ? [image] : referenceImages;
        if (sources.length) {
          if (spec.family === 'midjourney') body.image = sources;
          else body.images = sources.map(url => ({ type: 'image_url', url }));
        }
        const response = await this.api(key, 'POST', sources.length ? '/images/edits' : '/images/generations', body);
        const data = await this.readJson(response, 80 * MB);
        if (!Array.isArray(data.data) || data.data.length > 4) throw new Error('图片结果不完整');
        const count = Math.max(args.n, data.data.length);
        await this.store.update(data => { while (data.tasks[task.id].images.length < count) data.tasks[task.id].images.push({ state: 'submitting' }); });
        for (let index = 0; index < count; index++) await this.recordImage(task, index, async () => data.data[index]);
        await this.finishImages(task);
      } else {
        const body = { model: args.model, prompt: args.prompt };
        if (args.video) body.video = { url: args.video };
        else {
          body.resolution = args.resolution;
          if (spec.family === 'grok') Object.assign(body, { duration: args.duration, aspect_ratio: args.aspect_ratio, ...(image ? { image: { url: image } } : {}), ...(referenceImages.length ? { reference_images: referenceImages.map(url => ({ url })) } : {}) });
          else {
            Object.assign(body, { seconds: String(args.duration), [spec.family === 'kling' || spec.inputs.reference_images_max ? 'aspect_ratio' : 'ratio']: args.aspect_ratio, ...(image ? { [spec.family === 'kling' ? 'input_reference' : 'first_frame_image_url']: image } : {}) });
            if (referenceImages.length && spec.family === 'kling') {
              delete body.prompt;
              delete body.input_reference;
              body.contents = [{ type: 'prompt', text: args.prompt }, ...(image ? [{ type: 'first_frame', url: image }] : []), ...referenceImages.map(url => ({ type: 'refer_image', url }))];
            } else if (referenceImages.length) Object.assign(body, { mode: 'omni_reference', reference_image_url: referenceImages });
          }
        }
        const response = await this.api(key, 'POST', args.video ? '/videos/edits' : spec.family === 'grok' ? '/videos/generations' : '/videos', body);
        const created = await this.readJson(response, MB);
        const upstreamId = created.request_id || created.id;
        if (typeof upstreamId !== 'string' || !upstreamId || upstreamId.length > 200) throw new Error('网关未返回有效任务号；请核对控制台任务，勿重复提交');
        await this.store.update(data => { Object.assign(data.tasks[task.id], { upstreamId, state: 'pending' }); });
      }
    } catch (error) {
      const definitive = error.status >= 400 && error.status < 500 && ![408, 409].includes(error.status);
      if (task.kind === 'image' && task.images) {
        await this.store.update(data => { for (const image of data.tasks[task.id].images) if (image.state === 'submitting') image.state = definitive ? 'failed' : 'uncertain'; });
        await this.finishImages(task);
      } else await this.store.update(data => { Object.assign(data.tasks[task.id], { state: definitive ? 'failed' : 'uncertain', error: error.status ? error.message : '响应中断或未能保存结果，提交可能已被接受。请核对控制台，勿重复提交；可凭 task_id 联系支持。' }); });
    }
  }

  async recordImage(task, index, request) {
    let outcome;
    try {
      const item = await request();
      if (typeof item?.b64_json !== 'string') throw new Error('图片结果不完整');
      const bytes = Buffer.from(item.b64_json, 'base64');
      const mime = imageMime(bytes);
      if (!mime || bytes.length > 15 * MB) throw new Error('图片格式或大小不受支持');
      outcome = { state: 'completed', file: await this.saveFile(bytes, mime) };
    } catch (error) {
      const definitive = error.status >= 400 && error.status < 500 && ![408, 409].includes(error.status);
      outcome = { state: definitive ? 'failed' : 'uncertain' };
    }
    await this.store.update(data => {
      const saved = data.tasks[task.id];
      saved.images[index] = outcome;
      saved.files = saved.images.flatMap(item => item.file ? [item.file] : []);
    });
  }

  async finishImages(task) {
    await this.store.update(data => {
      const saved = data.tasks[task.id];
      const completed = saved.images.filter(item => item.state === 'completed').length;
      const failed = saved.images.filter(item => item.state === 'failed').length;
      const uncertain = saved.images.filter(item => item.state === 'uncertain').length;
      saved.state = uncertain ? 'uncertain' : completed ? 'completed' : 'failed';
      if (completed < saved.images.length) saved.error = `已完成 ${completed}／${saved.images.length} 张，明确拒绝 ${failed} 张，结果未知 ${uncertain} 张。${uncertain ? '未知请求可能已扣费，请先核对使用记录，勿重新提交。' : completed ? '请先保存已完成的图片，扣费以使用记录为准。' : '请核对密钥、余额及模型设置后再试，扣费以使用记录为准。'}`;
    });
  }

  async readBytes(response, limit) {
    if (Number(response.headers.get('content-length')) > limit) { await response.body?.cancel(); throw new Error('响应过大'); }
    let size = 0;
    const chunks = [];
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > limit) throw new Error('响应过大');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  async readJson(response, limit) { return JSON.parse((await this.readBytes(response, limit)).toString()); }

  async saveFile(bytes, mime) {
    const extension = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'video/mp4': 'mp4' }[mime];
    const id = randomUUID();
    const name = `${id}.${extension}`;
    await writeFile(join(this.artifactDir, name), bytes, { mode: 0o600, flag: 'wx' });
    return { id, name, mime, bytes: bytes.length };
  }

  async get(credentials, id) {
    const task = this.store.data.tasks[id];
    if (!task || task.owner !== ownerFor(credentials)) throw new Error('任务不存在或不属于当前连接');
    if (Date.now() - task.createdAt > this.retentionMs) { await this.cleanup(); return this.describe(task); }
    if (!['pending', 'blocked'].includes(task.state) || task.kind !== 'video') return this.describe(task);
    const candidates = task.credentialId ? credentials.filter(item => digest(item.key) === task.credentialId) : credentials;
    if (!candidates.length) throw new Error('原任务的密钥不在当前连接中，请使用原密钥重新连接');
    if (!this.checking.has(id)) {
      const capacity = await this.capacitySnapshot();
      if (!['pending', 'blocked'].includes(task.state) || this.checking.has(id)) return this.describe(task);
      this.assertCapacity(capacity, task, task.id);
      if (this.running.size + this.checking.size >= 2) return { ...this.describe(task), message: '查询任务正在排队，请稍后续查' };
      const check = this.checkVideo(task, candidates);
      this.checking.set(id, check);
      check.finally(() => this.checking.delete(id)).catch(() => {});
    }
    // 查询和大文件下载在后台继续，MCP 调用立即返回，避免客户端超时重提。
    return this.describe(task);
  }

  async checkVideo(task, credentials) {
    try {
      let response, key;
      // rc.4 and earlier saved only an alias. The gateway binds a task to its API
      // key and returns 404 for other keys. Resolve legacy tasks through status
      // GETs, then retain the verified fingerprint; never submit a generation.
      for (const [index, credential] of credentials.entries()) {
        try {
          response = await this.api(credential.key, 'GET', `/videos/${encodeURIComponent(task.upstreamId)}`);
          key = credential.key;
          break;
        } catch (error) {
          if (task.credentialId || error.status !== 404 || index === credentials.length - 1) throw error;
        }
      }
      if (!task.credentialId) await this.store.update(data => { data.tasks[task.id].credentialId = digest(key); });
      const status = await this.readJson(response, MB);
      const state = String(status.status || '').toLowerCase();
      if (FAILED.has(state)) await this.store.update(data => { Object.assign(data.tasks[task.id], { state: 'failed', error: '上游任务失败，请调整需求；该任务不会自动重提' }); });
      else if (DONE.has(state)) {
        // 只从固定网关内容路由下载，忽略任意上游 URL，避免 SSRF 或带密钥跨域。
        const content = await this.api(key, 'GET', `/videos/${encodeURIComponent(task.upstreamId)}/content`);
        const bytes = await this.readBytes(content, 128 * MB);
        if (bytes.length < 12 || bytes.toString('ascii', 4, 8) !== 'ftyp') throw new Error('网关未返回 MP4');
        const file = await this.saveFile(bytes, 'video/mp4');
        await this.store.update(data => { Object.assign(data.tasks[task.id], { state: 'completed', files: [file], error: undefined }); });
      }
    } catch (error) {
      // 查询或下载失败不触发任何生成 POST；原任务号始终保留。
      await this.store.update(data => {
        data.tasks[task.id].error = error.status ? error.message : '暂时无法查询或下载，请稍后用原 task_id 续查';
        if (error.status >= 400 && error.status < 500 && ![408, 409, 429].includes(error.status)) data.tasks[task.id].state = 'blocked';
      });
    }
  }

  async downloadImage(url) {
    const bytes = await downloadAttachment(url);
    const mime = imageMime(bytes);
    if (!mime) throw new Error('附件须为不超过 10 MB 的 JPEG、PNG 或 WebP 图片');
    return `data:${mime};base64,${bytes.toString('base64')}`;
  }

  async uploadedImage(value, owner) {
    const match = /^upload:([0-9a-f-]{36}):(\d{1,2})$/.exec(value);
    const upload = match && this.store.data.uploads?.[match[1]];
    const file = upload?.owner === owner ? upload.files[Number(match[2]) - 1] : undefined;
    if (!file) throw new Error('上传的图片不存在、已过期或不属于当前连接；请用 get_upload 核对引用，或重新上传');
    return `data:${file.mime};base64,${(await readFile(join(this.artifactDir, file.name))).toString('base64')}`;
  }

  async createUpload(credentials) {
    if (!this.publicUrl) throw new Error('本地接入可直接传入图片路径，无需上传链接');
    const id = randomUUID();
    const expires = Math.floor((Date.now() + UPLOAD_TTL) / 1000);
    const owner = ownerFor(credentials);
    await this.withStorageLock(async () => {
      const uploads = Object.values(this.store.data.uploads);
      if (uploads.length >= 256 || uploads.filter(item => item.owner === owner).length >= 4) throw uploadError('当前上传链接过多，请先使用已有链接或等图片过期', 429);
      await this.store.update(data => { data.uploads[id] = { id, owner, createdAt: Date.now(), expiresAt: expires * 1000, files: [] }; });
    });
    return {
      upload_id: id, upload_url: `${this.publicUrl}/upload/${id}?expires=${expires}&signature=${this.signature(`upload:${id}`, expires)}`, expires_at: new Date(expires * 1000).toISOString(), max_files: UPLOAD_LIMIT,
      next: '请把 upload_url 发给用户，在浏览器打开并上传图片（不收费）。用户确认上传完成后调用 get_upload 取得 upload: 引用，再填入 image 或 reference_images。',
    };
  }

  getUpload(credentials, id) {
    const upload = this.store.data.uploads?.[id];
    if (!upload || upload.owner !== ownerFor(credentials)) throw new Error('上传记录不存在、已过期或不属于当前连接');
    return {
      upload_id: id, state: upload.files.length ? 'ready' : 'waiting', files: upload.files.map((file, index) => ({ ref: `upload:${id}:${index + 1}`, mime_type: file.mime, bytes: file.bytes })),
      ...(upload.files.length ? {} : { next: '用户尚未上传图片；请等用户确认后再查询，不要反复轮询' }),
    };
  }

  signedUpload(id, expires, signature) {
    const upload = this.store.data.uploads?.[id];
    const expiry = Number(expires);
    if (!upload || !Number.isInteger(expiry) || expiry * 1000 !== upload.expiresAt || upload.expiresAt <= Date.now() || typeof signature !== 'string') return undefined;
    const expected = Buffer.from(this.signature(`upload:${id}`, expires));
    const supplied = Buffer.from(signature);
    return expected.length === supplied.length && timingSafeEqual(expected, supplied) ? upload : undefined;
  }

  async addUploads(upload, blobs) {
    if (!blobs.length || blobs.some(bytes => !imageMime(bytes) || bytes.length > UPLOAD_FILE_BYTES)) throw uploadError('请上传不超过 10 MB 的 JPEG、PNG 或 WebP 图片');
    const ticket = await this.beginUpload(upload, blobs.reduce((bytes, item) => bytes + item.length, 0));
    try {
      const files = [];
      for (const bytes of blobs) {
        const file = { id: randomUUID(), bytes: bytes.length, head: bytes.subarray(0, 16) };
        file.path = join(ticket.directory, file.id);
        await writeFile(file.path, bytes, { mode: 0o600, flag: 'wx' });
        files.push(file);
      }
      return await this.commitUpload(ticket, files);
    } finally { await this.finishUpload(ticket); }
  }

  withStorageLock(action) {
    const operation = this.storageOperations.then(action);
    this.storageOperations = operation.catch(() => {});
    return operation;
  }

  async beginUpload(upload, bytes = UPLOAD_TOTAL_BYTES) {
    return this.withStorageLock(async () => {
      if (this.stopping || this.store.data.uploads[upload.id] !== upload || Date.now() >= upload.expiresAt) throw uploadError('上传链接已过期，请重新创建', 404);
      if (upload.files.length >= UPLOAD_LIMIT) throw uploadError(`每个上传链接最多 ${UPLOAD_LIMIT} 张图片`);
      if (this.uploadsInProgress.size >= 2 || [...this.uploadsInProgress.values()].some(item => item.uploadId === upload.id)) throw uploadError('正在接收图片，请等待本次上传结束', 409);
      if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > UPLOAD_TOTAL_BYTES) throw uploadError('上传内容过大', 413);
      const snapshot = await this.capacitySnapshot();
      if (snapshot) {
        const reserved = Object.values(this.store.data.tasks).filter(task => ['submitting', 'pending'].includes(task.state)).reduce((sum, task) => sum + this.reservation(task), 0)
          + [...this.uploadsInProgress.values()].reduce((sum, item) => sum + item.reservedBytes, 0);
        if (snapshot.free - reserved - bytes < this.minFreeBytes || (this.maxArtifactBytes && snapshot.used + reserved + bytes > this.maxArtifactBytes)) throw uploadError('创作服务暂时没有足够的存储容量，请稍后上传', 503);
      }
      // Recheck after the asynchronous probe; generation reservations may have arrived.
      if (upload.files.length >= UPLOAD_LIMIT) throw uploadError(`每个上传链接最多 ${UPLOAD_LIMIT} 张图片`);
      const id = randomUUID();
      const ticket = { id, uploadId: upload.id, reservedBytes: bytes, directory: join(this.uploadDirectory, id) };
      this.uploadsInProgress.set(id, ticket);
      try { await mkdir(ticket.directory, { mode: 0o700 }); }
      catch (error) { this.uploadsInProgress.delete(id); throw error; }
      return ticket;
    });
  }

  async commitUpload(ticket, files) {
    return this.withStorageLock(async () => {
      const upload = this.store.data.uploads[ticket.uploadId];
      if (!this.uploadsInProgress.has(ticket.id) || !upload || Date.now() >= upload.expiresAt) throw uploadError('上传链接已过期，请重新创建', 404);
      if (!files.length || upload.files.length + files.length > UPLOAD_LIMIT) throw uploadError(`每个上传链接最多 ${UPLOAD_LIMIT} 张图片`);
      if (files.some(file => !imageMime(file.head) || !file.bytes || file.bytes > UPLOAD_FILE_BYTES)) throw uploadError('请上传不超过 10 MB 的 JPEG、PNG 或 WebP 图片');
      if (files.reduce((bytes, file) => bytes + file.bytes, 0) > ticket.reservedBytes) throw uploadError('上传内容超过预留空间', 413);
      const moved = [];
      try {
        for (const file of files) {
          const mime = imageMime(file.head);
          const name = `${file.id}.${{ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[mime]}`;
          await rename(file.path, join(this.artifactDir, name));
          moved.push({ id: file.id, name, mime, bytes: file.bytes });
        }
        await this.store.update(data => { data.uploads[upload.id].files.push(...moved); });
        return upload.files.length;
      } catch (error) {
        upload.files = upload.files.filter(file => !moved.some(item => item.id === file.id));
        await Promise.all(moved.map(file => rm(join(this.artifactDir, file.name), { force: true })));
        throw error;
      }
    });
  }

  async finishUpload(ticket) {
    try { await rm(ticket.directory, { recursive: true, force: true }); }
    finally { this.uploadsInProgress.delete(ticket.id); }
  }

  signature(fileId, expires) { return createHmac('sha256', this.store.key).update(`${fileId}:${expires}`).digest('base64url'); }

  describe(task) {
    const files = (task.files || []).map(file => {
      const value = { mime_type: file.mime, bytes: file.bytes };
      if (this.local) value.path = join(this.artifactDir, file.name);
      if (this.publicUrl) {
        const expires = Math.floor(Math.min(Date.now() + 3600_000, task.createdAt + this.retentionMs) / 1000);
        value.url = `${this.publicUrl}/files/${file.id}?expires=${expires}&signature=${this.signature(file.id, expires)}`;
      }
      return value;
    });
    const images = task.images?.map((item, index) => ({ index: index + 1, state: item.state }));
    return { task_id: task.id, operation_id: task.operationId, kind: task.kind, model: task.model, state: task.state, ...(images ? { images } : {}), ...(task.estimatedCost != null ? { estimated_cost_usd: task.estimatedCost } : {}), ...(task.error ? { message: task.error } : {}), ...(files.length ? { files } : {}), ...(['pending', 'submitting'].includes(task.state) ? { next: '请在约 5 秒后用 get_task 查询此 task_id，不要重新调用生成工具' } : {}) };
  }

  signedFile(id, expires, signature) {
    const expiry = Number(expires);
    if (!Number.isInteger(expiry) || expiry <= Date.now() / 1000 || expiry > Date.now() / 1000 + 3605 || typeof signature !== 'string') return undefined;
    const expected = Buffer.from(this.signature(id, expires));
    const supplied = Buffer.from(signature);
    if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return undefined;
    for (const task of Object.values(this.store.data.tasks)) {
      if (Date.now() - task.createdAt > this.retentionMs) continue;
      const file = task.files?.find(item => item.id === id);
      if (file) return { path: join(this.artifactDir, file.name), mime: file.mime };
    }
  }
}
