// House Ledger 这边和 PG&E 书签小程序的连接，以及一次获取的流程。
// 连接：House Ledger 打开 PG&E 用量页面（或者书签从 PG&E 页面打开 House Ledger），书签在 PG&E 页面里说 ready，
//       House Ledger 只认来源是 https://myaccount.pge.com、而且是自己打开（或打开自己）的那个窗口。
// 获取：先取账户、电力服务点和可取范围，再按窗口逐段取用电读数（先试 15 分钟，取不到再用一小时）和逐小时温度，
//       每取完一段就并入账本（中途关掉 PG&E 页面，已经取到的照样保留）。失败时记下原因，不改已存的读数。
import { PGE_ORIGIN, PGE_USAGE_URL, customerRequest, accountsRequest, metadataRequest, usageRequest, weatherRequest,
  readCustomer, readAccounts, readMetadata, readUsage, readWeather, readResolution, planWindows, toPayload, errorCode } from './pge.js';
import { ingest, unionRanges, dayStart, localDate, RESOLUTIONS } from './usage.js';
import { addDays } from './dates.js';

/**
 * @param {object} o
 * @param {Window} [o.win]        浏览器的 window（测试时传假的）
 * @param {() => void} [o.onChange]  连接或进度变化
 */
export function createPgeLink({ win = globalThis.window, onChange = () => {} } = {}) {
  let peer = null, connected = false, seq = 0, cache = {};
  const pending = new Map(), waiters = [];
  const changed = () => { try { onChange(); } catch (e) { /* 界面出错不影响连接 */ } };
  win.addEventListener('message', e => {
    if (e.origin !== PGE_ORIGIN || !e.data || e.data.hlPge !== 1) return;
    const mine = e.source && (e.source === peer || e.source === win.opener);
    if (e.data.type === 'ready') {
      if (!mine) return;
      if (peer !== e.source || !connected) cache = {};     // 新的 PG&E 页面：账户 id 要重新查（书签那边也是新的）
      peer = e.source;
      peer.postMessage({ hlPge: 1, type: 'ack' }, PGE_ORIGIN);
      if (!connected) { connected = true; changed(); }
      while (waiters.length) waiters.shift()();
      return;
    }
    if (e.data.type === 'result' && e.source === peer) {
      const p = pending.get(e.data.id);
      if (!p) return;
      pending.delete(e.data.id); clearTimeout(p.timer);
      if (e.data.ok) p.resolve(e.data.data); else p.reject(Object.assign(new Error(e.data.code || 'unknown'), { code: e.data.code || 'unknown' }));
    }
  });
  const alive = () => connected && peer && !peer.closed;
  return {
    get cache() { return cache; },
    get connected() { if (connected && (!peer || peer.closed)) { connected = false; changed(); } return alive(); },
    /** 打开 PG&E 用量页面（同一个窗口名，重复点不会开一堆） */
    open() { const w = win.open(PGE_USAGE_URL, 'pge-usage'); if (w) { peer = w; connected = false; changed(); } return !!w; },
    /** 等书签接上；timeout 毫秒后放弃 */
    waitConnected(timeout = 10 * 60 * 1000) {
      if (alive()) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { const i = waiters.indexOf(done); if (i >= 0) waiters.splice(i, 1); reject(Object.assign(new Error('noPeer'), { code: 'noPeer' })); }, timeout);
        const done = () => { clearTimeout(timer); resolve(); };
        waiters.push(done);
      });
    },
    /** 让书签发一个请求；返回响应的 JSON */
    request(step, timeout = 90000) {
      if (!alive()) return Promise.reject(Object.assign(new Error('closed'), { code: 'closed' }));
      const id = ++seq;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(Object.assign(new Error('timeout'), { code: 'timeout' })); }, timeout);
        pending.set(id, { resolve, reject, timer });
        peer.postMessage({ hlPge: 1, type: 'step', id, step }, PGE_ORIGIN);
      });
    },
  };
}

/**
 * 取一段或几段时间的用电读数和温度，并入账本。
 * @param {object} o
 * @param {{ request }} o.link     createPgeLink 的结果（测试时可以传假的）
 * @param {() => object} o.getState
 * @param {(puts) => void} o.write   把 ingest 算出的记录写进账本（ctx.batch + ctx.put）
 * @param {string} o.providerId
 * @param {Array<[number, number]>} o.ranges  想要的时间段（UTC 秒，[起, 止)）
 * @param {(p) => void} [o.progress]          { done, total, phase }
 * @param {object} [o.cache]                  同一次连接里记住账户 id，免得每次都重新查
 * @returns {Promise<{ ok, code?, windows, readings, temps, unavailable, resolution }>}
 */
