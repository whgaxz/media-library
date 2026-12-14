'use strict';
/**
 * 图档资料库 · 本地版服务端（v3）
 * 零第三方依赖，仅用 Node 内置模块。要求 Node >= 18。
 *
 * 结构：
 *   server.js       HTTP 路由与业务校验
 *   lib/store.js    数据库与媒体文件唯一出入口（含迁移）
 *   lib/media.js    媒体静态服务（HTTP Range）
 *   lib/upload.js   流式上传（raw PUT + sha256）
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream');
const { spawn } = require('child_process');
const zlib = require('zlib');

const store = require('./lib/store');
const media = require('./lib/media');
const uploader = require('./lib/upload');
const backup = require('./lib/backup');
const auth = require('./lib/auth');
const opLog = require('./lib/log');

const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 8090);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB || 500);
const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;
const MAX_BODY = 40 * 1024 * 1024; // 旧 base64 小图通道上限
const MEDIA_SERVE = (process.env.MEDIA_SERVE || 'node').toLowerCase();
const MAX_CONCURRENT_UPLOADS = Math.max(1, Number(process.env.MAX_CONCURRENT_UPLOADS || 2));
const MAX_UPLOAD_QUEUE = Math.max(0, Number(process.env.MAX_UPLOAD_QUEUE || 5));
const DISK_GUARD_RATIO = Number(process.env.DISK_GUARD_RATIO || 0.1);
// 服务端去重：off=关闭；warn=照常入库但回包带重复提示；reuse=复用已有条目（默认，并删掉本次多余文件）；block=拒绝入库 409
const DEDUP_MODE = (function () {
  const m = String(process.env.DEDUP_MODE || 'reuse').trim().toLowerCase();
  return ['off', 'warn', 'reuse', 'block'].indexOf(m) !== -1 ? m : 'reuse';
})();

/* ---------- 通用响应 ---------- */

function sendJSON(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

/** 大 JSON 走 gzip：远端脚本/AI 拉 /api/state 时省掉约 9 成流量 */
function sendJSONGz(req, res, code, obj) {
  let buf;
  try {
    buf = Buffer.from(JSON.stringify(obj), 'utf8');
  } catch (e) {
    return sendJSON(res, 500, { ok: false, error: '响应序列化失败' });
  }
  const ae = String(req.headers['accept-encoding'] || '');
  if (buf.length > 8192 && /\bgzip\b/i.test(ae)) {
    try {
      const gz = zlib.gzipSync(buf, { level: 6 });
      res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Encoding': 'gzip',
        'Content-Length': gz.length,
        'Vary': 'Accept-Encoding',
        'Cache-Control': 'no-store'
      });
      return res.end(gz);
    } catch (e) { /* 压缩失败则回退明文 */ }
  }
  return sendJSON(res, code, obj);
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/** 跨域：浏览器端（秒哒/网页）需要预检与响应头；本项目鉴权走 Bearer，不依赖 Cookie */
function applyCors(req, res) {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type,x-file-name,x-file-name-b64,Range,If-Range');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length,Content-Range,Accept-Ranges,Content-Type');
  res.setHeader('Access-Control-Max-Age', '600');
}

/** x-file-name 三种写法都认：原始 UTF-8 被按 latin1 读入、percent-encoding、x-file-name-b64 */
function decodeFileName(raw, b64) {
  let s = String(raw || '');
  if (b64) {
    try { return Buffer.from(String(b64), 'base64').toString('utf8'); } catch (e) { /* 忽略 */ }
  }
  if (!s) return s;
  const latin1Only = /^[\x00-\xff]*$/.test(s);
  if (!/%[0-9A-Fa-f]{2}/.test(s) && latin1Only && /[\u0080-\u00ff]/.test(s)) {
    try { s = Buffer.from(s, 'latin1').toString('utf8'); } catch (e) { /* 保持原样 */ }
  }
  if (/%[0-9A-Fa-f]{2}/.test(s)) {
    try { s = decodeURIComponent(s); } catch (e) { /* 保持原样 */ }
  }
  return s;
}

/** 图片 480px 缩略图（best-effort，失败不影响上传/建档） */
function thumbRelFor(fileRel) {
  if (!fileRel || String(fileRel).indexOf('/media/') !== 0) return null;
  const base = path.basename(String(fileRel)).replace(/\.[^.]+$/, '');
  return '/media/' + base + '-thumb.jpg';
}

