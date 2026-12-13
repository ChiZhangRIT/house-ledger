import test from 'node:test';
import assert from 'node:assert/strict';
import { utilityRows, utilityYearComparison } from '../src/core/utilities.js';
import { parse } from '../src/pdf/parsers/sunnyvale.js';

test('各 Utility 只使用自身分项与单位；网络公司切换保留连续历史', () => {
  const providers = { p: { category: 'energy' }, x: { category: 'internet' }, a: { category: 'internet' } };
  const bill = { id: 'b', providerId: 'p', statementDate: '2026-10-08', periodStart: '2026-09-01', periodEnd: '2026-09-30', endInclusive: true,
    total: 130, items: [{ key: 'electric_delivery', amount: 80 }, { key: 'electric_generation', amount: 30 }, { key: 'gas', amount: 20 }], usage: [{ key: 'electricity', amount: 300, unit: 'kWh' }, { key: 'gas', amount: 8, unit: 'therm' }] };
  const electricity = utilityRows([bill], providers, 'electricity')[0];
  assert.equal(electricity.amount, 110); assert.equal(electricity.usage, 300); assert.equal(electricity.days, 30);
  assert.equal(utilityRows([bill], providers, 'gas')[0].amount, 20);
  assert.equal(utilityRows([{ ...bill, items: [] }], providers, 'gas')[0].amount, null);
  const internet = utilityRows([{ ...bill, providerId: 'x', total: -4 }, { ...bill, id: 'c', providerId: 'a', total: 65 }], providers, 'internet');
  assert.deepEqual(internet.map(x => x.amount), [-4, 65]);
});

test('市政分项各用自己的服务期；缺失污水周期时不套用水表周期', () => {
  const lines = ['CITY OF SUNNYVALE', 'UTILITY ACCOUNT SUMMARY FOR 000000-00000', 'Bill Date: 10/22/2026', 'Current Charges  300.00', 'ACCOUNT DETAIL',
    'WATER SERVICE  SERVICE PERIOD', 'Domestic Meter #0  08/20/26 10/14/26  55  100.00 112.00', 'Total Water Service  12.00 CCF  $100.00',
    'SEWER SERVICE  SERVICE PERIOD', 'Single-Family Sewer  08/15/26 10/19/26  120.00', 'Total Sewer Service  $120.00',
    'GARBAGE SERVICE  SERVICE PERIOD', '43-Gal Cart Curb  08/15/26 10/19/26  80.00', 'Total Garbage Service  $80.00', 'Total Current Charges  $300.00'];
  const draft = parse(lines, lines.join('\n'));
  assert.deepEqual(draft.servicePeriods.sewer, { periodStart: '2026-08-15', periodEnd: '2026-10-19' });
  const b = { ...draft, id: 'b', providerId: 'p', itemPeriods: draft.servicePeriods };
  const providers = { p: { category: 'water' } };
  assert.equal(utilityRows([b], providers, 'water')[0].days, 55);
  assert.equal(utilityRows([b], providers, 'garbage')[0].days, 65);
  delete b.itemPeriods;
  assert.equal(utilityRows([b], providers, 'sewer')[0].start, null);
  assert.equal(utilityRows([b], providers, 'sewer', { b: { items: draft.servicePeriods } })[0].days, 65);
});

test('账单费用堆叠保留抵扣和重复分项，未分项差额单列，净额等于账单', async () => {
  const { billCostSeries } = await import('../src/core/utilities.js');
  const series = billCostSeries([
    { total: 100, items: [{ key: 'internet', amount: 110 }, { key: 'internet', amount: 5 }, { key: 'discount', amount: -20 }] },
    { total: -4, items: [{ key: 'discount', amount: -4 }] },
  ]);
  assert.deepEqual(series.find(s => s.key === 'internet').values, [115, null]);
  assert.deepEqual(series.find(s => s.key === 'discount').values, [-20, -4]);
  assert.deepEqual(series.find(s => s.key === 'unallocated').values, [5, null]);
  assert.deepEqual([0, 1].map(i => series.reduce((n, s) => n + (s.values[i] || 0), 0)), [100, -4]);
});

const electric = (id, start, end, amount, usage) => ({ id, providerId: 'p', statementDate: end, periodStart: start, periodEnd: end, endInclusive: true,
  total: amount, items: [{ key: 'electric_delivery', amount }], usage: [{ key: 'electricity', amount: usage, unit: 'kWh' }] });
