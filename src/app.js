// 合租账本：启动、数据、路由、同步。各页面在 views/ 里，计算在 core/ 里。
import { normalizeState, mergeStates, mergeRecord, saveStoredState, stamp, live, canon, deletedRecord } from './core/store.js';
import { createSync, storedSyncConfig, syncPhase } from './core/sync.js';
import { buildRentLedger, housingPayments } from './core/rent.js';
import { today } from './core/dates.js';
import { t, setLang, getLang, LANGS } from './i18n.js';
import { h, $, toast, confirmDialog } from './ui/dom.js';
import { BUILD, newerBuild } from './version.js';
import * as bills from './views/bills.js';
import * as billDetail from './views/billDetail.js';
import * as tenants from './views/tenants.js';
import * as person from './views/person.js';
import * as settings from './views/settings.js';
import { openAdd, addFiles } from './views/add.js';
import { loadUsage, saveUsage, usageChanges, withoutSavedUsage, clearUsage } from './core/usageStore.js';
import { createPge } from './views/pge.js';

const KEY = 'hl.state', LKEY = 'hl.local';
const VIEWS = { bills, bill: billDetail, tenants, person, settings };
const NAV = [
  { id: 'bills', icon: 'M6 3h12a1 1 0 0 1 1 1v17l-3-2-4 2-4-2-3 2V4a1 1 0 0 1 1-1Z M9 7h6M9 11h6M9 15h3' },
  { id: 'tenants', icon: 'M10 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z M3 20v-1a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v1 M17 4.5a3.5 3.5 0 0 1 0 6 M18 14a4 4 0 0 1 3 4v2' },
];
const SETTINGS_ICON = 'M10 3h4l.5 2.5 1.7 1 2.4-.8 2 3.4-1.9 1.7v2l1.9 1.7-2 3.4-2.4-.8-1.7 1L14 21h-4l-.5-2.5-1.7-1-2.4.8-2-3.4L5.3 13v-2L3.4 9.3l2-3.4 2.4.8 1.7-1L10 3Z M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z';
const DEVICE = /iPad/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) ? 'iPad'
  : /iPhone|iPod/.test(navigator.userAgent) ? 'iPhone' : /Mac/.test(navigator.platform) ? 'Mac' : 'Browser';

// ---------- 数据 ----------
const readJSON = k => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return null; } };
let S = normalizeState(readJSON(KEY));
let L = { lang: null, theme: 'auto', sync: null, prefs: {}, ...(readJSON(LKEY) || {}) };
let editVersion = 0, cache = null, batching = 0, pending = false, silent = 0;

// 用电明细单独存 IndexedDB（见 core/usageStore.js）；读进来之前和 IndexedDB 用不了时，照旧整份存 localStorage
let usageStore = 'loading', usageTimer = null;
const usageSaved = new Map();
function saveState(incoming = null) {
  try {
    const merged = saveStoredState(localStorage, KEY, S, incoming,
      usageStore === 'idb' ? state => withoutSavedUsage(state, usageSaved) : undefined);
    if (canon(merged) !== canon(S)) {
      S = mergeStates(S, merged); cache = null;
    }
  }
  catch (e) { toast(t('err.storage'), { ms: 8000 }); }
  if (usageStore === 'idb') { clearTimeout(usageTimer); usageTimer = setTimeout(flushUsage, 400); }
}
/** 把改过的明细写进 IndexedDB；写成功 → true */
function flushUsage() {
  clearTimeout(usageTimer);
  const changes = usageChanges(usageSaved, S);
  if (!changes.length) return Promise.resolve(true);
  return saveUsage(changes).then(saved => {
    let merged = false;
    for (const { c, rec } of saved) {
      const current = S.data[c][rec.id], next = mergeRecord(c, current, rec);
      if (canon(next) !== canon(current)) { S.data[c][rec.id] = next; merged = true; }
      usageSaved.set(c + '/' + rec.id, canon(S.data[c][rec.id]) === canon(rec) ? S.data[c][rec.id] : rec);
    }
    if (merged) changed(); else saveState(); // 事务成功后才清掉 localStorage 中的暂存明细。
    return true;
  })
    .catch(() => { toast(t('err.storage'), { ms: 8000 }); return false; });
}
// 先把本机的明细读进来并补写进 IndexedDB，写成功后才从 localStorage 拿掉明细（中途关掉也不丢）；
// IndexedDB 打不开（或一直没有回应）时照旧整份存 localStorage，也不让同步一直等着
const usageLoaded = (typeof indexedDB === 'undefined' ? Promise.reject(new Error('no-idb'))
  : Promise.race([loadUsage(), new Promise((_, reject) => setTimeout(() => reject(new Error('idb-timeout')), 8000))])).then(u => {
  S = mergeStates(S, normalizeState({ data: u }));
  cache = null; render();
  return flushUsage();
}).then(ok => { usageStore = ok ? 'idb' : 'local'; saveState(); }, () => { usageStore = 'local'; });
function refreshLocalSync() {
  const next = storedSyncConfig(localStorage, LKEY, L.sync);
  if (next === L.sync) return false;
  L.sync = next;
  clearTimeout(pushTimer); sync.cancel(); renderSyncBadge();
  return true;
}
function saveLocal(replaceSync = false) {
  if (!replaceSync) refreshLocalSync();
  try { localStorage.setItem(LKEY, JSON.stringify(L)); } catch (e) { /* 本机设置存不下也不影响使用 */ }
}