export async function fetchUsage({ link, getState, write, providerId, ranges, progress = () => {}, cache = {}, now = () => Date.now(), days = 7 }) {
  const result = { ok: false, windows: 0, readings: 0, temps: 0, unavailable: [], resolution: null };
  const fail = e => {
    const code = errorCode(e);
    write(ingest(getState(), { providerId, at: now(), error: { code, message: e?.detail || '' }, kinds: ['kwh'] }).puts);
    return { ...result, ok: false, code };
  };
  let ids, meta;
  try {
    progress({ phase: 'account', done: 0, total: 0 });
    // 账户 URN 同一次连接里不变；可取范围每天都在往后走，每次获取都重新读元数据
    if (!cache.account) {
      readCustomer(await link.request(customerRequest()));
      const accounts = readAccounts(await link.request(accountsRequest()));
      if (!accounts.length) throw Object.assign(new Error('format'), { code: 'format' });
      if (accounts.length > 1) throw Object.assign(new Error('multipleAccounts'), { code: 'multipleAccounts' });
      cache.account = accounts[0];
    }
    meta = readMetadata(await link.request(metadataRequest({ account: cache.account })));
    ids = { account: cache.account, sa: meta.sa, sp: meta.sp, premise: meta.premise };
  } catch (e) { return fail(e); }
  const { windows, unavailable } = planWindows(ranges, meta.available, days);
  result.unavailable = unavailable;
  // 15 分钟读数：寄存器是 QUARTER_HOUR 时先用一天试一下，取不到再按小时
  if (!cache.resolution) {
    cache.resolution = 'HOUR';
    if (meta.resolution === 'QUARTER_HOUR' && windows.length) {
      try {
        const [a] = windows.at(-1), probe = readUsage(await link.request(usageRequest(ids, a, a + 86400, 'QUARTER_HOUR')));
        if (probe.length && readResolution(probe) === 900) cache.resolution = 'QUARTER_HOUR';
      } catch (e) { if (errorCode(e) === 'login' || errorCode(e) === 'closed') return fail(e); }
    }
  }
  result.resolution = cache.resolution;
  let done = 0;
  const queue = [...windows].reverse();               // 先取最近的
  progress({ phase: 'reads', done, total: queue.length });
  while (queue.length) {
    const [a, b] = queue.shift();
    let reads, temps = null;
    // 读数按它自己的时长存（某段时间只有小时读数也照样保留），只去掉窗口外的
    try { reads = readUsage(await link.request(usageRequest(ids, a, b, cache.resolution))).filter(r => RESOLUTIONS.includes(r.end - r.start) && r.start >= a && r.end <= b); }
    catch (e) {
      const code = errorCode(e);
      // 一段太长被拒：拆成两半再试（最短一天）
      if ((code === 'format' || code === 'unknown') && b - a > 86400 * 1.5) {
        const cut = dayStart(addDays(localDate(a), Math.max(1, Math.floor((b - a) / 86400 / 2))));
        queue.unshift([a, cut], [cut, b]);
        progress({ phase: 'reads', done, total: done + queue.length });
        continue;
      }
      return fail(e);
    }
    try { temps = readWeather(await link.request(weatherRequest(ids, a, b))).filter(r => r.start >= a && r.end <= b); }
    catch (e) { if (errorCode(e) === 'login' || errorCode(e) === 'closed') return fail(e); temps = null; }   // 温度取不到不影响用电读数
    const payload = toPayload({ providerId, at: now(), meta, kwh: { ranges: [[a, b]], readings: reads }, temp: temps ? { ranges: [[a, b]], readings: temps } : null });
    write(ingest(getState(), payload).puts);
    result.windows++; result.readings += reads.length; result.temps += temps ? temps.length : 0;
    progress({ phase: 'reads', done: ++done, total: done + queue.length });
  }
  result.ok = true;
  return result;
}

/** 某些账单服务期（[起, 止)）里还没取到的部分 */
export const missingRanges = (ranges, fetched) => {
  const out = [];
  for (const [a, b] of unionRanges(ranges)) {
    let s = a;
    for (const [x, y] of unionRanges(fetched)) { if (y <= s || x >= b) continue; if (x > s) out.push([s, x]); s = Math.max(s, y); }
    if (s < b) out.push([s, b]);
  }
  return out;
};
