// 用电明细：按小时（或更细）的读数和室外温度，独立于账单金额、账单用量保存，只按服务期关联到账单。
// - 时间点一律是 UTC 秒；按 America/Los_Angeles 显示。夏令时开始那天 23 小时、结束那天 25 小时（1 点出现两次），
//   都按实际的 UTC 时段排，不合并、不补零；缺读数就是 null，不当 0。
// - 存储：每条序列（某账单方的用电 kwh、温度 temp）按当地自然月、读数粒度分块，一块一条记录（集合 usageIntervals）：
//     { id, providerId, kind, unit, res, month, t0, v, q, f, src, at, rev }
//   v[i] 是 [t0 + i·res, t0 + (i+1)·res) 的读数，null = 没有读数；q 是稀疏的质量标记 { i: 'E' }（E = 来源标为估算）。
//   f 是每段读数最后一次从来源取到的时间，按连续段压缩：[[起 i, 止 i（不含）, 毫秒], …]。
//   同一段时间的新读数覆盖旧值（来源修订，rev 计数）；新的是空值时保留旧值：一次不完整或失败的获取不抹掉已存数据。
//   两台设备合并同一块时逐段比 f，取较晚取到的那个读数。
// - 每条序列的元数据（集合 usageSeries）：来源、来源能提供的最早时间 from、最近一次成功时已发布到 through、
//   成功获取过的时间段 ranges、最近一次获取的结果 last（失败原因，比如需要重新登录）。
import { addDays, isISODate } from './dates.js';

export const TZ = 'America/Los_Angeles';
export const KINDS = { kwh: 'kWh', temp: '°F' };
export const RESOLUTIONS = [900, 1800, 3600];          // 15 分钟、半小时、一小时
const HOUR = 3600;
const pad = n => String(n).padStart(2, '0');

// ---------- 时区 ----------
const fmt = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const zoneName = new Intl.DateTimeFormat('en-US', { timeZone: TZ, timeZoneName: 'short' });
/** UTC 秒 → 洛杉矶当地的日期、时、分，以及和 UTC 差多少分钟（PDT −420，PST −480） */
export function localParts(sec) {
  const p = {};
  for (const x of fmt.formatToParts(new Date(sec * 1000))) p[x.type] = x.value;
  const y = +p.year, mo = +p.month, d = +p.day, hh = +p.hour % 24, mi = +p.minute, s = +p.second;
  return { date: `${p.year}-${p.month}-${p.day}`, hour: hh, minute: mi, offset: Math.round((Date.UTC(y, mo - 1, d, hh, mi, s) / 1000 - sec) / 60) };
}
export const zoneAbbr = sec => (zoneName.formatToParts(new Date(sec * 1000)).find(x => x.type === 'timeZoneName') || {}).value || '';
/** 当地某天 0 点的 UTC 秒（0 点不会落在夏令时切换的空档里） */
export function dayStart(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const wall = Date.UTC(y, m - 1, d) / 1000;
  let t = wall - localParts(wall).offset * 60;
  t = wall - localParts(t).offset * 60;
  return t;
}
export const localDate = sec => localParts(sec).date;
export const monthOf = sec => localDate(sec).slice(0, 7);
const nextMonthKey = key => { let [y, m] = key.split('-').map(Number); m++; if (m > 12) { m = 1; y++; } return `${y}-${pad(m)}`; };
export const monthStart = key => dayStart(key + '-01');
export const monthEnd = key => dayStart(nextMonthKey(key) + '-01');
/** 当地这一天的每个小时（23、24 或 25 个），按 UTC 起点 */
export function dayHours(iso) {
  const a = dayStart(iso), b = dayStart(addDays(iso, 1)), out = [];
  for (let s = a; s < b; s += HOUR) out.push(s);
  return out;
}
/** 小时标签：01:00；一天里重复的那个小时（夏令时结束）带上 PDT / PST */
export function hourLabel(sec, ambiguous = false) {
  const p = localParts(sec);
  return `${pad(p.hour)}:${pad(p.minute)}` + (ambiguous ? ' ' + zoneAbbr(sec) : '');
}
export function dayLabels(hours) {
  const seen = new Map();
  for (const s of hours) { const k = localParts(s).hour; seen.set(k, (seen.get(k) || 0) + 1); }
  return hours.map(s => hourLabel(s, seen.get(localParts(s).hour) > 1));
}

