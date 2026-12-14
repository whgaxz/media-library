#!/usr/bin/env node
'use strict';
/**
 * 图档资料库 · 命令行（零依赖，直接读写本地库，不需要起服务）
 *
 *   node cli.js list [--project X] [--type image|video|audio|text] [--month 2026-12]
 *                    [--cat cat_images] [--tag 临时] [--q 关键词] [--limit 20] [--json]
 *   node cli.js get <id|序号>
 *   node cli.js path <id>                 输出媒体文件绝对路径
 *   node cli.js add --file <路径> --title <标题> [--cat cat_images] [--project X]
 *                    [--tags a,b] [--date 2026-12] [--source X] [--desc X] [--reuse]
 *   node cli.js rm <id> [--yes]           删除条目并清理无引用文件（默认只预览）
 *   node cli.js clean --tag 临时 [--project X] [--month YYYY-MM] [--yes]
 *   node cli.js stats
 *   node cli.js snapshot                  重新生成 数据库快照.html
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./lib/store');

const ARG = process.argv.slice(2);
const CMD = ARG[0] || 'help';
const opts = {};
const positional = [];
for (let i = 1; i < ARG.length; i++) {
  const a = ARG[i];
  if (a.startsWith('--')) {
    const k = a.slice(2);
    const v = ARG[i + 1] && !ARG[i + 1].startsWith('--') ? ARG[++i] : true;
    opts[k] = v;
  } else positional.push(a);
}

function fmtBytes(n) {
  n = Number(n) || 0;
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0, v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return (i ? v.toFixed(1) : v) + ' ' + u[i];
}
function need(cond, msg) { if (!cond) { console.error('错误：' + msg); process.exit(2); } }
function loadDB() {
  need(fs.existsSync(store.DB_FILE), '库不存在（' + store.DB_FILE + '），先运行一次 node server.js 初始化');
  return store.readDB();
}
function catPath(db, id) {
  const m = new Map(db.categories.map(c => [c.id, c]));
  const p = []; let c = m.get(id), g = 0;
  while (c && g++ < 20) { p.unshift(c.name); c = m.get(c.parentId); }
  return p.join(' / ') || '未分类';
}
function descendants(db, rootId) {
  const out = new Set([rootId]);
  let ch = true;
  while (ch) {
    ch = false;
    db.categories.forEach(c => { if (out.has(c.parentId) && !out.has(c.id)) { out.add(c.id); ch = true; } });
  }
  return out;
}
function filterItems(db) {
  let list = db.items.slice();
  if (opts.cat) { const ids = descendants(db, String(opts.cat)); list = list.filter(i => ids.has(i.categoryId)); }
  if (opts.type) list = list.filter(i => (i.mediaType || 'image') === String(opts.type));
  if (opts.project) list = list.filter(i => (i.project || '') === String(opts.project));
  if (opts.month) list = list.filter(i => (i.mediaDate || '') === String(opts.month));
  if (opts.tag) list = list.filter(i => (i.tags || []).indexOf(String(opts.tag)) !== -1);
  if (opts.q) {
    const q = String(opts.q).toLowerCase();
    list = list.filter(i => [i.title, (i.tags || []).join(' '), i.desc || '', i.source || '', i.project || ''].join(' ').toLowerCase().indexOf(q) !== -1);
  }
  list.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  const lim = Number(opts.limit) > 0 ? Number(opts.limit) : 0;
  return lim ? list.slice(0, lim) : list;
}
function outList(db, list, asJson) {
  if (asJson) {
    console.log(JSON.stringify(list.map(i => ({
      id: i.id, title: i.title, mediaType: i.mediaType || 'image', project: i.project || '',
      mediaDate: i.mediaDate || '', category: catPath(db, i.categoryId),
      fileSize: i.fileSize, tags: i.tags, file: i.file, source: i.source
    })), null, 2));
    return;
  }
  if (!list.length) { console.log('（无匹配）'); return; }
  list.forEach((i, n) => {
    console.log(
      String(n + 1).padStart(2) + '. [' + (i.mediaType || 'image') + '] ' + i.title +
      '\n    ' + (i.project || '未归项目') + ' | ' + catPath(db, i.categoryId) + ' | ' + (i.mediaDate || '—') +
      ' | ' + fmtBytes(i.fileSize) + ' | ' + (i.tags || []).join(',') +
      '\n    ' + i.id + (i.file ? '  ' + i.file : '')
    );
  });
  console.log('共 ' + list.length + ' 条');
}

if (CMD === 'list' || CMD === 'ls') {
  const db = loadDB();
  outList(db, filterItems(db), !!opts.json || !!opts.j);
} else if (CMD === 'get') {
  const db = loadDB();
  const key = positional[0];
  need(key, '用法：node cli.js get <id|序号>');
  let it = db.items.find(i => i.id === key);
  if (!it && /^\d+$/.test(key)) {
    const list = filterItems(db);
    it = list[Number(key) - 1];
  }
  need(it, '找不到条目：' + key);
  console.log(JSON.stringify({
    id: it.id, title: it.title, project: it.project || '', category: catPath(db, it.categoryId),
    mediaType: it.mediaType || 'image', mediaDate: it.mediaDate || '', fileSize: it.fileSize,
    tags: it.tags, source: it.source, desc: it.desc, file: it.file, thumb: it.thumb, hash: it.hash,
    createdAt: it.createdAt, updatedAt: it.updatedAt
  }, null, 2));
} else if (CMD === 'path') {
  const db = loadDB();
  const it = db.items.find(i => i.id === positional[0]);
  need(it, '找不到条目：' + positional[0]);
  const abs = store.resolveMedia(it.file);
  need(abs && fs.existsSync(abs), '文件不存在：' + it.file);
  console.log(abs);
} else if (CMD === 'add') {
  need(opts.file && opts.title, '用法：node cli.js add --file <路径> --title <标题> [--cat cat_images]');
  const src = path.resolve(String(opts.file));
  need(fs.existsSync(src), '源文件不存在：' + src);
  const db = loadDB();
  const ext = path.extname(src).toLowerCase();
  need(store.allowedExt(src), '不支持的文件类型：' + (ext || '无扩展名'));
  const buf = fs.readFileSync(src);
  const hash = crypto.createHash('sha256').update(buf).digest('hex');
  const dup = db.items.find(i => i.hash === hash);
  if (dup) {
    console.log('已存在相同文件（hash 相同）：' + dup.id + ' ' + dup.title);
    if (opts.reuse) {
      const it = store.createItem(db, {
        title: String(opts.title), categoryId: String(opts.cat || 'cat_other'),
        project: opts.project, tags: opts.tags, desc: opts.desc, source: opts.source || 'CLI 入库',
        file: dup.file, mediaType: dup.mediaType, fileSize: dup.fileSize, hash: hash,
        mediaDate: opts.date
      });
      store.writeDB(db);
      console.log('已复用已有文件建条目：' + it.id);
    } else {
      console.log('加 --reuse 可复用同一文件另建条目；否则不做处理。');
    }
    process.exit(0);
  }
  store.ensureDirs();
  const stem = String(opts.title).replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 60) || 'file';
  const name = stem + '-' + crypto.randomBytes(4).toString('hex') + ext;
  fs.copyFileSync(src, path.join(store.MEDIA_DIR, name));
  const it = store.createItem(db, {
    title: String(opts.title), categoryId: String(opts.cat || 'cat_other'),
    project: opts.project, tags: opts.tags, desc: opts.desc, source: opts.source || 'CLI 入库',
    file: '/media/' + name, mediaType: store.mediaTypeOf(name), fileSize: buf.length, hash: hash,
    mediaDate: opts.date
  });
  store.writeDB(db);
  console.log('已入库：' + it.id + '  ' + it.mediaType + '  ' + fmtBytes(it.fileSize) + '  ' + it.file);
  console.log('提示：CLI 不生成缩略图，网页端会用原图显示。');
} else if (CMD === 'rm') {
  const db = loadDB();
  const id = positional[0];
  need(id, '用法：node cli.js rm <id> [--yes]');
  const it = db.items.find(i => i.id === id);
  need(it, '找不到条目：' + id);
  console.log('将删除：' + it.title + '（' + it.id + '，' + (it.file || '') + '）');
  if (!opts.yes) { console.log('确认删除请加 --yes'); process.exit(0); }
  const released = [it.file, it.img, it.thumb, it.poster].filter((u, i, a) => u && a.indexOf(u) === i);
  db.items = db.items.filter(x => x.id !== id);
  store.writeDB(db);
  released.forEach(u => store.removeMediaIfUnused(db, u));
  console.log('已删除，并清理无引用文件。');
} else if (CMD === 'clean') {
  const db = loadDB();
  need(opts.tag || opts.project || opts.month, '至少给一个条件：--tag / --project / --month');
  const list = filterItems(db);
  need(list.length, '没有匹配的条目');
  list.forEach((i, n) => console.log(String(n + 1).padStart(2) + '. ' + i.title + '  ' + i.id + '  ' + (i.tags || []).join(',')));
  console.log('共 ' + list.length + ' 条待清理');
  if (!opts.yes) { console.log('预览模式，确认执行请加 --yes'); process.exit(0); }
  let done = 0;
  list.forEach(i => {
    const d = store.readDB();
    const cur = d.items.find(x => x.id === i.id);
    if (!cur) return;
    const released = [cur.file, cur.img, cur.thumb, cur.poster].filter((u, k, a) => u && a.indexOf(u) === k);
    d.items = d.items.filter(x => x.id !== i.id);
    store.writeDB(d);
    released.forEach(u => store.removeMediaIfUnused(d, u));
    done++;
  });
  console.log('已清理 ' + done + ' 条。');
} else if (CMD === 'stats') {
  const db = loadDB();
  const by = (key) => {
    const m = new Map();
    db.items.forEach(i => { const k = key(i) || '—'; m.set(k, (m.get(k) || 0) + 1); });
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  };
  const bytes = db.items.reduce((s, i) => s + (Number(i.fileSize) || 0), 0);
  console.log('条目 ' + db.items.length + ' | 分类 ' + db.categories.length + ' | 媒体 ' + fmtBytes(bytes));
  console.log('\n按类型：' + by(i => i.mediaType || 'image').map(([k, v]) => k + ' ' + v).join('  '));
  console.log('按项目：' + by(i => i.project || '未归项目').map(([k, v]) => k + ' ' + v).join('  '));
  console.log('按年月：' + by(i => i.mediaDate).map(([k, v]) => k + ' ' + v).join('  '));
  try { const s = fs.statfsSync(store.DATA_DIR); console.log('\n磁盘剩余：' + fmtBytes(s.bavail * s.bsize)); } catch (e) {}
} else if (CMD === 'snapshot') {
  const db = loadDB();
  const tplPath = path.join(__dirname, 'scripts', 'snapshot.tpl.html');
  need(fs.existsSync(tplPath), '缺少模板：' + tplPath);
  const tpl = fs.readFileSync(tplPath, 'utf8');
  const items = db.items.map(it => {
    const o = Object.assign({}, it);
    if ((it.file || '').startsWith('/media/')) {
      o.relFile = it.file.slice(1);
      if (it.mediaType === 'text') {
        const p = store.resolveMedia(it.file);
        try { o.textBody = p ? fs.readFileSync(p, 'utf8').slice(0, 200000) : ''; } catch (e) { o.textBody = ''; }
      }
    }
    if ((it.thumb || '').startsWith('/media/')) o.relThumb = it.thumb.slice(1);
    if ((it.poster || '').startsWith('/media/')) o.relPoster = it.poster.slice(1);
    return o;
  });
  const data = {
    generatedAt: new Date().toISOString().slice(0, 16).replace('T', ' '),
    categories: db.categories,
    items,
    stats: { items: items.length, categories: db.categories.length, bytes: items.reduce((s, i) => s + (Number(i.fileSize) || 0), 0) }
  };
  const html = tpl.replace('__DATA__', JSON.stringify(data));
  const outPath = path.join(store.ROOT, '数据库快照.html');
  fs.writeFileSync(outPath, html, 'utf8');
  console.log('已生成：' + outPath + '（' + (html.length / 1024).toFixed(1) + ' KB，' + items.length + ' 条）');
} else {
  console.log(`图档资料库 CLI

  node cli.js list [--project X] [--type image|video|audio|text] [--month 2026-12]
                   [--cat cat_images] [--tag 临时] [--q 关键词] [--limit 20] [--json]
  node cli.js get <id|序号>
  node cli.js path <id>                输出媒体绝对路径（便于直接引用/交付）
  node cli.js add --file <路径> --title <标题> [--cat cat_images] [--project X]
                   [--tags a,b] [--date 2026-12] [--source X] [--desc X] [--reuse]
  node cli.js rm <id> [--yes]
  node cli.js clean --tag 临时 [--project X] [--month YYYY-MM] [--yes]
  node cli.js stats
  node cli.js snapshot                 重新生成 数据库快照.html

示例：
  node cli.js list --project 图档资料库 --type image
  node cli.js list --q 四视图 --json
  node cli.js add --file ./a.png --title 新图 --cat cat_images --project 抽卡模拟器
  node cli.js clean --tag 临时            # 先预览
  node cli.js clean --tag 临时 --yes      # 执行
`);
}