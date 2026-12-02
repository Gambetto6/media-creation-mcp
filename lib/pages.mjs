// 授权页、上传页与错误页的共用外壳。样式由 /assets 同源提供（CSP 不允许内联样式），不加载脚本或外部资源。
export const STYLESHEET = '/assets/mcp-ui-20261116.css';

export const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

const LOGO = '<svg class="logo" aria-hidden="true" viewBox="0 0 40 40" fill="none" xmlns="http://www.w3.org/2000/svg"><rect x="1" y="1" width="38" height="38" rx="9.5" fill="#161616"/><path d="M9.2 10.1 31.6 8.3l-3.1 7.1-6.5.6-4.8 16.6-7.4.6 4.8-16.5-8.5.7 3.1-7.3Z" fill="#2457FF"/><path d="m22 16-4.8 16.6-3.1-3.7 4-12.6 3.9-.3Z" fill="#183FC5" opacity=".72"/><circle cx="30.8" cy="30.7" r="3.8" fill="#D8FF59"/><circle cx="30.8" cy="30.7" r="1.7" fill="#161616"/></svg>';

const HELP = 'https://example.com/docs/mcp';

/** tone: 'default' | 'success' | 'error'；body 为已转义的 HTML。 */
export function page({ title, eyebrow, heading = escapeHtml(title), lead = '', body = '', tone = 'default' }) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>${escapeHtml(title)} · Media Creation</title><link rel="stylesheet" href="${STYLESHEET}"></head>`
    + `<body><header class="top"><a class="brand" href="https://example.com/">${LOGO}<span>MediaMCP</span><small>AI 创作</small></a><a class="top-link" href="${HELP}" target="_blank" rel="noopener noreferrer">连接教程 ↗</a></header>`
    + `<main class="shell"><section class="card tone-${tone}">${eyebrow ? `<p class="eyebrow">${escapeHtml(eyebrow)}</p>` : ''}<h1>${heading}</h1>${lead ? `<p class="lead">${lead}</p>` : ''}${body}</section>`
    + `<footer class="foot"><nav><a href="${HELP}" target="_blank" rel="noopener noreferrer">MCP 连接教程</a><a href="https://example.com/docs/create" target="_blank" rel="noopener noreferrer">AI 创作教程</a><a href="https://example.com/keys" target="_blank" rel="noopener noreferrer">管理密钥</a></nav><span class="mono">mcp.example.com</span></footer></main></body></html>`;
}

export const actionLink = (href, label, kind = 'ghost') => `<div class="actions"><a class="button ${kind}" href="${escapeHtml(href)}">${escapeHtml(label)}</a></div>`;

export const CSS = `
:root{color-scheme:light;--bg:#f3f5fa;--paper:#fff;--ink:#202b40;--muted:#596981;--faint:#8593a8;--line:#d7dfec;--soft:#f0f3f9;--accent:#365aca;--accent-ink:#fff;--focus:rgb(54 90 202 / 28%);--ok:#087653;--ok-bg:#edf8f2;--bad:#b12c3f;--bad-bg:#fdf0f2;--shadow:0 1px 2px rgb(32 43 64 / 4%),0 12px 32px -18px rgb(32 43 64 / 22%)}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;--bg:#05070b;--paper:#0f1218;--ink:#eaf1fc;--muted:#9aaac1;--faint:#6f7d92;--line:rgb(154 170 193 / 22%);--soft:rgb(154 170 193 / 8%);--accent:#eaf1fc;--accent-ink:#05070b;--focus:rgb(234 241 252 / 22%);--ok:#d8ff59;--ok-bg:rgb(216 255 89 / 6%);--bad:#ff9aa8;--bad-bg:rgb(255 154 168 / 7%);--shadow:none}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;min-height:100vh;background:var(--bg);color:var(--ink);font:15px/1.65 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;display:flex;flex-direction:column}
a{color:inherit}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;font-size:.86em}
.top{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:18px clamp(16px,4vw,40px)}
.brand{display:inline-flex;align-items:center;gap:10px;text-decoration:none;font-weight:600;font-size:17px;letter-spacing:-.01em}
.brand .logo{width:28px;height:28px;flex:none}
.brand small{font-weight:400;font-size:13px;color:var(--muted);padding-left:10px;border-left:1px solid var(--line)}
.top-link{font-size:13px;color:var(--muted);text-decoration:none;border:1px solid var(--line);border-radius:999px;padding:6px 14px;transition:border-color .2s,color .2s}
.top-link:hover{color:var(--ink);border-color:var(--muted)}
.shell{flex:1;width:100%;max-width:560px;margin:0 auto;padding:clamp(12px,5vh,56px) 16px 32px;display:flex;flex-direction:column}
.card{background:var(--paper);border:1px solid var(--line);border-radius:16px;box-shadow:var(--shadow);padding:clamp(22px,5vw,36px)}
.eyebrow{margin:0 0 10px;font-size:12px;letter-spacing:.08em;color:var(--muted);display:flex;align-items:center;gap:8px}
.eyebrow::before{content:"";width:6px;height:6px;border-radius:50%;background:var(--accent)}
.tone-success .eyebrow::before{background:var(--ok)}
.tone-error .eyebrow::before{background:var(--bad)}
h1{margin:0;font-size:clamp(22px,4.6vw,26px);line-height:1.3;font-weight:500;letter-spacing:-.01em;text-wrap:balance}
h1 strong{font-weight:500;color:var(--accent)}
.lead{margin:10px 0 0;color:var(--muted)}
.facts{margin:24px 0 0;padding:0;border-top:1px solid var(--line)}
.facts div{display:flex;justify-content:space-between;gap:16px;padding:11px 0;border-bottom:1px solid var(--line);font-size:14px}
.facts dt{color:var(--muted);flex:none}
.facts dd{margin:0;text-align:right;overflow-wrap:anywhere}
form{margin:24px 0 0}
.field-head{display:flex;justify-content:space-between;align-items:baseline;gap:12px;margin-bottom:8px}
label{font-weight:600;font-size:14px}
.field-head a{font-size:13px;color:var(--muted);text-decoration:none}
.field-head a:hover{color:var(--ink);text-decoration:underline}
textarea{display:block;width:100%;min-height:104px;resize:vertical;padding:12px 14px;border:1px solid var(--line);border-radius:10px;background:var(--soft);color:var(--ink);font:14px/1.6 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;transition:border-color .2s,box-shadow .2s}
textarea::placeholder{color:var(--faint)}
textarea:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px var(--focus)}
.hint{margin:8px 0 0;font-size:13px;color:var(--muted)}
.hint code{white-space:nowrap;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;padding:1px 6px;border-radius:6px;background:var(--soft);border:1px solid var(--line)}
.actions{display:flex;gap:10px;margin-top:24px;flex-wrap:wrap}
.button,button{appearance:none;display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:0 22px;border-radius:999px;font:inherit;font-size:15px;font-weight:500;text-decoration:none;cursor:pointer;transition:background .2s,border-color .2s,color .2s,opacity .2s}
.primary{background:var(--accent);color:var(--accent-ink);border:1px solid var(--accent);flex:1}
.primary:hover{opacity:.9}
.ghost{background:transparent;color:var(--ink);border:1px solid var(--line)}
.ghost:hover{border-color:var(--muted)}
.button:focus-visible,button:focus-visible,a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.note{margin:20px 0 0;padding-top:16px;border-top:1px solid var(--line);font-size:13px;color:var(--muted)}
.message{margin:18px 0 0;padding:12px 14px;border-radius:10px;font-size:14px;background:var(--soft);border:1px solid var(--line);overflow-wrap:anywhere}
.tone-error .message{background:var(--bad-bg);border-color:transparent;color:var(--bad)}
.tone-success .message{background:var(--ok-bg);border-color:transparent;color:var(--ok)}
.progress{margin:22px 0 0}
.progress-head{display:flex;justify-content:space-between;font-size:13px;color:var(--muted);margin-bottom:8px}
progress{display:block;width:100%;height:6px;appearance:none;border:0;border-radius:999px;background:var(--soft);overflow:hidden}
progress::-webkit-progress-bar{background:var(--soft);border-radius:999px}
progress::-webkit-progress-value{background:var(--accent);border-radius:999px}
progress::-moz-progress-bar{background:var(--accent);border-radius:999px}
.drop{display:block;font-weight:400;padding:22px 18px;border:1px dashed var(--line);border-radius:12px;background:var(--soft);text-align:center;cursor:pointer;transition:border-color .2s}
.drop:hover,.drop:focus-within{border-color:var(--accent)}
.drop strong{display:block;font-weight:500;font-size:15px}
.drop span{display:block;margin-top:4px;font-size:13px;color:var(--muted)}
.drop input{display:block;width:100%;margin-top:14px;font:inherit;font-size:13px;color:var(--muted)}
.drop input::file-selector-button{font:inherit;font-size:13px;margin-right:12px;padding:7px 14px;border-radius:999px;border:1px solid var(--line);background:var(--paper);color:var(--ink);cursor:pointer}
.foot{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-top:20px;font-size:13px;color:var(--faint)}
.foot nav{display:flex;gap:16px;flex-wrap:wrap}
.foot a{color:var(--muted);text-decoration:none}
.foot a:hover{color:var(--ink);text-decoration:underline}
@media (max-width:480px){.brand small{display:none}.actions{flex-direction:column}.actions>*{width:100%}.facts div{flex-direction:column;gap:2px}.facts dd{text-align:left}}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}
`;