// ---------- 分块 ----------
export const chunkId = (providerId, kind, res, month) => `${providerId}.${kind}.${res}.${month}`;
export const seriesId = (providerId, kind) => `${providerId}.${kind}`;
export const slotCount = (month, res) => (monthEnd(month) - monthStart(month)) / res;
const round = (kind, v) => (kind === 'temp' ? Math.round(v * 10) / 10 : Math.round(v * 10000) / 10000);

/** 分块记录的格式检查（读入本地、云端和导入的数据时用） */
export function validChunk(r) {
  if (typeof r.providerId !== 'string' || !KINDS[r.kind] || !RESOLUTIONS.includes(r.res) || !/^\d{4}-\d{2}$/.test(r.month || '')) return null;
  if (r.t0 !== monthStart(r.month) || !Array.isArray(r.v) || r.v.length !== slotCount(r.month, r.res)) return null;
  if (!r.v.every(x => x === null || (typeof x === 'number' && Number.isFinite(x) && Math.abs(x) < 1e6))) return null;
  const q = r.q && typeof r.q === 'object' && !Array.isArray(r.q) ? Object.fromEntries(Object.entries(r.q).filter(([i, f]) => /^\d+$/.test(i) && +i < r.v.length && f === 'E')) : {};
  const f = (Array.isArray(r.f) ? r.f : []).filter(x => Array.isArray(x) && Number.isInteger(x[0]) && Number.isInteger(x[1]) && x[0] >= 0 && x[0] < x[1] && x[1] <= r.v.length && Number(x[2]) > 0);
  return { ...r, unit: typeof r.unit === 'string' ? r.unit : KINDS[r.kind], q, f: encodeRuns(expandRuns(f, r.v.length)), src: r.src && typeof r.src === 'object' ? r.src : {}, at: Number(r.at) || 0, rev: Number(r.rev) || 0 };
}
export function validSeries(r) {
  if (typeof r.providerId !== 'string' || !KINDS[r.kind]) return null;
  const ranges = (Array.isArray(r.ranges) ? r.ranges : []).filter(x => Array.isArray(x) && x.length === 2 && Number.isInteger(x[0]) && Number.isInteger(x[1]) && x[0] < x[1]);
  return { ...r, ranges: unionRanges(ranges), from: Number.isInteger(r.from) ? r.from : null, through: Number.isInteger(r.through) ? r.through : null };
}

/** 每段取到的时间：压缩的 [[起, 止, 毫秒]] ↔ 逐段数组（没有记录的是 0） */
export function expandRuns(runs, n) {
  const out = new Array(n).fill(0);
  for (const [a, b, at] of runs || []) for (let i = Math.max(0, a); i < Math.min(n, b); i++) out[i] = Math.max(out[i], at);
  return out;
}
export function encodeRuns(arr) {
  const out = [];
  arr.forEach((at, i) => { const last = out.at(-1); if (!at) return; if (last && last[1] === i && last[2] === at) last[1] = i + 1; else out.push([i, i + 1, at]); });
  return out;
}

/** 合并相交或相接的时间段 */
export function unionRanges(list) {
  const out = [];
  for (const [a, b] of [...list].sort((x, y) => x[0] - y[0])) {
    const last = out.at(-1);
    if (last && a <= last[1]) last[1] = Math.max(last[1], b); else out.push([a, b]);
  }
  return out;
}

/**
 * 把一次获取的读数并入已有的分块。
 * @param {Record<string, object>} chunks  现有的 usageIntervals（id → 记录，可以含已删除的）
 * @param {object} batch { providerId, kind, unit?, readings: [{ start, end, value, estimated? }], src, at }
 * @returns {{ records: object[], added, revised, same, skipped }}  records 只含内容有变化的分块（还没盖 updatedAt）
 */
