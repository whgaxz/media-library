'use strict';

const $ = function (id) { return document.getElementById(id); };

const state = {
  categories: [],
  items: [],
  stats: { items: 0, categories: 0, recent: 0, lastUpdated: null, byType: {}, mediaBytes: 0, diskFree: null, diskTotal: null, version: 1 },
  currentCat: null,
  q: '',
  type: '',
  tag: '',
  sort: 'new',
  editingId: null,
  detailId: null,
  filtered: [],
  pending: null,
  dupList: [],
  batchRunning: false,
  view: 'category',
  timeYear: null,
  selected: new Set()
};

/* ---------- 基础工具 ---------- */

function esc(s) {
  return String(s === undefined || s === null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

async function api(path, opts) {
  opts = opts || {};
  const init = Object.assign({ method: 'GET' }, opts);
  init.headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
  const res = await fetch(path, init);
  let data = null;
  try { data = await res.json(); } catch (e) { data = { ok: false, error: '返回内容无法解析' }; }
  if (!res.ok || data.ok === false) throw new Error(data.error || ('请求失败（' + res.status + '）'));
  return data;
}

let toastTimer = null;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { el.classList.remove('show'); }, 2600);
}

function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '—';
  const p = function (n) { return String(n).padStart(2, '0'); };
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function fmtBytes(n) {
  if (n === null || n === undefined || n === '') return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0, v = Number(n);
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return (i === 0 ? v : v.toFixed(1)) + ' ' + u[i];
}

function fmtDur(sec) {
  if (!sec) return '—';
  const s = Math.round(sec);
  const m = Math.floor(s / 60);
  return m ? (m + ':' + String(s % 60).padStart(2, '0')) : (s + ' 秒');
}

function typeLabel(t) {
  return { image: '图片', video: '视频', audio: '音频', text: '文本' }[t || 'image'] || '图片';
}

function isImageFile(file) {
  return /^image\//i.test(file.type) && !/^image\/(gif|svg)/i.test(file.type);
}

/* ---------- 分类辅助 ---------- */

function catMap() {
  const m = new Map();
  state.categories.forEach(function (c) { m.set(c.id, c); });
  return m;
}

function childrenOf(id) {
  return state.categories.filter(function (c) { return (c.parentId || null) === id; });
}

function catPath(id) {
  const m = catMap();
  const names = [];
  let cur = id, guard = 0;
  while (cur && guard < 20) {
    const c = m.get(cur);
    if (!c) break;
    names.unshift(c.name);
    cur = c.parentId;
    guard++;
  }
  return names.join(' / ');
}

function descendantIds(id) {
  const out = [];
  const stack = [id];
  while (stack.length) {
    const cur = stack.pop();
    if (out.indexOf(cur) !== -1) continue;
    out.push(cur);
    childrenOf(cur).forEach(function (c) { stack.push(c.id); });
  }
  return out;
}

function countFor(id) {
  const ids = descendantIds(id);
  return state.items.filter(function (it) { return ids.indexOf(it.categoryId) !== -1; }).length;
}

function findItem(id) {
  return state.items.find(function (it) { return it.id === id; }) || null;
}

/* ---------- 渲染 ---------- */

function renderStats() {
  const s = state.stats;
  const by = s.byType || {};
  const img = (by.image || {}).count || 0;
  const vid = (by.video || {}).count || 0;
  const aud = (by.audio || {}).count || 0;
  const txt = (by.text || {}).count || 0;
  let disk = '';
  if (s.diskFree !== null && s.diskFree !== undefined) {
    const warn = s.diskFree !== null && s.diskFree < 3 * 1024 * 1024 * 1024;
    disk = '<span class="chip' + (warn ? ' chip-warn' : '') + '">剩余 <b>' + fmtBytes(s.diskFree) + '</b></span>';
  }
  $('stats').innerHTML =
    '<span class="chip"><b>' + (s.items || 0) + '</b>条资料</span>' +
    '<span class="chip">图 <b>' + img + '</b> ／ 视 <b>' + vid + '</b> ／ 音 <b>' + aud + '</b> ／ 文 <b>' + txt + '</b></span>' +
    '<span class="chip">占用 <b>' + fmtBytes(s.mediaBytes) + '</b></span>' + disk;
}

/* ---------- 分类树的折叠状态（localStorage 持久化） ---------- */
const COLLAPSE_KEY = 'artdb.collapsed.v1';
let collapsedCats = null;
let collapsedInit = false;

function depthOf(id) {
  let d = 0, cur = id, guard = 0;
  const m = catMap();
  while (cur && guard < 50) {
    const c = m.get(cur);
    if (!c) break;
    cur = c.parentId;
    if (cur) d++;
    guard++;
  }
  return d;
}

function loadCollapsed() {
  if (collapsedInit) return;
  // 分类数据未就绪时不要固化默认值（否则首次空树会把「全展开」存进 localStorage）
  if (!state.categories || !state.categories.length) { if (!collapsedCats) collapsedCats = new Set(); return; }
  collapsedInit = true;
  try {
    const raw = localStorage.getItem(COLLAPSE_KEY);
    if (raw) { collapsedCats = new Set(JSON.parse(raw)); return; }
  } catch (e) { /* 忽略 */ }
  collapsedCats = collapsedCats || new Set();
  // 首次：第 3 层及更深默认收起，根与二级展开
  collapsedCats = new Set();
  state.categories.forEach(function (c) {
    if (depthOf(c.id) >= 1) collapsedCats.add(c.id);
  });
  saveCollapsed();
}

function saveCollapsed() {
  try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify(Array.from(collapsedCats))); } catch (e) { /* 忽略 */ }
}

function isCollapsed(id) {
  loadCollapsed();
  return collapsedCats.has(id);
}

function toggleCollapsed(id) {
  loadCollapsed();
  if (!collapsedCats) collapsedCats = new Set();
  if (collapsedCats.has(id)) collapsedCats.delete(id); else collapsedCats.add(id);
  saveCollapsed();
}

function renderTree() {
  loadCollapsed();
  const tree = $('tree');
  tree.innerHTML = '';

  const all = document.createElement('div');
  all.className = 'tnode root-all' + (state.currentCat === null ? ' active' : '');
  all.innerHTML = '<span class="caret empty"></span><span class="label">全部资料</span><span class="count">' + state.items.length + '</span>';
  tree.appendChild(all);

  childrenOf(null).forEach(function (cat) {
    tree.appendChild(buildNode(cat, 0));
  });
}

function buildNode(cat, depth) {
  const wrap = document.createElement('div');
  const node = document.createElement('div');
  const kids = childrenOf(cat.id);
  const closed = kids.length ? isCollapsed(cat.id) : false;
  node.className = 'tnode' + (state.currentCat === cat.id ? ' active' : '');
  node.dataset.id = cat.id;
  node.style.paddingLeft = (10 + depth * 12) + 'px';
  node.innerHTML =
    '<span class="caret' + (kids.length ? '' : ' empty') + '" title="' + (kids.length ? '展开/收起' : '') + '">' +
      (kids.length ? (closed ? '▸' : '▾') : '') + '</span>' +
    '<span class="label">' + esc(cat.name) + '</span>' +
    '<span class="count">' + countFor(cat.id) + '</span>';

  wrap.appendChild(node);
  if (kids.length && !closed) {
    kids.forEach(function (k) {
      const cw = buildNode(k, depth + 1);
      cw.classList.add('child');
      wrap.appendChild(cw);
    });
  }
  return wrap;
}