const rowsOf = bills => utilityRows(bills, { p: { category: 'energy' } }, 'electricity');
const yearlyBills = () => [electric('a', '2025-08-15', '2025-09-14', 31, 310), electric('b', '2025-09-15', '2025-10-14', 90, 600), electric('now', '2026-09-01', '2026-09-30', 180, 600)];

test('同比按同一服务日期跨账单折算，而非按出账月份或整张账单匹配', () => {
  const rows = rowsOf(yearlyBills()), ref = utilityYearComparison(rows.at(-1), rows);
  assert.equal(ref.start, '2025-09-01'); assert.equal(ref.end, '2025-09-30'); assert.equal(ref.days, 30);
  assert.ok(Math.abs(ref.perDay - (14 + 16 * 3) / 30) < 1e-10);
  assert.ok(Math.abs(ref.usagePerDay - (140 + 320) / 30) < 1e-10);
  assert.ok(Math.abs(ref.costChange - (180 / 62 - 1)) < 1e-10);
});

test('同比拒绝历史缺口、重复和重叠，不补齐缺失天数', () => {
  for (const start of ['2025-09-16', '2025-09-14']) {
    const bills = yearlyBills(); bills[1].periodStart = start;
    const rows = rowsOf(bills);
    assert.equal(utilityYearComparison(rows.at(-1), rows), null);
  }
  const bills = yearlyBills(); bills.push({ ...bills[0], id: 'duplicate' });
  const rows = rowsOf(bills);
  assert.equal(utilityYearComparison(rows.at(-1), rows), null);
});

test('同比独立保留用量或金额缺失，不将缺失值当零', () => {
  for (const missing of ['usage', 'items']) {
    const bills = yearlyBills(); bills[1][missing] = [];
    const rows = rowsOf(bills), ref = utilityYearComparison(rows.at(-1), rows);
    assert.equal(ref[missing === 'usage' ? 'usagePerDay' : 'perDay'], null);
    assert.equal(ref[missing === 'usage' ? 'usageChange' : 'costChange'], null);
    assert.ok(ref[missing === 'usage' ? 'perDay' : 'usagePerDay'] > 0);
  }
});

test('闰年按各自计费天数计算；去年同期为零不计算百分比', () => {
  const rows = rowsOf([electric('prior', '2023-02-01', '2023-02-28', 0, 280), electric('now', '2024-02-01', '2024-02-29', 29, 290)]);
  const ref = utilityYearComparison(rows.at(-1), rows);
  assert.equal(rows.at(-1).days, 29); assert.equal(ref.days, 28);
  assert.equal(ref.usagePerDay, 10); assert.equal(ref.usageChange, 0);
  assert.equal(ref.perDay, 0); assert.equal(ref.costChange, null);
});

// ---------- 往年同期（多年） ----------
const { yearReference, utilityYearComparisons, shiftYears } = await import('../src/core/utilities.js');
/** 连续的月度账单：每期 [当月 15 日, 次月 14 日]，含结束日；金额和用量按天数 × 当年的日均值 */
function monthly(fromYear, toYear, perDay = y => ({ cost: y - 2020, kwh: 10 * (y - 2020) })) {
  const out = [];
  for (let y = fromYear; y <= toYear; y++) for (let m = 1; m <= 12; m++) {
    const start = `${y}-${String(m).padStart(2, '0')}-15`, endEx = m === 12 ? `${y + 1}-01-15` : `${y}-${String(m + 1).padStart(2, '0')}-15`;
    const end = new Date(Date.parse(endEx) - 864e5).toISOString().slice(0, 10), days = (Date.parse(endEx) - Date.parse(start)) / 864e5, v = perDay(y);
    out.push(electric(`${y}-${m}`, start, end, v.cost * days, v.kwh * days));
  }
  return out;
}

test('往年同期：每一年各自平移服务日期，按天折算；默认列出到最早记录为止的所有往年', () => {
  const bills = [...monthly(2022, 2025), electric('now', '2026-01-03', '2026-02-01', 300, 3000)];
  const rows = rowsOf(bills), now = rows.find(r => r.bill.id === 'now'), all = utilityYearComparisons(now, rows);
  assert.deepEqual(all.map(r => [r.years, r.ok, r.start, r.end]), [
    [1, true, '2025-01-03', '2025-02-01'], [2, true, '2024-01-03', '2024-02-01'], [3, true, '2023-01-03', '2023-02-01'], [4, false, '2022-01-03', '2022-02-01']]);
  assert.equal(all[3].reason, 'beforeHistory');                      // 2022-01-15 才有记录
  // 跨两张账单：1/3–1/14 属于前一年 12 月 15 日开始的那期，按那一年的日均值折算
  // 2024-01-03 – 2024-02-01：12 天在 2023 年 12 月 15 日那期（日均 3），18 天在 2024 年 1 月 15 日那期（日均 4）
  assert.ok(Math.abs(all[1].perDay - (12 * 3 + 18 * 4) / 30) < 1e-10);
  assert.ok(Math.abs(all[0].usagePerDay - (12 * 40 + 18 * 50) / 30) < 1e-10);
  assert.ok(Math.abs(all[2].costChange - (10 / ((12 * 2 + 18 * 3) / 30) - 1)) < 1e-10);
});

