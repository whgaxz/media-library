#!/usr/bin/env node
/**
 * artdb-sync —— 本地图档资料库 <-> 服务器图档资料库 的双向同步工具
 *
 * 设计原则：
 *   1. 完全离线可用：本地库本身不需要它，只有「想跟服务器交换」时才跑。
 *   2. 零依赖：只用 node 内置模块，Node >= 18。
 *   3. 幂等：按 sha256 判断是否已存在，重复跑不会产出重复条目。
 *
 * 用法：
 *   node sync.js status                 # 看本地/服务器健康状况与条目数
 *   node sync.js push --project 通用素材  # 把本地该项目下的资料推到服务器
 *   node sync.js push --all             # 推全部（慎用）
 *   node sync.js pull --project 通用素材  # 把服务器该项目下的资料拉到本地
 *   node sync.js pull --all
 *   附加参数：--dry 只看不做；--limit 20 限量
 *
 * 配置（三选一，优先级从高到低）：
 *   --url / --token 参数
 *   环境变量 ARTDB_URL / ARTDB_TOKEN
 *   同目录 .sync-config.json：{ "remoteUrl": "...", "token": "...", "projects": ["通用素材"] }
 */

'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');

const KIT_DIR = __dirname;
const STATE_FILE = path.join(KIT_DIR, '.sync-state.json');

/* ---------- 配置 ---------- */

function readJsonSafe(p, fallback) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    return fallback;
  }
}

const cfgFile = readJsonSafe(path.join(KIT_DIR, '.sync-config.json'), {});
const argv = process.argv.slice(2);
const cmd = (argv[0] || '').toLowerCase();

function flag(name) {
  const i = argv.indexOf('--' + name);
  return i === -1 ? null : (argv[i + 1] && argv[i + 1].indexOf('--') !== 0 ? argv[i + 1] : true);
}
function has(name) {
  return argv.indexOf('--' + name) !== -1;
}

const REMOTE = String(flag('url') || process.env.ARTDB_URL || cfgFile.remoteUrl || '').replace(/\/+$/, '');
const TOKEN = String(flag('token') || process.env.ARTDB_TOKEN || cfgFile.token || '');
const LOCAL = String(flag('local') || process.env.ARTDB_LOCAL || cfgFile.localUrl || 'http://127.0.0.1:18190').replace(/\/+$/, '');
const DATA_DIR = path.resolve(KIT_DIR, process.env.DATA_DIR || './data');
const MEDIA_DIR = path.resolve(KIT_DIR, process.env.MEDIA_DIR || './media');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const DRY = has('dry');
const LIMIT = Number(flag('limit') || 0) || 0;

function projectsArg() {
  const p = flag('project');
  if (has('all')) return null;
  if (p && p !== true) return String(p).split(',').map(function (s) { return s.trim(); }).filter(Boolean);
  if (Array.isArray(cfgFile.projects) && cfgFile.projects.length) return cfgFile.projects;
  return null;
}

/* ---------- HTTP ---------- */

function request(base, method, pathName, opts) {
  return new Promise(function (resolve, reject) {
    const o = opts || {};
    let u;
    try {
      u = new URL(base + pathName);
    } catch (e) {
      return reject(new Error('地址不合法：' + base + pathName));
    }
    const isHttps = u.protocol === 'https:';
    const lib = isHttps ? https : http;
    const headers = Object.assign({}, o.headers || {});
    if (o.token) headers['Authorization'] = 'Bearer ' + o.token;
    let body = o.body;
    if (o.json !== undefined) {
      body = Buffer.from(JSON.stringify(o.json), 'utf8');
      headers['Content-Type'] = 'application/json';
    }
    if (body) headers['Content-Length'] = Buffer.byteLength(body);
    const req = lib.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (isHttps ? 443 : 80),
      method: method,
      path: u.pathname + u.search,
      headers: headers,
      timeout: o.timeout || 120000
    }, function (res) {
      const chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        const buf = Buffer.concat(chunks);
        let data = null;
        const ct = String(res.headers['content-type'] || '');
        if (ct.indexOf('json') !== -1 || buf.length < 2000000 && buf[0] === 0x7b) {
          try { data = JSON.parse(buf.toString('utf8')); } catch (e) { data = null; }
        }
        resolve({ status: res.statusCode, headers: res.headers, buf: buf, data: data });
      });
    });
    req.on('timeout', function () { req.destroy(new Error('请求超时')); });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/** 统一调用：失败时抛出带服务端 error 文本的异常 */