function changed() {
  editVersion++;
  cache = null;
  saveState();
  refreshLocalSync();
  if (L.sync) { L.sync.dirty = true; saveLocal(); schedulePush(); }
  if (silent) renderSyncBadge();
  else if (batching) pending = true; else render();
}
/** 改数据但不重画页面（设置页的输入框：重画会吞掉下一下点击、收起键盘） */
function quietly(fn) { silent++; try { return fn(); } finally { silent--; } }
/** 一次改多条记录，只重画一次 */
function batch(fn) {
  batching++;
  try { return fn(); } finally { batching--; if (!batching && pending) { pending = false; render(); } }
}
function put(c, rec) {
  const prev = S.data[c][rec.id];
  const next = stamp(rec, prev);
  S.data[c][rec.id] = next;
  changed();
  return next;
}
function remove(c, id) {
  const prev = S.data[c][id];
  if (!prev || prev.deleted) return null;
  S.data[c][id] = deletedRecord(prev);
  changed();
  return prev;
}
function setSetting(k, v) {
  if (canon(S.settings[k]) === canon(v)) return;
  if (v === undefined || v === null || v === '') delete S.settings[k]; else S.settings[k] = v;
  S.settingsAt[k] = Math.max(Date.now(), (S.settingsAt[k] || 0) + 1);
  changed();
}
/** 导入或恢复：逐条合并（较新的为准） */
function mergeIn(other) {
  S = mergeStates(S, normalizeState(other));
  changed();
}
function setPref(k, v) { L.prefs[k] = v; saveLocal(); }

// 合并事件快照和磁盘：同时保存时磁盘可能已换成另一份，两份都要保留；旧快照按修改时间合并，不覆盖新值。
window.addEventListener('storage', e => {
  if (e.storageArea !== localStorage) return;
  if (e.key === LKEY || e.key === null) { if (refreshLocalSync()) render(); return; }
  if (e.key !== KEY || !e.newValue) return;
  const before = S;
  let incoming;
  try { incoming = JSON.parse(e.newValue); } catch (err) { return; }
  saveState(incoming);
  if (S !== before) changed();
});

// 算出来的东西：数据不变就不重算
function derived() {
  const todayIso = today();
  if (cache && cache.today === todayIso) return cache;     // 跨过午夜（比如开着过了 16 号）也要重算
  const providers = S.data.providers;
  const allBills = live(S, 'bills').sort((a, b) => (a.statementDate < b.statementDate ? 1 : a.statementDate > b.statementDate ? -1 : 0));
  const res = live(S, 'residents').sort((a, b) => (b.isOwner - a.isOwner) || (a.moveIn < b.moveIn ? -1 : 1));
  cache = {
    today: todayIso, providers, bills: allBills, residents: res,
    providerList: live(S, 'providers'),
    payments: housingPayments(S).sort((a, b) => (a.date < b.date ? 1 : -1)),
  };
  cache.ledger = buildRentLedger(S, todayIso);
  /** 同一类别的账单（网费换过公司也算一类），对比用 */
  cache.sameCategory = (b) => { const c = (providers[b.providerId] || {}).category; return allBills.filter(x => (providers[x.providerId] || {}).category === c); };
  return cache;
}