/** 跑一次 ffmpeg：异步，不阻塞事件循环；30s 未结束则 SIGKILL */
function runFfmpeg(args) {
  return new Promise(function (resolve) {
    let settled = false;
    const done = function (ok) {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    let proc;
    try {
      proc = spawn('ffmpeg', args, { stdio: 'ignore' });
    } catch (e) {
      return done(false);
    }
    const timer = setTimeout(function () {
      try { proc.kill('SIGKILL'); } catch (e) { /* 已退出 */ }
      done(false);
    }, 30000);
    proc.on('error', function () { clearTimeout(timer); done(false); });
    proc.on('close', function (code) { clearTimeout(timer); done(code === 0); });
  });
}

/** 图片 480px 缩略图（best-effort；异步生成，失败返回 null，不影响上传/建档） */
async function ensureImageThumb(fileRel) {
  if (!fileRel || String(fileRel).indexOf('/media/') !== 0) return null;
  if (!/\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(String(fileRel))) return null;
  const abs = store.resolveMedia(fileRel);
  if (!abs || !fs.existsSync(abs)) return null;
  const base = path.basename(abs).replace(/\.[^.]+$/, '');
  const name = base + '-thumb.jpg';
  const outAbs = path.join(store.mediaDir(), name);
  if (fs.existsSync(outAbs) && fs.statSync(outAbs).size > 0) return '/media/' + name;
  const ok = await runFfmpeg(['-v', 'error', '-y', '-i', abs, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '5', outAbs]);
  if (ok && fs.existsSync(outAbs) && fs.statSync(outAbs).size > 0) return '/media/' + name;
  return null;
}

function readBody(req, limit) {
  limit = limit || MAX_BODY;
  return new Promise(function (resolve, reject) {
    const chunks = [];
    let size = 0;
    req.on('data', function (c) {
      size += c.length;
      if (size > limit) {
        reject(httpError(413, '请求体过大（上限 ' + Math.round(limit / 1048576) + 'MB）'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', function () {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        reject(httpError(400, '请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

/* ---------- base64 小图（兼容旧通道） ---------- */

function saveDataURL(dataURL, base) {
  const m = /^data:(image\/(png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(dataURL || ''));
  if (!m) return null;
  let ext = m[2].toLowerCase();
  if (ext === 'jpeg') ext = 'jpg';
  const buf = Buffer.from(m[3].replace(/\s/g, ''), 'base64');
  if (!buf.length) return null;
  const name = base + '-' + crypto.randomBytes(4).toString('hex') + '.' + ext;
  fs.writeFileSync(path.join(store.mediaDir(), name), buf);
  return '/media/' + name;
}

/* ---------- 上传并发闸门 ---------- */

let activeUploads = 0;
const uploadWaiters = [];

function acquireUploadSlot() {
  if (activeUploads < MAX_CONCURRENT_UPLOADS) {
    activeUploads++;
    return Promise.resolve();
  }
  if (uploadWaiters.length >= MAX_UPLOAD_QUEUE) {
    return Promise.reject(httpError(429, '上传队列已满，请稍后再试'));
  }
  return new Promise(function (resolve) {
    uploadWaiters.push(resolve);
  });
}

function releaseUploadSlot() {
  const next = uploadWaiters.shift();
  if (next) return next(); // 名额直接转交，activeUploads 不变
  activeUploads = Math.max(0, activeUploads - 1);
}

/* ---------- 媒体字段处理 ---------- */

function resolveUploadedFile(rel) {
  if (!rel || typeof rel !== 'string') return null;
  if (!rel.startsWith('/media/')) return null;
  const abs = store.resolveMedia(rel);
  if (!abs || !fs.existsSync(abs)) return null;
  return rel;
}

/** 流式算文件 sha256（不整文件读进内存） */
function sha256FileSync(abs) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(abs, 'r');
  const buf = Buffer.alloc(1 << 20);
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

function findItemByHash(db, hash) {
  if (!hash) return null;
  for (let i = 0; i < db.items.length; i++) {
    if (db.items[i].hash === hash) return db.items[i];
  }
  return null;
}

/**
 * 根据请求体解析媒体相关字段，返回要写入条目的部分。
 * 支持：file 引用已上传文件 / image 为 dataURL / image 为远程 URL / poster、thumb 同理。
 */
const MEDIA_TYPES = ['image', 'video', 'audio', 'text'];

function buildMediaFields(body) {
  const out = {};

  let fileRef = null;
  if (body.file) {
    fileRef = resolveUploadedFile(String(body.file));
    if (!fileRef) throw httpError(400, 'file 指向的文件不存在');
  }

  const imageValue = body.image ? String(body.image) : '';

  if (!fileRef && imageValue.startsWith('data:')) {
    const saved = saveDataURL(imageValue, 'img');
    if (!saved) throw httpError(400, '图片数据无效');
    fileRef = saved;
  } else if (!fileRef && /^https?:\/\//i.test(imageValue)) {
    fileRef = imageValue; // 远程地址原样记录
  }

  if (fileRef) {
    out.file = fileRef;
    const isLocal = fileRef.startsWith('/media/');
    const type = body.mediaType || (isLocal ? store.mediaTypeOf(fileRef) : 'image');
    out.mediaType = MEDIA_TYPES.indexOf(type) !== -1 ? type : 'image';
    out.fileSize = isLocal ? store.fileSizeOf(fileRef) : 0;

    if (out.mediaType === 'image') {
      out.img = fileRef;
    }
  }

  if (body.mediaType !== undefined && !out.mediaType) {
    out.mediaType = MEDIA_TYPES.indexOf(body.mediaType) !== -1 ? body.mediaType : 'image';
  }

  // poster / thumb：支持 /media/ 引用与 dataURL
  ['poster', 'thumb'].forEach(function (key) {
    if (body[key] === undefined) return;
    const v = String(body[key] || '');
    if (!v) {
      out[key] = null;
      return;
    }
    if (v.startsWith('/media/')) {
      const ok = resolveUploadedFile(v);
      if (!ok) throw httpError(400, key + ' 指向的文件不存在');
      out[key] = ok;
    } else if (v.startsWith('data:')) {
      const saved = saveDataURL(v, key);
      if (!saved) throw httpError(400, key + ' 数据无效');
      out[key] = saved;
    } else if (/^https?:\/\//i.test(v)) {
      out[key] = v;
    }
  });

  return out;
}

/* ---------- 路由 ---------- */

async function handleAPI(req, res, pathname, query) {
  const method = req.method.toUpperCase();

  if (pathname === '/api/health' && method === 'GET') {
    const db = store.readDB();
    const s = store.stats(db);
    return sendJSON(res, 200, {
      ok: true,
      version: s.version,
      items: s.items,
      categories: s.categories,
      mediaBytes: s.mediaBytes,
      diskFree: s.diskFree,
      uptime: Math.round(process.uptime()),
      limits: {
        maxUploadMB: MAX_UPLOAD_MB,
        maxConcurrentUploads: MAX_CONCURRENT_UPLOADS,
        maxUploadQueue: MAX_UPLOAD_QUEUE,
        maxBodyMB: Math.round(MAX_BODY / 1048576),
        diskGuardRatio: DISK_GUARD_RATIO,
        dedupMode: DEDUP_MODE,
        authMode: auth.MODE
      }
    });
  }

  /* 登录 / 登出 / 日志（登录与健康检查免认证） */
  if (pathname === '/api/login' && method === 'POST') {
    if (auth.MODE !== 'builtin') {
      throw httpError(400, '当前未启用密码登录（AUTH_MODE=' + auth.MODE + '）');
    }
    const ip = auth.clientIp(req);
    if (auth.rateLimited(ip)) {
      opLog.add('登录被限速', '', ip);
      throw httpError(429, '尝试过于频繁，请一分钟后再试');
    }
    const body = await readBody(req);
    const user = String(body.user || '').trim();
    const password = String(body.password || '');
    if (user !== auth.ADMIN_USER || !auth.verifyPassword(password)) {
      auth.recordFailure(ip);
      opLog.add('登录失败', user, ip);
      throw httpError(401, '账号或密码不正确');
    }
    auth.issueSession(res, user);
    opLog.add('登录成功', user, ip);
    return sendJSON(res, 200, { ok: true, user: user, mode: auth.MODE });
  }

  if (pathname === '/api/logout' && method === 'POST') {
    auth.clearSession(res);
    return sendJSON(res, 200, { ok: true });
  }

  /* 其余接口统一认证（health 与 login 已在上方处理） */
  const authResult = auth.check(req);
  req._authResult = authResult;
  if (!authResult.ok) {
    throw httpError(401, authResult.reason || '请先登录');
  }

  if (pathname === '/api/logs' && method === 'GET') {
    const n = Number(query.get('n') || 100);
    return sendJSON(res, 200, { ok: true, total: opLog.size(), items: opLog.recent(n) });
  }

  if (pathname === '/api/state' && method === 'GET') {
    const db = store.readDB();
    // 分类全路径（图片/人物/女性），跨端按路径对齐，不依赖本机生成的 cat_ id
    const byId = {};
    db.categories.forEach(function (c) { byId[c.id] = c; });
    const pathOf = function (id) {
      const names = [];
      let cur = byId[id];
      let guard = 0;
      while (cur && guard++ < 32) {
        names.unshift(cur.name);
        cur = cur.parentId ? byId[cur.parentId] : null;
      }
      return names.join('/');
    };
    const since = query.get('since');
    const sinceMs = since ? Date.parse(since) : NaN;
    const fields = String(query.get('fields') || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    let list = db.items;
    if (isFinite(sinceMs)) {
      list = list.filter(function (it) {
        const t = Date.parse(it.updatedAt || it.createdAt || 0);
        return isFinite(t) && t >= sinceMs;
      });
    }
    const shaped = list.map(function (it) {
      const copy = {};
      if (fields.length) {
        fields.forEach(function (f) { if (it[f] !== undefined) copy[f] = it[f]; });
      } else {
        Object.assign(copy, it);
      }
      copy.categoryPath = pathOf(it.categoryId);
      return copy;
    });
    return sendJSONGz(req, res, 200, {
      ok: true,
      categories: db.categories,
      items: shaped,
      total: db.items.length,
      stats: store.stats(db),
      since: isFinite(sinceMs) ? new Date(sinceMs).toISOString() : null,
      fields: fields
    });
  }

  /* 备份：生成一份 tar 并直接下载；同时保留最近 N 份 */
  if (pathname === '/api/backup' && method === 'GET') {
    const info = await backup.createBackup();
    res.writeHead(200, {
      'Content-Type': 'application/x-tar',
      'Content-Length': info.size,
      'Content-Disposition': 'attachment; filename="' + info.name + '"',
      'Cache-Control': 'no-store'
    });
    return fs.createReadStream(info.path).pipe(res);
  }

  if (pathname === '/api/backups' && method === 'GET') {
    return sendJSON(res, 200, { ok: true, keep: backup.KEEP, items: backup.listBackups() });
  }

  const bkMatch = /^\/api\/backups\/([^/]+)$/.exec(pathname);
  if (bkMatch && method === 'GET') {
    const abs = backup.resolveBackup(bkMatch[1]);
    if (!abs) throw httpError(404, '备份不存在');
    const st = fs.statSync(abs);
    res.writeHead(200, {
      'Content-Type': 'application/x-tar',
      'Content-Length': st.size,
      'Content-Disposition': 'attachment; filename="' + bkMatch[1] + '"',
      'Cache-Control': 'no-store'
    });
    return fs.createReadStream(abs).pipe(res);
  }

  if (pathname === '/api/categories' && method === 'POST') {
    const body = await readBody(req);
    const name = String(body.name || '').trim();
    if (!name) throw httpError(400, '请填写分类名称');
    if (name.length > 30) throw httpError(400, '分类名称不能超过 30 个字');
    const db = store.readDB();
    const parentId = body.parentId ? String(body.parentId) : null;
    if (parentId && !store.categoryExists(db, parentId)) throw httpError(400, '上级分类不存在');
    const dup = db.categories.some(function (c) {
      return c.name === name && (c.parentId || null) === parentId;
    });
    if (dup) throw httpError(409, '同级下已有同名分类');
    const cat = store.addCategory(db, name, parentId);
    store.writeDB(db);
    return sendJSON(res, 200, { ok: true, category: cat });
  }

  const catMatch = /^\/api\/categories\/([A-Za-z0-9_-]+)$/.exec(pathname);
  if (catMatch && method === 'DELETE') {
    const id = catMatch[1];
    const db = store.readDB();
    if (!store.categoryExists(db, id)) throw httpError(404, '分类不存在');
    if (db.categories.some(function (c) { return c.parentId === id; })) {
      throw httpError(409, '该分类下还有子分类，请先删除子分类');
    }
    if (db.items.some(function (it) { return it.categoryId === id; })) {
      throw httpError(409, '该分类下还有资料，请先移动或删除这些资料');
    }
    store.removeCategory(db, id);
    store.writeDB(db);
    return sendJSON(res, 200, { ok: true });
  }

  if (catMatch && (method === 'PATCH' || method === 'PUT')) {
    const id = catMatch[1];
    const body = await readBody(req);
    const db = store.readDB();
    const cat = db.categories.find(function (c) { return c.id === id; });
    if (!cat) throw httpError(404, '分类不存在');

    const nextName = body.name !== undefined ? String(body.name).trim() : cat.name;
    if (!nextName) throw httpError(400, '请填写分类名称');
    if (nextName.length > 30) throw httpError(400, '分类名称不能超过 30 个字');

    let nextParent = cat.parentId || null;
    if (body.parentId !== undefined) {
      nextParent = body.parentId ? String(body.parentId) : null;
      if (nextParent === id) throw httpError(400, '不能把分类移动到自己下面');
      if (nextParent) {
        if (!store.categoryExists(db, nextParent)) throw httpError(400, '上级分类不存在');
        // 防环：新上级不能是自己的子孙
        let cur = nextParent, guard = 0;
        while (cur && guard < 50) {
          if (cur === id) throw httpError(400, '不能把分类移动到自己的子分类下');
          const p = db.categories.find(function (c) { return c.id === cur; });
          cur = p ? (p.parentId || null) : null;
          guard++;
        }
      }
    }

    // 深度上限 4 级（板块=0，细类=1，子类=2，再下一层=3）
    let depth = 0, walk = nextParent, g2 = 0;
    while (walk && g2 < 50) {
      depth++;
      const p = db.categories.find(function (c) { return c.id === walk; });
      walk = p ? (p.parentId || null) : null;
      g2++;
    }
    if (depth > 3) throw httpError(400, '分类层级最多 4 级，请先整理上级');

    const dup = db.categories.some(function (c) {
      return c.id !== id && c.name === nextName && (c.parentId || null) === nextParent;
    });
    if (dup) throw httpError(409, '同级下已有同名分类');

    cat.name = nextName;
    cat.parentId = nextParent;
    cat.updatedAt = store.nowISO();
    store.writeDB(db);
    return sendJSON(res, 200, { ok: true, category: cat });
  }

  /* 流式上传（raw PUT） */
  // 秒传预检：GET /api/upload?sha256=<hex> → 是否已有同内容
  if (pathname === '/api/upload' && method === 'GET') {
    const want = String(query.get('sha256') || query.get('hash') || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(want)) throw httpError(400, '请提供 64 位 sha256');
    const db = store.readDB();
    const hit = findItemByHash(db, want);
    return sendJSON(res, 200, {
      ok: true,
      exists: !!hit,
      file: hit ? hit.file : null,
      item: hit ? { id: hit.id, title: hit.title, file: hit.file, mediaType: hit.mediaType, categoryId: hit.categoryId } : null
    });
  }

  if (pathname === '/api/upload' && method === 'PUT') {
    const filename = decodeFileName(req.headers['x-file-name'] || query.get('name') || 'file', req.headers['x-file-name-b64']);
    // 声明体量就超上限的直接拒（省掉白传 90MB 的流量与磁盘写入）
    const declaredBytes = Number(req.headers['content-length'] || 0);
    if (declaredBytes > MAX_UPLOAD_BYTES) {
      res.setHeader('Connection', 'close');
      throw httpError(413, '文件超过上限（' + MAX_UPLOAD_MB + 'MB）：本次声明 ' + (declaredBytes / 1048576).toFixed(1) + 'MB');
    }
    const db = store.readDB();
    const st = store.stats(db);
    if (st.diskFree !== null && st.diskTotal) {
      const ratio = st.diskFree / st.diskTotal;
      if (ratio < DISK_GUARD_RATIO) {
        throw httpError(507, '磁盘剩余空间不足（低于 ' + Math.round(DISK_GUARD_RATIO * 100) + '%），已拒绝上传');
      }
    }
    await acquireUploadSlot();
    let result = null;
    let failure = null;
    try {
      result = await uploader.receive(req, {
        dir: store.mediaDir(),
        filename: String(filename),
        maxBytes: MAX_UPLOAD_BYTES
      });
    } catch (e) {
      failure = e;
    } finally {
      releaseUploadSlot();
    }
    if (failure) throw failure;

    const thumb = result.mediaType === 'image' ? await ensureImageThumb(result.file) : null;

    // 查重提示：返回已有同哈希条目（不阻断入库，由前端决定）
    const dup = db.items.filter(function (it) { return it.hash && it.hash === result.hash; })
      .map(function (it) { return { id: it.id, title: it.title }; });
    return sendJSON(res, 200, {
      ok: true,
      file: result.file,
      name: decodeFileName(filename),
      size: result.size,
      hash: result.hash,
      sha256: result.hash,
      mediaType: result.mediaType,
      ext: result.ext,
      reused: false,
      thumb: thumb,
      duplicates: dup
    });
  }

  if (pathname === '/api/items' && method === 'POST') {
    const body = await readBody(req);
    const title = String(body.title || '').trim();
    if (!title) throw httpError(400, '请填写资料名称');
    if (title.length > 120) throw httpError(400, '资料名称不能超过 120 个字');
    const categoryId = String(body.categoryId || '');
    const db = store.readDB();
    if (!store.categoryExists(db, categoryId)) throw httpError(400, '请选择有效的分类');

    const mediaFields = buildMediaFields(body);
    if (!mediaFields.file) throw httpError(400, '请上传文件，或填写可访问的文件地址');

    // 服务端去重（多 AI 共用同一库时防重复建档）；body.allowDuplicate=true 可显式绕过
    let dupHit = null;
    let dupHash = null;
    const localFile = mediaFields.file && mediaFields.file.indexOf('/media/') === 0;
    if (DEDUP_MODE !== 'off' && !body.allowDuplicate && localFile) {
      dupHash = String(body.hash || mediaFields.hash || '').trim().toLowerCase() || null;
      if (!dupHash) {
        const abs = store.resolveMedia(mediaFields.file);
        if (abs) {
          try {
            dupHash = sha256FileSync(abs);
          } catch (e) {
            dupHash = null;
          }
        }
      }
      if (dupHash) {
        mediaFields.hash = dupHash;
        const exist = findItemByHash(db, dupHash);
        if (exist && exist.file !== mediaFields.file) {
          dupHit = exist;
          if (DEDUP_MODE === 'block') {
            throw httpError(409, '该文件已存在：#' + exist.id + '「' + exist.title + '」，已拒绝重复入库');
          }
          if (DEDUP_MODE === 'reuse') {
            const removed = store.removeMediaIfUnused(db, mediaFields.file);
            const tRel = thumbRelFor(mediaFields.file);
            if (tRel) store.removeMediaIfUnused(db, tRel);
            return sendJSON(res, 200, {
              ok: true,
              reused: true,
              deletedUpload: removed,
              duplicates: [{ id: exist.id, title: exist.title }],
              item: exist
            });
          }
        }
      }
    }

    if (mediaFields.mediaType === 'image' && mediaFields.file && !mediaFields.thumb) {
      const t = await ensureImageThumb(mediaFields.file);
      if (t) mediaFields.thumb = t;
    }
    const item = store.createItem(db, Object.assign({}, body, mediaFields));
    if (item.mediaType === 'image' && item.file) {
      const t = await ensureImageThumb(item.file);
      if (t && (!item.thumb || item.thumb === item.file)) item.thumb = t;
    }
    store.writeDB(db);
    if (dupHit && DEDUP_MODE === 'warn') {
      return sendJSON(res, 200, { ok: true, reused: false, item: item, duplicates: [{ id: dupHit.id, title: dupHit.title }] });
    }
    return sendJSON(res, 200, { ok: true, reused: false, item: item });
  }

  // 批量处理：一次改多条的分类/项目/年月/标签，或批量删除
  if (pathname === '/api/items/batch' && method === 'POST') {
    const body = await readBody(req);
    const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
    if (!ids.length) throw httpError(400, '请选择至少一条资料');
    if (ids.length > 500) throw httpError(400, '单次最多处理 500 条');
    const action = String(body.action || 'update');
    const db = store.readDB();
    const found = db.items.filter(function (it) { return ids.indexOf(it.id) !== -1; });
    if (!found.length) throw httpError(404, '没有找到可处理的资料');

    if (action === 'delete') {
      const released = [];
      found.forEach(function (it) {
        [it.file, it.img, it.thumb, it.poster].forEach(function (u) {
          if (u && released.indexOf(u) === -1) released.push(u);
        });
      });
      const idSet = new Set(found.map(function (it) { return it.id; }));
      db.items = db.items.filter(function (it) { return !idSet.has(it.id); });
      store.writeDB(db);
      released.forEach(function (u) { store.removeMediaIfUnused(db, u); });
      return sendJSON(res, 200, { ok: true, deleted: found.length });
    }

    const patch = body.patch && typeof body.patch === 'object' ? body.patch : {};
    if (patch.categoryId !== undefined && !store.categoryExists(db, String(patch.categoryId))) {
      throw httpError(400, '请选择有效的分类');
    }
    const tagsAdd = Array.isArray(patch.tagsAdd) ? patch.tagsAdd : [];
    const idxById = new Map();
    db.items.forEach(function (it, i) { idxById.set(it.id, i); });
    found.forEach(function (it) {
      const merged = Object.assign({}, patch);
      if (patch.tagsSet !== undefined) merged.tags = patch.tagsSet;
      if (tagsAdd.length) merged.tags = (it.tags || []).concat(tagsAdd);
      const next = store.normalizeItemFields(merged, it);
      next.updatedAt = store.nowISO();
      const idx = idxById.get(it.id);
      if (idx !== undefined) db.items[idx] = next;
    });
    store.writeDB(db);
    return sendJSON(res, 200, { ok: true, updated: found.length });
  }

  const itemMatch = /^\/api\/items\/([A-Za-z0-9_-]+)$/.exec(pathname);
  if (itemMatch && (method === 'PUT' || method === 'PATCH' || method === 'DELETE')) {
    const id = itemMatch[1];
    const db = store.readDB();
    const item = store.findItem(db, id);
    if (!item) throw httpError(404, '资料不存在');

    if (method === 'DELETE') {
      const released = [item.file, item.img, item.thumb, item.poster].filter(function (u, i, arr) {
        return u && arr.indexOf(u) === i;
      });
      db.items = db.items.filter(function (it) { return it.id !== id; });
      store.writeDB(db);
      released.forEach(function (u) { store.removeMediaIfUnused(db, u); });
      return sendJSON(res, 200, { ok: true });
    }

    const body = await readBody(req);
    if (body.title !== undefined) {
      const title = String(body.title).trim();
      if (!title) throw httpError(400, '资料名称不能为空');
      if (title.length > 120) throw httpError(400, '资料名称不能超过 120 个字');
    }
    if (body.categoryId !== undefined && !store.categoryExists(db, String(body.categoryId))) {
      throw httpError(400, '请选择有效的分类');
    }

    const before = [item.file, item.img, item.thumb, item.poster].filter(Boolean);
    const mediaFields = buildMediaFields(body);

    Object.assign(item, store.normalizeItemFields(body, item), mediaFields);
    if (item.mediaType === 'image' && item.file && !item.img) item.img = item.file;
    item.updatedAt = store.nowISO();
    store.writeDB(db);

    before.forEach(function (u, i, arr) {
      if (arr.indexOf(u) !== i) return;
      if (u === item.file || u === item.img || u === item.thumb || u === item.poster) return;
      store.removeMediaIfUnused(db, u);
    });
    return sendJSON(res, 200, { ok: true, item: item });
  }

  throw httpError(404, '接口不存在');
}

/* ---------- 静态 ---------- */

function safeJoin(baseDir, relative) {
  const target = path.normalize(path.join(baseDir, relative));
  const baseWithSep = baseDir.endsWith(path.sep) ? baseDir : baseDir + path.sep;
  if (target !== baseDir && !target.startsWith(baseWithSep)) return null;
  return target;
}

function tokenMatches(t) {
  // 支持多 AI 独立 token（API_TOKENS）与单个 API_TOKEN
  return !!auth.matchToken(t);
}

const server = http.createServer(function (req, res) {
  applyCors(req, res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': req.headers.origin || '*',
      'Access-Control-Allow-Methods': 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization,Content-Type,x-file-name,x-file-name-b64,Range,If-Range',
      'Access-Control-Max-Age': '600',
      'Vary': 'Origin'
    });
    return res.end();
  }
  let parsed;
  try {
    parsed = new URL(req.url, 'http://localhost');
  } catch (e) {
    return media.sendPlain(res, 400, 'Bad Request');
  }
  const pathname = decodeURIComponent(parsed.pathname);
  const query = parsed.searchParams;

  if (pathname.startsWith('/api/')) {
    handleAPI(req, res, pathname, query).then(function () {
      if (req.method !== 'GET') {
        const r = req._authResult || auth.check(req);
        opLog.add(req.method + ' ' + pathname, '', r.ok ? r.who : '未认证');
      }
    }, function (err) {
      const status = err.status || 500;
      if (status >= 500) console.error('[api] ' + pathname + ' -> ' + err.message);
      if (!res.headersSent) sendJSON(res, status, { ok: false, error: err.message || '服务器内部错误' });
    });
    return;
  }

  if (pathname === '/' || pathname === '/index.html') {
    if (auth.MODE === 'builtin' && !auth.check(req).ok) {
      res.writeHead(302, { Location: '/login.html' });
      return res.end();
    }
    return media.sendMedia(req, res, path.join(PUBLIC_DIR, 'index.html'), { cache: false });
  }

  if (pathname.startsWith('/media/')) {
    if (auth.MODE !== 'off') {
      const pass = tokenMatches(query.get('token')) || auth.check(req).ok;
      if (!pass) return media.sendPlain(res, 401, '需要登录');
    }
    const abs = store.resolveMedia('/media/' + path.basename(pathname));
    if (!abs) return media.sendPlain(res, 403, 'Forbidden');
    // private：CF/共享缓存不得存，避免带 token 取的私图被边缘节点公开命中
    return media.sendMedia(req, res, abs, { cache: true, private: true });
  }

  const file = safeJoin(PUBLIC_DIR, pathname.slice(1));
  if (!file) return media.sendPlain(res, 403, 'Forbidden');
  return media.sendMedia(req, res, file, { cache: false });
});

/* ---------- 优雅退出（systemd restart / Ctrl+C） ---------- */
let shuttingDown = false;

function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('  收到 ' + sig + '：停止接收新请求，等待进行中的请求结束…');
  server.close(function () {
    console.log('  进行中的请求已结束，退出');
    process.exit(0);
  });
  setTimeout(function () {
    console.log('  等待超时（8s），强制退出');
    process.exit(1);
  }, 8000).unref();
}

process.on('SIGTERM', function () { shutdown('SIGTERM'); });
process.on('SIGINT', function () { shutdown('SIGINT'); });

/* ---------- 启动 ---------- */

function boot() {
  store.ensureDirs();
  const migrated = store.migrate();
  if (migrated.migrated) {
    console.log('  数据迁移完成：v' + migrated.from + ' → v' + migrated.to +
      '，条目 ' + (migrated.items || 0) + ' 条');
    if (migrated.backup) console.log('  迁移前备份：' + migrated.backup);
  }

  server.listen(PORT, HOST, function () {
    const db = store.readDB();
    const s = store.stats(db);
    const mb = function (n) { return (n / 1048576).toFixed(1) + ' MB'; };
    console.log('');
    console.log('  图档资料库 · 本地版 v' + s.version + ' 已启动');
    console.log('  地址：http://localhost:' + PORT + '（监听 ' + HOST + '）');
    console.log('  数据：' + store.DB_FILE);
    console.log('  媒体：' + store.mediaDir() + '（' + mb(s.mediaBytes) + '）');
    console.log('  现有：' + s.categories + ' 个分类 / ' + s.items + ' 条资料' +
      '（图 ' + s.byType.image.count + '／视 ' + s.byType.video.count + '／音 ' + s.byType.audio.count + '）');
    if (s.diskFree !== null) console.log('  磁盘剩余：' + mb(s.diskFree));
    console.log('  上传上限：' + MAX_UPLOAD_MB + 'MB，并发 ' + MAX_CONCURRENT_UPLOADS + '，媒体由 ' + MEDIA_SERVE + ' 提供');
    const ai = auth.info();
    console.log('  认证：' + ai.mode + (ai.mode === 'builtin' ? '（管理员 ' + ai.user + '，' + (ai.hasPassword ? '已设密码' : '未设密码') + '）' : ''));
    if (ai.mode === 'nginx' && HOST !== '127.0.0.1') {
      console.log('  ⚠ nginx 模式下建议只监听 127.0.0.1，否则直连端口可绕过认证');
    }
    if (ai.mode === 'builtin' && !ai.hasPassword) {
      console.log('  ⚠ 已开启 builtin 但未设置 AUTH_PASSWORD_HASH，将无法登录（用 scripts/hash-password.js 生成）');
    }
    console.log('  停止服务：Ctrl + C');
    console.log('');

    // 后台补算旧条目哈希，不阻塞启动
    store.backfillHashes(function (n) {
      if (n) console.log('  已补算 ' + n + ' 条旧资料的 sha256');
    });
    const md = store.backfillMediaDates();
    if (md) console.log('  已按入库时间为 ' + md + ' 条旧资料补齐所属年月');
  });
}

boot();