test('往年同期：某一年有缺口或重叠只影响那一年，其他年份照常比较', () => {
  const bills = [...monthly(2022, 2025), electric('now', '2026-03-01', '2026-03-31', 310, 3100)];
  bills.splice(bills.findIndex(b => b.id === '2024-2'), 1);                          // 2024 年 2 月 15 日那期缺失
  const dup = bills.find(b => b.id === '2023-3'); bills.push({ ...dup, id: 'dup' });  // 2023 年 3 月那期重复
  const rows = rowsOf(bills), all = utilityYearComparisons(rows.find(r => r.bill.id === 'now'), rows);
  assert.deepEqual(all.map(r => [r.years, r.ok, r.reason || null]), [[1, true, null], [2, false, 'gap'], [3, false, 'overlap'], [4, true, null]]);
  assert.ok(all[3].perDay > 0 && all[0].perDay > 0);
});

test('往年同期：金额、用量的缺失和零在各年份独立处理；零不算百分比', () => {
  const bills = [...monthly(2023, 2025, y => ({ cost: y === 2025 ? 0 : 3, kwh: 20 })), electric('now', '2026-05-15', '2026-06-14', 93, 620)];
  bills.find(b => b.id === '2024-5').usage = [];
  const rows = rowsOf(bills), [y1, y2, y3] = utilityYearComparisons(rows.find(r => r.bill.id === 'now'), rows);
  assert.deepEqual([y1.perDay, y1.costChange, y1.usagePerDay], [0, null, 20]);
  assert.deepEqual([y2.usagePerDay, y2.usageChange, y2.perDay], [null, null, 3]);
  assert.ok(Math.abs(y2.costChange - 0) < 1e-10);
  assert.equal(y3.usagePerDay, 20);
});

test('往年同期：闰年 2 月 29 日、含结束日的账单和跨年服务期', () => {
  assert.equal(shiftYears('2028-02-29', -1), '2027-02-28');
  assert.equal(shiftYears('2028-02-29', -4), '2024-02-29');
  // 2028 年 2 月整月（含 29 日）：前 1 年 28 天，前 4 年 29 天
  const feb = electric('now', '2028-02-01', '2028-02-29', 29, 290);
  const hist = [electric('a', '2024-01-01', '2024-03-31', 91, 910), electric('b', '2024-04-01', '2027-12-31', 0, 0)];
  const rows = rowsOf([...hist, electric('c', '2028-01-01', '2028-01-31', 31, 310), feb]);
  const r1 = yearReference(rows.at(-1), rows, 1), r4 = yearReference(rows.at(-1), rows, 4);
  assert.deepEqual([r1.start, r1.end, r1.days], ['2027-02-01', '2027-02-28', 28]);
  assert.deepEqual([r4.start, r4.end, r4.days, r4.ok], ['2024-02-01', '2024-02-29', 29, true]);
  // 含 2025 年 2 月 28 日结束的账单：前 1 年的参考期包含 2024 年 2 月 29 日，写出真实的最后一天
  const r = yearReference(rowsOf([electric('now', '2025-02-01', '2025-02-28', 28, 280)])[0], rowsOf([electric('p', '2024-01-01', '2024-03-31', 91, 910)]), 1);
  assert.deepEqual([r.start, r.end, r.endExclusive, r.days], ['2024-02-01', '2024-02-29', '2024-03-01', 29]);
  // 跨年服务期：12 月 16 日 – 次年 1 月 15 日，每一年分别平移年份
  const span = rowsOf([...monthly(2023, 2025), electric('now', '2025-12-16', '2026-01-15', 300, 3000)]);
  const [s1, s2] = utilityYearComparisons(span.at(-1), span);
  assert.deepEqual([s1.start, s1.end, s2.start, s2.end], ['2024-12-16', '2025-01-15', '2023-12-16', '2024-01-15']);
  assert.equal(s2.days, 31);
});

