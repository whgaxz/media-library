'use strict';
/**
 * 操作日志：内存环形缓冲，最近 1000 条。不频繁写盘（服务器磁盘有限）。
 */

const MAX = Math.max(100, Number(process.env.LOG_MAX || 1000));
const ring = [];

function add(action, detail, who) {
  ring.push({
    t: new Date().toISOString(),
    action: String(action || ''),
    detail: String(detail || ''),
    who: String(who || '')
  });
  if (ring.length > MAX) ring.shift();
}

function recent(n) {
  const count = Math.min(Number(n) || 100, ring.length);
  return ring.slice(ring.length - count).reverse();
}

function size() {
  return ring.length;
}

module.exports = { add: add, recent: recent, size: size, MAX: MAX };