// 用电明细：电力页面和 PG&E 账单详情里，按服务期看逐小时用电和室外温度。
// 明细独立于账单：不改账单金额、账单用量；明细合计与账单不一致时只列出差额，不调整任何一边。
import { h } from '../ui/dom.js';
import { t, num, date, period, pct, getLang } from '../i18n.js';
import { hourlyChart } from '../ui/charts.js';
import { statusChip } from './parts.js';
import { addDays } from '../core/dates.js';
import { chunkIndex, hourly, rawReadings, coverage, periodRange, lastUpdated, dataDays, dayStart, dayHours, localParts, zoneAbbr, hourLabel, localDate, seriesId } from '../core/usage.js';
import { pgeActions } from './pge.js';

const CHIP = { complete: 'good', partial: 'partial', notFetched: 'none', unavailable: 'none', pending: 'warning', empty: 'warning' };
const picked = new Map();          // 每个明细面板选中的日期：页面重画（比如同步）时保留

/** 某账单方的明细索引和来源信息 */
export function usageOf(ctx, providerId) {
  const S = ctx.S, series = S.data.usageSeries || {};
  const live = r => (r && !r.deleted ? r : null);
  return { providerId, kwh: chunkIndex(S, providerId, 'kwh'), temp: chunkIndex(S, providerId, 'temp'),
    series: live(series[seriesId(providerId, 'kwh')]), tempSeries: live(series[seriesId(providerId, 'temp')]) };
}
/** 一张账单的电力服务期（utilityRows 的一行）覆盖了多少明细 */
export function periodUsage(u, row) {
  const range = row && periodRange(row.start, row.endExclusive);
  if (!range) return null;
  const hours = hourly(u.kwh, 'kwh', range[0], range[1]);
  return { range, hours, cov: coverage(hours, u.series), updated: lastUpdated(u.kwh, range[0], range[1]) };
}

