// 用电明细页面：假 DOM 里渲染账单详情的明细卡片和电力页面的明细，全是编的读数
import test from 'node:test';
import assert from 'node:assert/strict';
import { installDom, find, all, Element } from './helpers/dom.mjs';
import { setLang } from '../src/i18n.js';
import { blankState, stamp } from '../src/core/store.js';
import { ingest, dayStart } from '../src/core/usage.js';
import { utilityRows } from '../src/core/utilities.js';
import { billUsageCard, electricityUsageSection, alignDays } from '../src/views/usage.js';

const H = 3600;
function fixture() {
  const S = blankState();
  S.data.providers.p_pge = { id: 'p_pge', name: 'PG&E', category: 'energy', updatedAt: 1 };
  const bill = (id, statementDate, periodStart, periodEnd, kwh) => ({ id, providerId: 'p_pge', statementDate, periodStart, periodEnd, endInclusive: true, total: 100,
    items: [{ key: 'electric_delivery', amount: 60 }, { key: 'electric_generation', amount: 40 }], usage: [{ key: 'electricity', amount: kwh, unit: 'kWh' }], updatedAt: 1 });
  for (const b of [bill('b1', '2026-10-20', '2026-09-16', '2026-10-15', 400), bill('b2', '2026-11-19', '2026-10-16', '2026-11-16', 420)]) S.data.bills[b.id] = b;
  // 10 月 16 日到 11 月 13 日每小时 0.5 kWh（11 月 3 日 5 点缺一小时，11 月 4 日 8 点是估算），温度 50–70 °F；之后还没发布
  const a = dayStart('2026-10-16'), b = dayStart('2026-11-14'), readings = [], temps = [];
  for (let s = a; s < b; s += H) {
    if (s === dayStart('2026-11-03') + 5 * H) continue;
    readings.push({ start: s, end: s + H, value: 0.5, estimated: s === dayStart('2026-11-04') + 8 * H });
    temps.push({ start: s, end: s + H, value: 60 + 10 * Math.sin((s - a) / H / 24 * 2 * Math.PI) });
  }
  const { puts } = ingest(S, { providerId: 'p_pge', at: Date.UTC(2026, 10, 15, 18), source: { name: 'PG&E', via: 'test' },
    series: [{ kind: 'kwh', from: dayStart('2023-12-01'), through: b, ranges: [[dayStart('2026-09-01'), dayStart('2026-11-17')]], readings },
      { kind: 'temp', unit: '°F', source: { name: 'Test weather', utility: false, detail: '示例' }, readings: temps }] });
  for (const [c, rec] of puts) S.data[c][rec.id] = stamp(rec, S.data[c][rec.id], 10);
  const rows = utilityRows(Object.values(S.data.bills), S.data.providers, 'electricity', {});
  return { ctx: { S }, rows };
}
function dom() {
  const env = installDom();
  const make = env.doc.createElement, makeNS = env.doc.createElementNS;
  const patch = el => { el.style.setProperty = (k, v) => { el.style[k] = v; }; el.querySelectorAll = sel => all(el, x => sel === '.viz-hit' && (x.attrs.class || '').includes('viz-hit')); return el; };
  env.doc.createElement = tag => patch(make(tag));
  env.doc.createElementNS = (ns, tag) => patch(makeNS(ns, tag));
  Object.defineProperty(Element.prototype, 'className', { configurable: true, get() { return this.attrs.class || ''; }, set(v) { this.attrs.class = v; } });
  return env;
}
const text = el => el.textContent;
const bars = root => all(root, el => el.tag === 'g' && /^viz-part/.test(el.attrs.class || '')).length;

test('账单详情：服务期的覆盖状态、待发布小时、合计与账单用量并列，不改账单', () => {
  const env = dom();
  try {
    setLang('zh-Hans');
    const { ctx, rows } = fixture();
    const before = JSON.stringify(ctx.S.data.bills);
    const card = billUsageCard(ctx, ctx.S.data.bills.b2, rows.find(r => r.bill.id === 'b2'));
    const s = text(card);
    assert.match(s, /部分/);
    assert.match(s, /72 小时来源尚未发布/);                         // 11 月 14–16 日
    assert.match(s, /1 小时含估算值/);
    assert.match(s, /明细不完整，不与账单比较合计/);
    assert.match(s, /温度来自 Test weather，不是 PG&E 数据/);
    assert.equal(JSON.stringify(ctx.S.data.bills), before);
    // 默认显示服务期里最后一天有读数的日期（11 月 13 日）
    assert.match(s, /2026年11月13日 合计 12\.0 kWh/);
  } finally { env.restore(); }
});

test('夏令时结束那天 25 根柱子，缺读数的小时不画；可以和另一天对比', () => {
  const env = dom();
  try {
    setLang('zh-Hans');
    const { ctx, rows } = fixture();
    const card = billUsageCard(ctx, ctx.S.data.bills.b2, rows.find(r => r.bill.id === 'b2'));
    const input = find(card, el => el.tag === 'input' && el.attrs.type === 'date');
    input.value = '2026-11-01'; input.fire('change', { target: input });
    assert.equal(bars(card), 25);
    assert.match(text(card), /夏令时结束，这天有 25 小时/);
    const labels = all(card, el => el.tag === 'text').map(el => el.textContent);
    assert.ok(labels.includes('01:00 PDT') || labels.includes('00:00'));
    const d3 = find(card, el => el.tag === 'input' && el.attrs.type === 'date');
    d3.value = '2026-11-03'; d3.fire('change', { target: d3 });
    assert.equal(bars(card), 23);
    assert.match(text(card), /1 小时缺读数或读数不全，不计为 0/);
    find(card, el => el.tag === 'button' && el.textContent === '和另一天对比').click();
    assert.equal(bars(card), 23 + 24);
    assert.match(text(card), /有一天读数不全，不计算差额/);
  } finally { env.restore(); }
});

test('电力页面：已保存的日期范围和各期覆盖；更早的账单未获取的部分如实标出', () => {
  const env = dom();
  try {
    setLang('en');
    const { ctx, rows } = fixture();
    const sec = electricityUsageSection(ctx, rows);
    const s = text(sec);
    assert.match(s, /Readings saved from Oct 16, 2026 to Nov 13, 2026/);
    assert.match(s, /Coverage by bill \(2 bills\)/);
    assert.match(s, /No readings|Not available|Partial/);
  } finally { env.restore(); }
});

test('两天按当地钟点对齐：25 小时那天重复的 1 点单独一行，23 小时那天没有 2 点', () => {
  const rows = alignDays('2026-11-01', '2026-10-31');
  assert.equal(rows.length, 25);
  assert.deepEqual(rows.slice(1, 3).map(r => r.label), ['01:00 PDT', '01:00 PST']);
  assert.equal(rows[2].b, null);
  const spring = alignDays('2026-03-08', '2026-03-07');
  assert.equal(spring.length, 24);
  assert.equal(spring.find(r => r.label === '02:00').a, null);
});
