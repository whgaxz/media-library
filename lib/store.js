'use strict';
/**
 * 存储层：数据库与媒体文件的唯一出入口。
 * 业务代码不要直接拼路径、不要直接读写 db.json。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
const MEDIA_DIR = process.env.MEDIA_DIR ? path.resolve(process.env.MEDIA_DIR) : path.join(ROOT, 'media');
const BACKUP_DIR = process.env.BACKUP_DIR ? path.resolve(process.env.BACKUP_DIR) : path.join(ROOT, 'backups');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const DB_VERSION = 4;
const TYPE_TOPS = [
  { id: 'cat_images', name: '图片' },
  { id: 'cat_videos', name: '视频' },
  { id: 'cat_audios', name: '音频' },
  { id: 'cat_texts', name: '文本' },
  { id: 'cat_other', name: '其他' }
];

const EXT_IMAGE = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif']);
const EXT_VIDEO = new Set(['.mp4', '.webm', '.mov', '.m4v', '.ogv']);
const EXT_AUDIO = new Set(['.mp3', '.wav', '.m4a', '.ogg', '.flac', '.aac', '.opus']);
const EXT_TEXT = new Set(['.txt', '.md', '.markdown', '.json', '.csv', '.log']);
const ALL_EXT = new Set([].concat([...EXT_IMAGE], [...EXT_VIDEO], [...EXT_AUDIO], [...EXT_TEXT]));

/* ---------- 基础 ---------- */

function ensureDirs() {
  [DATA_DIR, MEDIA_DIR, BACKUP_DIR].forEach(function (d) {
    fs.mkdirSync(d, { recursive: true });
  });
  if (!fs.existsSync(DB_FILE)) writeDB(emptyDB());
}

function emptyDB() {
  const now = nowISO();
  const top = TYPE_TOPS.map(function (c) {
    return { id: c.id, name: c.name, parentId: null, createdAt: now };
  });
  return { version: DB_VERSION, categories: top, items: [] };
}

function nowISO() {
  return new Date().toISOString();
}

function uid(prefix) {
  return prefix + '_' + crypto.randomBytes(6).toString('hex');
}

function mediaTypeOf(filename) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (EXT_VIDEO.has(ext)) return 'video';
  if (EXT_AUDIO.has(ext)) return 'audio';
  if (EXT_TEXT.has(ext)) return 'text';
  return 'image';
}

function allowedExt(filename) {
  return ALL_EXT.has(path.extname(String(filename || '')).toLowerCase());
}

/* ---------- 数据库 ---------- */

function readDB() {
  try {
    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    if (!db || !Array.isArray(db.categories) || !Array.isArray(db.items)) return emptyDB();
    return db;
  } catch (e) {
    return emptyDB();
  }
}

function writeDB(db) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8');
  fs.renameSync(tmp, DB_FILE);
}

/** v2 -> v3：分类树顶层改为 图片/视频/音频/其他；人物、景色下沉到图片下 */
function upgradeCategoryTree(db) {
  const now = nowISO();
  const TOP = TYPE_TOPS;
  const find = function (id) {
    return db.categories.filter(function (c) { return c.id === id; })[0];
  };
  TOP.forEach(function (t) {
    if (!find(t.id)) {
      db.categories.push({ id: t.id, name: t.name, parentId: null, createdAt: now });
    }
  });
  // 人物、景色下沉到「图片」，条目分类 id 不变
  ['cat_people', 'cat_scene'].forEach(function (id) {
    const c = find(id);
    if (c && c.parentId !== 'cat_images') c.parentId = 'cat_images';
  });
  // 四个类型排最前，其余保持原顺序
  const topIds = TOP.map(function (t) { return t.id; });
  const tops = topIds.map(function (id) { return find(id); }).filter(Boolean);
  const rest = db.categories.filter(function (c) { return topIds.indexOf(c.id) === -1; });
  db.categories = tops.concat(rest);
}

/**
 * 迁移：v1 -> v2 补齐媒体字段；v2 -> v3 分类树顶层改为媒体类型。
 * 迁移前备份 db.json.bak-<时间戳>。只增字段、只调父子关系，不改条目内容。
 */
