// PG&E 书签小程序：在已登录的 PG&E 账户页面（https://myaccount.pge.com）里运行，只做三件事：
//   1. 用这一页的登录状态取 Opower 令牌（MyAcct_VF_BillInsights_OpowerDataBrowser 页面里的 tokenFromApex，30 分钟有效）
//   2. 按 House Ledger 发来的请求调用 pge.opower.com（只允许 customers/current 和四种已知的只读 GraphQL 查询）
//   3. 把响应传回 House Ledger（postMessage，只发给创建书签时的 House Ledger 网址来源）
// 令牌只在这一页的内存里，不传给 House Ledger、不保存；PG&E 密码和 Cookie 不经过这里。
// 书签的代码在 House Ledger 里生成（设置 → 账单设置 → PG&E 用电明细），只依赖下面这一个函数，不从别处加载代码。

/** 书签里的程序。整个函数会被转成文字放进书签，所以不能用外面的变量 */
export function connector(HL_ORIGIN, HL_URL) {
  if (location.origin !== 'https://myaccount.pge.com') { alert('House Ledger：请在已登录的 PG&E 账户页面（myaccount.pge.com）上点这个书签。'); return; }
  const dataPage = '/myaccount/apex/MyAcct_VF_BillInsights_OpowerDataBrowser';
  if (location.pathname.replace(/\/$/, '') !== dataPage) {
    alert('House Ledger：当前页面不能连接用量接口，将打开 PG&E 官方明细图表。加载完成后，请再点一次「House Ledger ⇄ PG&E」书签。');
    location.assign(dataPage);
    return;
  }
  if (window.__hlPge) { window.__hlPge.hello(); return; }
  const API = 'https://pge.opower.com/ei/edge/apis';
  let token = null, entity = null, acked = false, peer = window.opener && !window.opener.closed ? window.opener : null;
  const post = m => { try { if (peer && !peer.closed) peer.postMessage(Object.assign({ hlPge: 1 }, m), HL_ORIGIN); } catch (e) { /* House Ledger 那一页关了 */ } };
  const fail = code => Object.assign(new Error(code), { code });
  async function getToken() {
    let r;
    try { r = await fetch('/myaccount/apex/MyAcct_VF_BillInsights_OpowerDataBrowser', { credentials: 'same-origin', cache: 'no-store' }); } catch (e) { throw fail('network'); }
    const m = r.ok && (await r.text()).match(/tokenFromApex\s*=\s*'([^']+)'/);
    if (!m) throw fail('login');                         // 没登录或登录过期：这一页不给令牌
    token = m[1];
  }
  async function call(step, retried) {
    if (!token) await getToken();
    const headers = { Authorization: 'Bearer ' + token, 'X-Requested-With': 'XMLHttpRequest', Accept: '*/*' };
    let url, init = { headers };
    if (step && step.kind === 'rest' && step.path === '/multi-account-v1/cws/pge/customers/current') url = API + step.path;
    else if (step && step.kind === 'graphql' && step.body
      && ['WBAS_BillingAccounts', 'WDB_GetMetadata', 'WDB_GetUsageReadsForDayAndHourWithIntervalReads', 'WDB_GetWeather'].includes(step.body.operationName)
      && /^\s*query\s/.test(step.body.query) && !/\b(mutation|subscription)\b/.test(step.body.query)) {
      if (entity) headers['Opower-Selected-Entities'] = JSON.stringify(['urn:opower:customer:uuid:' + entity]);
      headers['Content-Type'] = 'application/json';
      url = API + '/dsm-graphql-v1/cws/graphql';
      init = { method: 'POST', headers, body: JSON.stringify(step.body) };
    } else throw fail('refused');
    let r;
    try { r = await fetch(url, Object.assign({ credentials: 'omit', cache: 'no-store' }, init)); } catch (e) { throw fail('network'); }
    if ((r.status === 401 || r.status === 403) && !retried) { token = null; return call(step, true); }   // 令牌过期：重新取一次
    if (!r.ok) throw fail('http:' + r.status);
    let data;
    try { data = await r.json(); } catch (e) { throw fail('format'); }
    if (step.kind === 'rest' && data && typeof data.uuid === 'string') entity = data.uuid;
    return data;
  }
  addEventListener('message', async e => {
    if (e.origin !== HL_ORIGIN || !e.data || e.data.hlPge !== 1) return;
    if (!peer || peer.closed) peer = e.source;
    if (e.source !== peer) return;
    if (e.data.type === 'ack') { acked = true; return; }
    if (e.data.type !== 'step') return;
    try { post({ type: 'result', id: e.data.id, ok: true, data: await call(e.data.step) }); }
    catch (err) { post({ type: 'result', id: e.data.id, ok: false, code: err.code || 'unknown' }); }
  });
  // 告诉 House Ledger 这边准备好了：一分钟内每半秒说一次，直到对方回应（House Ledger 那一页可能刚开始加载）
  function hello() {
    acked = false;
    let n = 0;
    const timer = setInterval(() => { if (acked || ++n > 120) clearInterval(timer); else post({ type: 'ready', v: 1 }); }, 500);
  }
  window.__hlPge = { hello };
  if (!peer) peer = window.open(HL_URL, 'house-ledger');     // 不是从 House Ledger 打开的 PG&E 页面：打开 House Ledger，由它接上
  hello();
}

/** 书签网址：javascript: + 上面的程序，指向这个 House Ledger（origin 用来限定只把数据发给它） */
export function bookmarkletHref(hlOrigin, hlUrl) {
  return 'javascript:' + encodeURIComponent(`(${connector.toString()})(${JSON.stringify(hlOrigin)},${JSON.stringify(hlUrl)});void 0`);
}