// ---------- 路由 ----------
function route() {
  const dec = s => { try { return decodeURIComponent(s); } catch (e) { return s; } };   // 截断的链接（%E0）不要让整个 app 白屏
  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(dec);
  const aliases = { overview: 'bills', analysis: 'bills', residents: 'tenants', collect: 'tenants' };
  const name = aliases[parts[0]] || (Object.prototype.hasOwnProperty.call(VIEWS, parts[0]) ? parts[0] : 'bills');
  return { name, params: parts.slice(1) };
}
const nav = (path) => { const target = '#/' + path; if (location.hash === target) render(); else location.hash = target; };

const ctx = {
  get S() { return S; }, get L() { return L; }, get D() { return derived(); },
  t, put, remove, batch, quietly, setSetting, setPref, mergeIn, nav, toast, render: () => render(),
  device: DEVICE, openAdd: (files) => (files ? addFiles(ctx, files) : openAdd(ctx)),
  sync: null, saveLocal, setLang: (l) => { L.lang = l; saveLocal(); setLang(l); renderShell(); render(); },
  setTheme: (th) => { L.theme = th; saveLocal(); applyTheme(); render(); },
  get editVersion() { return editVersion; },
  build: BUILD,
  /** 新版本已经在后台装好、这一页跑的还是旧代码（设置 → 关于里说一声） */
  updateReady: () => updateReady,
};

