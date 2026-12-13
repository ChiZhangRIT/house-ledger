// PG&E 连接：请求格式、响应解读、获取流程。响应的结构照 2026-12-13 录的 HAR，数值和 id 全是编的
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isoLocal, parseInterval, usageRequest, weatherRequest, metadataRequest, readUsage, readWeather, readMetadata, readAccounts, planWindows, errorCode } from '../src/core/pge.js';
import { fetchUsage, missingRanges } from '../src/core/pgeLink.js';
import { dayStart, chunkIndex, hourly, coverage } from '../src/core/usage.js';
import { blankState, stamp } from '../src/core/store.js';
import { createPge } from '../src/views/pge.js';
import { installDom } from './helpers/dom.mjs';

const H = 3600, D = 86400;
const IDS = { account: 'urn:opower:v1:account:pge:uuid:test-account', sa: 'sa-1', sp: 'sp-1', premise: 'pr-1' };
// 页面发的变量有哪些键（来自 HAR，只记键名）
const PAGE_USAGE_KEYS = ['path', 'resolution', 'timeInterval', 'saUuid', 'lastForServicePoints', 'aliased', 'serviceQuantityIdentifier', 'units', 'includeReadStreams', 'includeAdditionalUOM', 'includeIntervalReads', 'spUuid', 'forceLegacyData', 'selectedAccount', 'locale', 'useLegacyRates', 'useLegacyBillForecast', 'useLegacySolar'];
const PAGE_WEATHER_KEYS = ['unit', 'timeInterval', 'weatherResolution', 'premiseUuid', 'forceLegacyData', 'selectedAccount', 'locale', 'useLegacyRates', 'useLegacyBillForecast', 'useLegacySolar'];

// ---------- 假的 Opower 响应（结构和真的一样） ----------
const interval = (a, b) => `${isoLocal(a)}/${isoLocal(b)}`;
function usageResponse(a, b, res = H, value = (s, i) => 0.5, extra = {}) {
  const reads = [];
  for (let s = a; s < b; s += res) reads.push({ timeInterval: interval(s, s + res), readType: extra.estimated?.(s) ? 'ESTIMATED' : 'AGGREGATE', measuredAmount: { unit: 'KWH', value: value(s, reads.length), __typename: 'Amount' }, isPeakPeriod: false, __typename: 'Read' });
  return { data: { billingAccountByAuthContext: { serviceAgreementsConnection: { edges: [{ node: { uuid: 'sa-1', serviceType: 'ELECTRICITY', servicePointsConnection: { edges: [{ node: { serviceType: 'ELECTRICITY', utilityId: 'x', uuid: 'sp-1',
    readStreams: { timeInterval: interval(a, b), netUsage: [{ serviceQuantityIdentifier: 'NET_USAGE', unit: 'KWH', isOpowerDerived: false, registerId: 'r', reads }], energyDelivered: [], energyReceived: [] } } }] } } }] } } } };
}
function weatherResponse(a, b) {
  const weather = [];
  for (let s = a; s < b; s += H) weather.push({ timeInterval: interval(s, s + H), maxTemperature: null, meanTemperature: { value: 50 + (s / H) % 5 * 1.8, __typename: 'Temperature' }, minTemperature: null, __typename: 'Weather' });
  return { data: { billingAccountByAuthContext: { premisesConnection: { edges: [{ node: { uuid: 'pr-1', weather } }] } } } };
}
const metadataResponse = (from = dayStart('2023-11-30'), to = dayStart('2026-12-12')) => ({ data: { billingAccountByAuthContext: {
  premisesConnection: { edges: [{ node: { uuid: 'pr-1' } }] },
  serviceAgreementsConnection: { edges: [
    { node: { uuid: 'sa-gas', serviceType: 'GAS', servicePointsConnection: { edges: [{ node: { uuid: 'sp-gas', serviceType: 'GAS', registers: [{ readResolution: 'DAY', availableReadsTimeInterval: interval(from, to), serviceQuantityIdentifier: 'NET_USAGE', unitOfMeasure: 'TH' }] } }] } } },
    { node: { uuid: 'sa-1', serviceType: 'ELECTRICITY', servicePointsConnection: { edges: [{ node: { uuid: 'sp-1', serviceType: 'ELECTRICITY', premise: { uuid: 'pr-1', timeZone: 'America/Los_Angeles' },
      registers: [{ readResolution: 'QUARTER_HOUR', availableReadsTimeInterval: interval(dayStart('2024-04-15'), to), serviceQuantityIdentifier: 'DELIVERED', unitOfMeasure: 'KWH' },
        { readResolution: 'QUARTER_HOUR', availableReadsTimeInterval: interval(from, to), serviceQuantityIdentifier: 'NET_USAGE', unitOfMeasure: 'KWH' }] } }] } } }] } } } });
