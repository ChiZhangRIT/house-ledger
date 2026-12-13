// 账单页「日均同期对比」的往年同期：假 DOM 渲染，全是编的账单
import test from 'node:test';
import assert from 'node:assert/strict';
import { installDom, find, all, Element } from './helpers/dom.mjs';
import { setLang } from '../src/i18n.js';
import { blankState } from '../src/core/store.js';
import { render } from '../src/views/bills.js';

function dom() {
  const env = installDom();
  const make = env.doc.createElement, makeNS = env.doc.createElementNS;
  const patch = el => { el.style.setProperty = (k, v) => { el.style[k] = v; }; el.querySelectorAll = sel => all(el, x => (x.attrs.class || '').split(' ').includes(sel.replace(/^\./, ''))); el.querySelector = sel => el.querySelectorAll(sel)[0] || null; return el; };
  env.doc.createElement = tag => patch(make(tag));
  env.doc.createElementNS = (ns, tag) => patch(makeNS(ns, tag));
  Object.defineProperty(Element.prototype, 'className', { configurable: true, get() { return this.attrs.class || ''; }, set(v) { this.attrs.class = v; } });
  return env;
}
/** 2022-07 起每月 16 日 – 次月 15 日的 PG&E 账单；2024-03-16 那期缺失 */
function fixture(prefs = {}, missing = '2024-03-16') {
  const iso = ms => new Date(ms).toISOString().slice(0, 10), bills = [];
  for (let i = 0; i < 53; i++) {
    const s = Date.UTC(2022, 6 + i, 16), e = Date.UTC(2022, 7 + i, 15), days = (e - s) / 864e5 + 1;
    if (iso(s) === missing) continue;
    bills.push({ id: 'b' + i, providerId: 'p', statementDate: iso(e + 3 * 864e5), periodStart: iso(s), periodEnd: iso(e), endInclusive: true, total: days * 3,
      items: [{ key: 'electric_delivery', amount: days * 2 }, { key: 'electric_generation', amount: days }], usage: [{ key: 'electricity', amount: days * 10, unit: 'kWh' }] });
  }
  bills.sort((a, b) => (a.statementDate < b.statementDate ? 1 : -1));
  const root = document.createElement('div'), S = blankState();
  const ctx = { S, D: { bills, providers: { p: { id: 'p', name: 'PG&E', category: 'energy' } } }, L: { prefs: { utility: 'electricity', utilityMetric: 'daily', ...prefs } },
    setPref: (k, v) => { ctx.L.prefs[k] = v; }, render: () => { root.replaceChildren(); render(root, ctx); }, nav: () => {}, openAdd: () => {} };
  render(root, ctx);
  return { root, ctx };
}
const text = el => el.textContent;

test('日均同期对比默认显示所有能比较的往年，年份开关逐年控制，不限于一年', () => {
  const env = dom();
  try {
    setLang('zh-Hans');
    const { root, ctx } = fixture();
    const toggles = all(root, el => (el.attrs.class || '').includes('year-toggle') && el.tag === 'button');
    assert.deepEqual(toggles.map(text), ['前 1 年', '前 2 年', '前 3 年', '前 4 年']);
    assert.ok(toggles.every(b => b.attrs['aria-pressed'] === 'true'));
    const legend = all(root, el => el.attrs.class === 'viz-legend-item').map(text);
    for (const n of [1, 2, 3, 4]) assert.ok(legend.includes(`前 ${n} 年同期（估算）`), legend.join());
    toggles[1].click();
    assert.deepEqual(ctx.L.prefs.yoyHidden, { electricity: [2] });
    const legend2 = all(root, el => el.attrs.class === 'viz-legend-item').map(text);
    assert.ok(!legend2.includes('前 2 年同期（估算）') && legend2.includes('前 3 年同期（估算）'));
    assert.equal(all(root, el => el.tag === 'button' && el.attrs['aria-pressed'] === 'false' && (el.attrs.class || '').includes('year-toggle')).length, 1);
  } finally { env.restore(); }
});

