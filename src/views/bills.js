// 账单主页：最新原始账单 + 每项 Utility 的独立图表与记录。
import { h } from '../ui/dom.js';
import { t, money, period, date, num, pct } from '../i18n.js';
import { columnChart } from '../ui/charts.js';
import { UTILITIES, UTILITY_INFO, utilityRows, billCostSeries, utilityYearComparisons } from '../core/utilities.js';
import { ITEM_COLOR } from '../ui/colors.js';
import { emptyState } from './parts.js';
import { fieldGuide } from './notes.js';
import { electricityUsageSection } from './usage.js';

export function render(root, ctx) {
  const D = ctx.D, prefs = ctx.L.prefs;
  root.append(h('div.page-intro', null, h('p.muted', null, t('bills.intro')),
    h('button.btn.primary', { type: 'button', onclick: () => ctx.openAdd() }, '＋ ' + t('nav.add'))));
  if (!D.bills.length) { root.append(emptyState(t('bills.none'))); return; }
  const latest = ['energy', 'water', 'internet'].map(cat => D.bills.find(b => D.providers[b.providerId]?.category === cat)).filter(Boolean);
  root.append(h('section', null, h('h2.section-h', null, t('ov.latest')), h('div.latest-grid', null, latest.map(b =>
    h('a.latest-card', { href: '#/bill/' + encodeURIComponent(b.id) },
      h('b', null, D.providers[b.providerId].name), h('div.latest-amt.num', null, money(b.total)),
      h('div.small.muted', null, D.providers[b.providerId].category === 'water' ? t('u.meterPeriod') + ' ' : '', period(b.periodStart, b.periodEnd, 'iso')),
      h('div.small.muted', null, t('bills.issued') + ' ' + date(b.statementDate, 'iso')))))));
  const key = UTILITIES.includes(prefs.utility) ? prefs.utility : 'electricity';
  const info = UTILITY_INFO[key], all = utilityRows(D.bills, D.providers, key, ctx.S.data.servicePeriods);
  const daily = prefs.utilityMetric === 'daily';
  const rows = all;
  const set = (k, v) => { ctx.setPref(k, v); ctx.render(); };
  root.append(h('section', null,
    h('h2.section-h', null, t('u.browse')),
    h('div.card.utility-controls', null,
      h('div.seg-tabs.utility-tabs', { role: 'tablist', 'aria-label': t('u.choose') }, UTILITIES.map(k =>
        h('button.seg-tab' + (key === k ? '.on' : ''), { type: 'button', role: 'tab', 'aria-selected': String(key === k), onclick: () => set('utility', k) }, t(k === 'electricity' ? 'u.electricityTab' : 'u.' + k)))))));
  if (!rows.length) { root.append(emptyState(t('an.noData'))); return; }
  if (key === 'electricity') root.append(h('p.utility-explanation', null, t('u.electricityNote')));
  const last = all.at(-1), prev = all.at(-2);
  const stat = (label, val, note) => h('div.stat', null, h('span.stat-label', null, label), h('span.stat-value.num', null, val), h('span.stat-sub', null, note));
  const dates = r => h('span', null, r?.start ? t('u.servicePeriod') + ' ' + period(r.start, r.end, 'iso') : t('u.unknownPeriod'));
  const totalNote = r => [dates(r), r?.days > 0 ? h('span', null, t('u.periodTotal', { n: r.days })) : null];
  root.append(h('section.stats.utility-stats', null,
    stat(t('u.latestCost'), money(last.amount), totalNote(last)),
    info.unit ? stat(t('u.latestUsage'), last.usage == null ? '—' : num(last.usage, last.usage % 1 ? 1 : 0) + ' ' + info.unit, totalNote(last))
      : stat(t('u.previousCost'), money(prev?.amount), totalNote(prev)),
    stat(t('u.dailyCost'), last.perDay == null ? '—' : money(last.perDay) + t('u.perDaySuffix'),
      [dates(last), last.days > 0 && last.amount != null ? h('span', null, t('u.dailyFormula', { amount: money(last.amount), n: last.days })) : null])));
  root.append(h('p.note', null, t('u.amountBasis')));
  // 往年同期：每张账单向前逐年独立比较；默认显示所有能比较的年份，可以逐年关掉（只存在这台设备上）
  const comparisons = daily ? new Map(all.map(r => [r.bill.id, utilityYearComparisons(r, all)])) : null;
  const refOf = (r, n) => comparisons.get(r.bill.id).find(c => c.years === n) || null;
  const years = daily ? [...new Set(all.flatMap(r => comparisons.get(r.bill.id).filter(c => c.ok).map(c => c.years)))].sort((a, b) => a - b) : [];
  // 每项 Utility 各自记住关掉了哪几年
  const hiddenBy = prefs.yoyHidden && typeof prefs.yoyHidden === 'object' && !Array.isArray(prefs.yoyHidden) ? prefs.yoyHidden : {};
  const hidden = new Set(Array.isArray(hiddenBy[key]) ? hiddenBy[key] : []);
  const shownYears = years.filter(n => !hidden.has(n));
  root.append(h('div.chart-controls', null,
    h('div.seg-tabs', { role: 'group', 'aria-label': t('u.metric') }, ['total', 'daily'].map(m =>
      h('button.seg-tab' + ((m === 'daily') === daily ? '.on' : ''), { type: 'button', 'aria-pressed': String((m === 'daily') === daily), onclick: () => set('utilityMetric', m) }, t('u.metric.' + m)))),
    years.length ? h('div.year-toggles', { role: 'group', 'aria-label': t('u.yearsShown') }, years.map(n =>
      h('button.year-toggle', { type: 'button', 'aria-pressed': String(!hidden.has(n)),
        onclick: () => set('yoyHidden', { ...hiddenBy, [key]: hidden.has(n) ? [...hidden].filter(x => x !== n) : [...hidden, n] }) },
        h('span.viz-key.bar', { style: `--k:${yearColor(n)}`, 'aria-hidden': 'true' }), t('u.yearsAgo', { n })))) : null));
  const chart = (field, title, format, tickFormat) => {
    const el = h('section.card.chart-card');
    const stacked = !daily && key === 'electricity' && field === 'amount';
    const valueKey = field === 'usage' ? 'usagePerDay' : 'perDay';
    const series = daily ? [
      { key, name: t('u.dailyRecorded'), color: info.color, values: rows.map(r => r[valueKey]) },
      ...shownYears.map(n => ({ key: 'y' + n, name: t('u.yearsAgoSeries', { n }), color: yearColor(n),
        values: rows.map(r => { const c = refOf(r, n); return c?.ok ? c[valueKey] : null; }),
        // 提示框和表格写出这一张账单真正的参考日期：同一个「前 n 年」系列里，各张账单的参考年份不同
        pointName: i => { const c = refOf(rows[i], n); return t('u.yearsAgoAt', { n, range: period(c.start, c.end, 'iso') }); },
        missingName: i => { const c = refOf(rows[i], n); if (!c) return null;
          return c.ok ? t('u.yearsAgoNoValue', { n, range: period(c.start, c.end, 'iso') }) : t('u.yearsAgoMissing', { n, reason: t('u.yoyReason.' + c.reason) }); },
        cellNote: i => { const c = refOf(rows[i], n); return c?.start ? period(c.start, c.end, 'iso') : null; } })),
    ] : stacked ? billCostSeries(rows.map(r => ({ ...r.bill, total: r.amount ?? 0, items: (r.bill.items || []).filter(i => info.items.includes(i.key)) })))
      .map(s => ({ ...s, name: t('item.' + s.key), color: ITEM_COLOR[s.key] || info.color }))
      : [{ key, name: t('u.' + key), color: info.color, values: rows.map(r => r[field]) }];
    columnChart(el, { title, labels: rows.map(r => r.bill.statementDate.slice(0, 7).replace('-', '/')),
      longLabels: rows.map(r => `${date(r.bill.statementDate, 'iso')} · ${r.start ? period(r.start, r.end, 'iso') : t('u.unknownPeriod')}`),
      series, stacked, visibleCount: 12, minBarWidth: daily ? 4 : 0, billHelp: true, totalLabel: t('viz.total'),
      tableLabel: t('viz.table'), xName: t('field.statementDate'), format, tickFormat, height: 240,
      onSelect: i => ctx.nav('bill/' + encodeURIComponent(rows[i].bill.id)) });
    return el;
  };
  root.append(h('div.utility-charts', null,
    info.unit && rows.some(r => r.usage != null) ? chart('usage', t(daily ? 'u.dailyUsageChart' : 'u.usageChart', { name: t('u.' + key), unit: info.unit }),
      v => num(v, daily ? 2 : v % 1 ? 1 : 0) + ' ' + info.unit + (daily ? t('u.perDaySuffix') : ''), v => num(v, daily && Math.abs(v) < 10 ? 2 : 0)) : null,
    chart('amount', daily ? t('u.dailyCostChart', { name: t('u.' + key) }) : key === 'electricity' ? t('u.electricityCostChart') : t('u.costChart', { name: t('u.' + key) }),
      v => money(v) + (daily ? t('u.perDaySuffix') : ''), v => money(v, { whole: v === 0 || Math.abs(v) >= 10 }))));
  if (daily) root.append(latestComparison(last, comparisons.get(last.bill.id), info));
  root.append(h('p.note', null, t('u.chartNote')));
  const guide = fieldGuide(info.items || ['internet', 'taxes', 'partial_charges', 'account_charges']);
  guide.append(h('p.small.muted', null, t('u.dataNote', { mode: t('u.metric.daily') })));
  root.append(guide);
  if (key === 'electricity') { const usage = electricityUsageSection(ctx, all); if (usage) root.append(usage); }
  root.append(h('section.card', null, h('h2.section-h', null, t('u.history', { name: t('u.' + key) })),
    h('p.note.history-count', null, t('u.allHistory', { n: all.length, from: date(all[0].bill.statementDate, 'iso'), to: date(all.at(-1).bill.statementDate, 'iso') })),
    h('div.table-scroll', null, h('table.data-table.utility-history', null,
      h('thead', null, h('tr', null, [t('field.statementDate'), t('field.periodStart'), t('field.periodEnd'), t('field.providerId'), ...(info.unit ? [t('bill.usage')] : []), t('u.cost')].map((x, i) => h('th' + (i >= 4 ? '.num' : ''), { scope: 'col' }, x)))),
      h('tbody', null, [...all].reverse().map(r => h('tr', null,
        h('th.date-cell', { scope: 'row' }, h('a', { href: '#/bill/' + encodeURIComponent(r.bill.id) }, date(r.bill.statementDate, 'iso'))),
        h('td.date-cell', null, date(r.start, 'iso')), h('td.date-cell', null, date(r.end, 'iso')), h('td', null, D.providers[r.bill.providerId]?.name),
        info.unit ? h('td.num', null, r.usage == null ? '—' : num(r.usage, r.usage % 1 ? 1 : 0) + ' ' + info.unit) : null,
        h('td.num', null, money(r.amount)))))))));
}

