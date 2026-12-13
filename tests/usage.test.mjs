import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayStart, dayHours, dayLabels, localParts, mergeReadings, mergeChunk, mergeSeries, ingest, chunkIndex, hourly, rawReadings, coverage, periodRange, slotCount, monthStart, chunkId, dataDays, lastUpdated } from '../src/core/usage.js';
import { blankState, normalizeState, mergeStates, canon, stamp } from '../src/core/store.js';

const H = 3600;
const iso = sec => new Date(sec * 1000).toISOString();
/** 测试用的读数：从当地某天 0 点起每 res 秒一段 */
const readings = (day, n, res, f) => Array.from({ length: n }, (_, i) => ({ start: dayStart(day) + i * res, end: dayStart(day) + (i + 1) * res, value: f(i) }));
const stateWith = records => { const s = blankState(); for (const r of records) s.data.usageIntervals[r.id] = stamp(r, null, 1000); return s; };

test('洛杉矶当地日期按夏令时切换：开始那天 23 小时，结束那天 25 小时，1 点出现两次', () => {
  assert.equal(iso(dayStart('2026-01-15')), '2026-01-15T08:00:00.000Z');
  assert.equal(iso(dayStart('2026-07-15')), '2026-07-15T07:00:00.000Z');
  assert.equal(dayHours('2026-03-08').length, 23);
  assert.equal(dayHours('2026-11-01').length, 25);
  assert.equal(dayHours('2026-11-02').length, 24);
  const spring = dayLabels(dayHours('2026-03-08'));
  assert.ok(!spring.includes('02:00'));
  assert.deepEqual(spring.slice(0, 3), ['00:00', '01:00', '03:00']);
  const fall = dayLabels(dayHours('2026-11-01'));
  assert.deepEqual(fall.slice(0, 4), ['00:00', '01:00 PDT', '01:00 PST', '02:00']);
  assert.equal(localParts(dayStart('2026-11-01') + 2 * H).offset, -480);
});

test('读数按当地自然月分块；0 是读数，缺读数是 null；夏令时月份的段数按实际 UTC 时长', () => {
  assert.equal(slotCount('2026-03', H), 31 * 24 - 1);
  assert.equal(slotCount('2026-11', 900), (30 * 24 + 1) * 4);
  const batch = readings('2026-11-01', 25, H, i => (i === 5 ? 0 : i === 6 ? null : 0.1 * i));
  const r = mergeReadings({}, { providerId: 'pge', kind: 'kwh', readings: batch, at: 5 });
  assert.equal(r.records.length, 1);
  const c = r.records[0];
  assert.equal(c.id, chunkId('pge', 'kwh', H, '2026-11'));
  assert.equal(c.t0, monthStart('2026-11'));
  assert.equal(c.v[5], 0);
  assert.equal(c.v[6], null);
  assert.equal(r.added, 24); assert.equal(r.skipped, 1);
  const hours = hourly(chunkIndex(stateWith([c]), 'pge', 'kwh'), 'kwh', dayStart('2026-11-01'), dayStart('2026-11-02'));
  assert.equal(hours.length, 25);
  assert.equal(hours[1].value, 0.1); assert.equal(hours[2].value, 0.2);   // 两个 1 点分开保存
  assert.equal(hours[6].value, null);
});

test('15 分钟读数保留原粒度，按小时相加；不完整的小时标明段数，不补零', () => {
  const batch = readings('2026-03-08', 23 * 4, 900, i => 0.25);
  batch.splice(9, 1);                                             // 第 3 个小时（当地 03:00）少一段
  const { records } = mergeReadings({}, { providerId: 'pge', kind: 'kwh', readings: batch });
  const idx = chunkIndex(stateWith(records), 'pge', 'kwh');
  const hours = hourly(idx, 'kwh', dayStart('2026-03-08'), dayStart('2026-03-09'));
  assert.equal(hours.length, 23);
  assert.deepEqual([hours[0].value, hours[0].n, hours[0].of], [1, 4, 4]);
  assert.deepEqual([hours[2].value, hours[2].n, hours[2].of], [0.75, 3, 4]);
  assert.equal(localParts(hours[2].start).hour, 3);
  assert.equal(rawReadings(idx, dayStart('2026-03-08'), dayStart('2026-03-08') + H).length, 4);
  const cov = coverage(hours, { ranges: [[dayStart('2026-03-08'), dayStart('2026-03-09')]] });
  assert.equal(cov.status, 'partial'); assert.equal(cov.have, 22); assert.equal(cov.partial, 1);
});