test('最新账单列出每一个往年的参考服务期、日均用量、日均费用和变化；不能比较的年份写明原因', () => {
  const env = dom();
  try {
    setLang('zh-Hans');
    const { root } = fixture({ yoyHidden: { electricity: [1, 2, 3, 4] } });             // 年份开关只影响图表，不影响这张表
    const table = find(root, el => el.tag === 'table' && (el.attrs.class || '').includes('yoy-table'));
    const rows = all(table, el => el.tag === 'tr').slice(1).map(text);
    assert.equal(rows.length, 5);
    assert.match(rows[0], /^本张账单2026-11-16 – 2026-12-1530/);
    assert.match(rows[1], /^前 1 年2025-11-16 – 2025-12-1530/);
    assert.match(rows[4], /^前 4 年2022-11-16 – 2022-12-1530/);
    assert.ok(rows.slice(1).every(r => /10\.0 kWh\/天\$3\.00\/天0%0%$/.test(r)), rows.join('\n'));
    assert.match(text(root), /这些历史同期数值是按账单天数折算的估算，不是逐日实测/);
    // 2024-11-16 那期缺失：只有前 2 年不能比较，其他年份照常
    const gap = fixture({}, '2024-11-16').root;
    const gapRows = all(find(gap, el => el.tag === 'table' && (el.attrs.class || '').includes('yoy-table')), el => el.tag === 'tr').slice(1).map(text);
    assert.match(gapRows[2], /^前 2 年2024-11-16 – 2024-12-1530无法比较：参考期内有没有账单记录的日期$/);
    assert.match(gapRows[3], /^前 3 年.*0%0%$/);
  } finally { env.restore(); }
});

test('提示框写出每张账单真实的参考日期；缺一期的那一年写明无法比较', () => {
  const env = dom();
  try {
    setLang('en');
    const { root } = fixture();
    const plot = find(root, el => (el.attrs.class || '').includes('viz-plot'));
    const hits = all(plot, el => el.attrs.class === 'viz-hit');
    const tip = () => text(find(root, el => el.attrs.class === 'viz-tip'));
    const idx = hits.findIndex(h => h.attrs['aria-label'].includes('2026-03-16 – 2026-04-15'));
    hits[idx].fire('focus');
    assert.match(tip(), /1 year earlier: 2025-03-16 – 2025-04-15/);
    assert.match(tip(), /2 years earlier: not comparable \(some days in the reference period have no bill record\)/);
    assert.match(tip(), /3 years earlier: 2023-03-16 – 2023-04-15/);
    hits.at(-1).fire('focus');
    assert.match(tip(), /4 years earlier: 2022-11-16 – 2022-12-15/);
    // 表格里每一格也带参考日期
    find(root, el => el.tag === 'button' && el.textContent === 'Table').click();
    assert.match(text(root), /2024-11-16 – 2024-12-15/);
  } finally { env.restore(); }
});

test('整期总量视图保留电力费用堆叠，不显示往年开关', () => {
  const env = dom();
  try {
    setLang('zh-Hans');
    const { root } = fixture({ utilityMetric: 'total' });
    assert.equal(all(root, el => (el.attrs.class || '').includes('year-toggle')).length, 0);
    const legend = all(root, el => el.attrs.class === 'viz-legend-item').map(text);
    assert.ok(legend.includes('电力输配费') && legend.includes('发电费'));
    assert.equal(find(root, el => (el.attrs.class || '').includes('yoy-table')), null);
  } finally { env.restore(); }
});

test('柱子太多、每屏放不下 12 张时少放几张，柱子不细于 4px，并提示可以横向滚动', async () => {
  const env = dom();
  try {
    setLang('zh-Hans');
    const { columnChart } = await import('../src/ui/charts.js');
    Object.defineProperty(Element.prototype, 'clientWidth', { configurable: true, get: () => 300 });
    const el = document.createElement('section');
    const series = [1, 2, 3, 4, 5].map(k => ({ key: 's' + k, name: 'S' + k, color: '#000', values: Array.from({ length: 10 }, (_, i) => i + k) }));
    columnChart(el, { labels: Array.from({ length: 10 }, (_, i) => 'L' + i), series, visibleCount: 12, minBarWidth: 4, billHelp: true, format: String, tickFormat: String, tableLabel: '表格' });
    const hit = find(el, x => x.attrs.class === 'viz-hit'), band = +hit.attrs.width;
    const bar = find(el, x => x.attrs.class === 'viz-bar');
    // 圆角柱子的路径：M x,… Q x,y x+r,y H x+w-r Q x+w,y …，取两个 Q 之后的 x+w
    const w = +bar.attrs.d.match(/H[\d.]+Q([\d.]+),/)[1] - +bar.attrs.d.match(/^M([\d.]+)/)[1];
    assert.ok(band * 10 > 300, '应该可以横向滚动');
    assert.ok(w >= 4 - 1e-9, '柱宽 ' + w);
    assert.match(text(find(el, x => (x.attrs.class || '').includes('viz-help'))), /横向滚动/);
  } finally { delete Element.prototype.clientWidth; env.restore(); }
});
