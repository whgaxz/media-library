'use strict';
/**
 * 流式上传（raw PUT）：请求体即文件内容，直接落盘，边写边算 sha256。
 * 不把整个文件读进内存；中途断开或超限时清理临时文件，不留半截记录。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream');
const store = require('./store');

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/** 生成安全的文件名：保留中文与扩展名，去掉路径与特殊字符 */
function sanitizeName(name) {
  const base = path.basename(String(name || 'file'));
  const ext = path.extname(base).toLowerCase();
  const rawStem = base.slice(0, base.length - ext.length);
  let stem = rawStem
    .replace(/[^\w\u4e00-\u9fa5.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 60);
  if (!stem) stem = 'file';
  return stem + ext;
}

/**
 * 接收上传流。
 * @returns {Promise<{file:string,size:number,hash:string,ext:string,mediaType:string}>}
 */
function receive(req, opts) {
  opts = opts || {};
  const dir = opts.dir;
  const maxBytes = opts.maxBytes || 500 * 1024 * 1024;
  const original = opts.filename || 'file';

  const safe = sanitizeName(original);
  const ext = path.extname(safe).toLowerCase();
  if (!store.allowedExt(safe)) {
    return Promise.reject(httpError(415, '不支持的文件类型：' + (ext || '无扩展名')));
  }

  const tmp = path.join(dir, '.upload-' + crypto.randomBytes(8).toString('hex') + '.part');
  const hash = crypto.createHash('sha256');
  let size = 0;
  let settled = false;
  let tooBig = false;

  return new Promise(function (resolve, reject) {
    const ws = fs.createWriteStream(tmp);

    const cleanup = function () {
      try { fs.unlinkSync(tmp); } catch (e) { /* 已不存在 */ }
    };

    const fail = function (err) {
      if (settled) return;
      settled = true;
      ws.destroy();
      cleanup();
      reject(err);
    };

    req.on('data', function (chunk) {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        tooBig = true;
        req.unpipe(ws);
        req.destroy();
        return fail(httpError(413, '文件超过上限（' + Math.round(maxBytes / 1048576) + 'MB）'));
      }
      hash.update(chunk);
    });

    req.on('aborted', function () {
      if (!settled) fail(httpError(499, '上传被中断'));
    });

    req.on('error', function (err) {
      if (!settled) fail(err);
    });

    ws.on('error', function (err) {
      if (!settled) fail(err);
    });

    pipeline(req, ws, function (err) {
      if (settled) return;
      if (tooBig) return fail(httpError(413, '文件超过上限'));
      if (err) return fail(httpError(400, '写入失败：' + err.message));
      if (!size) return fail(httpError(400, '文件内容为空'));

      const name = path.basename(safe, ext) + '-' + crypto.randomBytes(4).toString('hex') + ext;
      const finalPath = path.join(dir, name);
      try {
        fs.renameSync(tmp, finalPath);
      } catch (e) {
        return fail(httpError(500, '落盘失败：' + e.message));
      }
      settled = true;
      resolve({
        file: '/media/' + name,
        size: size,
        hash: hash.digest('hex'),
        ext: ext,
        mediaType: store.mediaTypeOf(name)
      });
    });
  });
}

module.exports = { receive: receive, sanitizeName: sanitizeName, httpError: httpError };