// PG&E 书签小程序：把生成的 javascript: 网址原样放进隔离的环境里跑（假的 PG&E 页面、假的 fetch、假的 House Ledger 窗口）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { bookmarkletHref } from '../src/core/pgeBookmarklet.js';
import { createPgeLink } from '../src/core/pgeLink.js';
import { pgeSettings } from '../src/views/pge.js';
import { setLang } from '../src/i18n.js';
import { installDom, find } from './helpers/dom.mjs';

const HL = 'https://example.github.io', HL_URL = HL + '/house-ledger/';
const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjB9.FAKE_SIGNATURE';

/** 在假的 PG&E 页面里运行书签 */
function runBookmarklet({ origin = 'https://myaccount.pge.com', pathname = '/myaccount/apex/MyAcct_VF_BillInsights_OpowerDataBrowser', existing = false, opener = true, tokenPage = `<script>let tokenFromApex = '${TOKEN}';</script>`, api = () => ({ status: 200, body: { ok: 1 } }) } = {}) {
  const sent = [], fetches = [], alerts = [], opened = [], navigated = [], hellos = [];
  let onMessage = null, tokenFetches = 0;
  const hl = { closed: false, postMessage: (m, target) => sent.push({ m, target }) };
  const sandbox = {
    location: { origin, pathname, assign: url => navigated.push(url) }, alert: m => alerts.push(m), JSON, Object, Error, Promise, encodeURIComponent,
    setInterval: fn => { fn(); return 1; }, clearInterval: () => {},
    addEventListener: (type, fn) => { if (type === 'message') onMessage = fn; },
    fetch: async (url, init = {}) => {
      fetches.push({ url, init });
      if (url === '/myaccount/apex/MyAcct_VF_BillInsights_OpowerDataBrowser') { tokenFetches++; return { ok: true, status: 200, text: async () => (typeof tokenPage === 'function' ? tokenPage(tokenFetches) : tokenPage) }; }
      const r = api(url, init, fetches.length);
      return { ok: r.status < 300, status: r.status, json: async () => r.body };
    },
  };
  sandbox.window = sandbox;
  if (existing) sandbox.__hlPge = { hello: () => hellos.push(true) };
  sandbox.window.opener = opener ? hl : null;
  sandbox.window.open = (url, name) => { opened.push({ url, name }); return hl; };
  vm.runInNewContext(decodeURIComponent(bookmarkletHref(HL, HL_URL).slice('javascript:'.length)), sandbox);
  const deliver = async (data, from = { origin: HL, source: hl }) => { await onMessage({ origin: from.origin, source: from.source, data }); await new Promise(r => setTimeout(r, 0)); };
  return { sent, fetches, alerts, opened, navigated, hellos, hl, deliver, get tokenFetches() { return tokenFetches; } };
}

test('书签只在 myaccount.pge.com 上运行；在别的网站上点只提示，不发任何请求', () => {
  const b = runBookmarklet({ origin: 'https://example.com' });
  assert.equal(b.alerts.length, 1); assert.equal(b.fetches.length, 0); assert.equal(b.sent.length, 0);
});

test('账户主页面不能直接连接 Opower：先引导到官方明细页，不复用错误页面的旧连接', () => {
  for (const existing of [false, true]) {
    const b = runBookmarklet({ pathname: '/myaccount/s/usageandconsumption-homepage', existing });
    assert.deepEqual(b.navigated, ['/myaccount/apex/MyAcct_VF_BillInsights_OpowerDataBrowser']);
    assert.equal(b.alerts.length, 1);
    assert.match(b.alerts[0], /加载完成后.*再点一次/);
    assert.equal(b.fetches.length, 0);
    assert.equal(b.sent.length, 0);
    assert.equal(b.hellos.length, 0);
    assert.equal(b.opened.length, 0);
  }
});