export function mergeReadings(chunks, { providerId, kind, unit, readings, src = {}, at = Date.now() }) {
  const touched = new Map(), stats = { added: 0, revised: 0, same: 0, skipped: 0 };
  for (const r of readings) {
    const res = r.end - r.start;
    if (!Number.isInteger(r.start) || !RESOLUTIONS.includes(res)) { stats.skipped++; continue; }
    const month = monthOf(r.start), id = chunkId(providerId, kind, res, month);
    let c = touched.get(id);
    if (!c) {
      const old = chunks[id] && !chunks[id].deleted ? chunks[id] : null;
      c = old ? { ...old, v: [...old.v], q: { ...old.q } }
        : { id, providerId, kind, unit: unit || KINDS[kind], res, month, t0: monthStart(month), v: Array(slotCount(month, res)).fill(null), q: {}, f: [], src, at: 0, rev: 0 };
      c.times = expandRuns(c.f, c.v.length);
      c.changed = false;
      touched.set(id, c);
    }
    const i = (r.start - c.t0) / res;
    if (!Number.isInteger(i) || i < 0 || i >= c.v.length) { stats.skipped++; continue; }
    if (r.value == null || !Number.isFinite(r.value)) { stats.skipped++; continue; }    // 来源没有这段的读数：保留已存的
    if (c.times[i] > at) { stats.skipped++; continue; }                // 已经有更晚取到的读数（比如先导入了较新的文件）
    const v = round(kind, r.value), flag = r.estimated ? 'E' : undefined;
    if (c.times[i] !== at) { c.times[i] = at; c.changed = true; }      // 读数没变也记下这次确认过
    if (c.v[i] === v && c.q[i] === flag) { stats.same++; continue; }
    if (c.v[i] == null) stats.added++; else if (c.v[i] !== v) { stats.revised++; c.rev++; } else stats.same++;
    c.v[i] = v;
    if (flag) c.q[i] = flag; else delete c.q[i];
    c.changed = true;
  }
  const records = [];
  for (const c of touched.values()) {
    const { changed, times, ...rec } = c;
    if (changed) records.push({ ...rec, f: encodeRuns(times), unit: unit || rec.unit, src: { ...rec.src, ...src }, at });
  }
  return { records, ...stats };
}

/**
 * 两台设备各自的同一分块：逐段合并，不整块取新的（否则新设备只取了最近几天，同步后就把别的设备存的整月盖掉）。
 * 每段取较晚从来源取到的读数（f）；时间相同取修改较新的一份。一边删除了整块则按修改时间较新的为准。
 */
export function mergeChunk(a, b) {
  if (!a) return b; if (!b) return a;
  const [older, newer] = (a.updatedAt || 0) <= (b.updatedAt || 0) ? [a, b] : [b, a];
  if (newer.deleted || older.deleted || older.res !== newer.res || older.v?.length !== newer.v?.length) return newer;
  const n = newer.v.length, to = expandRuns(older.f, n), tn = expandRuns(newer.f, n);
  const v = new Array(n), q = {}, f = new Array(n);
  for (let i = 0; i < n; i++) {
    const useOld = newer.v[i] == null || (older.v[i] != null && to[i] > tn[i]);
    const src = useOld ? older : newer;
    v[i] = src.v[i] ?? null; f[i] = useOld ? to[i] : tn[i];
    if (v[i] != null && src.q?.[i]) q[i] = src.q[i];
  }
  return { ...newer, v, q, f: encodeRuns(f), at: Math.max(older.at || 0, newer.at || 0), rev: Math.max(older.rev || 0, newer.rev || 0) };
}
/** 序列元数据：获取过的时间段取并集，最近一次结果取较新的 */
export function mergeSeries(a, b) {
  if (!a) return b; if (!b) return a;
  const [older, newer] = (a.updatedAt || 0) <= (b.updatedAt || 0) ? [a, b] : [b, a];
  if (newer.deleted || older.deleted) return newer;
  const num = (x, y, f) => (x == null ? y : y == null ? x : f(x, y));
  // 只记了一次失败的新设备没有来源、最早日期这些：沿用另一边的
  return { ...newer, ranges: unionRanges([...(older.ranges || []), ...(newer.ranges || [])]),
    from: newer.from ?? older.from ?? null, src: newer.src || older.src, unit: newer.unit || older.unit,
    through: num(older.through, newer.through, Math.max), lastOk: Math.max(older.lastOk || 0, newer.lastOk || 0) || null };
}

