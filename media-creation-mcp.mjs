#!/usr/bin/env node
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Store } from './lib/store.mjs';
import { MediaEngine, parseCredentials } from './lib/media.mjs';
import { createHttpApp, createServer } from './lib/server.mjs';

async function main() {
  const http = process.argv.includes('--http');
  const publicUrl = process.env.MEDIA_MCP_PUBLIC_URL?.replace(/\/$/, '');
  if (http && !publicUrl) throw new Error('远程模式须设置 MEDIA_MCP_PUBLIC_URL');
  if (http && !process.env.MEDIA_MCP_STORAGE_KEY) throw new Error('远程模式须设置 MEDIA_MCP_STORAGE_KEY；由服务环境注入，不能写入源码');
  const directory = resolve(process.env.MEDIA_MCP_DATA_DIR || join(homedir(), '.local', 'share', 'media-creation-mcp'));
  const store = await Store.open(directory, process.env.MEDIA_MCP_STORAGE_KEY);
  const minFreeBytes = Number(process.env.MEDIA_MCP_MIN_FREE_MB || 0) * 1024 * 1024;
  const maxArtifactBytes = Number(process.env.MEDIA_MCP_MAX_ARTIFACT_MB || 0) * 1024 * 1024;
  if (![minFreeBytes, maxArtifactBytes].every(value => Number.isSafeInteger(value) && value >= 0)) throw new Error('存储限制须为非负整数 MB');
  const engine = new MediaEngine({ store, baseUrl: process.env.MEDIA_API_BASE_URL, publicUrl: http ? publicUrl : undefined, local: !http, minFreeBytes, maxArtifactBytes });
  await engine.recover();
  let listener;
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    engine.stopping = true;
    listener?.close();
    const deadline = Date.now() + 190_000;
    while ((engine.running.size || engine.checking.size || engine.uploadsInProgress.size) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
    await store.close();
    process.exit(0);
  };
  process.once('SIGTERM', () => stop().catch(() => process.exit(1)));
  process.once('SIGINT', () => stop().catch(() => process.exit(1)));
  const cleanup = setInterval(() => engine.cleanup().catch(() => { process.stderr.write('清理过期作品失败，请检查存储权限与磁盘\n'); }), 3600_000);
  cleanup.unref();
  if (http) {
    const { app, provider } = createHttpApp({ engine, store, publicUrl, redirectOrigins: process.env.MEDIA_MCP_REDIRECT_ORIGINS?.split(',').map(value => value.trim()).filter(Boolean) });
    await provider.cleanup();
    setInterval(() => provider.cleanup().catch(() => { process.stderr.write('清理过期授权失败\n'); }), 3600_000).unref();
    const port = Number(process.env.PORT || 18780);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT 无效');
    listener = app.listen(port, '127.0.0.1', () => process.stderr.write(`Media Creation MCP 在 127.0.0.1:${port} 启动\n`));
    listener.on('error', () => { process.stderr.write('无法监听 MCP 端口\n'); process.exitCode = 1; });
  } else {
    const credentials = parseCredentials(process.env.MEDIA_API_KEYS ? JSON.parse(process.env.MEDIA_API_KEYS) : process.env.MEDIA_API_KEY);
    await createServer(engine, credentials).connect(new StdioServerTransport());
  }
}

main().catch(() => { process.stderr.write('Media Creation MCP 启动失败，请核对环境变量、Node.js 版本及存储目录权限；未发起生成请求\n'); process.exitCode = 1; });