/* 事件委托：整个树一个监听，caret 折叠、行选中、右键菜单 */
function bindTreeEvents() {
  const tree = $('tree');
  if (!tree || tree.dataset.bound) return;
  tree.dataset.bound = '1';

  tree.addEventListener('click', function (e) {
    const node = e.target.closest('.tnode');
    if (!node) return;
    const id = node.dataset.id || null;
    if (e.target.closest('.caret') && id) {
      e.stopPropagation();
      toggleCollapsed(id);
      renderTree();
      return;
    }
    state.currentCat = id;
    renderTree();
    renderList();
  });

  tree.addEventListener('contextmenu', function (e) {
    const node = e.target.closest('.tnode');
    if (!node) return;
    e.preventDefault();
    const id = node.dataset.id || null;
    const cat = id ? state.categories.find(function (c) { return c.id === id; }) : null;
    showCatMenu(e.clientX, e.clientY, cat);
  });
}

/* ---------- 分类右键菜单：重命名 / 新建子分类 / 移动 / 删除 ---------- */
let catMenuEl = null;

function ensureCatMenu() {
  if (catMenuEl) return catMenuEl;
  const el = document.createElement('div');
  el.className = 'ctx-menu';
  el.hidden = true;
  document.body.appendChild(el);
  el.addEventListener('click', function (e) {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    const id = btn.dataset.id || null;
    hideCatMenu();
    const cat = id ? state.categories.find(function (c) { return c.id === id; }) : null;
    if (act === 'rename') renameCategoryPrompt(cat);
    if (act === 'newchild') openCatForm(id);
    if (act === 'move') moveCategoryPrompt(cat);
    if (act === 'delete') removeCategory(cat);
  });
  document.addEventListener('click', function (e) {
    if (catMenuEl && !catMenuEl.hidden && !e.target.closest('.ctx-menu')) hideCatMenu();
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') hideCatMenu();
  });
  window.addEventListener('scroll', hideCatMenu, true);
  catMenuEl = el;
  return el;
}

function showCatMenu(x, y, cat) {
  const el = ensureCatMenu();
  const id = cat ? cat.id : '';
  el.innerHTML =
    '<button type="button" data-act="rename" data-id="' + id + '"' + (cat ? '' : ' disabled') + '>重命名</button>' +
    '<button type="button" data-act="newchild" data-id="' + id + '">新建子分类</button>' +
    '<button type="button" data-act="move" data-id="' + id + '"' + (cat ? '' : ' disabled') + '>移动到…</button>' +
    '<button type="button" class="danger" data-act="delete" data-id="' + id + '"' + (cat ? '' : ' disabled') + '>删除分类</button>';
  el.hidden = false;
  const w = el.offsetWidth, h = el.offsetHeight;
  el.style.left = Math.max(8, Math.min(x, window.innerWidth - w - 8)) + 'px';
  el.style.top = Math.max(8, Math.min(y, window.innerHeight - h - 8)) + 'px';
}

function hideCatMenu() {
  if (catMenuEl) catMenuEl.hidden = true;
}

async function patchCategory(id, payload) {
  const res = await api('/api/categories/' + id, {
    method: 'PATCH',
    body: JSON.stringify(payload)
  });
  await load();
  return res.category;
}

async function renameCategoryPrompt(cat) {
  if (!cat) return;
  const name = window.prompt('新的分类名称（最多 30 字）', cat.name);
  if (name === null) return;
  const v = name.trim();
  if (!v || v === cat.name) return;
  try {
    await patchCategory(cat.id, { name: v });
    toast('已重命名为「' + v + '」');
  } catch (e) {
    alert(e.message);
  }
}

/* 可移动目标的扁平清单：排除自己与自己的子孙，按树序排列 */
function moveTargets(cat) {
  const banned = {};
  descendantIds(cat.id).forEach(function (id) { banned[id] = true; });
  const out = [{ id: '', name: '（顶级）', depth: 0 }];
  (function walk(parentId, depth) {
    childrenOf(parentId).forEach(function (c) {
      if (banned[c.id]) return;
      out.push({ id: c.id, name: c.name, depth: depth });
      walk(c.id, depth + 1);
    });
  })(null, 0);
  return out;
}

let movePickerEl = null;

function ensureMovePicker() {
  if (movePickerEl) return movePickerEl;
  const el = document.createElement('div');
  el.className = 'modal';
  el.hidden = true;
  el.innerHTML =
    '<div class="modal-panel">' +
      '<h2>移动到…</h2>' +
      '<div class="field">' +
        '<label for="mvTarget">目标上级分类</label>' +
        '<select id="mvTarget" size="12"></select>' +
        '<div class="tip">显示的是完整层级；选「（顶级）」=直接挂到全部资料下面。双击即确认。</div>' +
      '</div>' +
      '<div class="modal-actions">' +
        '<button class="btn" type="button" data-role="cancel">取消</button>' +
        '<button class="btn primary" type="button" data-role="ok">移动</button>' +
      '</div>' +
    '</div>';
  document.body.appendChild(el);

  const doMove = function () {
    const sel = el.querySelector('#mvTarget');
    const target = sel && sel.value ? sel.value : null;
    el.hidden = true;
    confirmMoveCategory(el._cat, target);
  };
  el.addEventListener('click', function (e) {
    if (e.target === el || e.target.closest('[data-role="cancel"]')) { el.hidden = true; return; }
    if (e.target.closest('[data-role="ok"]')) doMove();
  });
  el.querySelector('#mvTarget').addEventListener('dblclick', doMove);
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && !el.hidden) el.hidden = true;
  });
  movePickerEl = el;
  return el;
}

async function confirmMoveCategory(cat, parentId) {
  if (!cat) return;
  if ((cat.parentId || null) === (parentId || null)) return;
  try {
    await patchCategory(cat.id, { parentId: parentId });
    toast('已移动到「' + (parentId ? catPath(parentId) : '顶级') + '」');
  } catch (e) {
    alert(e.message);
  }
}

function moveCategoryPrompt(cat) {
  if (!cat) return;
  const el = ensureMovePicker();
  const sel = el.querySelector('#mvTarget');
  const list = moveTargets(cat);
  sel.innerHTML = list.map(function (o) {
    const pad = o.depth > 0 ? '　'.repeat(o.depth - 1) + '└ ' : '';
    return '<option value="' + esc(o.id) + '">' + pad + esc(o.name) + '</option>';
  }).join('');
  sel.value = cat.parentId || '';
  if (sel.value !== (cat.parentId || '')) sel.selectedIndex = 0;
  el._cat = cat;
  el.hidden = false;
  sel.focus();
}

function renderCrumb() {
  const label = state.currentCat === null ? '全部资料' : catPath(state.currentCat);
  $('crumb').innerHTML = '<b>' + esc(label) + '</b> · 共 ' + state.filtered.length + ' 条' +
    (state.type ? ' · 仅' + typeLabel(state.type) : '');
}

