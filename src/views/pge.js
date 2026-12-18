// PG&E 用电明细的连接和获取（界面部分）。一个 App 里只有一个连接、同一时间只跑一个获取。
// 不是自动同步：每次获取都要 PG&E 页面开着、已登录，并点过书签「House Ledger ⇄ PG&E」。
import { h, toast, copyText } from '../ui/dom.js';
import { t, date, num } from '../i18n.js';
import { createPgeLink, fetchUsage, missingRanges } from '../core/pgeLink.js';
import { bookmarkletHref } from '../core/pgeBookmarklet.js';
import { PGE_USAGE_URL } from '../core/pge.js';
import { periodRange, localDate, dayStart } from '../core/usage.js';
import { addDays } from '../core/dates.js';

export const BOOKMARK_NAME = 'House Ledger ⇄ PG&E';

export function createPge(ctx) {
  let job = null;                       // { label, phase, done, total, running, result }
  const link = createPgeLink({ onChange: () => update() });
  const update = () => { for (const el of document.querySelectorAll('[data-pge-status]')) el.replaceChildren(...statusParts()); };
  function statusParts() {
    if (job?.running) {
      if (job.phase === 'waiting') return [t('pge.waiting', { name: BOOKMARK_NAME })];
      if (job.phase === 'account') return [t('pge.account')];
      return [t('pge.progress', { done: job.done, total: job.total })];
    }
    const r = job?.result;
    if (r?.ok) return [t('pge.done', { readings: r.readings, temps: r.temps, windows: r.windows }), r.unavailable.length ? ' ' + t('pge.unavailable', { date: localDate(r.unavailable[0][1]) }) : ''];
    if (r && !r.ok) return [h('span.warn-text', null, '⚠ ' + t('ud.err.' + r.code))];
    return [t(link.connected ? 'pge.connected' : 'pge.notConnected', { name: BOOKMARK_NAME })];
  }
  async function run(label, providerId, ranges) {
    if (job?.running) { toast(t('pge.busy')); return null; }
    if (!ranges.length) { job = { label, result: { ok: true, readings: 0, temps: 0, windows: 0, unavailable: [] } }; update(); return job.result; }
    job = { label, running: true, phase: 'account', done: 0, total: 0 };
    update();
    if (!link.connected) {
      job.phase = 'waiting'; update();
      if (!link.open()) { job = { label, result: { ok: false, code: 'popup' } }; update(); return job.result; }
      try { await link.waitConnected(); } catch (e) { job = { label, result: { ok: false, code: 'noPeer' } }; update(); return job.result; }
    }
    const write = puts => ctx.quietly(() => ctx.batch(() => { for (const [c, rec] of puts) ctx.put(c, rec); }));
    const result = await fetchUsage({ link, getState: () => ctx.S, write, providerId, ranges, cache: link.cache, progress: p => { Object.assign(job, p); update(); } });
    job = { label, result };
    ctx.render();
    return result;
  }
  const rangeOf = row => periodRange(row.start, row.endExclusive);
  return {
    get connected() { return link.connected; },
    get running() { return !!job?.running; },
    open: () => link.open(),
    /** 显示连接和获取状态的一小段文字；获取过程中原地更新 */
    status: () => h('span.pge-status', { dataset: { pgeStatus: '' }, role: 'status' }, ...statusParts()),
    /** 一张账单的电力服务期：整期重新取（更新、补齐都走这里） */
    fetchBill: row => { const r = rangeOf(row); return run('bill', row.bill.providerId, r ? [r] : []); },
    /** 补齐全部账单服务期里还没取过的部分（PG&E 不提供的更早日期不发请求，标为不可获取） */
    backfill: (rows, series) => run('backfill', rows.at(-1).bill.providerId, missingRanges(rows.map(rangeOf).filter(Boolean), series?.ranges || [])),
    /** 最近 45 天重新取一遍（新发布的读数、PG&E 修订过的读数），加上各期还没取到的部分 */
    refresh: (rows, series) => {
      const today = localDate(Date.now() / 1000);
      return run('refresh', rows.at(-1).bill.providerId, [[dayStart(addDays(today, -45)), dayStart(addDays(today, 1))], ...missingRanges(rows.slice(-3).map(rangeOf).filter(Boolean), series?.ranges || [])]);
    },
    /** 新保存的 PG&E 账单：已经连着 PG&E 页面时顺便取这一期；没连着就留给用户点 */
    billSaved: row => { if (link.connected && !job?.running && rangeOf(row)) run('bill', row.bill.providerId, [rangeOf(row)]); },
  };
}