const kwh = v => num(v, Math.abs(v) < 10 ? 2 : 1) + ' kWh';
const temp = (v, unit = '°F') => num(v, v % 1 ? 1 : 0) + ' ' + unit;
const when = ms => new Date(ms).toLocaleString(getLang(), { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
export const coverageChip = cov => statusChip(CHIP[cov.status], t('ud.status.' + cov.status));
/** 覆盖情况的说明：有几小时、缺几小时、为什么缺 */
export function coverageText(cov) {
  const parts = [t('ud.hoursHave', { n: cov.have, of: cov.hours })];
  if (cov.partial) parts.push(t('ud.hoursPartial', { n: cov.partial }));
  if (cov.pending) parts.push(t('ud.hoursPending', { n: cov.pending }));
  if (cov.unavailable) parts.push(t('ud.hoursUnavailable', { n: cov.unavailable }));
  if (cov.notFetched) parts.push(t('ud.hoursNotFetched', { n: cov.notFetched }));
  if (cov.gap) parts.push(t('ud.hoursGap', { n: cov.gap }));
  if (cov.estimated) parts.push(t('ud.hoursEstimated', { n: cov.estimated }));
  return parts.join(t('p.sep'));
}
/** 最近一次获取的结果（失败时写原因，比如需要重新登录 PG&E） */
function lastFetch(series) {
  const last = series?.last;
  if (!last) return null;
  return last.ok ? null : h('p.note.warn-text', { role: 'status' }, '⚠ ' + t('ud.lastFailed', { time: when(last.at), reason: t('ud.err.' + last.code) === 'ud.err.' + last.code ? t('ud.err.unknown') : t('ud.err.' + last.code) }));
}
function sourceNote(u) {
  const src = u.series?.src, tsrc = u.tempSeries?.src;
  return h('p.note', null,
    src ? t('ud.source', { name: (src.name || '—') + (src.via ? ` (${src.via})` : '') }) : t('ud.noSource'),
    tsrc ? ' ' + t(tsrc.utility === false ? 'ud.tempOther' : 'ud.tempSource', { name: tsrc.name || '—', detail: tsrc.detail || '' }) : ' ' + t('ud.tempNone'));
}

// ---------- 账单详情 ----------
export function billUsageCard(ctx, bill, row) {
  const u = usageOf(ctx, bill.providerId), p = periodUsage(u, row);
  if (!p) return null;
  const { cov } = p;
  const card = h('section.card.usage-card', null, h('h2.section-h', null, t('ud.title')),
    h('div.usage-status', null, coverageChip(cov), h('span.small', null, coverageText(cov))),
    h('p.note', null, t('ud.period', { range: period(row.start, row.end, 'iso') }), p.updated ? ' · ' + t('ud.updated', { time: when(p.updated) }) : ''),
    lastFetch(u.series), pgeActions(ctx, { row }));
  if (cov.have + cov.partial) {
    const billKwh = row.usage;
    card.append(h('p.usage-total', null, t('ud.periodSum', { kwh: kwh(cov.total) }),
      billKwh != null ? h('span.muted', null, ' · ' + t('ud.billUsage', { kwh: kwh(billKwh) })
        + (cov.status === 'complete' ? ' · ' + t('ud.diff', { kwh: kwh(cov.total - billKwh) }) : ' · ' + t('ud.diffIncomplete'))) : null),
      h('p.note', null, t('ud.noAdjust')));
    const days = { first: row.start, last: row.end };
    const withData = p.hours.filter(x => x.value != null);
    // 对比日可以是任何有读数的日期（比如上一期或去年同一天），不限于本期
    const span = dataDays(u.kwh);
    card.append(dayViewer(u, { key: 'bill:' + bill.id, min: days.first, max: days.last, initial: localDate(withData.at(-1).start), compareMin: span.first, compareMax: span.last }));
  }
  card.append(sourceNote(u));
  return card;
}


// ---------- 电力页面 ----------
export function electricityUsageSection(ctx, rows) {
  const providerId = rows.at(-1)?.bill.providerId;
  if (!providerId) return null;
  const u = usageOf(ctx, providerId), span = dataDays(u.kwh);
  const sec = h('section.card.usage-card', null, h('h2.section-h', null, t('ud.title')),
    h('p.note', null, span ? t('ud.dataSpan', { from: span.first, to: span.last }) : t('ud.none')),
    lastFetch(u.series), pgeActions(ctx, { rows, series: u.series }));
  if (span) sec.append(dayViewer(u, { key: 'provider:' + providerId, min: span.first, max: span.last, initial: span.last }));
  // 各期覆盖：最新的在上面
  const list = rows.map(r => ({ r, p: periodUsage(u, r) })).filter(x => x.p).reverse();
  if (list.length) sec.append(h('details.usage-periods', null, h('summary', null, t('ud.byBill', { n: list.length })),
    h('div.table-scroll', null, h('table.data-table', null,
      h('thead', null, h('tr', null, [t('field.statementDate'), t('u.servicePeriod'), t('ud.statusCol'), t('ud.coverageCol'), t('ud.updatedCol')].map(x => h('th', { scope: 'col' }, x)))),
      h('tbody', null, list.map(({ r, p }) => h('tr', null,
        h('th.date-cell', { scope: 'row' }, h('a', { href: '#/bill/' + encodeURIComponent(r.bill.id) }, date(r.bill.statementDate, 'iso'))),
        h('td.date-cell', null, period(r.start, r.end, 'iso')),
        h('td', null, coverageChip(p.cov)),
        h('td.small', null, coverageText(p.cov)),
        h('td.small', null, p.updated ? when(p.updated) : '—'))))))));
  sec.append(sourceNote(u));
  return sec;
}

// ---------- 某一天的逐小时用电和温度；可以和另一天对比 ----------
/** 两天按当地钟点对齐：重复的 1 点（夏令时结束）各占一行，夏令时开始那天没有 2 点 */
export function alignDays(a, b) {
  const keyed = iso => {
    const seen = {};
    return dayHours(iso).map(s => { const hr = localParts(s).hour; seen[hr] = (seen[hr] || 0) + 1; return { key: hr * 2 + seen[hr] - 1, start: s }; });
  };
  const A = keyed(a), B = b ? keyed(b) : [];
  const keys = [...new Set([...A, ...B].map(x => x.key))].sort((x, y) => x - y);
  return keys.map(k => {
    const x = A.find(r => r.key === k), y = B.find(r => r.key === k);
    return { a: x?.start ?? null, b: y?.start ?? null, hour: k >> 1, repeat: k % 2 === 1, label: hourLabel((x || y).start, keys.includes((k >> 1) * 2 + 1)) };
  });
}
const dayMap = (idx, kind, iso) => new Map(iso ? hourly(idx, kind, dayStart(iso), dayStart(addDays(iso, 1))).map(r => [r.start, r]) : []);
const isPartial = x => !!x && x.value != null && x.n < x.of;

function dayViewer(u, { key, min, max, initial, compareMin = min, compareMax = max }) {
  const root = h('div.usage-day');
  const clamp = (d, lo = min, hi = max) => (d < lo ? lo : d > hi ? hi : d);
  const clampOther = d => clamp(d, compareMin, compareMax);
  /** 默认对比上周同一天；超出范围时换成相邻的、和所选日期不同的一天 */
  const defaultOther = day => [-7, -1, 1, 7].map(n => addDays(day, n)).find(d => d >= compareMin && d <= compareMax) || null;
  let st = picked.get(key) || { day: clamp(initial), other: null };
  const set = next => { st = { ...st, ...next }; picked.set(key, st); draw(); };
  const dateInput = (value, onchange, label, lo = min, hi = max) => h('input.usage-date', { type: 'date', value, min: lo, max: hi, 'aria-label': label,
    onchange: e => { if (e.target.value) onchange(e.target.value); } });
  function draw() {
    const { day, other } = st;
    const rows = alignDays(day, other);
    const startsA = dayHours(day), startsB = other ? dayHours(other) : [];
    const kA = dayMap(u.kwh, 'kwh', day), kB = dayMap(u.kwh, 'kwh', other), tA = dayMap(u.temp, 'temp', day), tB = dayMap(u.temp, 'temp', other);
    const val = (m, s) => (s == null ? null : m.get(s)?.value ?? null);
    const hasTemp = rows.some(r => val(tA, r.a) != null || val(tB, r.b) != null);
    const series = [{ name: t('ud.useOn', { date: day }), kind: 'bar', color: 'var(--c-electricity)', values: rows.map(r => val(kA, r.a)),
      partial: rows.map(r => isPartial(kA.get(r.a))), format: (v, i) => kwhNote(v, kA.get(rows[i].a)) }];
    if (other) series.push({ name: t('ud.useOn', { date: other }), kind: 'bar', color: 'var(--viz-muted)', values: rows.map(r => val(kB, r.b)),
      partial: rows.map(r => isPartial(kB.get(r.b))), format: (v, i) => kwhNote(v, kB.get(rows[i].b)) });
    if (hasTemp) {
      series.push({ name: t('ud.tempOn', { date: date(day, 'iso') }), kind: 'line', color: 'var(--c-gas)', values: rows.map(r => val(tA, r.a)), format: v => temp(v, u.tempSeries?.unit) });
      if (other) series.push({ name: t('ud.tempOn', { date: date(other, 'iso') }), kind: 'line', dashed: true, color: 'var(--c-gas)', values: rows.map(r => val(tB, r.b)), format: v => temp(v, u.tempSeries?.unit) });
    }
    const chart = h('div.usage-chart');
    const anyKwh = series.some(s => s.kind === 'bar' && s.values.some(v => v != null));
    root.replaceChildren(
      h('div.usage-controls', null,
        h('button.btn.small', { type: 'button', disabled: day <= min, 'aria-label': t('ud.prevDay'), onclick: () => set({ day: clamp(addDays(day, -1)) }) }, '‹'),
        dateInput(day, d => set({ day: clamp(d) }), t('ud.date')),
        h('button.btn.small', { type: 'button', disabled: day >= max, 'aria-label': t('ud.nextDay'), onclick: () => set({ day: clamp(addDays(day, 1)) }) }, '›'),
        other ? [h('span.muted', null, t('ud.vs')), dateInput(other, d => set({ other: clampOther(d) }), t('ud.compareDate'), compareMin, compareMax),
          h('button.link-btn', { type: 'button', onclick: () => set({ other: null }) }, t('ud.compareOff'))]
          : defaultOther(day) ? h('button.link-btn', { type: 'button', onclick: () => set({ other: defaultOther(day) }) }, t('ud.compareOn')) : null),
      ...[dayNote(day, kA, startsA), other ? dayNote(other, kB, startsB, kA, startsA) : null, chart].filter(Boolean));
    if (anyKwh) {
      const lab = i => `${rows[i].label}–${hourLabel((rows[i].a ?? rows[i].b) + 3600)}`;
      hourlyChart(chart, { title: t('ud.chartTitle'), labels: rows.map(r => r.label), longLabels: rows.map((r, i) => lab(i)), series,
        leftUnit: 'kWh', rightUnit: u.tempSeries?.unit || '°F', leftTick: v => num(v, v % 1 ? (v * 10 % 1 ? 2 : 1) : 0), rightTick: v => num(v, 0),
        height: 240, tableLabel: t('viz.table'), xName: t('ud.hour'), format: v => num(v, 2),
        tickAt: (i, every) => rows[i].hour % every === 0 && (every === 1 || !rows[i].repeat),     // 刻度落在整点上；重复的 1 点只在每小时都标时标出
        note: i => { const x = kA.get(rows[i].a); return isPartial(x) ? t('ud.partialHour', { n: x.n, of: x.of }) : x?.estimated ? t('ud.estimated') : ''; } });
      chart.append(h('p.note', null, t('ud.chartNote'), hasTemp ? ' ' + t('ud.tempAxisNote') : ''));
      const raw = rawReadings(u.kwh, dayStart(day), dayStart(addDays(day, 1)));
      if (raw.length && raw[0].res < 3600) chart.append(rawTable(raw));
    } else chart.append(h('p.empty-inline.muted', null, t('ud.noReadings')));
  }
  draw();
  return root;
}
function kwhNote(v, x) {
  if (v == null) return '—';
  return kwh(v) + (x && x.n < x.of ? ' · ' + t('ud.partialHour', { n: x.n, of: x.of }) : '') + (x?.estimated ? ' · ' + t('ud.estimated') : '');
}
/** 这一天的合计和读数情况；对比日另写与主日期的差 */
function dayNote(day, m, starts, base, baseStarts) {
  const list = starts.map(s => m.get(s)).filter(Boolean);
  const have = list.filter(x => x.value != null && x.n === x.of).length, total = list.reduce((s, x) => s + (x.value || 0), 0);
  const missing = starts.length - have;
  const parts = [t('ud.dayTotal', { date: day, kwh: kwh(Math.round(total * 1000) / 1000) }), t('ud.hoursHave', { n: have, of: starts.length })];
  if (missing) parts.push(t('ud.dayMissing', { n: missing }));
  if (list.some(x => x.estimated)) parts.push(t('ud.hoursEstimated', { n: list.filter(x => x.estimated).length }));
  if (starts.length === 23) parts.push(t('ud.dstStart'));
  if (starts.length === 25) parts.push(t('ud.dstEnd'));
  if (base) {
    const bl = baseStarts.map(s => base.get(s)).filter(Boolean), bTotal = bl.reduce((s, x) => s + (x.value || 0), 0);
    const complete = !missing && bl.filter(x => x.value != null && x.n === x.of).length === baseStarts.length;
    const d = total - bTotal;
    parts.push(complete ? t('ud.dayDiff', { kwh: (d > 0 ? '+' : '') + kwh(d), pct: bTotal ? pct(d / bTotal) : '—' }) : t('ud.dayDiffIncomplete'));
  }
  return h('p.usage-day-note', null, parts.join(t('p.sep')));
}
/** 15 分钟原始读数（不合成小时） */
function rawTable(raw) {
  return h('details.usage-raw', null, h('summary', null, t('ud.rawTitle', { n: raw.length, min: raw[0].res / 60 })),
    h('div.table-scroll', null, h('table.data-table', null,
      h('thead', null, h('tr', null, h('th', { scope: 'col' }, t('ud.interval')), h('th.num', { scope: 'col' }, 'kWh'), h('th', { scope: 'col' }, t('ud.quality')))),
      h('tbody', null, raw.map(r => h('tr', null, h('th', { scope: 'row' }, `${hourLabel(r.start)}–${hourLabel(r.end)} ${zoneAbbr(r.start)}`),
        h('td.num', null, r.value == null ? '—' : num(r.value, 3)), h('td.small', null, r.value == null ? t('ud.missing') : r.estimated ? t('ud.estimated') : '')))))));
}
