import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSync, storedSyncConfig, toB64, fromB64, SYNC_FILE, syncCode, parseSyncCode, tokenDaysLeft, tokenWarn, syncPhase, validTokenExp } from '../src/core/sync.js';
import { blankState, stamp } from '../src/core/store.js';

// 一个最小的模拟 GitHub：一个文件、sha、409 冲突、ETag
function mockGitHub() {
  const gh = { file: null, sha: null, n: 0, puts: 0, log: [] };
  gh.fetch = async (url, opt) => {
    const m = opt.method || 'GET';
    gh.log.push(m);
    const json = (status, obj, headers = {}) => ({ status, ok: status >= 200 && status < 300, headers: { get: k => headers[k] || null }, json: async () => obj, text: async () => JSON.stringify(obj) });
    if (url.endsWith('/repos/me/data')) return json(200, { full_name: 'me/data', private: true });
    if (m === 'GET') {
      if (!gh.file) return json(404, {});
      if (opt.headers['If-None-Match'] === `"${gh.sha}"`) return json(304, null);
      return json(200, { sha: gh.sha, encoding: 'base64', content: gh.file }, { ETag: `"${gh.sha}"` });
    }
    const body = JSON.parse(opt.body);
    if (gh.file && body.sha !== gh.sha) return json(409, {});
    gh.file = body.content; gh.sha = 's' + (++gh.n); gh.puts++;
    return json(200, { content: { sha: gh.sha } });
  };
  gh.remote = () => JSON.parse(fromB64(gh.file));
  return gh;
}
function device(gh, name) {
  const d = { name, state: blankState(), version: 0, cfg: { repo: 'me/data', token: 't' }, applied: [] };
  d.sync = createSync({
    getState: () => d.state, applyRemote: (m, info) => { d.state = m; d.applied.push(info.device); },
    getConfig: () => d.cfg, saveConfig: () => {}, editVersion: () => d.version, device: name, fetch: (...a) => gh.fetch(...a),
  });
  const BILL = { providerId: 'p', statementDate: '2025-01-05', periodStart: '2025-01-01', periodEnd: '2025-02-01', total: 0 };   // 合法的最小账单
  d.edit = (id, fields) => { d.state.data.bills[id] = stamp({ ...BILL, id, ...fields }, d.state.data.bills[id]); d.version++; d.cfg.dirty = true; };
  return d;
}

test('另一窗口停止同步：即使 storage 事件还没到，也不上传，不把旧配置写回去', async () => {
  const gh = mockGitHub(), cfg = { repo: 'me/data', token: 'synthetic', dirty: true };
  let disk = JSON.stringify({ sync: cfg }), current = { ...cfg };
  const storage = { getItem: () => disk, setItem: (_, value) => { disk = value; } };
  const refresh = () => (current = storedSyncConfig(storage, 'local', current));
  const sync = createSync({ getState: blankState, applyRemote() {}, getConfig: refresh, saveConfig() {}, editVersion: () => 0, device: 'test', fetch: gh.fetch });
  storage.setItem('local', JSON.stringify({ sync: null }));
  assert.equal((await sync.syncNow()).skipped, true);
  assert.equal(gh.puts, 0);
  current = { ...cfg }; // 旧窗口的迟到保存也必须先重新读连接设置。
  storage.setItem('local', JSON.stringify({ sync: refresh(), theme: 'dark' }));
  assert.equal(JSON.parse(disk).sync, null);
});