// 往年颜色：同一灰色由深到浅共 7 级（styles.css）；8 年以上沿用最浅一级，靠图例、提示框和表格里的年份区分
const yearColor = n => `var(--viz-year-${Math.min(n, 7)})`;

/** 最新账单和每一个往年同期：参考服务期、日均用量、日均费用、本期相对各年的变化；不能比较的年份写明原因 */
function latestComparison(last, refs, info) {
  const unit = info.unit, usage = v => (v == null ? '—' : num(v, Math.abs(v) < 10 ? 2 : 1) + ' ' + unit + t('u.perDaySuffix'));
  const cost = v => (v == null ? '—' : money(v) + t('u.perDaySuffix'));
  const cols = [t('u.yoyYear'), t('u.servicePeriod'), t('cmp.days'), ...(unit ? [t('u.dailyUsageLabel')] : []), t('u.dailyCost'), ...(unit ? [t('u.usageChange')] : []), t('u.costChange')];
  const row = (label, start, end, days, cells, cls = '') => h('tr' + cls, null, h('th', { scope: 'row' }, label), h('td.date-cell', null, start ? period(start, end, 'iso') : '—'), h('td.num', null, days ?? '—'), cells);
  return h('section.card.yoy-card', null, h('h2.section-h', null, t('u.latestYoy')),
    refs.length ? h('div.table-scroll', null, h('table.data-table.yoy-table', null,
      h('thead', null, h('tr', null, cols.map((c, i) => h('th' + (i >= 2 ? '.num' : ''), { scope: 'col' }, c)))),
      h('tbody', null,
        row(t('u.dailyRecorded'), last.start, last.end, last.days, [unit ? h('td.num', null, usage(last.usagePerDay)) : null, h('td.num', null, cost(last.perDay)),
          unit ? h('td.num.muted', null, '—') : null, h('td.num.muted', null, '—')], '.current'),
        refs.map(c => row(t('u.yearsAgo', { n: c.years }), c.start, c.end, c.days, c.ok
          ? [unit ? h('td.num', null, usage(c.usagePerDay)) : null, h('td.num', null, cost(c.perDay)), unit ? h('td.num', null, pct(c.usageChange)) : null, h('td.num', null, pct(c.costChange))]
          : h('td.muted', { colspan: unit ? 4 : 2 }, t('u.yoyNotComparable', { reason: t('u.yoyReason.' + c.reason) }))))))) : h('p.note', null, t('u.yoyMissing')),
    h('p.note', null, t('u.dailyMethod')));
}