async function api(base, method, p, opts) {
  const r = await request(base, method, p, opts || {});
  if (r.status >= 400) {
    const msg = (r.data && (r.data.error || r.data.message)) || ('HTTP ' + r.status);
    const err = new Error(msg);
    err.status = r.status;
    err.data = r.data;
    throw err;
  }
  return r.data || {};
}

/* ---------- 本地库（直接读 db.json，不需要本地服务在跑） ---------- */

function readLocalDB() {
  const db = readJsonSafe(DB_FILE, null);
  if (!db || !Array.isArray(db.categories) || !Array.isArray(db.items)) {
    throw new Error('本地库还没初始化：' + DB_FILE + '\n先把本地库启动一次（start-local.cmd / start-local.sh），它会自动建库。');
  }
  return db;
}

function pathMap(categories) {
  const byId = {};
  categories.forEach(function (c) { byId[c.id] = c; });
  const out = {};
  categories.forEach(function (c) {
    const names = [];
    let cur = c;
    let guard = 0;
    while (cur && guard++ < 32) {
      names.unshift(cur.name);
      cur = cur.parentId ? byId[cur.parentId] : null;
    }
    out[names.join('/')] = c.id;
  });
  return out;
}

/* ---------- 分类对齐（按名字路径，不依赖 id） ---------- */

async function remoteState(fields) {
  return api(REMOTE, 'GET', '/api/state?fields=' + encodeURIComponent(fields || 'id') + '&since=2999-01-01T00:00:00Z', { token: TOKEN });
}

async function ensureRemoteCategory(remoteCats, localCats, localId) {
  const localPath = pathMap(localCats);
  const remotePath = pathMap(remoteCats);
  let wanted = null;
  Object.keys(localPath).forEach(function (p) { if (localPath[p] === localId) wanted = p; });
  if (!wanted) return null;
  if (remotePath[wanted]) return remotePath[wanted];
  // 逐级创建 /图片 → /图片/人物 → /图片/人物/女
  const segs = wanted.split('/');
  let parentId = null;
  let curPath = '';
  for (let i = 0; i < segs.length; i++) {
    curPath = curPath ? curPath + '/' + segs[i] : segs[i];
    if (remotePath[curPath]) {
      parentId = remotePath[curPath];
      continue;
    }
    const created = await api(REMOTE, 'POST', '/api/categories', { token: TOKEN, json: { name: segs[i], parentId: parentId } });
    parentId = created.category.id;
    remoteCats.push(created.category);
    remotePath[curPath] = parentId;
  }
  return parentId;
}

/* ---------- 上传下载 ---------- */

function b64Name(name) {
  return Buffer.from(String(name), 'utf8').toString('base64url');
}

