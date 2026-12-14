#!/usr/bin/env node
'use strict';
/**
 * artdb-cli.js —— 图档资料库多 AI 客户端（零依赖，Node 18+）
 * 环境变量：
 *   ARTDB_URL    默认 https://artdb.anwhgao.cc.cd
 *   ARTDB_TOKEN  你自己的 Bearer Token（每人一个，别共用）
 * 命令：
 *   health
 *   cats
 *   ls   [--type image|video|audio|text] [--q 词] [--project 项目] [--limit N]
 *   put  <文件> [--cat cat_images|图片] [--title 名称] [--tags a,b] [--project 项目] [--month 2026-12] [--desc 说明]
 *   get  <id 或名称片段> [--out 目录]
 *   rm   <id...> --yes
 *   backup [--out 文件名]
 */
const fs = require('fs');
const path = require('path');

const BASE = (process.env.ARTDB_URL || 'https://artdb.anwhgao.cc.cd').replace(/\/+$/, '');
const TOKEN = process.env.ARTDB_TOKEN || '';

const CAT_ALIAS = {
  '图片': 'cat_images', '图像': 'cat_images', image: 'cat_images',
  '视频': 'cat_videos', video: 'cat_videos',
  '音频': 'cat_audios', audio: 'cat_audios',
  '文本': 'cat_texts', text: 'cat_texts',
  '其他': 'cat_other', other: 'cat_other'
};
const TYPE_CAT = { image: 'cat_images', video: 'cat_videos', audio: 'cat_audios', text: 'cat_texts' };

function die(msg) { console.error('错误：' + msg); process.exit(2); }
function human(n) {
  n = Number(n) || 0;
  if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
  return n + ' B';
}
function parseArgs(argv) {
  const out = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.slice(0, 2) === '--') {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.slice(0, 2) === '--') out.flags[k] = true;
      else { out.flags[k] = next; i++; }
    } else out._.push(a);
  }
  return out;
}
async function api(p, opts) {
  const o = Object.assign({}, opts || {});
  o.headers = Object.assign({ Authorization: 'Bearer ' + TOKEN }, o.headers || {});
  const r = await fetch(BASE + p, o);
  const ct = String(r.headers.get('content-type') || '');
  const body = ct.indexOf('json') !== -1 ? await r.json() : await r.text();
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + p + ' · ' + (body && (body.error || String(body).slice(0, 200))));
  return body;
}
function catId(flag, mediaType) {
  if (!flag || flag === true) return TYPE_CAT[mediaType] || 'cat_other';
  if (/^cat_/.test(flag)) return flag;
  return CAT_ALIAS[flag] || TYPE_CAT[mediaType] || 'cat_other';
}
function need() { if (!TOKEN) die('请先设置环境变量 ARTDB_TOKEN（你自己的 token，别用别人的）'); }