test('往年同期按服务日期，不按出账月份：出账日期不同月份也按实际覆盖天数折算', () => {
  const bills = [electric('a', '2025-08-20', '2025-09-19', 31, 310), electric('b', '2025-09-20', '2025-10-19', 60, 600), electric('now', '2026-09-01', '2026-09-30', 90, 900)];
  bills[0].statementDate = '2025-09-25'; bills[1].statementDate = '2025-10-25';
  const rows = rowsOf(bills), [ref] = utilityYearComparisons(rows.at(-1), rows);
  assert.ok(Math.abs(ref.perDay - (19 * 1 + 11 * 2) / 30) < 1e-10);
});

test('前 1 年同期与原来的去年同期算法结果一致（随机账单，含缺口、重叠和缺失值）', async () => {
  const { shiftYear } = await import('../src/core/analytics.js');
  const { dayNumber } = await import('../src/core/dates.js');
  // 改动前 utilityYearComparison 的原样副本
  function legacy(row, rows) {
    if (!(row.days > 0)) return null;
    const start = shiftYear(row.start, -1), endExclusive = shiftYear(row.endExclusive, -1);
    const from = dayNumber(start), to = dayNumber(endExclusive), days = to - from;
    if (!(days > 0)) return null;
    let cursor = from, cost = 0, usage = 0, costKnown = true, usageKnown = true;
    for (const r of [...rows].filter(r => r.bill.id !== row.bill.id && r.days > 0).sort((a, b) => a.start.localeCompare(b.start))) {
      const a = Math.max(from, dayNumber(r.start)), b = Math.min(to, dayNumber(r.endExclusive));
      if (a >= b) continue;
      if (a !== cursor) return null;
      cursor = b;
      if (r.amount == null) costKnown = false; else cost += r.amount * (b - a) / r.days;
      if (r.usage == null) usageKnown = false; else usage += r.usage * (b - a) / r.days;
    }
    if (cursor !== to) return null;
    const perDay = costKnown ? cost / days : null, usagePerDay = usageKnown ? usage / days : null;
    const change = (now, before) => now != null && before != null && before !== 0 ? (now - before) / Math.abs(before) : null;
    return { start, endExclusive, days, perDay, usagePerDay, costChange: change(row.perDay, perDay), usageChange: change(row.usagePerDay, usagePerDay) };
  }
  let seed = 11; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  let compared = 0;
  for (let k = 0; k < 300; k++) {
    const bills = []; let d = Date.UTC(2023, 0, 1 + Math.floor(rnd() * 60));
    for (let i = 0; i < 30; i++) {
      const len = 25 + Math.floor(rnd() * 10), s = d + (rnd() < 0.05 ? 864e5 * 3 : rnd() < 0.05 ? -864e5 * 2 : 0), e = s + (len - 1) * 864e5;
      const iso = ms => new Date(ms).toISOString().slice(0, 10);
      const b = electric('b' + i, iso(s), iso(e), rnd() < 0.05 ? 0 : Math.round(rnd() * 100), Math.round(rnd() * 500));
      if (rnd() < 0.05) b.usage = [];
      if (rnd() < 0.05) b.items = [];
      bills.push(b); d = e + 864e5;
    }
    const rows = rowsOf(bills);
    for (const row of rows.slice(12)) {
      const a = legacy(row, rows), b = utilityYearComparison(row, rows);
      // 唯一有意的改动：不含的结束日是闰年 2 月 29 日时，原来平移成 2 月 28 日、少算参考期最后一天；现在平移成 3 月 1 日
      if (row.endExclusive.endsWith('-02-29')) { if (b) assert.equal(b.endExclusive.slice(5), '03-01'); continue; }
      assert.equal(!!b, !!a);
      if (a) { compared++; for (const key of Object.keys(a)) assert.deepEqual(b[key], a[key], key); }
    }
  }
  assert.ok(compared > 500);
});

test('不含的结束日落在 2 月 29 日：参考期不少算最后一天，只有一天的账单也能比较', () => {
  const hist = rowsOf([electric('h', '2026-12-01', '2027-03-31', 121, 1210)]);
  const one = yearReference(rowsOf([electric('now', '2028-02-28', '2028-02-28', 1, 10)])[0], hist, 1);
  assert.deepEqual([one.ok, one.start, one.end, one.endExclusive, one.days], [true, '2027-02-28', '2027-02-28', '2027-03-01', 1]);
  const month = yearReference(rowsOf([electric('now', '2028-01-29', '2028-02-28', 31, 310)])[0], hist, 1);
  assert.deepEqual([month.start, month.end, month.days], ['2027-01-29', '2027-02-28', 31]);
});