function mediaAbs(rel) {
  const clean = String(rel || '').replace(/^\/media\//, '');
  if (!clean || clean.indexOf('..') !== -1) return null;
  return path.join(MEDIA_DIR, clean);
}

function extOf(file) {
  const m = /\.[A-Za-z0-9]{1,6}$/.exec(String(file || ''));
  return m ? m[0] : '';
}

/** 把本地文件推到目标库，返回 {file, hash, reused, mediaType} */
async function uploadTo(base, token, fileRel, title) {
  const abs = mediaAbs(fileRel);
  if (!abs || !fs.existsSync(abs)) throw new Error('本地媒体文件缺失：' + fileRel);
  const buf = fs.readFileSync(abs);
  const name = (String(title || 'file').replace(/[\\/:*?"<>|\r\n]/g, ' ').trim().slice(0, 80) || 'file') + extOf(fileRel);
  const r = await request(base, 'PUT', '/api/upload', {
    token: token,
    headers: { 'x-file-name-b64': b64Name(name) },
    body: buf,
    timeout: 600000
  });
  if (r.status >= 400) throw new Error((r.data && r.data.error) || ('上传失败 HTTP ' + r.status));
  return r.data;
}

/* ---------- push ---------- */

async function push() {
  const wanted = projectsArg();
  const db = readLocalDB();
  const state = readJsonSafe(STATE_FILE, { pushed: {}, pulled: {} });
  state.pushed = state.pushed || {};
  let list = db.items.filter(function (it) {
    if (!it.file || String(it.file).indexOf('/media/') !== 0) return false;
    if (!wanted) return true;
    return wanted.indexOf(String(it.project || '')) !== -1;
  });
  if (LIMIT) list = list.slice(0, LIMIT);
  console.log('本地待检查 ' + list.length + ' 条' + (wanted ? '（项目：' + wanted.join('、') + '）' : '（全部）'));

  const rs = await remoteState('id');
  let remoteCats = rs.categories || [];
  const remoteHash = {};
  (rs.items || []).forEach(function (it) { if (it.hash) remoteHash[it.hash] = it.id; });

  let pushed = 0, skipped = 0, reused = 0, failed = 0;
  for (let i = 0; i < list.length; i++) {
    const it = list[i];
    const tag = '[' + (i + 1) + '/' + list.length + '] ' + (it.title || it.id);
    const known = state.pushed[it.id];
    if (known && known.hash && known.hash === it.hash) { skipped++; console.log('  跳过（已同步）' + tag); continue; }
    if (DRY) { console.log('  [dry] 会上传：' + tag); continue; }
    try {
      const up = await uploadTo(REMOTE, TOKEN, it.file, it.title);
      const hash = up.hash || it.hash || null;
      const catId = await ensureRemoteCategory(remoteCats, db.categories, it.categoryId);
      const body = {
        title: it.title,
        categoryId: catId,
        tags: it.tags || [],
        desc: it.desc || '',
        source: it.source || '',
        project: String(it.project || ''),
        mediaType: it.mediaType,
        file: up.file,
        fileSize: up.size || it.fileSize || 0,
        hash: hash,
        mediaDate: it.mediaDate || null
      };
      ['model', 'prompt', 'negativePrompt', 'seed', 'sampler', 'steps', 'params', 'duration'].forEach(function (k) {
        if (it[k] !== undefined && it[k] !== null && it[k] !== '') body[k] = it[k];
      });
      const res = await api(REMOTE, 'POST', '/api/items', { token: TOKEN, json: body });
      const remoteItem = res.item || null;
      if (res.reused) reused++;
      state.pushed[it.id] = { remoteId: remoteItem && remoteItem.id, hash: hash, at: new Date().toISOString() };
      pushed++;
      console.log('  OK ' + tag + (res.reused ? '（复用服务器已有条目 ' + (remoteItem && remoteItem.id) + '）' : ' → ' + (remoteItem && remoteItem.id)));
    } catch (e) {
      failed++;
      console.log('  失败 ' + tag + '：' + e.message);
    }
  }
  if (!DRY) fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  console.log('推送完成：新增 ' + pushed + '，复用 ' + reused + '，跳过 ' + skipped + '，失败 ' + failed);
}

/* ---------- pull ---------- */

async function pull() {
  const wanted = projectsArg();
  const db = readLocalDB();
  const state = readJsonSafe(STATE_FILE, { pushed: {}, pulled: {} });
  state.pulled = state.pulled || {};
  const localHash = {};
  db.items.forEach(function (it) { if (it.hash) localHash[it.hash] = it.id; });
  const localCats = db.categories;

  const rs = await api(REMOTE, 'GET', '/api/state', { token: TOKEN, timeout: 300000 });
  let list = (rs.items || []).filter(function (it) {
    if (!it.file) return false;
    if (!wanted) return true;
    return wanted.indexOf(String(it.project || '')) !== -1;
  });
  if (LIMIT) list = list.slice(0, LIMIT);
  console.log('服务器待检查 ' + list.length + ' 条' + (wanted ? '（项目：' + wanted.join('、') + '）' : '（全部）'));

  const remoteById = {};
  (rs.categories || []).forEach(function (c) { remoteById[c.id] = c; });
  const remotePathOf = function (id) {
    const names = [];
    let cur = remoteById[id];
    let guard = 0;
    while (cur && guard++ < 32) { names.unshift(cur.name); cur = cur.parentId ? remoteById[cur.parentId] : null; }
    return names.join('/');
  };
  const localPath = pathMap(localCats);

  async function ensureLocalCategory(remoteCatId) {
    const p = remotePathOf(remoteCatId);
    if (!p) return 'cat_other';
    if (localPath[p]) return localPath[p];
    const segs = p.split('/');
    let parentId = null;
    let curPath = '';
    let id = null;
    for (let i = 0; i < segs.length; i++) {
      curPath = curPath ? curPath + '/' + segs[i] : segs[i];
      if (localPath[curPath]) { parentId = localPath[curPath]; id = parentId; continue; }
      const created = await api(LOCAL, 'POST', '/api/categories', { json: { name: segs[i], parentId: parentId } });
      id = created.category.id;
      localCats.push(created.category);
      localPath[curPath] = id;
      parentId = id;
    }
    return id;
  }

  let pulled = 0, skipped = 0, failed = 0;
  for (let i = 0; i < list.length; i++) {
    const it = list[i];
    const tag = '[' + (i + 1) + '/' + list.length + '] ' + (it.title || it.id);
    if (it.hash && localHash[it.hash]) { skipped++; console.log('  跳过（本地已有）' + tag); continue; }
    if (state.pulled[it.id] && state.pulled[it.id].localId) { skipped++; console.log('  跳过（已拉过）' + tag); continue; }
    if (DRY) { console.log('  [dry] 会下载：' + tag); continue; }
    try {
      const r = await request(REMOTE, 'GET', it.file, { token: TOKEN, timeout: 600000 });
      if (r.status >= 400) throw new Error('下载失败 HTTP ' + r.status);
      const name = (String(it.title || 'file').replace(/[\\/:*?"<>|\r\n]/g, ' ').trim().slice(0, 80) || 'file') + extOf(it.file);
      const up = await request(LOCAL, 'PUT', '/api/upload', {
        headers: { 'x-file-name-b64': b64Name(name) },
        body: r.buf,
        timeout: 600000
      });
      if (up.status >= 400) throw new Error((up.data && up.data.error) || ('本地入库失败 HTTP ' + up.status));
      const catId = await ensureLocalCategory(it.categoryId || 'cat_other');
      const body = {
        title: it.title,
        categoryId: catId,
        tags: it.tags || [],
        desc: it.desc || '',
        source: it.source || '',
        project: String(it.project || ''),
        mediaType: it.mediaType,
        file: up.data.file,
        fileSize: up.data.size || it.fileSize || 0,
        hash: up.data.hash || it.hash,
        mediaDate: it.mediaDate || null
      };
      ['model', 'prompt', 'negativePrompt', 'seed', 'sampler', 'steps', 'params', 'duration'].forEach(function (k) {
        if (it[k] !== undefined && it[k] !== null && it[k] !== '') body[k] = it[k];
      });
      const res = await api(LOCAL, 'POST', '/api/items', { json: body });
      state.pulled[it.id] = { localId: res.item && res.item.id, hash: up.data.hash || it.hash, at: new Date().toISOString() };
      pulled++;
      console.log('  OK ' + tag + ' → ' + (res.item && res.item.id));
    } catch (e) {
      failed++;
      console.log('  失败 ' + tag + '：' + e.message);
    }
  }
  if (!DRY) fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  console.log('拉取完成：新增 ' + pulled + '，跳过 ' + skipped + '，失败 ' + failed);
}

/* ---------- status ---------- */

async function status() {
  const out = {};
  try {
    const local = await api(LOCAL, 'GET', '/api/health');
    out.本地 = { 地址: LOCAL, 版本: local.version, 条目: local.items, 分类: local.categories, 媒体: local.mediaBytes };
  } catch (e) {
    out.本地 = { 地址: LOCAL, 状态: '未启动（先跑 start-local）', 错误: e.message };
  }
  if (!REMOTE) {
    out.服务器 = { 状态: '未配置 ARTDB_URL / .sync-config.json' };
  } else {
    try {
      const r = await api(REMOTE, 'GET', '/api/health');
      out.服务器 = { 地址: REMOTE, 版本: r.version, 条目: r.items, 分类: r.categories, 媒体: r.mediaBytes };
    } catch (e) {
      out.服务器 = { 地址: REMOTE, 状态: '连不上', 错误: e.message };
    }
  }
  const st = readJsonSafe(STATE_FILE, { pushed: {}, pulled: {} });
  out.同步记录 = { 已推送: Object.keys(st.pushed || {}).length, 已拉取: Object.keys(st.pulled || {}).length };
  console.log(JSON.stringify(out, null, 2));
}

/* ---------- 入口 ---------- */

(async function main() {
  try {
    if (cmd === 'push') {
      if (!REMOTE || !TOKEN) throw new Error('缺少服务器地址或 token：设 ARTDB_URL + ARTDB_TOKEN，或写 .sync-config.json');
      await push();
    } else if (cmd === 'pull') {
      if (!REMOTE || !TOKEN) throw new Error('缺少服务器地址或 token：设 ARTDB_URL + ARTDB_TOKEN，或写 .sync-config.json');
      await pull();
    } else if (cmd === 'status' || cmd === '') {
      await status();
    } else {
      console.log('用法：\n  node sync.js status\n  node sync.js push --project 项目名 [--dry] [--limit 20]\n  node sync.js pull --project 项目名 [--all] [--dry]');
    }
  } catch (e) {
    console.error('出错：' + e.message);
    process.exitCode = 1;
  }
})();