// ---------- 外壳：侧边栏（大屏）/ 底部标签（手机） ----------
function navIcon(path) {
  return h('span.nav-icon', { 'aria-hidden': 'true' },
    h('svg', { viewBox: '0 0 24 24', width: 24, height: 24, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.9, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', focusable: 'false' },
      h('path', { svg: true, d: path })));
}
function renderShell() {
  document.documentElement.lang = getLang();
  document.title = t('app.name');
  document.querySelector('meta[name="apple-mobile-web-app-title"]')?.setAttribute('content', t('app.name'));
  document.querySelector('link[rel="manifest"]')?.setAttribute('href', getLang() === 'zh-Hant-TW' ? 'manifest.zh-Hant-TW.webmanifest' : 'manifest.webmanifest');
  document.body.dataset.drop = t('drop.hint');
  const tabsEl = document.getElementById('tabs'); if (tabsEl) tabsEl.setAttribute('aria-label', t('nav.label'));
  const side = $('#side'), tabs = $('#tabs');
  const r0 = route().name;
  const cur = r0 === 'bill' ? 'bills' : r0 === 'person' ? 'tenants' : r0;
  side.replaceChildren(
    h('div.brand', null, h('img', { src: 'icons/icon-180-v3.png', alt: '', width: 32, height: 32 }),
      h('div', null, h('b', null, t('app.name')), S.settings.propertyName ? h('small', null, S.settings.propertyName) : null)),
    h('nav', { 'aria-label': t('nav.label') }, NAV.map(n => h('a.nav-item' + (cur === n.id ? '.on' : ''), { href: '#/' + n.id, 'aria-current': cur === n.id ? 'page' : null },
      navIcon(n.icon), t('nav.' + n.id)))),
    h('div.side-foot', null, h('a.nav-item' + (cur === 'settings' ? '.on' : ''), { href: '#/settings', 'aria-current': cur === 'settings' ? 'page' : null }, navIcon(SETTINGS_ICON), t('nav.settings')), h('div.sync-status', null, syncBadge())),
  );
  tabs.replaceChildren(...[...NAV, { id: 'settings', icon: SETTINGS_ICON }].map(n => h('a.tab' + (cur === n.id ? '.on' : ''), { href: '#/' + n.id, 'aria-current': cur === n.id ? 'page' : null }, navIcon(n.icon), h('span', null, t('nav.' + n.id)))));
}

function syncBadge() {
  const s = L.sync, todayIso = today(), phase = syncPhase(s, todayIso);
  const cls = { off: 'off', err: 'err', offline: 'wait', pending: 'wait', token: 'warn', ok: 'ok' }[phase];
  const text = phase === 'ok' ? (s.at ? t('sync.ok', { time: new Date(s.at).toLocaleTimeString(getLang(), { hour: 'numeric', minute: '2-digit' }) }) : t('sync.ok0'))
    : t({ off: 'sync.off', err: 'sync.error', offline: 'sync.offline', pending: 'sync.pending', token: 'sync.tokenSoon' }[phase]);
  const title = phase === 'err' ? t('syncErr.' + s.err.code, s.err.vars) : phase === 'token' ? settings.expiryText(s.tokenExp, todayIso) : '';
  return h('a.sync-badge.' + cls, { href: '#/settings', title }, h('span.dot', { 'aria-hidden': 'true' }), text);
}
function renderSyncBadge() {
  const foot = $('#side .sync-status'); if (foot) foot.replaceChildren(syncBadge());
  const top = $('#topSync'); if (top) top.replaceChildren(syncBadge());
}

function render() {
  const active = document.activeElement;
  const focusKey = active && active.dataset ? active.dataset.fid : null;     // 重画后把焦点放回同一个控件
  const { name, params } = route();
  renderShell();
  const main = $('#main');
  const sameView = main.dataset.view === name + '/' + params.join('/');
  const keep = sameView ? main.scrollTop : 0;
  const rentList = sameView && main.querySelector('.rent-record-list');
  const rentScroll = rentList && { top: rentList.scrollTop, left: rentList.scrollLeft };
  main.dataset.view = name + '/' + params.join('/');
  main.replaceChildren();
  const top = h('div.topbar', null, h('h1', null, name === 'bill' ? t('nav.bills') : name === 'person' ? t('nav.tenants') : t('nav.' + name)),
    h('span.sp'), h('div', { id: 'topSync' }, syncBadge()));
  main.append(top);
  const body = h('div.view.view-' + name);
  main.append(body);
  try { VIEWS[name].render(body, ctx, params); }
  catch (e) {
    // 安全模式：数据有问题时也要能导出备份、停止同步、清空这台设备
    console.error(e);
    body.replaceChildren(h('section.card', null, h('p.err', null, t('err.render'), ' ', String(e && e.message || e)),
      h('p.note', null, t('err.safe')),
      h('div.row', null,
        h('button.btn', { type: 'button', onclick: () => { const a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify({ app: 'house-ledger', kind: 'backup', v: 1, createdAt: new Date().toISOString(), state: S })], { type: 'application/json' })), download: 'house-ledger-backup.json' }); document.body.append(a); a.click(); a.remove(); } }, t('set.export')),
        L.sync ? h('button.btn', { type: 'button', onclick: () => ctx.sync.stop() }, t('set.stopSync')) : null,
        h('button.btn.danger', { type: 'button', onclick: async () => {
          if (!(await confirmDialog({ message: t('set.clearConfirm'), confirmLabel: t('set.clear'), danger: true }))) return;
          try { await clearUsage(); } catch (e) { /* 明细存储打不开：至少清掉账本 */ }
          localStorage.removeItem(KEY); location.reload();
        } }, t('set.clear')))));
  }
  main.scrollTop = keep;
  if (rentScroll) { const list = main.querySelector('.rent-record-list'); if (list) { list.scrollTop = rentScroll.top; list.scrollLeft = rentScroll.left; } }
  if (focusKey) { const el = document.querySelector(`[data-fid="${CSS.escape(focusKey)}"]`); if (el) el.focus({ preventScroll: true }); }
  else if (!sameView && !document.querySelector('dialog[open]') && main.contains(active) === false && active !== document.body) main.focus({ preventScroll: true });   // 换页后读屏、键盘从新页面开始
}