/** 假的书签连接：按请求回答；fail 可以让某些请求失败 */
function fakeLink({ fail = () => null, quarter = false, meta = metadataResponse() } = {}) {
  const log = [];
  return { log, async request(step) {
    log.push(step);
    const f = fail(step, log.length); if (f) throw Object.assign(new Error(f), { code: f });
    if (step.kind === 'rest') return { uuid: 'customer-1' };
    if (step.body.operationName === 'WBAS_BillingAccounts') return { data: { billingAccountsConnection: { edges: [{ node: { urn: IDS.account } }] } } };
    if (step.body.operationName === 'WDB_GetMetadata') return meta;
    const v = step.body.variables, [a, b] = parseInterval(v.timeInterval);
    if (step.body.operationName === 'WDB_GetWeather') return weatherResponse(a, Math.ceil(b / H) * H);
    const res = v.resolution === 'QUARTER_HOUR' ? (quarter ? 900 : H) : H;
    return usageResponse(a, b + 1, res, s => (s % 7) / 10, { estimated: s => s === dayStart('2024-01-02') + 5 * H });
  } };
}
const ledger = () => { let S = blankState(); return { get S() { return S; }, getState: () => S, write: puts => { for (const [c, rec] of puts) S.data[c][rec.id] = stamp(rec, S.data[c][rec.id]); } }; };

test('日期格式不带毫秒或浮点误差，PG&E 的时间区间可以解析', () => {
  assert.equal(isoLocal(Date.parse('2026-10-29T15:16:21.145-07:00') / 1000), '2026-10-29T15:16:21-07:00');
});

test('更新最近数据按洛杉矶自然日获取，毫秒时钟不产生半天或小数秒请求', async t => {
  const env = installDom();
  t.mock.method(Date, 'now', () => Date.parse('2026-12-13T14:16:21.145-08:00'));
  try {
    document.querySelectorAll = () => [];
    const L = ledger(), backend = fakeLink({ quarter: true });
    const peer = { closed: false, postMessage(m) {
      if (m.type === 'step') backend.request(m.step).then(data => window.fire('message', { origin: 'https://myaccount.pge.com', source: peer, data: { hlPge: 1, type: 'result', id: m.id, ok: true, data } }));
    } };
    window.open = () => {
      queueMicrotask(() => window.fire('message', { origin: 'https://myaccount.pge.com', source: peer, data: { hlPge: 1, type: 'ready' } }));
      return peer;
    };
    const ctx = { get S() { return L.S; }, quietly: fn => fn(), batch: fn => fn(), put: (c, rec) => L.write([[c, rec]]), render() {} };
    const rows = [{ bill: { providerId: 'p_pge' }, start: '2026-10-30', endExclusive: '2026-12-02' }];
    const r = await createPge(ctx).refresh(rows, { ranges: [[dayStart('2026-10-30'), dayStart('2026-12-02')]] });
    assert.equal(r.ok, true);
    const intervals = backend.log.filter(s => s.body?.operationName === 'WDB_GetUsageReadsForDayAndHourWithIntervalReads').map(s => s.body.variables.timeInterval);
    assert.ok(intervals.length > 1);
    for (const interval of intervals) assert.match(interval, /^\d{4}-\d{2}-\d{2}T00:00:00[+-]\d{2}:\d{2}\/\d{4}-\d{2}-\d{2}T23:59:59[+-]\d{2}:\d{2}$/);
    const c = coverage(hourly(chunkIndex(L.S, 'p_pge', 'kwh'), 'kwh', dayStart('2026-10-29'), dayStart('2026-12-12')), L.S.data.usageSeries['p_pge.kwh']);
    assert.equal(c.status, 'complete');
  } finally { env.restore(); }
});