test('设置里的连接入口指向官方明细图表，书签绑定当前 House Ledger 来源', () => {
  const env = installDom(), saved = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { origin: 'http://127.0.0.1:8790', pathname: '/' } });
  try {
    setLang('zh-Hans');
    const root = pgeSettings({});
    const link = find(root, el => el.tag === 'a' && el.textContent === '打开 PG&E 明细图表（连接用）');
    assert.equal(link.attrs.href, 'https://myaccount.pge.com/myaccount/apex/MyAcct_VF_BillInsights_OpowerDataBrowser');
    const bookmark = find(root, el => el.tag === 'a' && el.textContent === 'House Ledger ⇄ PG&E');
    const code = decodeURIComponent(bookmark.attrs.href.slice('javascript:'.length));
    assert.ok(code.includes('http://127.0.0.1:8790'));
    assert.ok(code.includes('location.assign(dataPage)'));
  } finally {
    if (saved) Object.defineProperty(globalThis, 'location', saved); else delete globalThis.location;
    env.restore();
  }
});

test('接上 House Ledger：从 House Ledger 打开时告诉打开它的那一页；不是的话打开 House Ledger', () => {
  const a = runBookmarklet();
  assert.deepEqual(JSON.parse(JSON.stringify(a.sent[0])), { m: { hlPge: 1, type: 'ready', v: 1 }, target: HL });   // 隔离环境里的对象：比较内容
  assert.equal(a.opened.length, 0);
  const b = runBookmarklet({ opener: false });
  assert.deepEqual(b.opened, [{ url: HL_URL, name: 'house-ledger' }]);
  assert.equal(b.sent[0].m.type, 'ready');
});

test('按 House Ledger 的要求取令牌、调用 Opower；令牌只放在请求头里，不传回 House Ledger', async () => {
  const b = runBookmarklet({ api: url => ({ status: 200, body: /customers\/current/.test(url) ? { uuid: 'customer-1', accountNumber: 'X' } : { data: { ok: true } } }) });
  await b.deliver({ hlPge: 1, type: 'step', id: 1, step: { kind: 'rest', path: '/multi-account-v1/cws/pge/customers/current' } });
  await b.deliver({ hlPge: 1, type: 'step', id: 2, step: { kind: 'graphql', body: { operationName: 'WDB_GetWeather', query: 'query WDB_GetWeather { x }', variables: {} } } });
  const api = b.fetches.filter(f => f.url.startsWith('https://pge.opower.com/'));
  assert.equal(api[0].url, 'https://pge.opower.com/ei/edge/apis/multi-account-v1/cws/pge/customers/current');
  assert.equal(api[0].init.headers.Authorization, 'Bearer ' + TOKEN);
  assert.equal(api[0].init.credentials, 'omit');
  assert.equal(api[1].url, 'https://pge.opower.com/ei/edge/apis/dsm-graphql-v1/cws/graphql');
  assert.equal(api[1].init.method, 'POST');
  assert.equal(api[1].init.headers['Opower-Selected-Entities'], '["urn:opower:customer:uuid:customer-1"]');
  const results = b.sent.filter(x => x.m.type === 'result');
  assert.deepEqual(results.map(r => [r.m.id, r.m.ok]), [[1, true], [2, true]]);
  assert.ok(results.every(r => r.target === HL));
  assert.ok(!JSON.stringify(b.sent).includes(TOKEN), '令牌不能出现在发给 House Ledger 的消息里');
  assert.equal(b.tokenFetches, 1);
});