function applyTheme() {
  const th = L.theme === 'light' || L.theme === 'dark' ? L.theme : (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  document.documentElement.dataset.theme = th;
  const meta = $('meta[name="theme-color"]'); if (meta) meta.content = th === 'dark' ? '#141413' : '#f6f4ef';
}

// ---------- 同步 ----------
let pushTimer = null, lastSyncTry = 0;
const sync = createSync({
  getState: () => S,
  applyRemote: (merged) => { S = merged; cache = null; saveState(); render(); },
  getConfig: () => { refreshLocalSync(); return L.sync; },
  saveConfig: (cfg) => { if (L.sync === cfg) { saveLocal(); renderSyncBadge(); } },
  editVersion: () => editVersion,
  device: DEVICE,
});
ctx.sync = {
  // 等本机的用电明细读进来再同步，免得上传一份缺明细的账本
  now: () => { lastSyncTry = Date.now(); return usageLoaded.then(() => sync.syncNow()); },
  checkRepo: sync.checkRepo,
  connect: (cfg) => { sync.cancel(); L.sync = cfg; saveLocal(true); },
  stop: () => { clearTimeout(pushTimer); L.sync = null; sync.cancel(); saveLocal(true); render(); },
};
// PG&E 用电明细：和 PG&E 页面里的书签小程序连接（见 views/pge.js）
ctx.pge = createPge(ctx);
function schedulePush() { clearTimeout(pushTimer); pushTimer = setTimeout(() => ctx.sync.now(), 1500); }
const syncSoon = () => { if (L.sync && Date.now() - lastSyncTry > 5000) ctx.sync.now(); };
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { syncSoon(); checkUpdate(); }
  else { if (usageStore === 'idb') flushUsage(); if (L.sync && L.sync.dirty) ctx.sync.now(); }
});
window.addEventListener('focus', () => { syncSoon(); if (cache && cache.today !== today()) render(); });
window.addEventListener('online', () => { if (L.sync) ctx.sync.now(); });
setInterval(() => { if (document.visibilityState === 'visible') syncSoon(); }, 60000);

// ---------- 新版本 ----------
// 主屏幕上的 App 常常几天都只是切回来、不是重新打开，浏览器只在打开（导航）时才去看 sw.js 变了没有，
// register() 对已经装好的也不再检查：所以启动后、切回来时（最多半小时一次）自己 update()。
// sw.js 装好就 skipWaiting + clients.claim（这里不改）：新 worker 接管这一页时有 controllerchange，可这一页跑的还是打开时的代码，
// 关掉再打开才是新版，在「设置 → 关于」里说一声。第一次装（之前没有控制者）也有 controllerchange，那不算新版；
// 打开时程序文件走网络、页面已经是新代码，随后才换 worker 的也不算——所以要用 version.js 的 newerBuild 比版本号
const UPDATE_EVERY = 30 * 60 * 1000;
let updateReady = false, lastUpdateCheck = 0;
function checkUpdate() {
  const sw = navigator.serviceWorker;
  if (!sw || !sw.controller || Date.now() - lastUpdateCheck < UPDATE_EVERY) return;
  lastUpdateCheck = Date.now();
  sw.getRegistration().then(reg => reg && reg.update()).catch(() => { /* 离线、GitHub Pages 出错：下次再看 */ });
}
function watchUpdates() {
  const sw = navigator.serviceWorker;
  let controlled = !!sw.controller;
  sw.addEventListener('controllerchange', () => {
    const before = controlled;
    controlled = true;
    if (!before || updateReady || typeof caches === 'undefined') return;
    caches.keys().then(keys => {
      if (!newerBuild(keys)) return;
      updateReady = true;
      // 不整页重画（会打断正在填的表单）：设置页开着的话只把那一行露出来
      for (const el of document.querySelectorAll('.settings-update')) { el.hidden = false; const d = el.closest('details'); if (d) d.open = true; }
    }).catch(() => {});
  });
}

// ---------- 把 PDF 拖进窗口 ----------
let dragDepth = 0;
const hasFiles = e => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
window.addEventListener('dragenter', e => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); });
window.addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) document.body.classList.remove('dragging'); });
window.addEventListener('drop', e => {
  if (!hasFiles(e)) return;
  e.preventDefault(); dragDepth = 0; document.body.classList.remove('dragging');
  const files = [...e.dataTransfer.files];
  const json = files.find(f => /\.json$/i.test(f.name));
  if (json && !files.some(f => /\.pdf$/i.test(f.name))) { settings.importFile(ctx, json); return; }
  if (files.length) ctx.openAdd(files);
});
// ⌘N / Ctrl+N 添加账单
window.addEventListener('keydown', e => {
  if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'n' && !document.querySelector('dialog[open]')) { e.preventDefault(); ctx.openAdd(); }
});

// ---------- 启动 ----------
setLang(L.lang && LANGS.includes(L.lang) ? L.lang : 'zh-Hans');
applyTheme();
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (L.theme === 'auto') { applyTheme(); render(); } });
window.addEventListener('hashchange', render);
render();
if (L.sync) ctx.sync.now();
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  watchUpdates();
  navigator.serviceWorker.register('sw.js').then(() => checkUpdate()).catch(() => {});
}
window.__hl = { get S() { return S; }, ctx };   // 方便在浏览器控制台里查看
