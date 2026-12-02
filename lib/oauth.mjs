import { randomUUID, timingSafeEqual } from 'node:crypto';
import { InvalidClientMetadataError, InvalidGrantError, InvalidRequestError, InvalidScopeError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { digest, secret } from './store.mjs';
import { parseCredentials } from './media.mjs';
import { actionLink, escapeHtml, page } from './pages.mjs';

const now = () => Math.floor(Date.now() / 1000);
const SCOPE = 'media:create';
const failure = (res, status, title, message, action = '') => res.status(status).type('html').send(page({ title, eyebrow: '无法继续', tone: 'error', body: `<p class="message">${escapeHtml(message)}</p>${action}` }));
const equal = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export class MediaOAuthProvider {
  constructor({ store, engine, issuer, redirectOrigins = ['https://chatgpt.com', 'https://claude.ai', 'https://claude.com'] }) {
    this.store = store;
    this.engine = engine;
    this.issuer = issuer.replace(/\/$/, '');
    this.resource = `${this.issuer}/mcp`;
    this.redirectOrigins = new Set(redirectOrigins);
    this.clientsStore = {
      getClient: async id => Object.hasOwn(store.data.clients, id) ? store.data.clients[id] : undefined,
      registerClient: async metadata => {
        if (!metadata.redirect_uris?.length || metadata.redirect_uris.length > 8) throw new InvalidClientMetadataError('须提供 1–8 个回调地址');
        for (const uri of metadata.redirect_uris) {
          const url = new URL(uri);
          const loopback = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
          if (url.username || url.password || url.hash || (!loopback && (url.protocol !== 'https:' || !this.redirectOrigins.has(url.origin)))) throw new InvalidClientMetadataError('回调地址不在允许范围');
        }
        const client = { ...metadata, client_id: metadata.client_id || randomUUID(), client_id_issued_at: now() };
        await store.update(data => { data.clients[client.client_id] = client; });
        return client;
      },
    };
  }

  checkResource(resource) {
    // 兼容不发 resource 的既有 MCP 客户端；签发时始终绑定唯一资源。
    if (resource && resource.href !== this.resource) throw new InvalidRequestError('resource 与当前 MCP 不匹配');
  }

  checkScopes(scopes) {
    if (scopes?.some(scope => scope !== SCOPE)) throw new InvalidScopeError('不支持的授权范围');
  }

  async cleanup() {
    await this.store.update(data => {
      for (const collection of [data.pending, data.codes, data.tokens, data.refresh, data.grants]) {
        for (const [id, item] of Object.entries(collection)) if (item.expires <= now()) delete collection[id];
      }
    });
  }

  async authorize(client, params, res) {
    this.checkResource(params.resource);
    this.checkScopes(params.scopes);
    if (!params.codeChallenge) throw new InvalidRequestError('必须使用 S256 PKCE');
    const id = secret();
    const csrf = secret();
    await this.store.update(data => {
      for (const [key, value] of Object.entries(data.pending)) if (value.expires < now()) delete data.pending[key];
      data.pending[id] = { clientId: client.client_id, redirectUri: params.redirectUri, state: params.state, challenge: params.codeChallenge, csrf: digest(csrf), expires: now() + 600 };
    });
    res.cookie(`media_mcp_consent_${id}`, csrf, { httpOnly: true, secure: this.issuer.startsWith('https:'), sameSite: 'lax', maxAge: 600_000, path: '/consent' });
    res.redirect(`/consent?id=${encodeURIComponent(id)}`);
  }

  consentPage(req, res) {
    const pending = typeof req.query.id === 'string' && /^[\w-]{43}$/.test(req.query.id) ? this.store.data.pending[req.query.id] : undefined;
    if (!pending || pending.expires < now()) return failure(res, 400, '授权请求已过期', '授权页有效期为 10 分钟。请回到客户端重新发起连接。');
    const client = this.store.data.clients[pending.clientId];
    // 浏览器对表单提交后的重定向也执行 form-action；只放行本次登记的回调来源，否则同意／取消后无法回到客户端。
    res.set('Content-Security-Policy', `default-src 'none'; style-src 'self'; form-action 'self' ${new URL(pending.redirectUri).origin}; frame-ancestors 'none'; base-uri 'none'`);
    const name = escapeHtml(client.client_name || 'MCP 客户端');
    res.type('html').send(page({
      title: '连接授权',
      eyebrow: '连接请求',
      heading: `允许 <strong>${name}</strong> 使用 Media Creation`,
      lead: '授权后，该客户端可以用你提供的密钥生成图片和视频。',
      body: `<dl class="facts"><div><dt>授权后返回</dt><dd class="mono">${escapeHtml(new URL(pending.redirectUri).origin)}</dd></div><div><dt>费用</dt><dd>按 网关控制台现行价格从余额扣除</dd></div><div><dt>有效期</dt><dd>30 天，可随时撤销</dd></div></dl>`
        + `<form method="post" action="/consent"><input type="hidden" name="id" value="${escapeHtml(req.query.id)}"><div class="field-head"><label for="keys">网关 API 密钥</label><a href="https://example.com/keys" target="_blank" rel="noopener noreferrer">管理密钥 ↗</a></div>`
        + `<textarea id="keys" name="keys" rows="4" required autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="sk-…" aria-describedby="keys-hint privacy"></textarea>`
        + `<p class="hint" id="keys-hint">一行一把。多把时写别名，例如 <code>图片=sk-…</code>、<code>视频=sk-…</code>。请勿填写本站登录密码。</p>`
        + `<div class="actions"><button class="primary" type="submit" name="decision" value="allow">同意连接</button><button class="ghost" type="submit" name="decision" value="deny" formnovalidate>取消</button></div></form>`
        + `<p class="note" id="privacy">密钥加密保存在本服务，只用于请求 上游网关，不会交给聊天模型。可在 网关控制台停用密钥，或在客户端断开连接。</p>`,
    }));
  }

  async consent(req, res) {
    const id = req.body.id;
    const pending = typeof id === 'string' && /^[\w-]{43}$/.test(id) ? this.store.data.pending[id] : undefined;
    const cookie = req.headers.cookie?.split(';').map(item => item.trim()).find(item => item.startsWith(`media_mcp_consent_${id}=`))?.split('=')[1];
    if (!pending || pending.expires < now() || !equal(pending.csrf, digest(cookie || '')) || (req.headers.origin && req.headers.origin !== this.issuer)) return failure(res, 400, '授权请求无效或已过期', '可能已超过 10 分钟，或授权页不是在本浏览器中打开的。请回到客户端重新发起连接。');
    const redirect = new URL(pending.redirectUri);
    if (pending.state !== undefined) redirect.searchParams.set('state', pending.state);
    redirect.searchParams.set('iss', this.issuer);
    if (req.body.decision === 'deny') {
      await this.store.update(data => { delete data.pending[id]; });
      redirect.searchParams.set('error', 'access_denied');
      return res.redirect(redirect.href);
    }
    if (req.body.decision !== 'allow') return failure(res, 400, '请选择是否授权', '请选择“同意连接”或“取消”。', actionLink(`/consent?id=${encodeURIComponent(id)}`, '返回授权页'));
    let credentials;
    try {
      const lines = String(req.body.keys || '').split(/\r?\n/).map(item => item.trim()).filter(Boolean);
      credentials = parseCredentials(lines.map((line, index) => {
        const split = line.indexOf('=');
        return split < 0 ? { alias: lines.length === 1 ? 'default' : `key${index + 1}`, key: line } : { alias: line.slice(0, split), key: line.slice(split + 1) };
      }));
      const available = await this.engine.models(credentials);
      if (available.credentials.some(item => item.error || !item.models.length)) throw new Error('至少一把密钥无法读取图片或视频模型，请检查分组、密钥及网络后返回重试');
    } catch (error) { return failure(res, 400, '密钥未通过检查', error.message, actionLink(`/consent?id=${encodeURIComponent(id)}`, '返回修改')); }
    // 外部模型查询期间浏览器可能重复提交；消费授权请求前再核对一次。
    if (!this.store.data.pending[id]) return failure(res, 400, '授权请求已使用', '该授权请求已被使用，请回到客户端查看连接状态。');
    const code = secret();
    const grantId = randomUUID();
    await this.store.update(data => {
      delete data.pending[id];
      data.grants[grantId] = { clientId: pending.clientId, credentials, expires: now() + 30 * 86400 };
      data.codes[digest(code)] = { ...pending, grantId, expires: now() + 120 };
    });
    res.clearCookie(`media_mcp_consent_${id}`, { path: '/consent' });
    redirect.searchParams.set('code', code);
    return res.redirect(redirect.href);
  }

  code(client, code) {
    const record = this.store.data.codes[digest(code)];
    if (!record || record.expires < now() || record.clientId !== client.client_id) throw new InvalidGrantError('授权码无效、过期或已使用');
    return record;
  }

  async challengeForAuthorizationCode(client, code) { return this.code(client, code).challenge; }

  async issue(client, grantId, remove) {
    const grant = this.store.data.grants[grantId];
    if (!grant || grant.expires < now() || grant.clientId !== client.client_id) throw new InvalidGrantError('授权已过期或撤销');
    const access = secret();
    const refresh = secret();
    await this.store.update(data => {
      remove?.(data);
      data.tokens[digest(access)] = { grantId, clientId: client.client_id, expires: now() + 3600 };
      data.refresh[digest(refresh)] = { grantId, clientId: client.client_id, expires: grant.expires };
      for (const collection of [data.codes, data.tokens, data.refresh]) for (const [key, value] of Object.entries(collection)) if (value.expires < now()) delete collection[key];
    });
    return { access_token: access, token_type: 'Bearer', expires_in: 3600, refresh_token: refresh, scope: SCOPE };
  }

  async exchangeAuthorizationCode(client, code, _verifier, redirectUri, resource) {
    this.checkResource(resource);
    const record = this.code(client, code);
    if (redirectUri !== record.redirectUri) throw new InvalidGrantError('redirect_uri 不匹配');
    return this.issue(client, record.grantId, data => {
      if (!data.codes[digest(code)]) throw new InvalidGrantError('授权码已使用');
      delete data.codes[digest(code)];
    });
  }

  async exchangeRefreshToken(client, token, scopes, resource) {
    this.checkResource(resource);
    this.checkScopes(scopes);
    const record = this.store.data.refresh[digest(token)];
    if (!record || record.clientId !== client.client_id || record.expires < now()) throw new InvalidGrantError('刷新令牌已失效');
    return this.issue(client, record.grantId, data => {
      if (!data.refresh[digest(token)]) throw new InvalidGrantError('刷新令牌已使用');
      delete data.refresh[digest(token)];
    });
  }

  async verifyAccessToken(token) {
    const record = this.store.data.tokens[digest(token)];
    const grant = record && this.store.data.grants[record.grantId];
    // SDK 会把错误说明放进 WWW-Authenticate；HTTP 头仅使用 ASCII。
    if (!record || record.expires <= now() || !grant || grant.expires <= now()) throw new InvalidTokenError('Connection expired or revoked; reconnect to Media Gateway');
    return { token, clientId: record.clientId, scopes: [SCOPE], expiresAt: record.expires, resource: new URL(this.resource), extra: { credentials: grant.credentials } };
  }

  async revokeToken(client, request) {
    const record = this.store.data.tokens[digest(request.token)] || this.store.data.refresh[digest(request.token)];
    if (!record || record.clientId !== client.client_id) return;
    await this.store.update(data => {
      delete data.grants[record.grantId];
      for (const collection of [data.tokens, data.refresh]) for (const [id, item] of Object.entries(collection)) if (item.grantId === record.grantId) delete collection[id];
    });
  }
}
