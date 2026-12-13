// 用电明细参与现有的 GitHub 同步：多年数据量下的上传大小、耗时，以及两台设备各自获取后的合并。全是合成读数
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSync, fromB64 } from '../src/core/sync.js';
import { blankState, stamp } from '../src/core/store.js';
import { ingest, dayStart, chunkIndex, hourly } from '../src/core/usage.js';

function mockGitHub() {
  const gh = { file: null, sha: null, n: 0, puts: 0, bytes: 0 };
  gh.fetch = async (url, opt) => {
    const m = opt.method || 'GET';
    const json = (status, obj, headers = {}) => ({ status, ok: status >= 200 && status < 300, headers: { get: k => headers[k] || null }, json: async () => obj, text: async () => JSON.stringify(obj) });
    if (url.endsWith('/repos/me/data')) return json(200, { full_name: 'me/data', private: true });
    if (m === 'GET') {
      if (!gh.file) return json(404, {});
      if (opt.headers['If-None-Match'] === `"${gh.sha}"`) return json(304, null);
      // 超过 1 MB 的文件：contents API 不带 content，要用 raw 再取一次（和 GitHub 一样）
      if (opt.headers.Accept === 'application/vnd.github.raw+json') return { status: 200, ok: true, headers: { get: () => null }, text: async () => fromB64(gh.file) };
      return json(200, { sha: gh.sha, encoding: 'base64', content: gh.file.length > 1.4e6 ? '' : gh.file }, { ETag: `"${gh.sha}"` });
    }
    const body = JSON.parse(opt.body);
    if (gh.file && body.sha !== gh.sha) return json(409, {});
    gh.file = body.content; gh.sha = 's' + (++gh.n); gh.puts++; gh.bytes = opt.body.length;
    return json(200, { content: { sha: gh.sha } });
  };
  return gh;
}
function device(gh, name) {
  const d = { state: blankState(), version: 0, cfg: { repo: 'me/data', token: 't' } };
  d.sync = createSync({ getState: () => d.state, applyRemote: m => { d.state = m; }, getConfig: () => d.cfg, saveConfig: () => {}, editVersion: () => d.version, device: name, fetch: (...a) => gh.fetch(...a) });
  d.fetchUsage = (from, to, value, at) => {
    const readings = [];
    for (let s = dayStart(from); s < dayStart(to); s += 900) readings.push({ start: s, end: s + 900, value: typeof value === 'function' ? value(s) : value });
    const { puts } = ingest(d.state, { providerId: 'p_pge', at, source: { name: 'PG&E' }, series: [{ kind: 'kwh', ranges: [[dayStart(from), dayStart(to)]], through: dayStart(to), readings }] });
    for (const [c, rec] of puts) d.state.data[c][rec.id] = stamp(rec, d.state.data[c][rec.id], at);
    d.version++; d.cfg.dirty = true;
  };
  return d;
}

test('三年 15 分钟明细随现有同步上传；另一台设备只获取最近几天，同步后两边的读数都保留', async () => {
  const gh = mockGitHub(), mac = device(gh, 'Mac'), iphone = device(gh, 'iPhone');
  // 真实读数各不相同（JSON 更长）：11 月以前用不规则的数，11 月统一 0.1，方便核对合并结果
  mac.fetchUsage('2023-12-01', '2026-12-01', s => (s >= dayStart('2026-11-01') ? 0.1 : ((s * 7919) % 997) / 1000), 1000);
  let t = performance.now();
  assert.equal((await mac.sync.syncNow()).ok, true);
  const push = performance.now() - t;
  t = performance.now();
  assert.equal((await iphone.sync.syncNow()).ok, true);
  const pull = performance.now() - t;
  console.log(`  同步文件 ${(gh.bytes / 1e6).toFixed(2)} MB（base64 后的上传请求）；首次上传 ${push.toFixed(0)} ms，另一台首次拉取合并 ${pull.toFixed(0)} ms（不含网络）`);
  assert.ok(gh.bytes < 2.5e6);
  // iPhone 离线时只取到最近 3 天（数值不同 = 来源修订），Mac 同时又补了一次 11 月
  iphone.fetchUsage('2026-11-28', '2026-12-01', 0.2, 3000);
  mac.fetchUsage('2026-11-01', '2026-11-05', 0.3, 2000);
  await iphone.sync.syncNow(); await mac.sync.syncNow(); await iphone.sync.syncNow();
  for (const d of [mac, iphone]) {
    const hours = hourly(chunkIndex(d.state, 'p_pge', 'kwh'), 'kwh', dayStart('2026-11-01'), dayStart('2026-12-01'));
    assert.equal(hours.filter(x => x.value == null).length, 0);
    assert.equal(hours.find(x => x.start === dayStart('2026-11-02')).value, 1.2);    // Mac 的修订
    assert.equal(hours.find(x => x.start === dayStart('2026-11-29')).value, 0.8);    // iPhone 的修订
    assert.equal(hours.find(x => x.start === dayStart('2026-11-10')).value, 0.4);    // 都没改的保留原值
  }
  const puts = gh.puts;
  await mac.sync.syncNow(); await iphone.sync.syncNow();
  assert.equal(gh.puts, puts, '两边一致后不再上传');
});
