// tools/inspect-har.mjs 的脱敏回归检查：合成的 HAR 里塞满假的凭据和个人信息，输出里一个都不许出现，接口结构仍然看得出来
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TOOL = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'inspect-har.mjs');
const b64url = o => Buffer.from(JSON.stringify(o)).toString('base64url');
const JWT = `eyJhbGciOiJIUzI1NiJ9.${b64url({ sub: 'SUBJECT_SECRET_77', iat: 1765500000, exp: 1765501200 })}.SIGNATURE_SECRET_88`;
const SECRETS = ['FAKETOKEN', 'FAKE_SECRET_123', 'FRAG_SECRET', 'CODE_SECRET', 'COOKIE_SECRET', 'SETCOOKIE_SECRET', 'SUBJECT_SECRET_77', 'SIGNATURE_SECRET_88', JWT,
  '1234567890', '9876543210', 'jane.doe@example.com', 'owner%40example.com', '123 Main St', '(408) 555-0199', 'NONCE_SECRET', 'PASSWORD_SECRET', 'a1b2c3d4e5f6', 'STATE_SECRET', 'REFRESH_SECRET'];

function har() {
  const json = (status, obj, headers = []) => ({ status, headers, content: { mimeType: 'application/json', size: 1, text: JSON.stringify(obj) } });
  return { log: { entries: [
    { startedDateTime: '2026-12-12T10:00:00Z',
      request: { method: 'GET', url: 'https://pge.opower.com/ei/edge/apis/DataBrowser-v1/cws/utilities/pge/utilityAccounts/8f2a1c3e-1111-2222-3333-444455556666/reads?aggregateType=hour&startDate=2026-11-01&endDate=2026-11-02&token=FAKETOKEN&accountNumber=1234567890&mode=FAKETOKEN',
        headers: [{ name: 'Authorization', value: 'Bearer ' + JWT }, { name: 'Cookie', value: 'sid=COOKIE_SECRET' }, { name: 'Origin', value: 'https://myaccount.pge.com' }, { name: 'Referer', value: 'https://myaccount.pge.com/myaccount/s/usage?code=CODE_SECRET#access_token=FRAG_SECRET' }] },
      response: json(200, { reads: [{ startTime: '2026-11-01T00:00:00.000-07:00', endTime: '2026-11-01T01:00:00.000-07:00', value: 0.42, readType: 'ACTUAL', meterNumber: 9876543210, address: '123 Main St', note: 'call (408) 555-0199' }],
        accountNumber: '1234567890', 'jane.doe@example.com': true, contact: 'jane.doe@example.com', refresh_token: 'REFRESH_SECRET' },
      [{ name: 'Access-Control-Allow-Origin', value: 'https://myaccount.pge.com' }, { name: 'Set-Cookie', value: 'sid=SETCOOKIE_SECRET; Path=/; Secure; HttpOnly' },
        { name: 'Content-Security-Policy', value: "script-src 'self' 'nonce-NONCE_SECRET' https://pge.opower.com" }]) },
    { request: { method: 'GET', url: 'https://myaccount.pge.com/myaccount/s/login/?startURL=%2Fmyaccount%2Fs%2Fusage%3Faccess_token%3DFAKE_SECRET_123', headers: [] },
      response: { status: 302, headers: [{ name: 'Location', value: 'https://myaccount.pge.com/callback?access_token=FAKE_SECRET_123&state=STATE_SECRET#id_token=FRAG_SECRET' },
        { name: 'Refresh', value: '0;url=/myaccount/s/?code=CODE_SECRET' }, { name: 'Link', value: '<https://myaccount.pge.com/u/owner%40example.com/a1b2c3d4e5f6>; rel=preload' }], content: {} } },
    { request: { method: 'GET', url: 'https://myaccount.pge.com/myaccount/s/user/jane.doe@example.com/a1b2c3d4e5f6/' + JWT, headers: [] }, response: { status: 301, headers: [{ name: 'location', value: '/myaccount/s/next?token=FAKETOKEN' }], content: {} } },
    { request: { method: 'POST', url: 'https://myaccount.pge.com/myaccount/s/sfsites/aura?aura.ApexAction.execute=1', headers: [],
      postData: { text: 'message=%7B%22actions%22%3A%5B%7B%22descriptor%22%3A%22aura%3A%2F%2FApexActionController%2FACTION%24execute%22%2C%22params%22%3A%7B%22classname%22%3A%22MyAcct_customLoginLWCController%22%2C%22method%22%3A%22login%22%2C%22params%22%3A%7B%22username%22%3A%22jane.doe%40example.com%22%2C%22password%22%3A%22PASSWORD_SECRET%22%7D%7D%7D%5D%7D&aura.token=' + JWT } },
      response: { status: 200, headers: [], content: { mimeType: 'text/html', text: `<script>let tokenFromApex = '${JWT}';</script><iframe src="https://pge.opower.com/x?token=FAKETOKEN">` } } },
  ] } };
}