test('跨窗口停止或换令牌时丢弃旧请求结果；同一连接的 sha 变化不打断本窗口同步', async () => {
  const gh = mockGitHub();
  let current = { repo: 'me/data', token: 'old', dirty: true }, disk = JSON.stringify({ sync: current });
  const storage = { getItem: () => disk };
  assert.equal(storedSyncConfig(storage, 'local', current), current);
  let started, release;
  const ready = new Promise(resolve => { started = resolve; });
  const waiting = new Promise(resolve => { release = resolve; });
  const realFetch = gh.fetch;
  gh.fetch = async (url, opt) => {
    if (url.includes('/contents/')) { started(); return waiting; }
    return realFetch(url, opt);
  };
  const sync = createSync({ getState: blankState, applyRemote() { assert.fail('旧结果不能写回'); },
    getConfig: () => (current = storedSyncConfig(storage, 'local', current)), saveConfig() {}, editVersion: () => 0, device: 'test', fetch: gh.fetch });
  const running = sync.syncNow(); await ready;
  disk = JSON.stringify({ sync: { repo: 'me/data', token: 'new' } });
  release({ status: 404, ok: false });
  assert.equal((await running).cancelled, true);
  assert.equal(gh.puts, 0);
  assert.equal(current.token, 'new');
  disk = JSON.stringify({ sync: { ...current, sha: 'from-other-window' } });
  assert.equal(storedSyncConfig(storage, 'local', current), current, '相同令牌与仓库保留当前任务的配置对象');
});

test('base64 round trip keeps Chinese text', () => {
  assert.equal(fromB64(toB64('合租账本 ✓ $41.47')), '合租账本 ✓ $41.47');
});

test('two devices converge, each edit is uploaded once, and a stale copy is merged instead of overwritten', async () => {
  const gh = mockGitHub(), mac = device(gh, 'Mac'), ipad = device(gh, 'iPad');
  mac.edit('b1', { total: 10 });
  assert.equal((await mac.sync.syncNow()).ok, true);
  assert.equal(gh.puts, 1);
  await ipad.sync.syncNow();
  assert.equal(ipad.state.data.bills.b1.total, 10);
  assert.deepEqual(ipad.applied, ['Mac']);
  // 两边同时改不同的账单：后上传的那台会遇到 409，合并后再传
  ipad.edit('b2', { total: 20 });
  mac.edit('b3', { total: 30 });
  await ipad.sync.syncNow();
  await mac.sync.syncNow();
  await ipad.sync.syncNow();
  for (const d of [mac, ipad]) assert.deepEqual(Object.keys(d.state.data.bills).sort(), ['b1', 'b2', 'b3']);
  assert.deepEqual(Object.keys(gh.remote().state.data.bills).sort(), ['b1', 'b2', 'b3']);
  const puts = gh.puts;
  await mac.sync.syncNow(); await ipad.sync.syncNow();
  assert.equal(gh.puts, puts, 'nothing changed: no extra commits');
});

test('an edit made while uploading stays dirty for the next sync', async () => {
  const gh = mockGitHub(), mac = device(gh, 'Mac');
  const realFetch = gh.fetch;
  gh.fetch = async (url, opt) => { if (opt.method === 'PUT') mac.version++; return realFetch(url, opt); };
  mac.edit('b1', { total: 1 });
  await mac.sync.syncNow();
  assert.equal(mac.cfg.dirty, true);
});

test('下载期间停止同步：中止请求，晚到的响应不合并、不上传，排队任务不再运行', async () => {
  const gh = mockGitHub(), mac = device(gh, 'Mac');
  mac.edit('local', { total: 1 });
  let release, started, signal;
  const waiting = new Promise(resolve => { started = resolve; });
  const response = new Promise(resolve => { release = resolve; });
  const realFetch = gh.fetch;
  gh.fetch = async (url, opt) => {
    if (opt.method === 'GET' && url.includes('/contents/')) { signal = opt.signal; started(); return response; }
    return realFetch(url, opt);
  };
  const running = mac.sync.syncNow(), queued = mac.sync.syncNow();
  await waiting;
  mac.cfg = null; mac.sync.cancel();
  assert.equal(signal.aborted, true);
  release({ status: 404, ok: false });
  assert.equal((await running).cancelled, true);
  assert.equal((await queued).cancelled, true);
  assert.equal(gh.puts, 0);
  assert.deepEqual(mac.applied, []);
});

