import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';

export function publicAddress(address) {
  try { return ipaddr.process(address).range() === 'unicast'; } catch { return false; }
}

// Resolve once, validate every answer, and pin the connection to that answer.
// A second DNS lookup or an implicit redirect would reopen the SSRF boundary.
export async function publicTarget(value, resolve = lookup) {
  let url;
  try { url = new URL(value); } catch { throw new Error('附件下载地址无效，请重新附加图片'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || (url.port && url.port !== '443')) throw new Error('附件须使用不含凭据的标准 HTTPS 下载地址');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const records = isIP(host) ? [{ address: host, family: isIP(host) }] : await resolve(host, { all: true, verbatim: true });
  if (!records.length || records.some(item => !publicAddress(item.address))) throw new Error('附件下载地址必须指向公网，不能访问本机或内网');
  return { url, address: records[0].address, family: records[0].family };
}

function open(target, signal) {
  return new Promise((resolve, reject) => {
    const req = request(target.url, {
      agent: false, signal,
      lookup: (_hostname, options, callback) => options.all
        ? callback(null, [{ address: target.address, family: target.family }])
        : callback(null, target.address, target.family),
    }, resolve);
    req.on('error', reject);
    req.end();
  });
}

export async function downloadAttachment(value, { resolve = lookup, connect = open, maxBytes = 10 * 1024 * 1024, timeout = 60_000 } = {}) {
  const signal = AbortSignal.timeout(timeout);
  let next = value;
  for (let redirects = 0; redirects <= 3; redirects++) {
    // DNS must share the download deadline as well as the socket and body.
    let aborted;
    const stop = new Promise((_, reject) => {
      aborted = () => reject(signal.reason);
      signal.addEventListener('abort', aborted, { once: true });
    });
    let target;
    try { signal.throwIfAborted(); target = await Promise.race([publicTarget(next, resolve), stop]); }
    finally { signal.removeEventListener('abort', aborted); }
    signal.throwIfAborted();
    const response = await connect(target, signal);
    if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
      response.destroy();
      if (!response.headers.location || redirects === 3) throw new Error('附件下载跳转过多，请重新附加图片');
      next = new URL(response.headers.location, target.url).href;
      continue;
    }
    if (response.statusCode !== 200) { response.destroy(); throw new Error('聊天附件已过期或无法下载，请重新附加图片'); }
    const chunks = [];
    let bytes = 0;
    try {
      if (Number(response.headers['content-length']) > maxBytes) throw new Error('附件图片不能超过 10 MB');
      for await (const chunk of response) {
        bytes += chunk.length;
        if (bytes > maxBytes) throw new Error('附件图片不能超过 10 MB');
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    } finally { response.destroy(); }
  }
}