test('HAR 脱敏：查询参数、重定向 Location / Refresh / Link、Referer、路径、JSON、请求体里的凭据和个人信息都不输出', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inspect-har-'));
  try {
    const file = path.join(dir, 'sample.har');
    fs.writeFileSync(file, JSON.stringify(har()));
    const outText = execFileSync(process.execPath, [TOOL, file, '--reads', '/reads'], { encoding: 'utf8' });
    for (const s of SECRETS) assert.ok(!outText.includes(s), `泄露：${s}\n${outText}`);
    // 接口结构仍然看得出来
    for (const s of ['pge.opower.com/ei/edge/apis/DataBrowser-v1/cws/utilities/pge/utilityAccounts/{uuid}/reads', 'aggregateType=hour', 'startDate=2026-11-01', 'token=<9>', 'mode=<9>', 'accountNumber=<10>',
      'access-control-allow-origin: https://myaccount.pge.com', 'location: https://myaccount.pge.com/callback?access_token=<15>&state=<12>#<fragment>',
      'location: https://myaccount.pge.com/myaccount/s/next?token=<9>', 'refresh: 0;url=https://myaccount.pge.com/myaccount/s/?code=<11>', 'jwt in body:', '"refresh_token":"str(14)"', 'origin: https://myaccount.pge.com', 'set-cookie: sid (Path, Secure, HttpOnly)',
      '"lifetimeMin":20', 'MyAcct_customLoginLWCController', 'methods: login', 'mentions: tokenFromApex', '"value":0.42', '"readType":"ACTUAL"', '{email}', '{id}'])
      assert.ok(outText.includes(s), `缺少：${s}\n${outText}`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

const run = (har, args = ['--reads', '/reads'], { raw = false } = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inspect-har-'));
  try {
    const file = path.join(dir, 'sample.har');
    fs.writeFileSync(file, raw ? har : JSON.stringify(har));
    try {
      const stdout = execFileSync(process.execPath, [TOOL, ...args.map(a => (a === '<file>' ? file : a)), ...(args.includes('<file>') ? [] : [file])], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return { code: 0, text: stdout };
    } catch (e) { return { code: e.status, text: String(e.stdout || '') + String(e.stderr || '') }; }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
};
const noLeak = (text, secrets) => { for (const s of secrets) assert.ok(!text.toLowerCase().includes(s.toLowerCase()), `泄露：${s}\n${text}`); };
const entry = (url, response = {}, request = {}) => ({ request: { method: 'GET', url, headers: [], ...request }, response: { status: 200, headers: [], content: {}, ...response } });

test('HAR 文件损坏或带 BOM：只报错误类型，不带出文件里的 Cookie', () => {
  const line = JSON.stringify({ log: { entries: [entry('https://myaccount.pge.com/x', {}, { headers: [{ name: 'Cookie', value: 'sid=BOMLEAK_SECRET' }] })] } });
  const bom = run('\uFEFF' + line, [], { raw: true });
  assert.equal(bom.code, 0); noLeak(bom.text, ['BOMLEAK_SECRET']);
  const cut = run(line.replace('BOMLEAK_SECRET', 'COOKIESECRET').slice(0, -20), [], { raw: true });
  assert.equal(cut.code, 1); noLeak(cut.text, ['COOKIESECRET', 'sid=']);
  assert.match(cut.text, /inspect-har: cannot read HAR \(SyntaxError\)/);
});

test('相对的 Location、Link、Refresh、带 ;jsessionid 的 Content-Location 也按网址脱敏', () => {
  const { text } = run({ log: { entries: [entry('https://myaccount.pge.com/myaccount/s/login', { status: 302, headers: [
    { name: 'Location', value: 'callback?username=janedoe&acct=JD1234' },
    { name: 'Link', value: '<page2?user=jane>; rel=next, <https://myaccount.pge.com/u/Jane%20Doe>; rel="prev"' },
    { name: 'Refresh', value: '0;url=next?user=jane' },
    { name: 'Content-Location', value: 'https://myaccount.pge.com/app;jsessionid=ABC123,x?acctId=JANEDOE1&user=jane' },
  ] })] } });
  noLeak(text, ['janedoe', 'JD1234', 'jane', 'ABC123', 'JANEDOE1']);
  for (const s of ['location: https://myaccount.pge.com/myaccount/s/callback?username=<7>&acct=<6>', 'link: <https://myaccount.pge.com/myaccount/s/{id}?user=<4>>; rel=next, <https://myaccount.pge.com/u/{seg}>; rel=prev',
    'refresh: 0;url=https://myaccount.pge.com/myaccount/s/next?user=<4>', 'content-location: https://myaccount.pge.com/app;<params>?acctId=<8>&user=<4>'])
    assert.ok(text.includes(s), `缺少：${s}\n${text}`);
});

test('路径解码后带 ?、=、空格的段，纯字母的长随机串和短的字母数字 id 都换成占位符', () => {
  const { text } = run({ log: { entries: [
    entry('https://myaccount.pge.com/login/%2Fmyaccount%2Fs%2Fusage%3Fusername%3Djanedoe'),
    entry('https://myaccount.pge.com/s/profile/Jane%20Doe/reset/kZqPwXyRtLmNbVcDfGhJaBcDeFgH'),
    entry('https://myaccount.pge.com/a/AB1234/MyAcct_VF_BillInsights_OpowerDataBrowser'),
  ] } });
  noLeak(text, ['janedoe', 'Jane', 'kZqPwXyRtLmNbVcDfGhJaBcDeFgH', 'AB1234']);
  for (const s of ['myaccount.pge.com/login/{seg}', 'myaccount.pge.com/s/profile/{seg}/reset/{id}', 'myaccount.pge.com/a/{id}/MyAcct_VF_BillInsights_OpowerDataBrowser']) assert.ok(text.includes(s), `缺少：${s}\n${text}`);
});

test('JSON：敏感键下面整棵子树只给类型；大写的人名、生日、像地址或 id 的键、经纬度都不输出', () => {
  const json = { serviceAddress: { city: 'SUNNYVALE' }, customerName: { first: 'JANE', last: 'DOE' }, owner: 'DOE', dateOfBirth: '1980-05-05', '123 Main St': 1, 'Jane Doe': true, a1b2c3d4e5f6: 2,
    reads: [{ startTime: '2026-11-01T00:00:00.000-07:00', endTime: '2026-11-01T01:00:00.000-07:00', value: 0.42, readType: 'ACTUAL', lat: 37.36883, lon: -122.03635, city: 'SUNNYVALE', note: 'DOE' }] };
  const { text } = run({ log: { entries: [entry('https://pge.opower.com/ei/edge/apis/reads?startDate=2026-11-01', { content: { mimeType: 'application/json', text: JSON.stringify(json) } })] } });
  noLeak(text, ['SUNNYVALE', 'JANE', 'DOE', '1980-05-05', '123 Main St', 'Jane Doe', 'a1b2c3d4e5f6', '37.36883', '-122.03635']);
  for (const s of ['"readType":"str \\"ACTUAL\\""', '"value":0.42', '"readType":"ACTUAL"', '"startTime":"2026-11-01T00:00:00.000-07:00"', '"<key>":"number"']) assert.ok(text.includes(s), `缺少：${s}\n${text}`);
});

test('很长的 CSP 里 nonce 和 report-uri 都不输出；没有名字的 Set-Cookie 不输出值；查询参数里的生日、人名和像邮箱的键也换掉', () => {
  const csp = "default-src 'self' " + Array.from({ length: 80 }, (_, i) => `https://host${i}.example.com`).join(' ') + " 'nonce-NONCE_LATE_SECRET'; report-uri https://myaccount.pge.com/csp?user=reportuser";
  const { text } = run({ log: { entries: [entry('https://myaccount.pge.com/x?dob=1980-05-05&type=JANEDOE&jane.doe%40example.com=1&aggregateType=hour', { headers: [
    { name: 'Content-Security-Policy', value: csp }, { name: 'Set-Cookie', value: 'abc123XYZsecret; Path=/' }] })] } });
  noLeak(text, ['NONCE_LATE', 'reportuser', 'abc123XYZsecret', '1980-05-05', 'JANEDOE', 'jane.doe']);
  for (const s of ["'nonce-<redacted>'", 'report-uri <report>', 'set-cookie: <nameless> (Path)', 'dob=<10>', 'type=<7>', 'aggregateType=hour', '<key>=<1>', 'https://host79.example.com']) assert.ok(text.includes(s), `缺少：${s}\n${text}`);
});

test('格式不全的条目（缺 request、头没有名字或值）不让工具崩溃；--reads 可以写在文件名前面', () => {
  const har = { log: { entries: [{}, { request: { url: 'https://x.example.com/reads', headers: [{ value: 'v' }, { name: 'Accept' }] }, response: { headers: [{ name: 'Location' }, { value: 'x' }], content: {} } },
    entry('https://pge.opower.com/reads', { content: { mimeType: 'application/json', text: JSON.stringify({ reads: [{ startTime: '2026-11-01T00:00:00Z', value: 1.5 }] }) } })] } };
  const r = run(har, ['--reads', '/reads', '<file>']);
  assert.equal(r.code, 0, r.text);
  assert.ok(r.text.includes('"value":1.5'), r.text);
});