function migrate() {
  const db = readDB();
  const from = Number(db.version || 1);
  if (from >= DB_VERSION) {
    return { migrated: false, version: from, backup: null };
  }

  let backup = null;
  if (fs.existsSync(DB_FILE)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    backup = path.join(DATA_DIR, 'db.json.bak-' + stamp);
    fs.copyFileSync(DB_FILE, backup);
  }

  if (from < 2) {
    db.items = db.items.map(function (it) {
      if (!it.mediaType) {
        const base = it.file || it.img || '';
        it.mediaType = mediaTypeOf(base);
      }
      if (!it.file) it.file = it.img || null;
      if (it.poster === undefined) it.poster = it.mediaType === 'video' ? (it.thumb || null) : null;
      if (it.fileSize === undefined) it.fileSize = fileSizeOf(it.file) || 0;
      if (it.duration === undefined) it.duration = null;
      if (it.hash === undefined) it.hash = null;
      if (!it.mediaDate) it.mediaDate = monthOf(it.createdAt || it.updatedAt);
      return it;
    });
  }

  if (from < 4) upgradeCategoryTree(db);

  db.version = DB_VERSION;
  writeDB(db);

  return { migrated: true, from: from, to: DB_VERSION, backup: backup, items: db.items.length };
}

/* ---------- 媒体路径 ---------- */

function mediaDir() {
  return MEDIA_DIR;
}

function mediaUrlOf(absPath) {
  return '/media/' + path.basename(absPath);
}

/** 把 '/media/xxx' 解析为磁盘绝对路径；非法或不安全返回 null */
function resolveMedia(rel) {
  if (!rel || typeof rel !== 'string') return null;
  if (!rel.startsWith('/media/')) return null;
  const name = path.basename(rel);
  if (!/^[A-Za-z0-9._\-\u4e00-\u9fa5]+$/.test(name)) return null;
  const abs = path.join(MEDIA_DIR, name);
  const base = MEDIA_DIR.endsWith(path.sep) ? MEDIA_DIR : MEDIA_DIR + path.sep;
  if (!abs.startsWith(base)) return null;
  return abs;
}

function fileSizeOf(rel) {
  const abs = resolveMedia(rel);
  if (!abs) return 0;
  try {
    return fs.statSync(abs).size;
  } catch (e) {
    return 0;
  }
}

function mediaBytes() {
  let total = 0;
  try {
    fs.readdirSync(MEDIA_DIR).forEach(function (n) {
      try {
        const st = fs.statSync(path.join(MEDIA_DIR, n));
        if (st.isFile()) total += st.size;
      } catch (e) { /* 忽略单个文件错误 */ }
    });
  } catch (e) { /* 目录不存在 */ }
  return total;
}

/** 删除媒体文件，但先确认没有其它条目引用（防止删共用图） */
function removeMediaIfUnused(db, rel) {
  if (!rel || typeof rel !== 'string') return false;
  const used = db.items.some(function (it) {
    return it.img === rel || it.thumb === rel || it.file === rel || it.poster === rel;
  });
  if (used) return false;
  const abs = resolveMedia(rel);
  if (!abs) return false;
  try {
    fs.unlinkSync(abs);
    return true;
  } catch (e) {
    return false;
  }
}

/* ---------- 分类 ---------- */

function categoryExists(db, id) {
  return db.categories.some(function (c) { return c.id === id; });
}

function descendants(db, rootId) {
  const out = [];
  const stack = [rootId];
  while (stack.length) {
    const cur = stack.pop();
    if (out.indexOf(cur) !== -1) continue;
    out.push(cur);
    db.categories.forEach(function (c) {
      if (c.parentId === cur) stack.push(c.id);
    });
  }
  return out;
}

function categoryPath(db, id) {
  const map = new Map();
  db.categories.forEach(function (c) { map.set(c.id, c); });
  const names = [];
  let cur = id;
  let guard = 0;
  while (cur && guard < 20) {
    const c = map.get(cur);
    if (!c) break;
    names.unshift(c.name);
    cur = c.parentId;
    guard++;
  }
  return names.join(' / ');
}

function addCategory(db, name, parentId) {
  const cat = { id: uid('cat'), name: name, parentId: parentId || null, createdAt: nowISO() };
  db.categories.push(cat);
  return cat;
}

