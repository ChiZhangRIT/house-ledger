// 从 PG&E 取用电明细和温度：PG&E 用量页面实际使用的 Opower 接口（2026-12-13 用登录后录的 HAR 核实）。
// - 令牌：myaccount.pge.com/myaccount/apex/MyAcct_VF_BillInsights_OpowerDataBrowser 页面里的 tokenFromApex（要 PG&E 登录 Cookie，30 分钟有效）
// - 接口：pge.opower.com 的 REST（customers/current）和 GraphQL（dsm-graphql-v1），只认 Authorization: Bearer 令牌，不带 Cookie
// - 跨域只允许 https://myaccount.pge.com：所以请求由书签小程序在已登录的 PG&E 页面里发出（见 pgeBookmarklet），
//   House Ledger 只决定要发哪些请求、怎么解读响应；令牌留在 PG&E 页面，不传给 House Ledger，不存。
// 本模块只有纯函数，Node 里可以测。
import { QUERIES } from './pgeQueries.js';
import { localParts, dayStart, localDate, unionRanges } from './usage.js';
import { addDays } from './dates.js';

export const PGE_ORIGIN = 'https://myaccount.pge.com';
export const TOKEN_PAGE = '/myaccount/apex/MyAcct_VF_BillInsights_OpowerDataBrowser';
// 主页面的 meta CSP 不允许连接 pge.opower.com；在 PG&E 自己的明细页面中运行书签。
export const PGE_USAGE_URL = PGE_ORIGIN + TOKEN_PAGE;
export const OPOWER_API = 'https://pge.opower.com/ei/edge/apis';
const HOUR = 3600, DAY = 86400;

// ---------- 时间 ----------
const pad = n => String(n).padStart(2, '0');
/** UTC 秒 → 洛杉矶当地时间的 ISO 写法（2026-12-11T00:00:00-08:00），和页面发的一样 */
export function isoLocal(sec) {
  sec = Math.floor(sec);
  const p = localParts(sec), o = -p.offset, sign = o >= 0 ? '-' : '+';
  return `${p.date}T${pad(p.hour)}:${pad(p.minute)}:${pad(((sec % 60) + 60) % 60)}${sign}${pad(Math.floor(Math.abs(o) / 60))}:${pad(Math.abs(o) % 60)}`;
}
/** 'a/b' → [起, 止]（UTC 秒）；格式不对 → null */
export function parseInterval(s) {
  if (typeof s !== 'string') return null;
  const [a, b] = s.split('/').map(x => Date.parse(x));
  return Number.isFinite(a) && Number.isFinite(b) && b > a ? [a / 1000, b / 1000] : null;
}

// ---------- 请求 ----------
// 页面每个请求都带的变量，原样照抄
const COMMON = { aliased: true, forceLegacyData: false, locale: 'en-US', useLegacyRates: true, useLegacyBillForecast: true, useLegacySolar: true };
const gql = (name, query, variables) => ({ kind: 'graphql', body: { operationName: name, variables, query } });
export const customerRequest = () => ({ kind: 'rest', path: '/multi-account-v1/cws/pge/customers/current' });
export const accountsRequest = () => gql('WBAS_BillingAccounts', QUERIES.accounts, { first: 25, after: null, onlyActive: true, locale: 'en-US', useLegacyRates: true, useLegacyBillForecast: true, useLegacySolar: true });
export const metadataRequest = ids => gql('WDB_GetMetadata', QUERIES.metadata, { first: 75, lastForServicePoints: 50, rateSnapshotsTimeInterval: `${isoLocal(dayStart(localDate(Date.now() / 1000)))}/${isoLocal(dayStart(addDays(localDate(Date.now() / 1000), 1)))}`, includeRateSnapshots: false, useLegacyRating: true, ...COMMON, selectedAccount: ids.account });
/** 用电读数：resolution 是 QUARTER_HOUR / HOUR / DAY；时间段 [a, b)（页面按小时取一天时写到 23:59:59，这里同样不含结束那一刻） */
export const usageRequest = (ids, a, b, resolution) => gql('WDB_GetUsageReadsForDayAndHourWithIntervalReads', QUERIES.usage, {
  path: resolution === 'DAY' ? 'day' : 'hour', resolution, timeInterval: `${isoLocal(a)}/${isoLocal(b - 1)}`,
  saUuid: ids.sa, lastForServicePoints: 50, serviceQuantityIdentifier: [], units: [], includeReadStreams: true, includeAdditionalUOM: false, includeIntervalReads: false,
  spUuid: ids.sp, ...COMMON, selectedAccount: ids.account });