// ---------- 读取 ----------
/** 某账单方某类读数的分块索引：month → [按粒度从细到粗的分块] */
export function chunkIndex(state, providerId, kind) {
  const idx = new Map();
  for (const c of Object.values(state.data.usageIntervals || {})) {
    if (c.deleted || c.providerId !== providerId || c.kind !== kind) continue;
    (idx.get(c.month) || idx.set(c.month, []).get(c.month)).push(c);
  }
  for (const list of idx.values()) list.sort((x, y) => x.res - y.res);
  return idx;
}

/**
 * [a, b) 内逐小时的读数。用电按小时相加；温度取这一小时内读数的平均。
 * 每小时：{ start, end, value（null = 没有读数）, n（有读数的段数）, of（应有段数）, estimated, res }
 * n < of 时 value 是已有各段的合计，标为不完整，不把缺的段当 0。
 */
export function hourly(idx, kind, a, b) {
  const out = [];
  for (let s = a; s < b; s += HOUR) {
    const list = idx.get(monthOf(s)) || [];
    let row = { start: s, end: s + HOUR, value: null, n: 0, of: 0, estimated: false, res: null };
    for (const c of list) {
      const per = HOUR / c.res, i0 = (s - c.t0) / c.res;
      let n = 0, sum = 0, est = false;
      for (let k = 0; k < per; k++) { const x = c.v[i0 + k]; if (x != null) { n++; sum += x; if (c.q[i0 + k]) est = true; } }
      if (!n) continue;
      row = { start: s, end: s + HOUR, value: kind === 'temp' ? Math.round(sum / n * 10) / 10 : Math.round(sum * 10000) / 10000, n, of: per, estimated: est, res: c.res };
      break;                                    // 最细的粒度有读数就用它
    }
    out.push(row);
  }
  return out;
}
/** 原始粒度的读数（15 分钟数据不合成小时），给数据表用 */
export function rawReadings(idx, a, b) {
  const out = [];
  for (let m = monthOf(a); monthStart(m) < b; m = nextMonthKey(m)) {
    const c = (idx.get(m) || [])[0];
    if (!c) continue;
    c.v.forEach((x, i) => { const s = c.t0 + i * c.res; if (s >= a && s < b) out.push({ start: s, end: s + c.res, value: x, estimated: !!c.q[i], res: c.res }); });
  }
  return out;
}

// ---------- 服务期覆盖 ----------
/**
 * 某段时间的覆盖情况。没有读数的小时分成：
 *   unavailable 早于来源能提供的最早时间（PG&E 不提供） · pending 晚于最近一次已发布到的时间（还没发布）
 *   notFetched 从来没成功获取过这段 · gap 获取过、来源也没有这一小时的读数
 * status：complete（每小时都齐）| partial | notFetched | unavailable | pending | empty（获取过，来源没有读数）
 */
export function coverage(hours, series) {
  const s = series || {}, ranges = s.ranges || [];
  const fetched = t => ranges.some(([x, y]) => t >= x && t < y);
  const c = { hours: hours.length, have: 0, partial: 0, estimated: 0, unavailable: 0, pending: 0, notFetched: 0, gap: 0, first: null, last: null, total: 0 };
  for (const h of hours) {
    if (h.value != null) {
      if (h.n === h.of) c.have++; else c.partial++;
      if (h.estimated) c.estimated++;
      c.total += h.value;
      if (c.first == null) c.first = h.start;
      c.last = h.end;
      continue;
    }
    if (s.from != null && h.end <= s.from) c.unavailable++;
    else if (s.through != null && h.start >= s.through) c.pending++;
    else if (!fetched(h.start)) c.notFetched++;
    else c.gap++;
  }
  c.total = Math.round(c.total * 1000) / 1000;
  // 一个读数都没有时：全部早于来源的历史 → 不可获取；全部还没发布 → 待发布；有没获取过的 → 尚未获取；否则来源没有这段的读数
  c.status = !c.hours || c.notFetched === c.hours ? 'notFetched' : c.have === c.hours ? 'complete' : c.have + c.partial ? 'partial'
    : c.unavailable === c.hours ? 'unavailable' : c.pending === c.hours ? 'pending' : c.notFetched ? 'notFetched' : 'empty';
  return c;
}