function removeCategory(db, id) {
  db.categories = db.categories.filter(function (c) { return c.id !== id; });
}

/* ---------- 条目 ---------- */

function findItem(db, id) {
  return db.items.find(function (it) { return it.id === id; }) || null;
}

function normalizeTags(input) {
  if (Array.isArray(input)) {
    return input.map(function (t) { return String(t).trim(); }).filter(Boolean).slice(0, 30);
  }
  return String(input || '')
    .split(/[,，;；\s]+/)
    .map(function (t) { return t.trim(); })
    .filter(Boolean)
    .slice(0, 30);
}

/** 取 ISO 时间对应的年月（YYYY-MM） */
function monthOf(iso) {
  const d = new Date(iso || Date.now());
  if (isNaN(d.getTime())) return null;
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}

/** 归一化「所属年月」：接受 YYYY-MM 或 YYYY-M，非法返回 null */
function normalizeMediaDate(v) {
  const s = String(v || '').trim();
  if (!s) return null;
  const m = /^(\d{4})-(\d{1,2})$/.exec(s);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  if (y < 1970 || y > 2100 || mo < 1 || mo > 12) return null;
  return m[1] + '-' + String(mo).padStart(2, '0');
}

function normalizeItemFields(body, base) {
  const out = Object.assign({}, base || {});
  if (body.title !== undefined) out.title = String(body.title).trim();
  if (body.categoryId !== undefined) out.categoryId = String(body.categoryId);
  if (body.tags !== undefined) out.tags = normalizeTags(body.tags);
  if (body.desc !== undefined) out.desc = String(body.desc || '').trim().slice(0, 20000);
  if (body.source !== undefined) out.source = String(body.source || '').trim().slice(0, 200);
  if (body.project !== undefined) out.project = String(body.project || '').trim().slice(0, 40);
  if (body.mediaType !== undefined) out.mediaType = String(body.mediaType);
  if (body.file !== undefined) out.file = String(body.file || '');
  if (body.poster !== undefined) out.poster = String(body.poster || '') || null;
  if (body.thumb !== undefined) out.thumb = String(body.thumb || '') || null;
  if (body.img !== undefined) out.img = String(body.img || '') || null;
  if (body.fileSize !== undefined) out.fileSize = Math.max(0, Number(body.fileSize) || 0);
  if (body.duration !== undefined) {
    const d = Number(body.duration);
    out.duration = isFinite(d) && d > 0 ? Math.round(d * 100) / 100 : null;
  }
  if (body.hash !== undefined) out.hash = String(body.hash || '') || null;
  if (body.model !== undefined) out.model = String(body.model || '').trim();
  if (body.prompt !== undefined) out.prompt = String(body.prompt || '').trim().slice(0, 8000);
  if (body.negativePrompt !== undefined) out.negativePrompt = String(body.negativePrompt || '').trim().slice(0, 4000);
  if (body.seed !== undefined) out.seed = String(body.seed || '').trim();
  if (body.sampler !== undefined) out.sampler = String(body.sampler || '').trim();
  if (body.steps !== undefined) out.steps = body.steps === '' || body.steps === null ? null : Number(body.steps) || null;
  if (body.params !== undefined) out.params = typeof body.params === 'object' && body.params ? body.params : null;
  if (body.mediaDate !== undefined) out.mediaDate = normalizeMediaDate(body.mediaDate);
  if (!out.mediaDate) out.mediaDate = monthOf(out.createdAt);
  return out;
}

function createItem(db, body) {
  const id = uid('item');
  const item = normalizeItemFields(body, { id: id });
  // 图片走 img 字段以兼容旧前端结构
  if (!item.img && item.file && item.mediaType === 'image') item.img = item.file;
  if (!item.thumb && item.mediaType === 'image') item.thumb = item.img || item.file;
  if (!item.file) item.file = item.img || null;
  item.createdAt = nowISO();
  item.updatedAt = nowISO();
  db.items.push(item);
  return item;
}

/* ---------- 统计 ---------- */

function diskFree() {
  try {
    const s = fs.statfsSync(DATA_DIR);
    return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
  } catch (e) {
    return null;
  }
}