test('请求和页面发的一样：变量的键、按小时取一天写到 23:59:59、夏令时那天的时区写法', () => {
  const u = usageRequest(IDS, dayStart('2023-12-26'), dayStart('2023-12-27'), 'HOUR').body;
  assert.equal(u.operationName, 'WDB_GetUsageReadsForDayAndHourWithIntervalReads');
  assert.deepEqual(Object.keys(u.variables).sort(), [...PAGE_USAGE_KEYS].sort());
  assert.equal(u.variables.timeInterval, '2023-12-26T00:00:00-08:00/2023-12-26T23:59:59-08:00');
  assert.equal(usageRequest(IDS, dayStart('2026-11-01'), dayStart('2026-11-02'), 'HOUR').body.variables.timeInterval, '2026-11-01T00:00:00-07:00/2026-11-01T23:59:59-08:00');
  const w = weatherRequest(IDS, dayStart('2024-02-01'), dayStart('2024-02-02')).body;
  assert.deepEqual(Object.keys(w.variables).sort(), [...PAGE_WEATHER_KEYS].sort());
  assert.equal(w.variables.timeInterval, '2024-02-01T00:00:00-08:00/2024-02-02T00:00:00-08:00');
  assert.equal(w.variables.weatherResolution, 'HOURLY');
  for (const q of [u.query, w.query, metadataRequest(IDS).body.query]) assert.match(q, /^query \w+\(/);
});

test('解读用电读数：netUsage 寄存器数组、估算标记、空值保留为空、不是 kWh 的不要', () => {
  const a = dayStart('2024-01-02'), res = usageResponse(a, a + D, H, (s, i) => (i === 3 ? null : 1), { estimated: s => s === a + 5 * H });
  const reads = readUsage(res);
  assert.equal(reads.length, 24);
  assert.equal(reads[3].value, null);
  assert.equal(reads[5].estimated, true);
  assert.equal(reads[0].start, a); assert.equal(reads[0].end, a + H);
  const rs = res.data.billingAccountByAuthContext.serviceAgreementsConnection.edges[0].node.servicePointsConnection.edges[0].node.readStreams;
  rs.energyDelivered = rs.netUsage; rs.netUsage = [];
  assert.equal(readUsage(res).length, 24, '没有 netUsage 时用 energyDelivered');
  rs.energyDelivered[0].reads.forEach(r => { r.measuredAmount.unit = 'KVARH'; });
  assert.equal(readUsage(res).length, 0);
  assert.throws(() => readUsage({ errors: [{ message: 'x' }] }), e => errorCode(e) === 'format');
});

test('解读温度和元数据：逐小时平均气温；电力服务点、物业 id 和 NET_USAGE 的可取范围、粒度', () => {
  const a = dayStart('2023-12-26'), temps = readWeather(weatherResponse(a, a + D));
  assert.equal(temps.length, 24); assert.equal(temps[0].start, a);
  const m = readMetadata(metadataResponse());
  assert.deepEqual([m.sa, m.sp, m.premise, m.resolution, m.agreements], ['sa-1', 'sp-1', 'pr-1', 'QUARTER_HOUR', 2]);
  assert.deepEqual(m.available, [dayStart('2023-11-30'), dayStart('2026-12-12')]);
  assert.deepEqual(readAccounts({ data: { billingAccountsConnection: { edges: [{ node: { urn: 'u1' } }] } } }), ['u1']);
  const noElectric = metadataResponse(); noElectric.data.billingAccountByAuthContext.serviceAgreementsConnection.edges.pop();
  assert.throws(() => readMetadata(noElectric), e => e.code === 'noElectric');
});

test('计划：按当地日期切窗口，裁到 PG&E 能提供的范围，更早的部分标为不可获取', () => {
  const { windows, unavailable } = planWindows([[dayStart('2023-11-20'), dayStart('2023-12-20')]], [dayStart('2023-11-30'), dayStart('2026-12-12')], 7);
  assert.deepEqual(unavailable, [[dayStart('2023-11-20'), dayStart('2023-11-30')]]);
  assert.deepEqual(windows.map(([a, b]) => [isoLocal(a).slice(0, 10), isoLocal(b).slice(0, 10)]), [['2023-11-30', '2023-12-07'], ['2023-12-07', '2023-12-14'], ['2023-12-14', '2023-12-20']]);
  const dst = planWindows([[dayStart('2026-10-30'), dayStart('2026-11-03')]], null, 7).windows;
  assert.deepEqual(dst, [[dayStart('2026-10-30'), dayStart('2026-11-03')]]);
  assert.deepEqual(missingRanges([[0, 100]], [[10, 20], [50, 60]]), [[0, 10], [20, 50], [60, 100]]);
});

test('获取流程：账户 → 元数据 → 逐段取读数和温度，每段并入账本；两个账期都完整、温度注明来源', async () => {
  const L = ledger(), link = fakeLink(), progress = [];
  const periods = [[dayStart('2023-12-05'), dayStart('2024-01-04')], [dayStart('2024-01-04'), dayStart('2024-02-02')]];
  const r = await fetchUsage({ link, getState: L.getState, write: L.write, providerId: 'p_pge', ranges: periods, progress: p => progress.push(p) });
  assert.equal(r.ok, true); assert.equal(r.resolution, 'HOUR');            // 15 分钟试取只拿到小时读数：按小时
  assert.equal(r.readings, (30 + 29) * 24); assert.equal(r.temps, (30 + 29) * 24);
  assert.deepEqual(link.log.slice(0, 3).map(s => s.kind === 'rest' ? 'rest' : s.body.operationName), ['rest', 'WBAS_BillingAccounts', 'WDB_GetMetadata']);
  const idx = chunkIndex(L.S, 'p_pge', 'kwh'), series = L.S.data.usageSeries['p_pge.kwh'];
  for (const [a, b] of periods) assert.equal(coverage(hourly(idx, 'kwh', a, b), series).status, 'complete');
  assert.equal(series.from, dayStart('2023-11-30')); assert.equal(series.through, dayStart('2026-12-12'));
  const est = hourly(idx, 'kwh', dayStart('2024-01-02'), dayStart('2024-01-03'))[5];
  assert.equal(est.estimated, true);
  assert.equal(L.S.data.usageSeries['p_pge.temp'].src.utility, true);
  assert.match(L.S.data.usageSeries['p_pge.temp'].src.detail, /摄氏/);
  assert.ok(progress.at(-1).done === progress.at(-1).total && progress.at(-1).total > 0);
});

test('PG&E 提供 15 分钟读数时保留原粒度', async () => {
  const L = ledger();
  const r = await fetchUsage({ link: fakeLink({ quarter: true }), getState: L.getState, write: L.write, providerId: 'p_pge', ranges: [[dayStart('2024-01-02'), dayStart('2024-01-03')]] });
  assert.equal(r.resolution, 'QUARTER_HOUR'); assert.equal(r.readings, 96);
  assert.ok(Object.keys(L.S.data.usageIntervals).some(id => id.includes('.kwh.900.')));
});

test('登录过期：记下需要重新登录，已存的读数不变；中途 PG&E 页面关掉，已经取到的几段保留', async () => {
  const L = ledger();
  await fetchUsage({ link: fakeLink(), getState: L.getState, write: L.write, providerId: 'p_pge', ranges: [[dayStart('2024-01-02'), dayStart('2024-01-03')]] });
  const before = JSON.stringify(L.S.data.usageIntervals);
  const r = await fetchUsage({ link: fakeLink({ fail: s => (s.kind === 'rest' ? 'login' : null) }), getState: L.getState, write: L.write, providerId: 'p_pge', ranges: [[dayStart('2024-01-02'), dayStart('2024-01-03')]] });
  assert.deepEqual([r.ok, r.code], [false, 'login']);
  assert.equal(JSON.stringify(L.S.data.usageIntervals), before);
  assert.deepEqual([L.S.data.usageSeries['p_pge.kwh'].last.ok, L.S.data.usageSeries['p_pge.kwh'].last.code], [false, 'login']);
  // 第 3 段时 PG&E 页面关掉：已经并入的前几段还在（最近的先取）
  const L2 = ledger(); let usageCalls = 0;
  const r2 = await fetchUsage({ link: fakeLink({ fail: s => (s.kind === 'graphql' && /UsageReads/.test(s.body.operationName) && s.body.variables.resolution === 'HOUR' && ++usageCalls === 3 ? 'closed' : null) }),
    getState: L2.getState, write: L2.write, providerId: 'p_pge', ranges: [[dayStart('2024-01-01'), dayStart('2024-01-29')]] });
  assert.deepEqual([r2.ok, r2.code, r2.windows], [false, 'closed', 2]);
  const idx = chunkIndex(L2.S, 'p_pge', 'kwh');
  assert.equal(coverage(hourly(idx, 'kwh', dayStart('2024-01-15'), dayStart('2024-01-29')), L2.S.data.usageSeries['p_pge.kwh']).status, 'complete');
  assert.equal(coverage(hourly(idx, 'kwh', dayStart('2024-01-01'), dayStart('2024-01-08')), L2.S.data.usageSeries['p_pge.kwh']).status, 'notFetched');
});

test('一段太长被拒时拆成两半再取；温度取不到不影响用电读数', async () => {
  const L = ledger();
  const link = fakeLink({ fail: s => (s.kind === 'graphql' && /UsageReads/.test(s.body.operationName) && s.body.variables.resolution === 'HOUR' && parseInterval(s.body.variables.timeInterval)[1] - parseInterval(s.body.variables.timeInterval)[0] > 4 * D ? 'http:400'
    : s.kind === 'graphql' && s.body.operationName === 'WDB_GetWeather' ? 'http:500' : null) });
  const r = await fetchUsage({ link, getState: L.getState, write: L.write, providerId: 'p_pge', ranges: [[dayStart('2024-01-01'), dayStart('2024-01-08')]] });
  assert.equal(r.ok, true); assert.equal(r.readings, 7 * 24); assert.equal(r.temps, 0);
  assert.ok(r.windows >= 2);
  assert.equal(L.S.data.usageSeries['p_pge.temp'], undefined);
});