async function main() {
  const cmd = process.argv[2];
  const args = parseArgs(process.argv.slice(3));
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].replace(/^#!.*\n/, '').replace(/\/\*\*?/g, '').trim());
    return;
  }
  if (cmd === 'health') {
    const h = await api('/api/health');
    console.log(JSON.stringify(h, null, 1));
    return;
  }
  need();
  if (cmd === 'cats') {
    const s = await api('/api/state');
    (s.categories || []).forEach(function (c) { console.log(c.id + '  ' + c.name + (c.parentId ? '  (父 ' + c.parentId + ')' : '')); });
    return;
  }
  if (cmd === 'ls') {
    const s = await api('/api/state');
    let items = s.items || [];
    if (args.flags.type) items = items.filter(function (it) { return it.mediaType === args.flags.type; });
    if (args.flags.project) items = items.filter(function (it) { return (it.project || '') === args.flags.project; });
    if (args.flags.q) {
      const q = String(args.flags.q).toLowerCase();
      items = items.filter(function (it) {
        return [it.title, it.desc, (it.tags || []).join(' '), it.project].join(' ').toLowerCase().indexOf(q) !== -1;
      });
    }
    const limit = Number(args.flags.limit || 0);
    if (limit > 0) items = items.slice(0, limit);
    items.forEach(function (it) {
      console.log([
        it.id,
        (it.mediaType || '?').padEnd(5),
        human(it.fileSize),
        (it.project || '-').padEnd(10),
        (it.tags || []).join(','),
        it.title
      ].join(' | '));
    });
    console.log('— 共 ' + items.length + ' 条 / 库内 ' + (s.items || []).length + ' 条');
    return;
  }
  if (cmd === 'put') {
    const file = args._[0];
    if (!file) die('用法：put <文件> [--cat 图片] [--title 名称]');
    if (!fs.existsSync(file)) die('文件不存在：' + file);
    const buf = fs.readFileSync(file);
    const abs = path.resolve(file);
    const raw = path.basename(abs);
    const headerName = /^[\x20-\x7e]+$/.test(raw) ? raw : encodeURIComponent(raw);
    const up = await api('/api/upload', { method: 'PUT', body: buf, headers: { 'x-file-name': headerName } });
    if (up.duplicates && up.duplicates.length) {
      console.log('注意：库内已有相同内容 ' + JSON.stringify(up.duplicates));
    }
    const body = {
      title: (args.flags.title && args.flags.title !== true) ? String(args.flags.title) : raw.replace(/\.[^.]+$/, ''),
      categoryId: catId(args.flags.cat, up.mediaType),
      file: up.file,
      mediaType: up.mediaType,
      hash: up.hash,
      tags: (args.flags.tags && args.flags.tags !== true) ? String(args.flags.tags).split(/[,，]/).map(function (t) { return t.trim(); }).filter(Boolean) : [],
      project: (args.flags.project && args.flags.project !== true) ? String(args.flags.project) : '',
      month: (args.flags.month && args.flags.month !== true) ? String(args.flags.month) : '',
      desc: (args.flags.desc && args.flags.desc !== true) ? String(args.flags.desc) : ''
    };
    const res = await api('/api/items', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    console.log('已入库 ' + res.item.id + ' · ' + res.item.title + ' · ' + up.file + ' · ' + human(up.size));
    return;
  }
  if (cmd === 'get') {
    const key = args._[0];
    if (!key) die('用法：get <id 或名称片段> [--out 目录]');
    const s = await api('/api/state');
    const items = s.items || [];
    let it = items.filter(function (x) { return x.id === key; })[0];
    if (!it) {
      const hits = items.filter(function (x) { return String(x.title || '').indexOf(key) !== -1; });
      if (hits.length > 1) die('匹配到 ' + hits.length + ' 条，请用 id：' + hits.slice(0, 5).map(function (x) { return x.id; }).join(' '));
      it = hits[0];
    }
    if (!it) die('没找到：' + key);
    const outDir = (args.flags.out && args.flags.out !== true) ? String(args.flags.out) : '.';
    fs.mkdirSync(outDir, { recursive: true });
    const ext = path.extname(it.file || '');
    const safe = String(it.title || it.id).replace(/[\\/:*?"<>|]/g, '_').slice(0, 120);
    const dest = path.join(outDir, safe + (ext || ''));
    if (/^https?:/i.test(it.file || '')) {
      console.log('远程地址（未下载）：' + it.file);
      return;
    }
    const url = BASE + it.file + '?token=' + encodeURIComponent(TOKEN);
    const r = await fetch(url);
    if (!r.ok) die('下载失败 HTTP ' + r.status);
    const arrayBuf = await r.arrayBuffer();
    fs.writeFileSync(dest, Buffer.from(arrayBuf));
    console.log('已下载 ' + dest + ' · ' + human(arrayBuf.byteLength));
    return;
  }
  if (cmd === 'rm') {
    const ids = args._.filter(function (x) { return x !== '--yes'; });
    if (!ids.length) die('用法：rm <id...> --yes');
    if (!args.flags.yes) die('删除不可恢复，确认请加 --yes');
    const res = await api('/api/items/batch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: ids, action: 'delete' })
    });
    console.log('已删除 ' + (res.deleted || ids.length) + ' 条');
    return;
  }
  if (cmd === 'backup') {
    const r = await fetch(BASE + '/api/backup', { headers: { Authorization: 'Bearer ' + TOKEN } });
    if (!r.ok) die('备份失败 HTTP ' + r.status);
    const buf = Buffer.from(await r.arrayBuffer());
    const name = (args.flags.out && args.flags.out !== true) ? String(args.flags.out)
      : 'artdb-backup-' + new Date().toISOString().replace(/[:.]/g, '-') + '.tar';
    fs.writeFileSync(name, buf);
    console.log('已保存 ' + path.resolve(name) + ' · ' + human(buf.length));
    return;
  }
  die('未知命令：' + cmd);
}
main().catch(function (e) { console.error('失败：' + e.message); process.exit(1); });
