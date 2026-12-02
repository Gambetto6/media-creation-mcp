import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import lockfile from 'proper-lockfile';

export const digest = value => createHash('sha256').update(value).digest('hex');
export const secret = () => randomBytes(32).toString('base64url');

// 凭据、授权与幂等记录一起加密、原子替换；生成前必须先持久化占位记录。
export class Store {
  static async open(directory, storageKey) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
    const keyPath = join(directory, 'storage.key');
    let key;
    if (storageKey) {
      key = Buffer.from(storageKey, 'base64');
      if (key.length !== 32) throw new Error('MEDIA_MCP_STORAGE_KEY 必须是 32 字节的 base64');
    } else {
      try { await writeFile(keyPath, randomBytes(32), { flag: 'wx', mode: 0o600 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      key = await readFile(keyPath);
      if (key.length !== 32) throw new Error('本地存储密钥长度错误');
    }
    const store = new Store(directory, key);
    // stdio 客户端各用独立目录；远程服务单实例，防止跨进程覆盖凭据与幂等记录。
    store.release = await lockfile.lock(store.file, { realpath: false, stale: 10000, update: 5000 });
    try {
      const value = JSON.parse(await readFile(store.file, 'utf8'));
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(value.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(value.tag, 'base64'));
      store.data = JSON.parse(Buffer.concat([decipher.update(Buffer.from(value.data, 'base64')), decipher.final()]).toString());
      if (store.data.version !== 1) throw new Error('不支持的存储版本');
    } catch (error) {
      if (error.code !== 'ENOENT') {
        await store.close();
        throw new Error('无法读取加密存储，请核对目录与存储密钥；不会覆盖原文件');
      }
    }
    return store;
  }

  constructor(directory, key) {
    this.directory = directory;
    this.file = join(directory, 'vault.json.enc');
    this.key = key;
    this.writes = Promise.resolve();
    this.data = { version: 1, clients: {}, pending: {}, codes: {}, grants: {}, tokens: {}, refresh: {}, tasks: {} };
  }

  async update(change) {
    const result = change(this.data);
    const snapshot = JSON.stringify(this.data);
    this.writes = this.writes.then(async () => {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', this.key, iv);
      const encrypted = Buffer.concat([cipher.update(snapshot), cipher.final()]);
      const temp = `${this.file}.${secret()}.tmp`;
      await writeFile(temp, JSON.stringify({ iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: encrypted.toString('base64') }), { mode: 0o600, flag: 'wx' });
      await rename(temp, this.file);
    });
    await this.writes;
    return result;
  }

  async close() {
    await this.writes;
    if (this.release) { const release = this.release; this.release = undefined; await release(); }
  }
}