test('重复获取去重；来源修订覆盖旧值并计数；新一批里缺的或空的读数不抹掉已存的', () => {
  const first = mergeReadings({}, { providerId: 'pge', kind: 'kwh', readings: readings('2026-01-10', 24, H, i => 1 + i), at: 1 });
  const chunks = Object.fromEntries(first.records.map(r => [r.id, r]));
  const again = mergeReadings(chunks, { providerId: 'pge', kind: 'kwh', readings: readings('2026-01-10', 24, H, i => 1 + i), at: 2 });
  // 重复获取不新增读数，只记下这次确认过的时间（最后成功更新时间）
  assert.deepEqual([again.added, again.revised, again.same], [0, 0, 24]);
  assert.deepEqual(again.records[0].v, first.records[0].v);
  assert.deepEqual(again.records[0].f, [[(dayStart('2026-01-10') - first.records[0].t0) / H, (dayStart('2026-01-11') - first.records[0].t0) / H, 2]]);
  const revised = readings('2026-01-10', 24, H, i => (i === 3 ? 9.5 : i === 4 ? null : 1 + i)).slice(0, 12);
  revised[2] = { ...revised[2], estimated: true };
  const r = mergeReadings(chunks, { providerId: 'pge', kind: 'kwh', readings: revised, at: 3 });
  const c = r.records[0], i0 = (dayStart('2026-01-10') - c.t0) / H;
  assert.equal(r.revised, 1); assert.equal(c.rev, 1);
  assert.equal(c.v[i0 + 3], 9.5);
  assert.equal(c.v[i0 + 4], 5);                                   // 空值没有覆盖
  assert.equal(c.v[i0 + 20], 21);                                 // 这一批没有的小时保留
  assert.equal(c.q[i0 + 2], 'E'); assert.equal(c.at, 3);
  const actual = mergeReadings({ [c.id]: c }, { providerId: 'pge', kind: 'kwh', readings: [{ ...revised[2], estimated: false }] }).records[0];
  assert.equal(actual.q[i0 + 2], undefined);                      // 估算值换成实测后去掉标记
  const stale = mergeReadings({ [c.id]: c }, { providerId: 'pge', kind: 'kwh', readings: [{ ...revised[3], value: 1 }], at: 2 });
  assert.deepEqual([stale.records.length, stale.skipped], [0, 1]);   // 较早取到的文件晚导入，不覆盖较新的读数
});

test('服务期覆盖：完整、待发布、不可获取、尚未获取、来源没有读数分别标明', () => {
  const { records } = mergeReadings({}, { providerId: 'pge', kind: 'kwh', readings: readings('2026-01-01', 24 * 5, H, () => 1) });
  const idx = chunkIndex(stateWith(records), 'pge', 'kwh');
  const range = (a, b) => hourly(idx, 'kwh', dayStart(a), dayStart(b));
  const fetched = { from: dayStart('2025-12-01'), through: dayStart('2026-01-06'), ranges: [[dayStart('2025-12-01'), dayStart('2026-01-08')]] };
  assert.equal(coverage(range('2026-01-01', '2026-01-06'), fetched).status, 'complete');
  const tail = coverage(range('2026-01-04', '2026-01-08'), fetched);
  assert.deepEqual([tail.status, tail.have, tail.pending], ['partial', 48, 48]);
  assert.equal(coverage(range('2025-10-01', '2025-11-01'), fetched).status, 'unavailable');
  assert.equal(coverage(range('2026-01-06', '2026-01-08'), fetched).status, 'pending');
  assert.equal(coverage(range('2026-01-06', '2026-01-08'), {}).status, 'notFetched');
  assert.equal(coverage(range('2025-12-10', '2025-12-12'), fetched).status, 'empty');
  assert.equal(coverage(range('2026-01-01', '2026-01-02'), fetched).total, 24);
});

test('账单服务期按当地日期换算，结束日之后一天不算；包括夏令时结束那天', () => {
  const [a, b] = periodRange('2025-10-15', '2025-11-14');
  assert.equal((b - a) / H, 30 * 24 + 1);
  assert.equal(periodRange('2025-10-15', '2025-10-15'), null);
});

test('两台设备的同一月份逐段合并，各自获取的天数都保留；合并结果与顺序无关', () => {
  const full = mergeReadings({}, { providerId: 'pge', kind: 'kwh', readings: readings('2026-01-01', 24 * 20, H, () => 1), at: 10 }).records[0];
  const recent = mergeReadings({}, { providerId: 'pge', kind: 'kwh', readings: readings('2026-01-20', 24 * 3, H, () => 2), at: 20 }).records[0];
  const a = blankState(), b = blankState();
  a.data.usageIntervals[full.id] = stamp(full, null, 100);
  b.data.usageIntervals[recent.id] = stamp(recent, null, 200);
  const ab = mergeStates(a, b), ba = mergeStates(b, a);
  assert.equal(canon(ab), canon(ba));
  const m = ab.data.usageIntervals[full.id], i = (dayStart('2026-01-05') - m.t0) / H, j = (dayStart('2026-01-21') - m.t0) / H;
  assert.equal(m.v[i], 1); assert.equal(m.v[j], 2);
  assert.equal(m.v[(dayStart('2026-01-20') - m.t0) / H], 2);   // 两边都有：取较新的
  assert.equal(mergeChunk(m, { ...m, deleted: true, updatedAt: m.updatedAt + 1 }).deleted, true);
});