test('不认的来源、写操作或别的接口一律拒绝；令牌过期重取一次；没登录报 login', async () => {
  const b = runBookmarklet();
  await b.deliver({ hlPge: 1, type: 'step', id: 1, step: { kind: 'rest', path: '/multi-account-v1/cws/pge/customers/current' } }, { origin: 'https://evil.example', source: b.hl });
  assert.equal(b.fetches.length, 0);
  for (const [id, step] of [[2, { kind: 'graphql', body: { operationName: 'WDB_Change', query: 'mutation WDB_Change { x }' } }], [3, { kind: 'rest', path: '/billing-v1/pay' }], [4, { kind: 'graphql', body: { operationName: 'Other', query: 'query Other { x }' } }]])
    await b.deliver({ hlPge: 1, type: 'step', id, step });
  assert.deepEqual(b.sent.filter(x => x.m.type === 'result').map(r => [r.m.id, r.m.ok, r.m.code]), [[2, false, 'refused'], [3, false, 'refused'], [4, false, 'refused']]);
  assert.equal(b.fetches.filter(f => f.url.startsWith('https://pge.opower.com/')).length, 0);
  // 第一次 401：重新取令牌再试一次
  const c = runBookmarklet({ api: (url, init, n) => ({ status: n <= 2 ? 401 : 200, body: { uuid: 'c' } }) });
  await c.deliver({ hlPge: 1, type: 'step', id: 1, step: { kind: 'rest', path: '/multi-account-v1/cws/pge/customers/current' } });
  assert.equal(c.tokenFetches, 2);
  assert.equal(c.sent.find(x => x.m.type === 'result').m.ok, true);
  const d = runBookmarklet({ tokenPage: '<html>Sign in</html>' });
  await d.deliver({ hlPge: 1, type: 'step', id: 1, step: { kind: 'rest', path: '/multi-account-v1/cws/pge/customers/current' } });
  assert.deepEqual([d.sent.find(x => x.m.type === 'result').m.ok, d.sent.find(x => x.m.type === 'result').m.code], [false, 'login']);
});

test('只接受已知的读取操作，拒绝在 query 后夹带 mutation 的文档', async () => {
  const b = runBookmarklet();
  for (const [id, body] of [
    [1, { operationName: 'WDB_GetWeather', query: 'query Safe { x } mutation WDB_GetWeather { changeAccount }' }],
    [2, { operationName: 'WDB_ChangeAccount', query: 'query WDB_ChangeAccount { x }' }],
    [3, { operationName: 'WDB_GetWeather', query: 'query WDB_GetWeather { x } subscription More { x }' }],
  ]) await b.deliver({ hlPge: 1, type: 'step', id, step: { kind: 'graphql', body } });
  assert.deepEqual(b.sent.filter(x => x.m.type === 'result').map(r => [r.m.id, r.m.ok, r.m.code]), [[1, false, 'refused'], [2, false, 'refused'], [3, false, 'refused']]);
  assert.equal(b.fetches.filter(f => f.url.startsWith('https://pge.opower.com/')).length, 0);
});

test('House Ledger 这边只认 PG&E 来源、而且是自己打开或打开自己的那个窗口', async () => {
  const listeners = [], opened = { closed: false, posted: [], postMessage(m, o) { this.posted.push([m, o]); } };
  const urls = [];
  const win = { opener: null, addEventListener: (t, fn) => listeners.push(fn), open: url => { urls.push(url); return opened; } };
  const link = createPgeLink({ win });
  const fire = (origin, source, data) => listeners.forEach(fn => fn({ origin, source, data }));
  fire('https://myaccount.pge.com', { closed: false, postMessage() {} }, { hlPge: 1, type: 'ready' });
  assert.equal(link.connected, false, '不是自己打开的窗口');
  link.open();
  assert.deepEqual(urls, ['https://myaccount.pge.com/myaccount/apex/MyAcct_VF_BillInsights_OpowerDataBrowser'], '在官方明细页面运行，避免主页面的 connect-src 限制');
  fire('https://evil.example', opened, { hlPge: 1, type: 'ready' });
  assert.equal(link.connected, false, '来源不对');
  fire('https://myaccount.pge.com', opened, { hlPge: 1, type: 'ready' });
  assert.equal(link.connected, true);
  assert.deepEqual(opened.posted[0], [{ hlPge: 1, type: 'ack' }, 'https://myaccount.pge.com']);
  const p = link.request({ kind: 'rest', path: '/x' });
  const [msg] = opened.posted.at(-1);
  fire('https://myaccount.pge.com', opened, { hlPge: 1, type: 'result', id: msg.id, ok: true, data: { uuid: 'c' } });
  assert.deepEqual(await p, { uuid: 'c' });
  opened.closed = true;
  assert.equal(link.connected, false);
  await assert.rejects(link.request({ kind: 'rest', path: '/x' }), e => e.code === 'closed');
});