test('响应正文还在读取时换连接：旧结果不写回，新连接仍可同步', async () => {
  const gh = mockGitHub(), mac = device(gh, 'Mac');
  let release, started;
  const waiting = new Promise(resolve => { started = resolve; });
  const response = new Promise(resolve => { release = resolve; });
  const realFetch = gh.fetch;
  gh.fetch = async (url, opt) => {
    if (opt.method === 'GET' && url.includes('/contents/')) return { status: 200, ok: true, headers: { get: () => null }, json: () => { started(); return response; } };
    return realFetch(url, opt);
  };
  const running = mac.sync.syncNow();
  await waiting;
  mac.sync.cancel(); mac.cfg = { repo: 'me/data', token: 'new' };
  const remote = blankState();
  remote.data.providers.old = { id: 'old', name: 'Old connection', category: 'internet', updatedAt: 1 };
  release({ sha: 'old', encoding: 'base64', content: toB64(JSON.stringify({ app: 'house-ledger', state: remote })) });
  assert.equal((await running).cancelled, true);
  assert.deepEqual(mac.applied, []);
  assert.equal(mac.state.data.providers.old, undefined);
  assert.equal(mac.cfg.sha, undefined);
  gh.fetch = realFetch;
  assert.equal((await mac.sync.syncNow()).ok, true);
  assert.equal(gh.puts, 1);
});

test('errors are reported as codes; offline is not an error', async () => {
  const gh = mockGitHub(), mac = device(gh, 'Mac');
  gh.fetch = async () => { throw new TypeError('Load failed'); };
  const r = await mac.sync.syncNow();
  assert.equal(r.ok, false); assert.equal(r.offline, true); assert.equal(mac.cfg.err, null);
  gh.fetch = async () => ({ status: 401, ok: false, headers: { get: () => null }, json: async () => ({}) });
  assert.equal((await mac.sync.syncNow()).error.code, 'auth');
});

test('connecting refuses public repositories', async () => {
  const gh = mockGitHub(), mac = device(gh, 'Mac');
  assert.equal(await mac.sync.checkRepo('me/data', 't'), 'me/data');
  const pub = createSync({ getState: () => ({}), applyRemote() {}, getConfig: () => null, saveConfig() {}, editVersion: () => 0, device: 'x',
    fetch: async () => ({ status: 200, ok: true, headers: { get: () => null }, json: async () => ({ full_name: 'me/pub', private: false }) }) });
  await assert.rejects(pub.checkRepo('me/pub', 't'), e => e.code === 'public');
  assert.equal(SYNC_FILE, 'house-ledger.json');
});

test('仓库后来变成公开的：不再上传', async () => {
  const gh = mockGitHub();
  const realFetch = gh.fetch;
  let isPublic = false;
  gh.fetch = async (url, opt) => {
    if (url.endsWith('/repos/me/data')) return { status: 200, ok: true, headers: { get: () => null }, json: async () => ({ full_name: 'me/data', private: !isPublic, visibility: isPublic ? 'public' : 'private' }) };
    return realFetch(url, opt);
  };
  const mac = device(gh, 'Mac');
  mac.edit('b1', { total: 10 });
  assert.equal((await mac.sync.syncNow()).ok, true);
  const puts = gh.puts;
  isPublic = true;
  const mac2 = device(gh, 'Mac2');          // 新打开的 app（会重新检查）
  mac2.edit('b2', { total: 20 });
  const r = await mac2.sync.syncNow();
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'public');
  assert.equal(gh.puts, puts);
});

