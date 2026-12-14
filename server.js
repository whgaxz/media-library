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

/* ---------- 通用响应 ---------- */

function sendJSON(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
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
      uptime: Math.round(process.uptime())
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
  if (!authResult.ok) {
    throw httpError(401, authResult.reason || '请先登录');
  }

  if (pathname === '/api/logs' && method === 'GET') {
    const n = Number(query.get('n') || 100);
    return sendJSON(res, 200, { ok: true, total: opLog.size(), items: opLog.recent(n) });
  }

  if (pathname === '/api/state' && method === 'GET') {
    const db = store.readDB();
    return sendJSON(res, 200, {
      ok: true,
      categories: db.categories,
      items: db.items,
      stats: store.stats(db)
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

  /* 流式上传（raw PUT） */
  if (pathname === '/api/upload' && method === 'PUT') {
    const filename = req.headers['x-file-name'] || query.get('name') || 'file';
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

    // 查重提示：返回已有同哈希条目（不阻断入库，由前端决定）
    const dup = db.items.filter(function (it) { return it.hash && it.hash === result.hash; })
      .map(function (it) { return { id: it.id, title: it.title }; });
    return sendJSON(res, 200, {
      ok: true,
      file: result.file,
      size: result.size,
      hash: result.hash,
      mediaType: result.mediaType,
      ext: result.ext,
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

    const item = store.createItem(db, Object.assign({}, body, mediaFields));
    store.writeDB(db);
    return sendJSON(res, 200, { ok: true, item: item });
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
    found.forEach(function (it) {
      const merged = Object.assign({}, patch);
      if (patch.tagsSet !== undefined) merged.tags = patch.tagsSet;
      if (tagsAdd.length) merged.tags = (it.tags || []).concat(tagsAdd);
      const next = store.normalizeItemFields(merged, it);
      next.updatedAt = store.nowISO();
      const idx = db.items.findIndex(function (x) { return x.id === it.id; });
      if (idx !== -1) db.items[idx] = next;
    });
    store.writeDB(db);
    return sendJSON(res, 200, { ok: true, updated: found.length });
  }

  const itemMatch = /^\/api\/items\/([A-Za-z0-9_-]+)$/.exec(pathname);
  if (itemMatch && (method === 'PUT' || method === 'DELETE')) {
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
  const expected = process.env.API_TOKEN || '';
  if (!expected || !t) return false;
  const a = Buffer.from(String(t));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const server = http.createServer(function (req, res) {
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
        const r = auth.check(req);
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
    return media.sendMedia(req, res, abs, { cache: true });
  }

  const file = safeJoin(PUBLIC_DIR, pathname.slice(1));
  if (!file) return media.sendPlain(res, 403, 'Forbidden');
  return media.sendMedia(req, res, file, { cache: false });
});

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