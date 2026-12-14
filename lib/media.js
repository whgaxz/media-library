'use strict';
/**
 * 媒体静态服务：支持 HTTP Range（视频拖动进度必需）。
 * 三种形态：bytes=start-end / bytes=start- / bytes=-suffix；越界返回 416。
 */

const fs = require('fs');
const path = require('path');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg; codecs=opus',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.markdown': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.log': 'text/plain; charset=utf-8'
};

function mimeOf(filePath) {
  return MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

function sendPlain(res, code, text) {
  res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

/** 解析 Range 头；不支持多段（返回 null 视为整文件） */
function parseRange(header, size) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m) return null;
  const hasStart = m[1] !== '';
  const hasEnd = m[2] !== '';
  if (!hasStart && !hasEnd) return null;

  if (!hasStart) {
    // bytes=-N 取末尾 N 字节
    const suffix = parseInt(m[2], 10);
    if (!isFinite(suffix) || suffix <= 0) return { invalid: true };
    const start = Math.max(0, size - suffix);
    return { start: start, end: size - 1 };
  }

  const start = parseInt(m[1], 10);
  if (!isFinite(start) || start < 0) return { invalid: true };
  let end = hasEnd ? parseInt(m[2], 10) : size - 1;
  if (!isFinite(end)) end = size - 1;
  if (end >= size) end = size - 1;
  if (start >= size || start > end) return { invalid: true };
  return { start: start, end: end };
}

/**
 * 发送媒体文件（带 Range 支持）。
 * opts.cache: 是否允许浏览器缓存
 */
function sendMedia(req, res, filePath, opts) {
  opts = opts || {};
  fs.stat(filePath, function (err, st) {
    if (err || !st.isFile()) return sendPlain(res, 404, 'Not Found');

    const type = mimeOf(filePath);
    const size = st.size;
    const rangeHeader = req.headers.range;

    if (rangeHeader) {
      const r = parseRange(rangeHeader, size);
      if (r && r.invalid) {
        res.writeHead(416, {
          'Content-Type': type,
          'Content-Range': 'bytes */' + size,
          'Accept-Ranges': 'bytes'
        });
        return res.end();
      }
      if (r) {
        const len = r.end - r.start + 1;
        res.writeHead(206, {
          'Content-Type': type,
          'Content-Length': len,
          'Content-Range': 'bytes ' + r.start + '-' + r.end + '/' + size,
          'Accept-Ranges': 'bytes',
          'Cache-Control': opts.cache ? (opts.private ? 'private, max-age=86400' : 'public, max-age=86400') : 'no-store'
        });
        if (req.method === 'HEAD') return res.end();
        return fs.createReadStream(filePath, { start: r.start, end: r.end }).pipe(res);
      }
    }

    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': size,
      'Accept-Ranges': 'bytes',
      'Cache-Control': opts.cache ? (opts.private ? 'private, max-age=86400' : 'public, max-age=86400') : 'no-store'
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(filePath).pipe(res);
  });
}

module.exports = { MIME: MIME, mimeOf: mimeOf, sendMedia: sendMedia, parseRange: parseRange, sendPlain: sendPlain };