function renderTagFilter() {
  const sel = $('tagFilter');
  const tags = [];
  state.items.forEach(function (it) {
    (it.tags || []).forEach(function (t) { if (tags.indexOf(t) === -1) tags.push(t); });
  });
  tags.sort(function (a, b) { return a.localeCompare(b, 'zh-Hans-CN'); });
  const cur = state.tag;
  sel.innerHTML = '<option value="">全部标签</option>' + tags.map(function (t) {
    return '<option value="' + esc(t) + '">' + esc(t) + '</option>';
  }).join('');
  sel.value = tags.indexOf(cur) !== -1 ? cur : '';
  if (sel.value === '' && cur) state.tag = '';
}

function computeFiltered() {
  let list = state.items.slice();

  if (state.currentCat !== null) {
    const ids = descendantIds(state.currentCat);
    list = list.filter(function (it) { return ids.indexOf(it.categoryId) !== -1; });
  }
  if (state.type) {
    list = list.filter(function (it) { return (it.mediaType || 'image') === state.type; });
  }
  const q = state.q.trim().toLowerCase();
  if (q) {
    list = list.filter(function (it) {
      const hay = [it.title, (it.tags || []).join(' '), it.desc || '', it.prompt || '', it.model || '', it.source || '']
        .join(' ').toLowerCase();
      return hay.indexOf(q) !== -1;
    });
  }
  if (state.tag) {
    list = list.filter(function (it) { return (it.tags || []).indexOf(state.tag) !== -1; });
  }

  switch (state.sort) {
    case 'old': list.sort(function (a, b) { return String(a.createdAt).localeCompare(String(b.createdAt)); }); break;
    case 'updated': list.sort(function (a, b) { return String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')); }); break;
    case 'title': list.sort(function (a, b) { return String(a.title).localeCompare(String(b.title), 'zh-Hans-CN'); }); break;
    default: list.sort(function (a, b) { return String(b.createdAt).localeCompare(String(a.createdAt)); });
  }
  return list;
}

function badge(type) {
  if (type === 'video') return '<span class="badge">▶ 视频</span>';
  if (type === 'audio') return '<span class="badge">♪ 音频</span>';
  if (type === 'text') return '<span class="badge">文本</span>';
  return '';
}

function thumbHTML(it) {
  const type = it.mediaType || 'image';
  if (type === 'image') {
    return '<img loading="lazy" src="' + esc(it.thumb || it.img || it.file) + '" alt="' + esc(it.title) + '">';
  }
  if (type === 'video') {
    const poster = it.poster || it.thumb;
    const inner = poster
      ? '<img loading="lazy" src="' + esc(poster) + '" alt="">'
      : '<div class="ph ph-video"><span>视频</span><small>' + (it.duration ? fmtDur(it.duration) : '暂无封面') + '</small></div>';
    return inner + badge('video');
  }
  if (type === 'text') {
    return '<div class="ph ph-text"><span>文 本</span><small>' + (it.fileSize ? fmtBytes(it.fileSize) : '可阅读') + '</small></div>' + badge('text');
  }
  const cover = it.poster || it.thumb;
  const inner = cover
    ? '<img loading="lazy" src="' + esc(cover) + '" alt="">'
    : '<div class="ph ph-audio"><span>音频</span><small>' + (it.duration ? fmtDur(it.duration) : '暂无波形') + '</small></div>';
  return inner + badge('audio');
}

function renderList() {
  state.filtered = computeFiltered();
  const grid = $('grid');
  grid.innerHTML = '';
  renderCrumb();

  if (!state.filtered.length) {
    $('empty').hidden = false;
    return;
  }
  $('empty').hidden = true;

  state.filtered.forEach(function (it) {
    const card = document.createElement('article');
    card.className = 'card';
    const tags = (it.tags || []).slice(0, 3).map(function (t) {
      return '<span class="tag">' + esc(t) + '</span>';
    }).join('');
    card.innerHTML =
      '<div class="thumb">' + thumbHTML(it) + '</div>' +
      '<div class="body">' +
      '<h3>' + esc(it.title) + '</h3>' +
      '<div class="path">' + esc(catPath(it.categoryId)) + (it.fileSize ? ' · ' + fmtBytes(it.fileSize) : '') + '</div>' +
      '<div class="tags">' + tags + '</div>' +
      '</div>';
    card.addEventListener('click', function () { openDetail(it.id); });
    grid.appendChild(card);
  });
}

/* ---------- 详情 ---------- */

const DESC_SECTIONS = ['画面构成', '造型设定', '场景要点', '风格与用途', '可复用要点', '生成参数'];

function renderDesc(text) {
  const lines = String(text || '').split(/\n/);
  const out = [];
  let buf = [];

  function flush() {
    if (buf.length) { out.push('<p>' + buf.map(esc).join('<br>') + '</p>'); buf = []; }
  }

  lines.forEach(function (line) {
    const t = line.trim();
    if (!t) { flush(); return; }
    const m = /^([^：:]{1,20})[：:]\s*(.*)$/.exec(t);
    if (m && DESC_SECTIONS.indexOf(m[1]) !== -1) {
      flush();
      out.push('<h4>' + esc(m[1]) + '</h4>');
      if (m[2]) buf.push(m[2]);
      return;
    }
    buf.push(t);
  });
  flush();
  return out.join('') || '<p style="color:#8a929c">这条资料还没有写说明，点「编辑资料」补上。</p>';
}

function openDetail(id) {
  const it = findItem(id);
  if (!it) return;
  state.detailId = id;
  const type = it.mediaType || 'image';

  $('dTitle').textContent = it.title;

  const stage = $('dStage');
  stage.querySelectorAll('img,video,audio,.audio-stage,.text-view,.text-note').forEach(function (n) { n.remove(); });
  $('dHint').hidden = true;

  if (type === 'image') {
    const img = document.createElement('img');
    img.src = it.img || it.file;
    img.alt = it.title;
    img.addEventListener('click', function () {
      $('lbImg').src = img.src;
      $('lightbox').hidden = false;
    });
    stage.appendChild(img);
    $('dHint').hidden = false;
    $('dHint').textContent = '点击图片放大查看';
  } else if (type === 'video') {
    const v = document.createElement('video');
    v.src = it.file;
    v.controls = true;
    v.preload = 'metadata';
    v.playsInline = true;
    if (it.poster) v.poster = it.poster;
    stage.appendChild(v);
  } else if (type === 'text') {
    const pre = document.createElement('pre');
    pre.className = 'text-view';
    pre.textContent = '正在读取…';
    stage.appendChild(pre);
    fetch(it.file).then(function (r) { return r.text(); }).then(function (t) {
      const LIMIT = 200000;
      if (t.length > LIMIT) {
        pre.textContent = t.slice(0, LIMIT);
        const note = document.createElement('p');
        note.className = 'text-note';
        note.textContent = '内容较长，仅显示前 ' + LIMIT + ' 字符；可下载原文查看全文。';
        stage.appendChild(note);
      } else {
        pre.textContent = t;
      }
    }).catch(function () {
      pre.textContent = '读取失败，可下载原文查看。';
    });
  } else {
    const box = document.createElement('div');
    box.className = 'audio-stage';
    if (it.poster || it.thumb) box.innerHTML = '<img src="' + esc(it.poster || it.thumb) + '" alt="">';
    else box.innerHTML = '<div class="ph ph-audio big"><span>音频</span></div>';
    const a = document.createElement('audio');
    a.src = it.file;
    a.controls = true;
    box.appendChild(a);
    stage.appendChild(box);
  }

  const extra = [];
  if (it.fileSize) extra.push('大小 <b>' + fmtBytes(it.fileSize) + '</b>');
  if (it.duration) extra.push('时长 <b>' + fmtDur(it.duration) + '</b>');
  extra.push('类型 <b>' + typeLabel(type) + '</b>');

  $('dMeta').innerHTML =
    '<span>分类 <b>' + esc(catPath(it.categoryId)) + '</b></span>' +
    '<span>入库 <b>' + esc(fmtTime(it.createdAt)) + '</b></span>' +
    '<span>更新 <b>' + esc(fmtTime(it.updatedAt)) + '</b></span>' +
    extra.map(function (x) { return '<span>' + x + '</span>'; }).join('') +
    (it.source ? '<span>来源 <b>' + esc(it.source) + '</b></span>' : '') +
    (it.hash ? '<span>sha256 <b>' + esc(String(it.hash).slice(0, 12)) + '…</b></span>' : '');

  const tagsHtml = (it.tags || []).map(function (t) { return '<span class="tag">' + esc(t) + '</span>'; }).join('');

  let paramsBlock = '';
  if (it.prompt || it.model || it.seed || it.negativePrompt) {
    paramsBlock =
      '<div class="params">' +
      (it.model ? '<div><span>模型</span><b>' + esc(it.model) + '</b></div>' : '') +
      (it.sampler ? '<div><span>采样</span><b>' + esc(it.sampler) + '</b></div>' : '') +
      (it.steps ? '<div><span>步数</span><b>' + esc(it.steps) + '</b></div>' : '') +
      (it.seed ? '<div><span>种子</span><b>' + esc(it.seed) + '</b></div>' : '') +
      (it.prompt ? '<div class="full"><span>提示词</span><p>' + esc(it.prompt) + '</p>' +
        '<button class="mini-btn" id="copyPrompt">复制提示词</button></div>' : '') +
      (it.negativePrompt ? '<div class="full"><span>反向</span><p>' + esc(it.negativePrompt) + '</p></div>' : '') +
      '</div>';
  }

  $('dDesc').innerHTML = (tagsHtml ? '<div class="tags" style="margin-bottom:12px">' + tagsHtml + '</div>' : '') +
    renderDesc(it.desc) + paramsBlock;

  const copyBtn = $('copyPrompt');
  if (copyBtn) {
    copyBtn.addEventListener('click', function () {
      const t = it.prompt || '';
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(t).then(function () { toast('提示词已复制'); }, function () { toast('复制失败，请手动选取'); });
      } else {
        toast('当前环境不支持一键复制，请手动选取');
      }
    });
  }

  $('detail').hidden = false;
  updateDetailNav();
}

function updateDetailNav() {
  const idx = state.filtered.findIndex(function (it) { return it.id === state.detailId; });
  $('dPrev').disabled = idx <= 0;
  $('dNext').disabled = idx === -1 || idx >= state.filtered.length - 1;
}

function moveDetail(step) {
  const idx = state.filtered.findIndex(function (it) { return it.id === state.detailId; });
  if (idx === -1) return;
  const next = state.filtered[idx + step];
  if (next) openDetail(next.id);
}

function closeDetail() {
  $('dStage').querySelectorAll('video,audio').forEach(function (n) { n.pause(); });
  $('detail').hidden = true;
  state.detailId = null;
}

/* ---------- 上传与压缩 ---------- */

function uploadFile(file, onProgress) {
  return new Promise(function (resolve, reject) {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', '/api/upload?name=' + encodeURIComponent(file.name || 'file'));
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    if (onProgress && xhr.upload) {
      xhr.upload.onprogress = function (e) {
        if (e.lengthComputable) onProgress(Math.round(e.loaded / e.total * 100));
      };
    }
    xhr.onload = function () {
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch (e) { data = null; }
      if (xhr.status >= 200 && xhr.status < 300 && data && data.ok) resolve(data);
      else reject(new Error((data && data.error) || ('上传失败（' + xhr.status + '）')));
    };
    xhr.onerror = function () { reject(new Error('上传中断或网络错误')); };
    xhr.send(file);
  });
}

/** 图片压缩：canvas 转 WebP（最大边 2560，质量 0.85）；不支持时静默回退原文件 */
function compressImage(file, maxEdge, quality) {
  return new Promise(function (resolve) {
    if (!isImageFile(file)) return resolve(file);
    const url = URL.createObjectURL(file);
    const img = new Image();
    let done = false;
    const finish = function (out) {
      if (done) return;
      done = true;
      URL.revokeObjectURL(url);
      resolve(out);
    };
    img.onload = function () {
      try {
        const w0 = img.naturalWidth || img.width;
        const h0 = img.naturalHeight || img.height;
        const scale = Math.min(1, (maxEdge || 2560) / Math.max(w0, h0));
        const w = Math.max(1, Math.round(w0 * scale));
        const h = Math.max(1, Math.round(h0 * scale));
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        c.getContext('2d').drawImage(img, 0, 0, w, h);
        if (!c.toBlob) return finish(file);
        c.toBlob(function (blob) {
          if (!blob) return finish(file);
          const name = String(file.name || 'image').replace(/\.[^.]+$/, '') + '.webp';
          finish(new File([blob], name, { type: 'image/webp' }));
        }, 'image/webp', quality || 0.85);
      } catch (e) {
        finish(file);
      }
    };
    img.onerror = function () { finish(file); };
    img.src = url;
  });
}

/** 视频：截第一帧做封面 + 读时长 */
function videoMeta(file) {
  return new Promise(function (resolve) {
    const url = URL.createObjectURL(file);
    const v = document.createElement('video');
    let done = false;
    const finish = function (poster, duration) {
      if (done) return;
      done = true;
      URL.revokeObjectURL(url);
      resolve({ poster: poster || null, duration: duration || null });
    };
    v.preload = 'metadata';
    v.muted = true;
    v.src = url;
    v.addEventListener('loadeddata', function () {
      try { v.currentTime = Math.min(0.1, (v.duration || 1) / 2); } catch (e) { /* 忽略 */ }
    });
    v.addEventListener('seeked', function () {
      try {
        const c = document.createElement('canvas');
        const w = v.videoWidth || 640;
        const h = v.videoHeight || 360;
        const scale = Math.min(1, 1280 / w);
        c.width = Math.round(w * scale);
        c.height = Math.round(h * scale);
        c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
        finish(c.toDataURL('image/jpeg', 0.8), v.duration);
      } catch (e) {
        finish(null, v.duration);
      }
    });
    v.addEventListener('error', function () { finish(null, null); });
    setTimeout(function () { finish(null, v.duration || null); }, 6000);
  });
}

/* ---------- 表单 ---------- */

function fillCategorySelect(selectEl, includeTop) {
  const opts = [];
  if (includeTop) opts.push('<option value="">顶级分类</option>');
  const walk = function (parentId, depth) {
    childrenOf(parentId).forEach(function (c) {
      opts.push('<option value="' + esc(c.id) + '">' + new Array(depth + 1).join('\u00a0\u00a0\u00a0') + esc(c.name) + '</option>');
      walk(c.id, depth + 1);
    });
  };
  walk(null, 0);
  selectEl.innerHTML = opts.join('');
}

function openForm(item) {
  state.editingId = item ? item.id : null;
  state.pending = null;
  state.dupList = [];

  $('formTitle').textContent = item ? '编辑资料' : '新增资料';
  $('formError').hidden = true;
  $('dupBox').hidden = true;
  $('fTitle').value = item ? item.title : '';
  fillCategorySelect($('fCat'), false);
  $('fCat').value = item ? item.categoryId : (state.currentCat || (childrenOf(null)[0] ? childrenOf(null)[0].id : ''));
  $('fTags').value = item ? (item.tags || []).join(', ') : '';
  $('fDesc').value = item ? (item.desc || '') : '';
  $('fSource').value = item && item.source ? item.source : '手动上传';
  $('fModel').value = item ? (item.model || '') : '';
  $('fSampler').value = item ? (item.sampler || '') : '';
  $('fSteps').value = item && item.steps ? item.steps : '';
  $('fSeed').value = item ? (item.seed || '') : '';
  $('fPrompt').value = item ? (item.prompt || '') : '';
  $('fNegativePrompt').value = item ? (item.negativePrompt || '') : '';
  $('fFile').value = '';
  $('fUrl').value = '';
  $('fBar').hidden = true;
  $('fBarFill').style.width = '0%';
  $('fCompress').checked = true;
  $('fFileTip').textContent = item
    ? '不选择新文件则保持当前文件；选择新文件会替换并清理旧文件。'
    : '选中后自动上传；视频会自动截取封面并读取时长。';
  $('formModal').hidden = false;
}

function formError(msg) {
  const el = $('formError');
  el.textContent = msg;
  el.hidden = !msg;
}

function dupAction() {
  const el = document.querySelector('input[name="dupAction"]:checked');
  return el ? el.value : 'keep';
}

async function onFormFileChosen() {
  const raw = $('fFile').files && $('fFile').files[0];
  if (!raw) return;
  formError('');
  $('dupBox').hidden = true;
  state.dupList = [];
  $('fBar').hidden = false;
  $('fBarFill').style.width = '0%';

  try {
    let file = raw;
    if ($('fCompress').checked && isImageFile(raw)) {
      $('fFileTip').textContent = '正在压缩图片…';
      file = await compressImage(raw, 2560, 0.85);
    }

    let poster = null, duration = null;
    const likelyVideo = /^video\//i.test(raw.type) || /\.(mp4|webm|mov|m4v|ogv)$/i.test(raw.name);
    if (likelyVideo) {
      $('fFileTip').textContent = '正在读取视频封面与时长…';
      const meta = await videoMeta(raw);
      poster = meta.poster;
      duration = meta.duration;
    }

    $('fFileTip').textContent = '正在上传：' + file.name;
    const up = await uploadFile(file, function (p) {
      $('fBarFill').style.width = p + '%';
      $('fFileTip').textContent = '正在上传：' + file.name + ' — ' + p + '%';
    });

    state.pending = {
      file: up.file, size: up.size, hash: up.hash, mediaType: up.mediaType,
      poster: poster, duration: duration, name: file.name
    };
    $('fBarFill').style.width = '100%';
    $('fFileTip').textContent = '已上传：' + file.name + '（' + fmtBytes(up.size) + '）';

    if (up.duplicates && up.duplicates.length) {
      state.dupList = up.duplicates;
      $('dupNames').textContent = '已有：' + up.duplicates.map(function (d) { return d.title; }).slice(0, 3).join('、');
      $('dupBox').hidden = false;
      const cancelRadio = document.querySelector('input[name="dupAction"][value="cancel"]');
      if (cancelRadio) cancelRadio.checked = false;
      document.querySelector('input[name="dupAction"][value="keep"]').checked = true;
    }

    if (!$('fTitle').value.trim()) {
      $('fTitle').value = raw.name.replace(/\.[^.]+$/, '');
    }
  } catch (e) {
    formError(e.message);
    $('fFileTip').textContent = '上传失败，可以重试或改用文件地址';
  }
}

async function saveForm() {
  const title = $('fTitle').value.trim();
  const categoryId = $('fCat').value;
  if (!title) return formError('请填写资料名称');
  if (!categoryId) return formError('请选择所属分类（可以先去左侧新增一个分类）');

  const url = $('fUrl').value.trim();
  if (!state.pending && !url && !state.editingId) {
    return formError('请选择本地文件，或填写可访问的文件地址');
  }

  if (state.pending && state.dupList.length) {
    const action = dupAction();
    if (action === 'cancel') {
      formError('已按你的选择取消入库；文件仍在磁盘上，可稍后清理。');
      return;
    }
    if (action === 'reuse') {
      const exist = findItem(state.dupList[0].id);
      if (exist) {
        state.pending = {
          file: exist.file, size: exist.fileSize, hash: exist.hash,
          mediaType: exist.mediaType || 'image', poster: exist.poster || null,
          duration: exist.duration || null, name: exist.title
        };
      }
    }
  }

  const dupChoice = (state.pending && state.dupList.length) ? dupAction() : '';
  const chosenCat = state.pending ? typeCatFor(state.pending.mediaType, categoryId) : categoryId;
  const payload = {
    title: title,
    categoryId: chosenCat,
    tags: $('fTags').value,
    desc: $('fDesc').value,
    source: $('fSource').value,
    project: $('fProject').value.trim() || null,
    mediaDate: $('fMediaDate').value || null
  };
  const model = $('fModel').value.trim();
  const sampler = $('fSampler').value.trim();
  const steps = $('fSteps').value.trim();
  const seed = $('fSeed').value.trim();
  const prompt = $('fPrompt').value.trim();
  const negative = $('fNegativePrompt').value.trim();
  if (model) payload.model = model;
  if (sampler) payload.sampler = sampler;
  if (steps) payload.steps = Number(steps) || null;
  if (seed) payload.seed = seed;
  if (prompt) payload.prompt = prompt;
  if (negative) payload.negativePrompt = negative;

  // 用户在选择里明确点「保留双份」时，通知服务端跳过去重
  if (dupChoice === 'keep') payload.allowDuplicate = true;

  if (state.pending) {
    payload.file = state.pending.file;
    payload.mediaType = state.pending.mediaType;
    payload.fileSize = state.pending.size;
    if (state.pending.hash) payload.hash = state.pending.hash;
    if (state.pending.poster) payload.poster = state.pending.poster;
    if (state.pending.duration) payload.duration = state.pending.duration;
  } else if (url) {
    payload.image = url;
  }

  try {
    $('fSave').disabled = true;
    $('fSave').textContent = '保存中…';
    if (state.editingId) await api('/api/items/' + state.editingId, { method: 'PUT', body: JSON.stringify(payload) });
    else await api('/api/items', { method: 'POST', body: JSON.stringify(payload) });
    $('formModal').hidden = true;
    await load();
    toast('已保存');
    if (state.detailId) {
      const still = findItem(state.detailId);
      if (still) openDetail(still.id);
      else closeDetail();
    }
  } catch (e) {
    formError(e.message);
  } finally {
    $('fSave').disabled = false;
    $('fSave').textContent = '保存';
  }
}

/* ---------- 批量导入 ---------- */

function openBatch() {
  $('batchError').hidden = true;
  fillCategorySelect($('bCat'), false);
  $('bCat').value = state.currentCat || (childrenOf(null)[0] ? childrenOf(null)[0].id : '');
  $('bTags').value = '';
  $('bFiles').value = '';
  $('bCompress').checked = true;
  $('bList').innerHTML = '';
  $('batchModal').hidden = false;
}

function batchRow(name) {
  const row = document.createElement('div');
  row.className = 'b-item';
  row.innerHTML = '<span class="b-name">' + esc(name) + '</span><span class="b-state">等待</span>';
  $('bList').appendChild(row);
  return row;
}

async function startBatch() {
  if (state.batchRunning) return;
  const files = Array.prototype.slice.call($('bFiles').files || []);
  const catId = $('bCat').value;
  $('batchError').hidden = true;

  if (!files.length) { $('batchError').hidden = false; $('batchError').textContent = '请先选择文件'; return; }
  if (!catId) { $('batchError').hidden = false; $('batchError').textContent = '请选择统一分类'; return; }

  state.batchRunning = true;
  $('bStart').disabled = true;
  $('bStart').textContent = '导入中…';
  $('bList').innerHTML = '';

  const tags = $('bTags').value;
  const source = $('bSource').value;
  const doCompress = $('bCompress').checked;
  const rows = files.map(function (f) { return batchRow(f.name); });

  let ok = 0, fail = 0;
  const errors = [];

  const worker = async function (idx) {
    const raw = files[idx];
    const row = rows[idx];
    const setState = function (text, cls) {
      const s = row.querySelector('.b-state');
      s.textContent = text;
      s.className = 'b-state' + (cls ? ' ' + cls : '');
    };
    try {
      let sendFile = raw;
      if (doCompress && isImageFile(raw)) {
        setState('压缩中…');
        sendFile = await compressImage(raw, 2560, 0.85);
      }
      let poster = null, duration = null;
      const likelyVideo = /^video\//i.test(raw.type) || /\.(mp4|webm|mov|m4v|ogv)$/i.test(raw.name);
      if (likelyVideo) {
        setState('读封面…');
        const meta = await videoMeta(raw);
        poster = meta.poster;
        duration = meta.duration;
      }
      setState('上传中…');
      const up = await uploadFile(sendFile, function (p) { setState('上传 ' + p + '%'); });
      setState('入库…');
      const payload = {
        title: raw.name.replace(/\.[^.]+$/, ''),
        categoryId: typeCatFor(up.mediaType, catId),
        tags: tags,
        source: source,
        project: $('bProject').value.trim() || null,
        mediaDate: $('bMediaDate').value || null,
        file: up.file,
        mediaType: up.mediaType,
        fileSize: up.size,
        hash: up.hash
      };
      if (poster) payload.poster = poster;
      if (duration) payload.duration = duration;
      await api('/api/items', { method: 'POST', body: JSON.stringify(payload) });
      setState('成功', 'ok');
      ok++;
    } catch (e) {
      setState('失败', 'bad');
      errors.push(raw.name + '：' + e.message);
      fail++;
    }
  };

  let cursor = 0;
  const runOne = async function () {
    while (cursor < files.length) {
      const i = cursor++;
      await worker(i);
    }
  };
  await Promise.all([runOne(), runOne()]);

  await load();
  state.batchRunning = false;
  $('bStart').disabled = false;
  $('bStart').textContent = '开始导入';

  const summary = document.createElement('div');
  summary.className = 'b-summary';
  summary.innerHTML = '完成：成功 <b>' + ok + '</b> 个，失败 <b>' + fail + '</b> 个' +
    (errors.length ? '<div class="b-err">' + errors.map(esc).join('<br>') + '</div>' : '');
  $('bList').appendChild(summary);
  toast('批量导入完成：成功 ' + ok + '，失败 ' + fail);
}

/* ---------- 分类与删除 ---------- */

function openCatForm(parentId) {
  const pid = typeof parentId === 'string' ? parentId : null;
  $('catError').hidden = true;
  $('cName').value = '';
  fillCategorySelect($('cParent'), true);
  $('cParent').value = pid || state.currentCat || '';
  $('catModal').hidden = false;
  $('cName').focus();
}

async function saveCategory() {
  const name = $('cName').value.trim();
  if (!name) {
    $('catError').textContent = '请填写分类名称';
    $('catError').hidden = false;
    return;
  }
  try {
    const res = await api('/api/categories', {
      method: 'POST',
      body: JSON.stringify({ name: name, parentId: $('cParent').value || null })
    });
    $('catModal').hidden = true;
    state.currentCat = res.category.id;
    await load();
    toast('分类已创建');
  } catch (e) {
    $('catError').textContent = e.message;
    $('catError').hidden = false;
  }
}

async function removeCategory(cat) {
  if (!confirm('删除分类「' + cat.name + '」？\n该分类下必须没有子分类和资料。\n（也可以右键分类名快速删除）')) return;
  try {
    await api('/api/categories/' + cat.id, { method: 'DELETE' });
    if (state.currentCat === cat.id) state.currentCat = null;
    await load();
    toast('分类已删除');
  } catch (e) {
    alert(e.message);
  }
}

async function removeItem(it) {
  if (!confirm('确认删除「' + it.title + '」？\n文件与记录都会删除，无法恢复。')) return;
  try {
    await api('/api/items/' + it.id, { method: 'DELETE' });
    if (state.detailId === it.id) closeDetail();
    await load();
    toast('已删除');
  } catch (e) {
    alert(e.message);
  }
}

/* ---------- 备份 ---------- */

async function doBackup() {
  if (!confirm('生成一份完整备份（db.json + media）并下载？\n服务端会保留最近 3 份。')) return;
  const a = document.createElement('a');
  a.href = '/api/backup';
  a.download = 'backup.tar';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  toast('已开始生成备份，生成完成后浏览器会自动下载');
}

/* ---------- 装载 ---------- */

async function load() {
  const data = await api('/api/state');
  state.categories = data.categories || [];
  state.items = data.items || [];
  state.stats = data.stats || state.stats;
  renderStats();
  renderTree();
  renderTagFilter();
  renderList();
}

/* ---------- 事件 ---------- */

function bind() {
  $('btnNew').addEventListener('click', function () { openForm(null); });
  $('btnNewEmpty').addEventListener('click', function () { openForm(null); });
  $('btnNewCat').addEventListener('click', function () { openCatForm(); });
  bindTreeEvents();
  $('btnBatch').addEventListener('click', openBatch);
  $('btnBackup').addEventListener('click', doBackup);

  $('fCancel').addEventListener('click', function () { $('formModal').hidden = true; });
  $('fSave').addEventListener('click', saveForm);
  $('fFile').addEventListener('change', onFormFileChosen);

  $('cCancel').addEventListener('click', function () { $('catModal').hidden = true; });
  $('cSave').addEventListener('click', saveCategory);

  $('bCancel').addEventListener('click', function () { $('batchModal').hidden = true; });
  $('bStart').addEventListener('click', startBatch);

  $('search').addEventListener('input', function (e) { state.q = e.target.value; renderList(); });
  $('typeFilter').addEventListener('change', function (e) { state.type = e.target.value; renderList(); });
  $('tagFilter').addEventListener('change', function (e) { state.tag = e.target.value; renderList(); });
  $('sort').addEventListener('change', function (e) { state.sort = e.target.value; renderList(); });

  $('dClose').addEventListener('click', closeDetail);
  $('detail').addEventListener('click', function (e) { if (e.target === $('detail')) closeDetail(); });
  $('dPrev').addEventListener('click', function () { moveDetail(-1); });
  $('dNext').addEventListener('click', function () { moveDetail(1); });
  $('dEdit').addEventListener('click', function () {
    const it = findItem(state.detailId);
    if (it) openForm(it);
  });
  $('dDel').addEventListener('click', function () {
    const it = findItem(state.detailId);
    if (it) removeItem(it);
  });

  $('lightbox').addEventListener('click', function () { $('lightbox').hidden = true; });

  document.addEventListener('keydown', function (e) {
    if (!$('lightbox').hidden) {
      if (e.key === 'Escape') $('lightbox').hidden = true;
      return;
    }
    if (!$('formModal').hidden || !$('catModal').hidden || !$('batchModal').hidden) {
      if (e.key === 'Escape') {
        $('formModal').hidden = true;
        $('catModal').hidden = true;
        $('batchModal').hidden = true;
      }
      return;
    }
    if (!$('detail').hidden) {
      if (e.key === 'Escape') closeDetail();
      if (e.key === 'ArrowLeft') moveDetail(-1);
      if (e.key === 'ArrowRight') moveDetail(1);
    }
  });
}

bind();

/* ---------- 扩展层（自上而下依次包装，顺序勿调换）
   1) 时间视图：覆盖 renderTree / computeFiltered / renderList / renderCrumb / openForm
   2) 项目维度：新增项目筛选，覆盖 openDetail 显示项目
   3) 批量处理：卡片勾选 + 批量条
   每层都在上一层结果上包装，调换顺序会改变行为。 ---------- */
const baseRenderTree = renderTree;
const baseRenderCrumb = renderCrumb;
const baseOpenForm = openForm;

function catTopOf(id) {
  const m = catMap();
  let cur = id, guard = 0;
  while (cur && guard < 20) {
    const c = m.get(cur);
    if (!c) break;
    if (!c.parentId) return c.id;
    cur = c.parentId;
    guard++;
  }
  return id;
}

const TYPE_TOP = { image: 'cat_images', video: 'cat_videos', audio: 'cat_audios', text: 'cat_texts' };

function typeCatFor(mediaType, fallback) {
  if (fallback === 'cat_images' || fallback === 'cat_videos' || fallback === 'cat_audios' || fallback === 'cat_texts') {
    return TYPE_TOP[mediaType || 'image'] || fallback;
  }
  return fallback;
}

function monthOfItem(it) {
  if (!it) return '';
  if (it.mediaDate) return it.mediaDate;
  return it.createdAt ? String(it.createdAt).slice(0, 7) : '';
}

function monthLabel(md) {
  if (!md) return '未标月份';
  return md.slice(0, 4) + ' 年 ' + String(Number(md.slice(5, 7))) + ' 月';
}

function yearList() {
  const ys = [];
  state.items.forEach(function (it) {
    const md = monthOfItem(it);
    if (!md) return;
    const y = md.slice(0, 4);
    if (ys.indexOf(y) === -1) ys.push(y);
  });
  return ys.sort().reverse();
}

function renderYearNav() {
  const tree = $('tree');
  tree.innerHTML = '';
  const all = document.createElement('div');
  all.className = 'tnode' + (state.timeYear === null ? ' active' : '');
  all.innerHTML = '<span class="caret">▾</span><span class="label">全部时间</span><span class="count">' + state.items.length + '</span>';
  all.addEventListener('click', function () { state.timeYear = null; renderTree(); renderList(); });
  tree.appendChild(all);
  yearList().forEach(function (y) {
    const n = state.items.filter(function (it) { return monthOfItem(it).slice(0, 4) === y; }).length;
    const node = document.createElement('div');
    node.className = 'tnode year-node' + (state.timeYear === y ? ' active' : '');
    node.innerHTML = '<span class="caret"></span><span class="label">' + esc(y) + ' 年</span><span class="count">' + n + '</span>';
    node.addEventListener('click', function () { state.timeYear = y; renderTree(); renderList(); });
    tree.appendChild(node);
  });
}

renderTree = function () {
  if (state.view === 'time') { renderYearNav(); return; }
  baseRenderTree();
};

computeFiltered = function () {
  let list = state.items.slice();
  if (state.currentCat !== null) {
    const ids = descendantIds(state.currentCat);
    list = list.filter(function (it) { return ids.indexOf(it.categoryId) !== -1; });
  }
  if (state.type) list = list.filter(function (it) { return (it.mediaType || 'image') === state.type; });
  if (state.project) list = list.filter(function (it) { return (it.project || '') === state.project; });
  const q = state.q.trim().toLowerCase();
  if (q) {
    list = list.filter(function (it) {
      const hay = [it.title, (it.tags || []).join(' '), it.desc || '', it.prompt || '', it.model || '', it.source || '', it.project || '']
        .join(' ').toLowerCase();
      return hay.indexOf(q) !== -1;
    });
  }
  if (state.tag) list = list.filter(function (it) { return (it.tags || []).indexOf(state.tag) !== -1; });
  switch (state.sort) {
    case 'old': list.sort(function (a, b) { return String(a.createdAt).localeCompare(String(b.createdAt)); }); break;
    case 'updated': list.sort(function (a, b) { return String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')); }); break;
    case 'title': list.sort(function (a, b) { return String(a.title).localeCompare(String(b.title), 'zh-Hans-CN'); }); break;
    case 'size': list.sort(function (a, b) { return (Number(b.fileSize) || 0) - (Number(a.fileSize) || 0); }); break;
    case 'duration': list.sort(function (a, b) { return (Number(b.duration) || 0) - (Number(a.duration) || 0); }); break;
    default: list.sort(function (a, b) { return String(b.createdAt).localeCompare(String(a.createdAt)); });
  }
  if (state.view === 'time' && state.timeYear) {
    list = list.filter(function (it) { return monthOfItem(it).slice(0, 4) === state.timeYear; });
  }
  return list;
};

function cardElement(it) {
  const card = document.createElement('article');
  card.className = 'card';
  const tags = (it.tags || []).slice(0, 3).map(function (t) {
    return '<span class="tag">' + esc(t) + '</span>';
  }).join('');
  const md = monthOfItem(it);
  const picked = state.selected && state.selected.has(it.id);
  card.innerHTML =
    '<label class="pick"><input type="checkbox"' + (picked ? ' checked' : '') + '></label>' +
    '<div class="thumb">' + thumbHTML(it) + '</div>' +
    '<div class="body">' +
    '<h3>' + esc(it.title) + '</h3>' +
    '<div class="path">' + esc(it.project || '未归项目') + ' · ' + esc(catPath(it.categoryId)) + (md ? ' · ' + esc(monthLabel(md)) : '') + '</div>' +
    '<div class="tags">' + tags + '</div>' +
    '</div>';
  card.addEventListener('click', function () { openDetail(it.id); });
  const pickWrap = card.querySelector('.pick');
  const box = card.querySelector('.pick input');
  pickWrap.addEventListener('click', function (e) { e.stopPropagation(); });
  box.addEventListener('change', function () {
    if (box.checked) state.selected.add(it.id); else state.selected.delete(it.id);
    renderBatchBar();
  });
  return card;
}

renderList = function () {
  state.filtered = computeFiltered();
  renderProjectFilter();
  renderBatchBar();
  const grid = $('grid');
  grid.innerHTML = '';
  renderCrumb();

  if (!state.filtered.length) {
    $('empty').hidden = false;
    return;
  }
  $('empty').hidden = true;

  if (state.view !== 'time') {
    state.filtered.forEach(function (it) { grid.appendChild(cardElement(it)); });
    return;
  }

  const groups = new Map();
  state.filtered.forEach(function (it) {
    const key = monthOfItem(it);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(it);
  });
  const keys = Array.from(groups.keys()).sort().reverse();
  keys.forEach(function (k) {
    const head = document.createElement('div');
    head.className = 'group-head';
    head.innerHTML = '<b>' + esc(monthLabel(k)) + '</b><span>' + groups.get(k).length + ' 条</span>';
    grid.appendChild(head);
    groups.get(k).forEach(function (it) { grid.appendChild(cardElement(it)); });
  });
};

renderCrumb = function () {
  if (state.view !== 'time') { baseRenderCrumb(); return; }
  const label = state.timeYear ? state.timeYear + ' 年' : '全部时间';
  $('crumb').innerHTML = '<b>' + esc(label) + '</b> · 按年月分组 · 共 ' + state.filtered.length + ' 条' +
    (state.type ? ' · 仅' + typeLabel(state.type) : '');
};

openForm = function (item) {
  baseOpenForm(item);
  const md = item && item.mediaDate ? item.mediaDate : new Date().toISOString().slice(0, 7);
  $('fMediaDate').value = md;
  $('fProject').value = (item && item.project) || (state.project || '');
};

$('btnBatch').addEventListener('click', function () {
  $('bMediaDate').value = new Date().toISOString().slice(0, 7);
});

$('viewSwitch').addEventListener('click', function (e) {
  const btn = e.target.closest ? e.target.closest('.vs-btn') : null;
  if (!btn) return;
  const v = btn.getAttribute('data-view');
  if (v === state.view) return;
  state.view = v;
  state.currentCat = null;
  state.timeYear = null;
  Array.prototype.forEach.call($('viewSwitch').querySelectorAll('.vs-btn'), function (b) {
    b.classList.toggle('active', b.getAttribute('data-view') === v);
  });
  $('viewHint').textContent = v === 'time' ? '按年月分组浏览，左侧选年份' : '按题材分类浏览';
  const head = document.querySelector('.tree-head span');
  if (head) head.textContent = v === 'time' ? '时 间' : '分 类';
  renderTree();
  renderList();
});

/* ---------- 项目维度 ---------- */
state.project = '';

function projectList() {
  const set = [];
  state.items.forEach(function (it) {
    const p = String(it.project || '').trim();
    if (p && set.indexOf(p) === -1) set.push(p);
  });
  return set.sort(function (a, b) { return a.localeCompare(b, 'zh-Hans-CN'); });
}

function renderProjectFilter() {
  const sel = $('projectFilter');
  if (!sel) return;
  const ps = projectList();
  const cur = state.project;
  sel.innerHTML = '<option value="">全部项目</option>' + ps.map(function (p) {
    return '<option value="' + esc(p) + '">' + esc(p) + '</option>';
  }).join('');
  if (cur && ps.indexOf(cur) === -1) { state.project = ''; sel.value = ''; }
  else sel.value = cur || '';
  const dl = $('projectList');
  if (dl) dl.innerHTML = ps.map(function (p) { return '<option value="' + esc(p) + '"></option>'; }).join('');
}

$('projectFilter').addEventListener('change', function (e) {
  state.project = e.target.value;
  renderList();
});

$('btnBatch').addEventListener('click', function () {
  const el = $('bProject');
  if (el) el.value = state.project || '';
});

const baseOpenDetail2 = openDetail;
openDetail = function (id) {
  baseOpenDetail2(id);
  const it = findItem(id);
  if (it && it.project) {
    $('dMeta').insertAdjacentHTML('afterbegin', '<span>项目 <b>' + esc(it.project) + '</b></span>');
  }
};

renderProjectFilter();
renderList();

/* ---------- 批量处理 ---------- */
function renderBatchBar() {
  const bar = $('batchBar');
  if (!bar) return;
  const n = state.selected ? state.selected.size : 0;
  bar.hidden = n === 0;
  const c = $('batchCount');
  if (c) c.textContent = String(n);
  const sel = $('batchCat');
  if (sel) {
    const keep = sel.value;
    fillCategorySelect(sel, true);
    sel.value = keep;
  }
}

$('batchClear').addEventListener('click', function () {
  state.selected.clear();
  renderList();
});

$('batchApply').addEventListener('click', async function () {
  const ids = Array.from(state.selected || []);
  if (!ids.length) return toast('先勾选要处理的条目');
  const patch = {};
  const cat = $('batchCat').value;
  if (cat) patch.categoryId = cat;
  const pj = $('batchProject').value.trim();
  if (pj) patch.project = pj;
  const mo = $('batchMonth').value;
  if (mo) patch.mediaDate = mo;
  const tg = $('batchTags').value.trim();
  if (tg) patch.tagsAdd = tg.split(/[,，\s]+/).filter(Boolean);
  if (!Object.keys(patch).length) return toast('至少填一项要改的内容');
  try {
    const r = await api('/api/items/batch', { method: 'POST', body: JSON.stringify({ ids, action: 'update', patch }) });
    toast('已更新 ' + (r.updated || 0) + ' 条');
    state.selected.clear();
    $('batchProject').value = '';
    $('batchMonth').value = '';
    $('batchTags').value = '';
    $('batchCat').value = '';
    await load();
  } catch (e) {
    toast(e.message);
  }
});

$('batchDelete').addEventListener('click', async function () {
  const ids = Array.from(state.selected || []);
  if (!ids.length) return toast('先勾选要删除的条目');
  if (!window.confirm('确定删除选中的 ' + ids.length + ' 条？对应文件会一并清理（被其他条目引用的会保留）。')) return;
  try {
    const r = await api('/api/items/batch', { method: 'POST', body: JSON.stringify({ ids, action: 'delete' }) });
    toast('已删除 ' + (r.deleted || 0) + ' 条');
    state.selected.clear();
    await load();
  } catch (e) {
    toast(e.message);
  }
});
load().catch(function (e) { toast('加载失败：' + e.message); });