/** 「添加到程序坞」或主屏幕的网页 App：没有书签栏，也没有书签菜单，书签小程序用不了 */
export const standaloneApp = () => !!(globalThis.navigator?.standalone || globalThis.matchMedia?.('(display-mode: standalone)').matches);
/** 已安装的 App 查看已保存读数；把 Mac 上的更新步骤收起，不显示本窗口的连接状态。 */
function standaloneNote(compact = false) {
  const url = location.origin + location.pathname;
  return h('div.pge-standalone', null, h('p.note', null, t('pge.standalone')),
    compact ? h('a.link-btn.small', { href: '#/settings' }, t('pge.macHelp'))
      : h('details', null, h('summary', null, t('pge.macHelp')),
        h('ol.pge-steps', null, ['pge.macStep1', 'pge.macStep2', 'pge.macStep3'].map(k => h('li', null, t(k, { name: BOOKMARK_NAME })))),
        h('button.btn.small', { type: 'button', onclick: async () => { toast(t((await copyText(url)) ? 'pge.urlCopied' : 'pge.copyFail'), { ms: 6000 }); } }, t('pge.copyUrl'))),
    compact ? null : h('p.note', null, t('pge.sessionNote')));
}

/** 设置 → 账单设置里的「PG&E 用电明细」：书签、用法、安全说明 */
export function pgeSettings(ctx) {
  if (standaloneApp()) return standaloneNote();
  const href = bookmarkletHref(location.origin, location.origin + location.pathname);
  return h('div.pge-settings', null,
    h('p', null, t('pge.how')),
    h('ol.pge-steps', null, [t('pge.step1', { name: BOOKMARK_NAME }), t('pge.step2'), t('pge.step3', { name: BOOKMARK_NAME })].map(s => h('li', null, s))),
    h('div.row', null,
      h('a.btn.pge-bookmarklet', { href, draggable: 'true', title: t('pge.dragHint'), onclick: e => { e.preventDefault(); toast(t('pge.dragHint'), { ms: 6000 }); } }, BOOKMARK_NAME),
      h('button.btn', { type: 'button', onclick: async () => { toast(t((await copyText(href)) ? 'pge.copied' : 'pge.copyFail'), { ms: 6000 }); } }, t('pge.copy')),
      h('a.link-btn', { href: PGE_USAGE_URL, target: '_blank', rel: 'noopener' }, t('pge.openSite'))),
    h('p.note', null, t('pge.iphone')),
    h('p.note', null, t('pge.security')),
    h('p.note', null, t('pge.notAuto')), h('p.note', null, t('pge.sessionNote')),
    h('p.small', null, ctx.pge ? ctx.pge.status() : null));
}

/** 账单详情和电力页面里的获取按钮 */
export function pgeActions(ctx, { row, rows, series }) {
  const p = ctx.pge;
  if (!p) return null;
  const busy = p.running;
  // 网页 App 里点了也只会弹出一个没有书签栏的 PG&E 窗口：不给获取按钮，只说明去 Safari
  if (standaloneApp()) return h('div.pge-actions', null, standaloneNote(true));
  return h('div.pge-actions', null,
    h('div.row', null,
      row ? h('button.btn.small', { type: 'button', disabled: busy, onclick: () => p.fetchBill(row) }, t('pge.fetchBill')) : null,
      rows ? h('button.btn.small', { type: 'button', disabled: busy, onclick: () => p.backfill(rows, series) }, t('pge.backfill')) : null,
      rows ? h('button.btn.small', { type: 'button', disabled: busy, onclick: () => p.refresh(rows, series) }, t('pge.refresh')) : null,
      h('a.link-btn.small', { href: '#/settings' }, t('pge.setup'))),
    h('p.note', null, p.status()));
}
