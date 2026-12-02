import Busboy from 'busboy';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

export const UPLOAD_LIMIT = 14;
export const UPLOAD_FILE_BYTES = 10 * 1024 * 1024;
export const UPLOAD_TOTAL_BYTES = UPLOAD_LIMIT * UPLOAD_FILE_BYTES;
export const UPLOAD_BODY_BYTES = UPLOAD_TOTAL_BYTES + 1024 * 1024;
export const uploadError = (message, status = 400) => Object.assign(new Error(message), { status, uploadError: true });

// Multipart data stays on disk with bounded buffers. File limits also apply to
// chunked requests, so the Content-Length header is never the enforcement gate.
export async function receiveUploads(req, engine, upload) {
  if (Number(req.headers['content-length']) > UPLOAD_BODY_BYTES) throw uploadError('每次最多上传 14 张图片，每张不超过 10 MB', 413);
  const reserve = Math.min(Number(req.headers['content-length']) || UPLOAD_TOTAL_BYTES, UPLOAD_TOTAL_BYTES);
  const ticket = await engine.beginUpload(upload, reserve);
  let parser;
  const writes = [];
  const files = [];
  let failure;
  try {
    try {
      // Busboy emits these limits at equality; allow the complete advertised
      // boundary and reject only the next byte/part.
      parser = Busboy({ headers: req.headers, limits: { files: UPLOAD_LIMIT, fileSize: UPLOAD_FILE_BYTES + 1, fields: 0, parts: UPLOAD_LIMIT + 1, headerPairs: 64 } });
    } catch { throw uploadError('无法读取上传内容，请重新选择图片'); }
    const fail = error => { failure ??= error; };
    parser.on('filesLimit', () => fail(uploadError('每个上传链接最多 14 张图片')));
    parser.on('fieldsLimit', () => fail(uploadError('请只上传图片文件')));
    parser.on('partsLimit', () => fail(uploadError('每个上传链接最多 14 张图片')));
    parser.on('file', (name, stream) => {
      const file = { id: randomUUID(), bytes: 0, head: Buffer.alloc(0) };
      file.path = join(ticket.directory, file.id);
      files.push(file);
      if (name !== 'images') fail(uploadError('请使用图片上传控件'));
      stream.on('limit', () => fail(uploadError('每张图片不超过 10 MB', 413)));
      const count = new Transform({ transform(chunk, _encoding, done) {
        file.bytes += chunk.length;
        if (file.head.length < 16) file.head = Buffer.concat([file.head, chunk.subarray(0, 16 - file.head.length)]);
        done(null, chunk);
      } });
      const writing = pipeline(stream, count, createWriteStream(file.path, { flags: 'wx', mode: 0o600 })).catch(error => { fail(error); parser.destroy(error); });
      writes.push(writing);
    });
    let bodyBytes = 0;
    const bound = new Transform({ transform(chunk, _encoding, done) {
      bodyBytes += chunk.length;
      done(bodyBytes > UPLOAD_BODY_BYTES ? uploadError('上传内容过大，请分批上传', 413) : null, chunk);
    } });
    const timeout = setTimeout(() => parser.destroy(uploadError('上传超时，请重新选择图片', 408)), 120_000);
    timeout.unref();
    try { await pipeline(req, bound, parser); }
    catch (error) { throw error.uploadError ? error : uploadError('上传中断或内容不完整，请重新选择图片'); }
    finally { clearTimeout(timeout); }
    await Promise.all(writes);
    if (failure) throw failure;
    return await engine.commitUpload(ticket, files);
  } finally {
    if (parser && !parser.destroyed) parser.destroy();
    await Promise.allSettled(writes);
    await engine.finishUpload(ticket);
  }
}
