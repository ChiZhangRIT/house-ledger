// 各 Utility 独立取分项、用量和服务期，不合并不同单位。
import { dayNumber, addDays } from './dates.js';
export const UTILITIES = ['electricity', 'gas', 'water', 'sewer', 'garbage', 'internet'];
export const UTILITY_INFO = {
  electricity: { category: 'energy', items: ['electric_delivery', 'electric_generation', 'electricity'], unit: 'kWh', color: 'var(--c-electricity)' },
  gas: { category: 'energy', items: ['gas'], unit: 'therm', color: 'var(--c-gas)' },
  water: { category: 'water', items: ['water'], unit: 'CCF', color: 'var(--c-water)' },
  sewer: { category: 'water', items: ['sewer'], color: 'var(--c-sewer)' },
  garbage: { category: 'water', items: ['garbage'], color: 'var(--c-garbage)' },
  internet: { category: 'internet', color: 'var(--c-internet)' },
};

// 分项允许负数抵扣；未分项的差额单列，不擅自归入某种费用。
export function billCostSeries(bills) {
  const labels = new Map();
  for (const b of bills) for (const i of b.items || []) labels.set(i.key || 'other', i.label || i.key);
  const byBill = bills.map(b => {
    const values = {};
    for (const i of b.items || []) values[i.key || 'other'] = (values[i.key || 'other'] || 0) + Math.round(i.amount * 100);
    const rest = Math.round(b.total * 100) - Object.values(values).reduce((s, v) => s + v, 0);
    if (rest) { values.unallocated = rest; labels.set('unallocated', 'Unallocated'); }
    return values;
  });
  return [...labels].map(([key, label]) => ({ key, label, values: byBill.map(v => v[key] == null ? null : v[key] / 100) }));
}

export function utilityRows(bills, providers, key, sourcePeriods = {}) {
  const info = UTILITY_INFO[key];
  return bills.filter(b => !b.deleted && providers[b.providerId]?.category === info.category).map(b => {
    const parts = (b.items || []).filter(i => info.items?.includes(i.key));
    const amount = key === 'internet' ? b.total : parts.length ? Math.round(parts.reduce((s, i) => s + i.amount, 0) * 100) / 100 : null;
    const usage = (b.usage || []).find(u => u.key === key);
    const p = b.itemPeriods?.[key] || sourcePeriods[b.id]?.items?.[key];
    // 总服务期来自水表，不能冒充污水和垃圾的独立周期。
    const missing = ['sewer', 'garbage'].includes(key) && !p;
    const start = p?.periodStart || (missing ? null : b.periodStart), end = p?.periodEnd || (missing ? null : b.periodEnd);
    const exclusive = end && !p && b.endInclusive ? addDays(end, 1) : end;
    const days = start && exclusive ? dayNumber(exclusive) - dayNumber(start) : null;
    return { bill: b, amount, usage: usage?.amount ?? null, unit: info.unit, start, end, endExclusive: exclusive, days,
      perDay: days > 0 && amount != null ? amount / days : null,
      usagePerDay: days > 0 && usage ? usage.amount / days : null };
  }).sort((a, b) => a.bill.statementDate.localeCompare(b.bill.statementDate));
}

const isLeap = y => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
/** 平移整年：2 月 29 日平移到平年时取 2 月 28 日，平移到闰年时保留（前 4 年仍是 2 月 29 日） */
export function shiftYears(iso, n) {
  let [y, m, d] = iso.split('-').map(Number);
  y += n;
  if (m === 2 && d === 29 && !isLeap(y)) d = 28;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** 平移不含的结束日：2 月 29 日平移到平年时取 3 月 1 日，这样 2 月 28 日（含）那天仍在参考期里 */
export function shiftYearsEnd(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  return m === 2 && d === 29 && !isLeap(y + n) ? `${y + n}-03-01` : shiftYears(iso, n);
}

/**
 * 前 years 年相同服务日期的日均值：按这一项 Utility 自己的服务日期整体向前平移，跨账单按实际覆盖天数折算；
 * 缺口或重叠不补齐、不重复计算，金额和用量各自保留缺失。
 * → { years, ok, reason?, start, end, endExclusive, days, perDay, usagePerDay, costChange, usageChange }
 *   reason：noDays（本期没有天数）| beforeHistory（参考期早于最早的记录）| gap（有没覆盖的天）| overlap（参考期内账单重叠）
 *   end 按本期的写法：含结束日的账单写参考期最后一天。
 */
export function yearReference(row, rows, years = 1) {
  if (!(row.days > 0)) return { years, ok: false, reason: 'noDays' };
  const start = shiftYears(row.start, -years), endExclusive = shiftYearsEnd(row.endExclusive, -years);
  const end = row.endExclusive === row.end ? endExclusive : addDays(endExclusive, -1);
  const from = dayNumber(start), to = dayNumber(endExclusive), days = to - from;
  const base = { years, start, end, endExclusive, days };
  if (!(days > 0)) return { ...base, ok: false, reason: 'noDays' };
  const others = [...rows].filter(r => r.bill.id !== row.bill.id && r.days > 0).sort((a, b) => a.start.localeCompare(b.start));
  if (!others.length || dayNumber(others[0].start) > from) return { ...base, ok: false, reason: 'beforeHistory' };
  let cursor = from, cost = 0, usage = 0, costKnown = true, usageKnown = true;
  for (const r of others) {
    const a = Math.max(from, dayNumber(r.start)), b = Math.min(to, dayNumber(r.endExclusive));
    if (a >= b) continue;
    if (a !== cursor) return { ...base, ok: false, reason: a < cursor ? 'overlap' : 'gap' };
    cursor = b;
    if (r.amount == null) costKnown = false; else cost += r.amount * (b - a) / r.days;
    if (r.usage == null) usageKnown = false; else usage += r.usage * (b - a) / r.days;
  }
  if (cursor !== to) return { ...base, ok: false, reason: 'gap' };
  const perDay = costKnown ? cost / days : null, usagePerDay = usageKnown ? usage / days : null;
  const change = (now, before) => now != null && before != null && before !== 0 ? (now - before) / Math.abs(before) : null;
  return { ...base, ok: true, perDay, usagePerDay, costChange: change(row.perDay, perDay), usageChange: change(row.usagePerDay, usagePerDay) };
}

/** 前 years 年同期；不可比较时为 null（去年同期的旧接口，异常提醒另有自己的规则，不用这里） */
export function utilityYearComparison(row, rows, years = 1) {
  const r = yearReference(row, rows, years);
  return r.ok ? r : null;
}

/** 所有往年：从前 1 年起，到参考期整个早于最早的记录为止，每一年独立判断能不能比较 */
export function utilityYearComparisons(row, rows) {
  if (!(row.days > 0)) return [];
  const first = rows.filter(r => r.bill.id !== row.bill.id && r.days > 0).map(r => r.start).sort()[0];
  const out = [];
  for (let n = 1; first && n <= 100 && shiftYearsEnd(row.endExclusive, -n) > first; n++) out.push(yearReference(row, rows, n));
  return out;
}