function stats(db) {
  const items = db.items;
  const byType = { image: { count: 0, bytes: 0 }, video: { count: 0, bytes: 0 }, audio: { count: 0, bytes: 0 } };
  let mediaSizeTotal = 0;
  items.forEach(function (it) {
    const t = it.mediaType || 'image';
    if (!byType[t]) byType[t] = { count: 0, bytes: 0 };
    byType[t].count++;
    byType[t].bytes += Number(it.fileSize) || 0;
    mediaSizeTotal += Number(it.fileSize) || 0;
  });
  const newest = items.slice().sort(function (a, b) {
    return String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt));
  })[0];
  const weekAgo = Date.now() - 7 * 24 * 3600 * 1000;
  const recent = items.filter(function (it) {
    return Date.parse(it.createdAt || 0) >= weekAgo;
  }).length;
  const disk = diskFree();
  return {
    items: items.length,
    categories: db.categories.length,
    recent: recent,
    lastUpdated: newest ? (newest.updatedAt || newest.createdAt) : null,
    byType: byType,
    mediaBytes: mediaBytes(),
    itemsBytes: mediaSizeTotal,
    diskFree: disk ? disk.free : null,
    diskTotal: disk ? disk.total : null,
    version: db.version || 1
  };
}

/** 后台补算旧条目的 sha256 与 fileSize（不阻塞启动） */
function backfillHashes(cb) {
  const db = readDB();
  const pending = db.items.filter(function (it) {
    return it.file && it.file.startsWith('/media/') && (!it.hash || !it.fileSize);
  });
  if (!pending.length) return cb && cb(0);

  let done = 0;
  const total = pending.length;
  const next = function () {
    const it = pending.shift();
    if (!it) {
      done = total;
      return cb && cb(total);
    }
    const abs = resolveMedia(it.file);
    if (!abs) return next();
    const h = crypto.createHash('sha256');
    const rs = fs.createReadStream(abs);
    rs.on('data', function (c) { h.update(c); });
    rs.on('error', next);
    rs.on('end', function () {
      const fresh = readDB();
      const target = findItem(fresh, it.id);
      if (target) {
        let changed = false;
        if (!target.hash) { target.hash = h.digest('hex'); changed = true; }
        if (!target.fileSize) {
          try { target.fileSize = fs.statSync(abs).size; changed = true; } catch (e) {}
        }
        if (changed) writeDB(fresh);
      }
      done++;
      next();
    });
  };
  next();
}

/** 为缺「所属年月」的旧条目按入库时间补上 */
function backfillMediaDates() {
  const db = readDB();
  let changed = 0;
  db.items.forEach(function (it) {
    if (!it.mediaDate) {
      const md = monthOf(it.createdAt || it.updatedAt);
      if (md) { it.mediaDate = md; changed++; }
    }
  });
  if (changed) writeDB(db);
  return changed;
}

module.exports = {
  ROOT: ROOT,
  DATA_DIR: DATA_DIR,
  MEDIA_DIR: MEDIA_DIR,
  BACKUP_DIR: BACKUP_DIR,
  DB_FILE: DB_FILE,
  DB_VERSION: DB_VERSION,
  ensureDirs: ensureDirs,
  readDB: readDB,
  writeDB: writeDB,
  migrate: migrate,
  emptyDB: emptyDB,
  nowISO: nowISO,
  uid: uid,
  mediaTypeOf: mediaTypeOf,
  allowedExt: allowedExt,
  mediaDir: mediaDir,
  mediaUrlOf: mediaUrlOf,
  resolveMedia: resolveMedia,
  fileSizeOf: fileSizeOf,
  mediaBytes: mediaBytes,
  removeMediaIfUnused: removeMediaIfUnused,
  categoryExists: categoryExists,
  descendants: descendants,
  categoryPath: categoryPath,
  addCategory: addCategory,
  removeCategory: removeCategory,
  findItem: findItem,
  normalizeTags: normalizeTags,
  normalizeItemFields: normalizeItemFields,
  createItem: createItem,
  stats: stats,
  backfillHashes: backfillHashes,
  backfillMediaDates: backfillMediaDates,
  diskFree: diskFree
};