// ---------- 同步码和令牌到期日（令牌都是编的） ----------
test('同步码：可以带令牌到期日；旧版不带到期日的照样认，别的 App 的同步码不认', () => {
  assert.equal(syncCode('me/data', 'github_pat_example1', '2027-02-28'), 'house-ledger-sync:me/data:github_pat_example1:2027-02-28');
  assert.equal(syncCode('me/data', 'github_pat_example1', null), 'house-ledger-sync:me/data:github_pat_example1');
  assert.equal(syncCode('me/data', 'github_pat_example1', '0002-01-01'), 'house-ledger-sync:me/data:github_pat_example1', '键盘填了一半的年份不带上');
  assert.deepEqual(parseSyncCode(' house-ledger-sync:me/data:github_pat_example1:2027-02-28 '), { repo: 'me/data', token: 'github_pat_example1', exp: '2027-02-28' });
  assert.deepEqual(parseSyncCode('house-ledger-sync:me/data:github_pat_example1'), { repo: 'me/data', token: 'github_pat_example1', exp: null });
  assert.deepEqual(parseSyncCode('house-ledger-sync:me/data:github_pat_example1:2027-02-30'), { repo: 'me/data', token: 'github_pat_example1', exp: null }, '不存在的日期当成没带');
  assert.equal(parseSyncCode('picknest-sync:me/data:github_pat_example1'), null);
  assert.equal(parseSyncCode('house-ledger-sync:me/data:'), null);
  assert.equal(parseSyncCode('github_pat_example1'), null);
  for (const exp of [null, '2027-02-28']) {
    const code = syncCode('me/data', 'github_pat_example1', exp);
    assert.deepEqual(parseSyncCode(code), { repo: 'me/data', token: 'github_pat_example1', exp });
  }
});

test('令牌还有几天到期：按日历日算（跨夏令时也一样），两周内或已经过期才提醒', () => {
  assert.equal(tokenDaysLeft('2026-03-08', '2026-03-07'), 1);         // 美国夏令时开始那天只有 23 小时
  assert.equal(tokenDaysLeft('2026-11-01', '2026-10-31'), 1);
  assert.equal(tokenDaysLeft('2026-12-06', '2026-11-22'), 14);
  assert.equal(tokenDaysLeft('2026-11-22', '2026-11-22'), 0);
  assert.equal(tokenDaysLeft('2026-11-20', '2026-11-22'), -2);
  assert.equal(tokenDaysLeft(undefined, '2026-11-22'), null);
  assert.equal(tokenDaysLeft('2026-02-30', '2026-11-22'), null);
  assert.equal(tokenWarn('2026-12-06', '2026-11-22'), false, '还有 14 天：不提醒');
  assert.equal(tokenWarn('2026-12-05', '2026-11-22'), true, '还有 13 天：提醒');
  assert.equal(tokenWarn('2026-11-22', '2026-11-22'), true);
  assert.equal(tokenWarn('2026-10-01', '2026-11-22'), true, '已经过期：一直提醒');
  assert.equal(tokenWarn(null, '2026-11-22'), false);
  assert.equal(validTokenExp('2027-01-31'), true);
  assert.equal(validTokenExp('0020-01-31'), false);
  assert.equal(validTokenExp(''), false);
});

test('同步状态：出错、离线优先；令牌快到期排在待同步前面，变成黄色', () => {
  const today = '2026-11-22', soon = '2026-11-30';
  assert.equal(syncPhase(null, today), 'off');
  assert.equal(syncPhase({ err: { code: 'auth' }, tokenExp: soon }, today), 'err');
  assert.equal(syncPhase({ offline: true, tokenExp: soon }, today), 'offline');
  assert.equal(syncPhase({ dirty: true, tokenExp: soon }, today), 'token');
  assert.equal(syncPhase({ tokenExp: '2026-11-01' }, today), 'token');
  assert.equal(syncPhase({ dirty: true, tokenExp: '2027-06-01' }, today), 'pending');
  assert.equal(syncPhase({ tokenExp: '2027-06-01' }, today), 'ok');
  assert.equal(syncPhase({}, today), 'ok');
});

test('令牌和到期日只在本机设置里：不写进云端文件', async () => {
  const gh = mockGitHub(), mac = device(gh, 'Mac');
  mac.cfg.token = 'github_pat_example1'; mac.cfg.tokenExp = '2027-02-28';
  mac.edit('b1', { total: 10 });
  assert.equal((await mac.sync.syncNow()).ok, true);
  const text = fromB64(gh.file);
  assert.ok(!text.includes('github_pat_example1'));
  assert.ok(!text.includes('2027-02-28'));
  assert.ok(!('tokenExp' in gh.remote().state));
});
