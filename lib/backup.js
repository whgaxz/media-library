'use strict';
/**
 * 备份：手写 tar（ustar，不压缩），零依赖。
 * 媒体本身已压缩，gzip 收益极小；Debian 上 tar 可直接解，Windows 用 7-Zip。
 */

const fs = require('fs');
const path = require('path');
const store = require('./store');

const BACKUP_PREFIX = 'backup-';
const KEEP = Math.max(1, Number(process.env.BACKUP_KEEP || 3));

function pad(str, len) {
  const b = Buffer.from(String(str), 'utf8');
  if (b.length >= len) return b.slice(0, len);
  const out = Buffer.alloc(len, 0);
  b.copy(out);
  return out;
}

/** 数值字段：八进制、前导零、右对齐、末位 NUL（tar 规范） */
function octalBuf(value, len) {
  const n = Math.max(0, Math.floor(Number(value) || 0));
  const s = n.toString(8);
  const buf = Buffer.alloc(len, 0x30); // 先全部填 '0'
  const start = Math.max(0, len - 1 - s.length);
  buf.write(s, start, Math.min(s.length, len - 1 - start), 'latin1');
  buf[len - 1] = 0;
  return buf;
}

/** 构造 512 字节 ustar 头 */
function tarHeader(name, size, mtime, mode) {
  const h = Buffer.alloc(512, 0);

  // name（>100 字节时按 ustar 拆 prefix）
  const nameBuf = Buffer.from(name, 'utf8');
  let prefix = '';
  let baseName = name;
  if (nameBuf.length > 100) {
    const idx = name.lastIndexOf('/', nameBuf.length - 1);
    prefix = idx > 0 ? name.slice(0, idx) : '';
    baseName = idx > 0 ? name.slice(idx + 1) : name;
  }
  pad(baseName, 100).copy(h, 0);
  octalBuf(mode || 0o644, 8).copy(h, 100);      // mode
  octalBuf(0, 8).copy(h, 108);                  // uid
  octalBuf(0, 8).copy(h, 116);                  // gid
  octalBuf(size, 12).copy(h, 124);              // size
  octalBuf(Math.floor(mtime / 1000), 12).copy(h, 136); // mtime
  h.fill(32, 148, 156);                          // chksum 先填 8 个空格
  h.write('0', 156, 'latin1');                   // typeflag 普通文件
  if (prefix) pad(prefix, 155).copy(h, 345);
  h.write('ustar', 257, 'latin1');
  h.write('00', 263, 'latin1');
  h.write('root', 265, 'latin1');
  h.write('root', 297, 'latin1');

  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i];
  const chk = sum.toString(8).padStart(6, '0') + '\0 ';
  h.write(chk, 148, 8, 'latin1');
  return h;
}

function pad512(size) {
  const rem = size % 512;
  return rem === 0 ? 0 : 512 - rem;
}

/** 需要打包的条目：db.json + media/ 下全部文件 */
function collectEntries() {
  const list = [];
  if (fs.existsSync(store.DB_FILE)) {
    list.push({ name: 'db.json', abs: store.DB_FILE });
  }
  const mediaDir = store.mediaDir();
  if (fs.existsSync(mediaDir)) {
    fs.readdirSync(mediaDir).forEach(function (n) {
      if (n.startsWith('.')) return; // 跳过临时文件
      const abs = path.join(mediaDir, n);
      try {
        if (fs.statSync(abs).isFile()) list.push({ name: 'media/' + n, abs: abs });
      } catch (e) { /* 忽略单个错误 */ }
    });
  }
  return list;
}

/** 生成一份备份，返回 {name, path, size, files} */
function createBackup() {
  return new Promise(function (resolve, reject) {
    fs.mkdirSync(store.BACKUP_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const name = BACKUP_PREFIX + stamp + '.tar';
    const target = path.join(store.BACKUP_DIR, name);
    const tmp = target + '.part';
    const ws = fs.createWriteStream(tmp);

    const entries = collectEntries();
    let index = 0;

    const finish = function () {
      // 结尾两个 512 零块
      ws.write(Buffer.alloc(1024, 0));
      ws.end(function () {
        try {
          fs.renameSync(tmp, target);
          const st = fs.statSync(target);
          rotate();
          resolve({ name: name, path: target, size: st.size, files: entries.length });
        } catch (e) {
          reject(e);
        }
      });
    };

    const writeNext = function () {
      if (index >= entries.length) return finish();
      const entry = entries[index++];
      let st;
      try {
        st = fs.statSync(entry.abs);
      } catch (e) {
        return writeNext();
      }
      ws.write(tarHeader(entry.name, st.size, st.mtimeMs || Date.now(), 0o644));
      const rs = fs.createReadStream(entry.abs);
      rs.on('error', function () { writeNext(); });
      rs.on('end', function () {
        const p = pad512(st.size);
        if (p) ws.write(Buffer.alloc(p, 0));
        writeNext();
      });
      rs.pipe(ws, { end: false });
    };

    ws.on('error', function (err) {
      try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
      reject(err);
    });

    writeNext();
  });
}

/** 只保留最近 KEEP 份 */
function rotate() {
  try {
    const files = fs.readdirSync(store.BACKUP_DIR)
      .filter(function (n) { return n.startsWith(BACKUP_PREFIX) && n.endsWith('.tar'); })
      .map(function (n) {
        const abs = path.join(store.BACKUP_DIR, n);
        return { name: n, abs: abs, mtime: fs.statSync(abs).mtimeMs };
      })
      .sort(function (a, b) { return b.mtime - a.mtime; });

    files.slice(KEEP).forEach(function (f) {
      try { fs.unlinkSync(f.abs); } catch (e) { /* ignore */ }
    });
  } catch (e) { /* ignore */ }
}

function listBackups() {
  try {
    return fs.readdirSync(store.BACKUP_DIR)
      .filter(function (n) { return n.startsWith(BACKUP_PREFIX) && n.endsWith('.tar'); })
      .map(function (n) {
        const abs = path.join(store.BACKUP_DIR, n);
        const st = fs.statSync(abs);
        return { name: n, size: st.size, mtime: st.mtimeMs };
      })
      .sort(function (a, b) { return b.mtime - a.mtime; });
  } catch (e) {
    return [];
  }
}

function resolveBackup(name) {
  if (!/^backup-[0-9TZ\-]+\.tar$/.test(String(name || ''))) return null;
  const abs = path.join(store.BACKUP_DIR, name);
  if (!fs.existsSync(abs)) return null;
  return abs;
}

module.exports = {
  createBackup: createBackup,
  listBackups: listBackups,
  resolveBackup: resolveBackup,
  rotate: rotate,
  KEEP: KEEP
};