// 温度请求页面不带 aliased
export const weatherRequest = (ids, a, b) => {
  const { aliased, ...common } = COMMON;
  return gql('WDB_GetWeather', QUERIES.weather, { unit: 'FAHRENHEIT', timeInterval: `${isoLocal(a)}/${isoLocal(b)}`, weatherResolution: 'HOURLY', premiseUuid: ids.premise, ...common, selectedAccount: ids.account });
};

// ---------- 解读响应（只取需要的字段；姓名、地址、账号都不留） ----------
const edges = c => (c && Array.isArray(c.edges) ? c.edges.map(e => e && e.node).filter(Boolean) : []);
/** GraphQL 出错（errors）或者没有 data：报 format，交给调用方处理 */
export function graphqlData(res) {
  if (!res || typeof res !== 'object') throw Object.assign(new Error('format'), { code: 'format' });
  if (Array.isArray(res.errors) && res.errors.length && !res.data) throw Object.assign(new Error('graphql'), { code: 'graphql', detail: String(res.errors[0]?.message || '').slice(0, 200) });
  if (!res.data) throw Object.assign(new Error('format'), { code: 'format' });
  return res.data;
}
export const readCustomer = res => { if (typeof res?.uuid !== 'string') throw Object.assign(new Error('format'), { code: 'format' }); return res.uuid; };
/** → 账户 URN 列表（多于一个时由用户选；目前只认一个） */
export const readAccounts = res => edges(graphqlData(res).billingAccountsConnection).map(n => n.urn).filter(x => typeof x === 'string');
/**
 * 元数据 → 电力的服务协议 / 服务点 / 物业 id，以及每个计量寄存器能取的时间段和粒度。
 * 只留 id（请求要用，只在内存里）和时间、粒度；不留地址、姓名。
 */
export function readMetadata(res) {
  const acct = graphqlData(res).billingAccountByAuthContext;
  if (!acct) throw Object.assign(new Error('format'), { code: 'format' });
  const sas = edges(acct.serviceAgreementsConnection), sa = sas.find(x => x.serviceType === 'ELECTRICITY');
  if (!sa) throw Object.assign(new Error('noElectric'), { code: 'noElectric' });
  const sp = edges(sa.servicePointsConnection).find(x => x.serviceType === 'ELECTRICITY');
  if (!sp) throw Object.assign(new Error('noElectric'), { code: 'noElectric' });
  const registers = (sp.registers || []).map(r => ({ sqi: r.serviceQuantityIdentifier, resolution: r.readResolution, unit: r.unitOfMeasure, range: parseInterval(r.availableReadsTimeInterval) }));
  const net = registers.find(r => r.sqi === 'NET_USAGE' && r.range) || registers.find(r => r.range);
  return { sa: sa.uuid, sp: sp.uuid, premise: sp.premise?.uuid || edges(acct.premisesConnection)[0]?.uuid || null, timeZone: sp.premise?.timeZone || null,
    resolution: net?.resolution || null, available: net?.range || null, registers, agreements: sas.length };
}
const RESOLUTION_SEC = { QUARTER_HOUR: 900, HALF_HOUR: 1800, HOUR: HOUR };
/**
 * 用电读数 → [{ start, end, value, estimated }]：取电力服务点 readStreams 里的 netUsage（账单上的用电量就是 NET_USAGE），
 * 没有 netUsage 时用 energyDelivered。readType 为 ESTIMATED 的标为估算；值为空的保留为空（不当 0）。
 */