test('格式不对的分块在读入时丢掉，不影响其他数据', () => {
  const { records } = mergeReadings({}, { providerId: 'pge', kind: 'kwh', readings: readings('2026-02-01', 24, H, () => 1) });
  const good = records[0], s = blankState();
  s.data.usageIntervals[good.id] = good;
  s.data.usageIntervals.bad = { ...good, id: 'bad', v: good.v.slice(1) };
  s.data.usageIntervals.bad2 = { ...good, id: 'bad2', v: good.v.map((x, i) => (i ? x : 'x')) };
  const n = normalizeState(JSON.parse(JSON.stringify(s)));
  assert.deepEqual(Object.keys(n.data.usageIntervals), [good.id]);
  assert.deepEqual(dataDays(chunkIndex(n, 'pge', 'kwh')), { first: '2026-02-01', last: '2026-02-01' });
  assert.equal(lastUpdated(chunkIndex(n, 'pge', 'kwh'), dayStart('2026-02-01'), dayStart('2026-02-02')), good.at);
});

test('多年数据量：三年 15 分钟用电和逐小时温度，存储大小与读入、合并、同步比较的耗时', () => {
  let chunks = {};
  const start = dayStart('2023-12-01'), end = dayStart('2026-12-01');
  const kwh = [], temp = [];
  for (let s = start; s < end; s += 900) kwh.push({ start: s, end: s + 900, value: Math.round(Math.random() * 400) / 1000 });
  for (let s = start; s < end; s += H) temp.push({ start: s, end: s + H, value: Math.round(500 + Math.random() * 300) / 10 });
  for (const batch of [{ kind: 'kwh', readings: kwh }, { kind: 'temp', readings: temp }]) for (const r of mergeReadings(chunks, { providerId: 'pge', ...batch }).records) chunks[r.id] = stamp(r, null, 1);
  const s = blankState(); s.data.usageIntervals = chunks;
  const t0 = performance.now();
  const json = JSON.stringify(s);
  const t1 = performance.now();
  const n = normalizeState(JSON.parse(json));
  const t2 = performance.now();
  const m = mergeStates(n, normalizeState(JSON.parse(json)));
  const same = canon(m) === canon(n);
  const t3 = performance.now();
  const idx = chunkIndex(m, 'pge', 'kwh'), year = hourly(idx, 'kwh', dayStart('2025-12-01'), dayStart('2026-12-01'));
  const t4 = performance.now();
  console.log(`  3 年 15 分钟 + 逐小时温度：${Object.keys(chunks).length} 块，${(json.length / 1e6).toFixed(2)} MB JSON；` +
    `序列化 ${(t1 - t0).toFixed(0)} ms，读入整理 ${(t2 - t1).toFixed(0)} ms，合并+比较 ${(t3 - t2).toFixed(0)} ms，一年逐小时汇总 ${(t4 - t3).toFixed(0)} ms`);
  assert.ok(same);
  assert.equal(year.length, 365 * 24);
  assert.ok(json.length < 2.5e6, 'JSON ' + json.length);
  assert.ok(t3 - t1 < 3000);
});

test('获取失败只记下原因（比如需要重新登录），已存的读数和成功记录不变', () => {
  const s = blankState();
  const ok = ingest(s, { providerId: 'pge', at: 100, source: { name: 'PG&E' }, series: [{ kind: 'kwh', from: dayStart('2024-01-01'), through: dayStart('2026-01-02'), ranges: [[dayStart('2026-01-01'), dayStart('2026-01-02')]], readings: readings('2026-01-01', 24, H, () => 1) }] });
  for (const [c, rec] of ok.puts) s.data[c][rec.id] = stamp(rec, s.data[c][rec.id], 100);
  const before = JSON.stringify(s.data.usageIntervals);
  const fail = ingest(s, { providerId: 'pge', at: 200, error: { code: 'login', message: 'session expired' } });
  assert.deepEqual(fail.puts.map(([c]) => c), ['usageSeries']);
  const meta = fail.puts[0][1];
  assert.deepEqual([meta.last.ok, meta.last.code, meta.lastOk, meta.through], [false, 'login', 100, dayStart('2026-01-02')]);
  assert.equal(JSON.stringify(s.data.usageIntervals), before);
  assert.deepEqual(meta.ranges, [[dayStart('2026-01-01'), dayStart('2026-01-02')]]);
});

test('序列元数据合并：只记过一次失败的设备不抹掉另一边的来源和最早日期', () => {
  const a = { id: 'pge.kwh', providerId: 'pge', kind: 'kwh', src: { name: 'PG&E' }, unit: 'kWh', from: 100, through: 500, ranges: [[100, 500]], lastOk: 10, updatedAt: 10 };
  const b = { id: 'pge.kwh', providerId: 'pge', kind: 'kwh', from: null, through: null, ranges: [], last: { ok: false, code: 'login' }, updatedAt: 20 };
  const m = mergeSeries(a, b);
  assert.deepEqual([m.from, m.src.name, m.unit, m.through, m.last.code, m.lastOk], [100, 'PG&E', 'kWh', 500, 'login', 10]);
  assert.deepEqual(m.ranges, [[100, 500]]);
});