/** 账单服务期 → 当地时间的 [起, 止)。end 是不含的结束日（utilityRows 的 endExclusive） */
export function periodRange(start, endExclusive) {
  if (!isISODate(start) || !isISODate(endExclusive) || endExclusive <= start) return null;
  return [dayStart(start), dayStart(endExclusive)];
}

/** 某段时间最后一次成功取到读数的时间（各段 f 里最晚的） */
export function lastUpdated(idx, a, b) {
  let at = 0;
  for (let m = monthOf(a); monthStart(m) < b; m = nextMonthKey(m)) for (const c of idx.get(m) || []) {
    for (const [i0, i1, t] of c.f || []) if (c.t0 + i0 * c.res < b && c.t0 + i1 * c.res > a) at = Math.max(at, t);
  }
  return at || null;
}
/** 有读数的日期范围（日期选择器的上下限） */
export function dataDays(idx) {
  let first = null, last = null;
  for (const list of idx.values()) for (const c of list) {
    const i0 = c.v.findIndex(x => x != null);
    if (i0 < 0) continue;
    let i1 = c.v.length - 1; while (c.v[i1] == null) i1--;
    const a = c.t0 + i0 * c.res, b = c.t0 + i1 * c.res;
    if (first == null || a < first) first = a;
    if (last == null || b > last) last = b;
  }
  return first == null ? null : { first: localDate(first), last: localDate(last) };
}

// ---------- 并入一次获取的结果 ----------
/**
 * 任何来源（PG&E 页面、本机辅助程序、下载的文件）先整理成同样的格式，再从这里并入账本：
 *   { providerId, at, source: { name, via }, series: [{ kind, unit?, from?, through?, ranges?, readings, source? }], error?: { code, message } }
 * from：来源能提供的最早时间；through：这次看到的已发布到哪；ranges：这次请求成功的时间段（UTC 秒）。
 * 返回要写入的记录 puts: [[集合, 记录]] 和每类读数的统计；记录还没盖 updatedAt（交给 ctx.put）。
 * 失败（error）只记下原因，不改已存的读数。
 */
export function ingest(state, payload) {
  const { providerId, at = Date.now(), source = {} } = payload;
  const puts = [], summary = {};
  for (const s of payload.error ? [] : payload.series || []) {
    if (!KINDS[s.kind]) continue;
    const src = { ...source, ...(s.source || {}) };
    const r = mergeReadings(state.data.usageIntervals || {}, { providerId, kind: s.kind, unit: s.unit, readings: s.readings || [], src, at });
    for (const rec of r.records) puts.push(['usageIntervals', rec]);
    const id = seriesId(providerId, s.kind), old = state.data.usageSeries?.[id];
    const prev = old && !old.deleted ? old : { id, providerId, kind: s.kind, ranges: [], from: null, through: null };
    const ranges = (s.ranges || []).filter(x => Array.isArray(x) && Number.isInteger(x[0]) && Number.isInteger(x[1]) && x[0] < x[1]);
    puts.push(['usageSeries', { ...prev, unit: s.unit || prev.unit || KINDS[s.kind], src,
      from: Number.isInteger(s.from) ? s.from : prev.from, through: Number.isInteger(s.through) ? Math.max(s.through, prev.through || 0) : prev.through,
      ranges: unionRanges([...(prev.ranges || []), ...ranges]), lastOk: at,
      last: { at, ok: true, added: r.added, revised: r.revised, ranges } }]);
    summary[s.kind] = { added: r.added, revised: r.revised, same: r.same, skipped: r.skipped };
  }
  if (payload.error) {
    for (const kind of payload.kinds || ['kwh']) {
      const id = seriesId(providerId, kind), old = state.data.usageSeries?.[id];
      const prev = old && !old.deleted ? old : { id, providerId, kind, ranges: [], from: null, through: null };
      puts.push(['usageSeries', { ...prev, last: { at, ok: false, code: String(payload.error.code || 'unknown'), message: String(payload.error.message || '').slice(0, 300) } }]);
    }
  }
  return { puts, summary };
}