export function readUsage(res) {
  const acct = graphqlData(res).billingAccountByAuthContext;
  const out = [];
  for (const sa of edges(acct?.serviceAgreementsConnection)) {
    if (sa.serviceType && sa.serviceType !== 'ELECTRICITY') continue;
    for (const sp of edges(sa.servicePointsConnection)) {
      for (const rs of Array.isArray(sp.readStreams) ? sp.readStreams : sp.readStreams ? [sp.readStreams] : []) {
        // netUsage / energyDelivered 是寄存器的数组（一般只有一个）；用第一个有读数的 netUsage，没有再用 energyDelivered
        const pickStream = list => (Array.isArray(list) ? list : list ? [list] : []).find(x => x && Array.isArray(x.reads) && x.reads.length);
        const stream = pickStream(rs.netUsage) || pickStream(rs.energyDelivered);
        for (const r of stream?.reads || []) {
          const t = parseInterval(r.timeInterval);
          if (!t) continue;
          const v = r.measuredAmount?.value, unit = r.measuredAmount?.unit || stream.unit;
          if (unit && !/^kwh$/i.test(unit)) continue;
          out.push({ start: t[0], end: t[1], value: typeof v === 'number' && Number.isFinite(v) ? v : null, estimated: /ESTIMATED/i.test(r.readType || '') });
        }
      }
    }
  }
  return out;
}
/** 逐小时温度 → [{ start, end, value }]（平均气温，°F）；HOURLY 只有平均值，最高最低为空 */
export function readWeather(res) {
  const acct = graphqlData(res).billingAccountByAuthContext, out = [];
  for (const p of edges(acct?.premisesConnection)) for (const w of p.weather || []) {
    const t = parseInterval(w.timeInterval), v = w.meanTemperature?.value;
    if (t && t[1] - t[0] <= HOUR) out.push({ start: t[0], end: t[1], value: typeof v === 'number' && Number.isFinite(v) ? v : null });
  }
  return out;
}
/** 读数的实际粒度（秒）：看最多的那种时长 */
export function readResolution(reads) {
  const n = new Map();
  for (const r of reads) n.set(r.end - r.start, (n.get(r.end - r.start) || 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
}

// ---------- 计划：要取哪些时间段 ----------
/**
 * 把想要的时间段（[a, b) UTC 秒）裁到 PG&E 能提供的范围内，按当地自然日对齐后切成每段最多 days 天的请求窗口。
 * PG&E 不提供的部分（早于可取范围）返回在 unavailable 里，不发请求。
 */
export function planWindows(wanted, available, days = 7) {
  const ranges = unionRanges(wanted.filter(r => r && r[1] > r[0]));
  const windows = [], unavailable = [];
  for (const [a0, b0] of ranges) {
    const a = available ? Math.max(a0, available[0]) : a0, b = available ? Math.min(b0, available[1]) : b0;
    if (available && a0 < available[0]) unavailable.push([a0, Math.min(b0, available[0])]);
    if (!(b > a)) continue;
    let d = localDate(a);
    let s = dayStart(d) < a ? a : dayStart(d);
    while (s < b) {
      d = addDays(localDate(s), days);
      const e = Math.min(b, dayStart(d));
      windows.push([s, e]);
      s = e;
    }
  }
  return { windows, unavailable };
}
export const RES_SECONDS = RESOLUTION_SEC;

/**
 * 一次获取的结果整理成 core/usage.js 的 ingest 格式。
 * kwh / temp：[{ ranges: 成功的请求窗口, readings }]；meta：readMetadata 的结果
 */
export function toPayload({ providerId, at, meta, kwh, temp }) {
  const series = [];
  if (kwh) series.push({ kind: 'kwh', unit: 'kWh', from: meta?.available ? Math.round(meta.available[0]) : undefined, through: meta?.available ? Math.round(meta.available[1]) : undefined,
    ranges: kwh.ranges, readings: kwh.readings, source: { name: 'PG&E', via: 'Opower (myaccount.pge.com)', resolution: meta?.resolution || null } });
  if (temp) series.push({ kind: 'temp', unit: '°F', ranges: temp.ranges, readings: temp.readings,
    source: { name: 'PG&E 用量页面的天气数据（Opower）', utility: true, detail: '逐小时平均气温，PG&E 按整数摄氏度换算成华氏（约 1.8 °F 一级）；没有公开具体气象站。' } });
  return { providerId, at, source: { name: 'PG&E', via: 'Opower (myaccount.pge.com)' }, series };
}

/** 书签小程序报回的错误代码 → 用户能看懂的原因（ud.err.*） */
export function errorCode(e) {
  const c = String((e && (e.code || e.message)) || '');
  if (c === 'login' || c === 'http:401' || c === 'http:403') return 'login';
  if (c === 'network' || c === 'timeout') return 'network';
  if (/^http:5\d\d$/.test(c)) return 'server';
  if (/^http:4\d\d$/.test(c) || c === 'graphql') return 'format';
  if (['closed', 'noPeer', 'popup', 'format', 'noElectric', 'refused', 'multipleAccounts'].includes(c)) return c;
  return 'unknown';
}
