// 读浏览器导出的 HAR（比如登录 PG&E 后在用量页面录的网络请求），只输出接口的「形状」，用来核对真实的数据接口：
// 请求方法、主机、路径、参数名、状态码、跨域和 CSP 相关的响应头、JSON 的字段结构、令牌的有效期。
// 只输出确认安全的东西（白名单），其余一律换成类型或长度：
// - 网址（请求地址、Location、Content-Location、Refresh、Link、Origin、Referer）：主机；路径只留像单词的段；
//   参数名要像标识符，参数值只有已知的读数参数（粒度、日期范围）才原样输出；# 后面整段去掉。
// - JSON：键要像标识符；字符串只有日期类键下的日期、枚举类键下的大写枚举和单位才原样输出；敏感键下面整棵子树只给类型。
// - 读数（--reads）：只输出时间、用量 / 温度这类数值和质量标记，不输出 id、账号、经纬度。
// - Cookie、Authorization、令牌、账号、地址、姓名都不输出；每一行输出前再统一过一遍（JWT、token=…、Bearer、邮箱、长数字、长随机串、CSP nonce）。
// - 文件读不了或格式不对时只报错误类型，不带文件内容。
// 用法：node tools/inspect-har.mjs <文件.har> [--reads <路径片段>]
// HAR 原文件里有登录凭据（Cookie、令牌）：只在本机处理，放在仓库外，不提交、不上传，用完删掉。
// 退出登录不一定能让 HAR 里的会话或令牌失效，不能当作销毁原文件的替代。
import fs from 'node:fs';

// 出错时 Node 默认会把出错的那一行原文打出来（可能就是带 Cookie 的那一行）：只报错误类型
process.on('uncaughtException', e => { console.error('inspect-har: ' + ((e && e.name) || 'Error')); process.exit(1); });

const args = process.argv.slice(2);
const at = args.indexOf('--reads');
const readsAt = at >= 0 ? args[at + 1] : null;
const file = args.find((a, i) => !a.startsWith('--') && !(at >= 0 && i === at + 1));
if (!file) { console.error('usage: node tools/inspect-har.mjs <file.har> [--reads <path-fragment>]'); process.exit(1); }
let har;
try { har = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
catch (e) { console.error('inspect-har: cannot read HAR (' + e.name + ')'); process.exit(1); }
const entries = Array.isArray(har?.log?.entries) ? har.log.entries : [];

// ---------- 判断什么能原样输出 ----------
const SENSITIVE = /token|secret|passw|session|sid|auth|code|key|signature|sig$|nonce|ticket|saml|assertion|credential|cookie|state|jwt|otp|pin|ssn|email|phone|account|acct|user|name|address|addr|street|city|zip|postal|premise|meter|customer|owner|contact|birth|dob|lat|lon|lng|geo|coord|location/i;
// 日期、时间，以及 ISO 时间段「开始/结束」（Opower 的 timeInterval）
const DATE1 = '\\d{4}-\\d{2}-\\d{2}([T ][\\d:.]+)?(Z|[+-]\\d{2}:?\\d{2})?';
const DATE = new RegExp(`^${DATE1}(/${DATE1})?$`);
const DATE_KEY = k => /date|time|start|end|from|to$|since|until|period|day|month|year|asof|updated|created/i.test(k) && !/birth|dob/i.test(k);
const ENUM_KEY = k => /^(type|status|unit|units|uom|resolution|kind|quality|flag|direction|currency|interval|granularity|measure|commodity)$/i.test(k) || /(Type|Status|Unit|Units|Quality|Resolution|Kind|Flag|Measure)$/.test(k);
const ENUM = s => /^[A-Z][A-Z_]{0,23}$/.test(s) && !/TOKEN|SECRET|PASS|KEY|SESSION|AUTH|CODE/.test(s);
const UNIT = s => /^(kWh|KWH|Wh|therms?|THERM|CCF|°?[FC]|USD|true|false|hour|day|month|bill|quarter_hour|half_hour)$/i.test(s);
/** 某个键下面的字符串能不能原样输出 */
const safeValue = (k, s) => typeof s === 'string' && !SENSITIVE.test(k) && ((DATE_KEY(k) && DATE.test(s)) || (ENUM_KEY(k) && (ENUM(s) || UNIT(s))));
const IDENT = k => /^[A-Za-z_$][A-Za-z0-9_$.-]{0,40}$/.test(k) && (k.match(/\d/g) || []).length < 3;
const cleanKey = k => (IDENT(k) ? k : '<key>');
// 读数里能输出的数值：用量、费用、温度这些；id、账号、经纬度不输出
const VALUE_KEY = k => /value|consumption|usage|kwh|wh$|therm|cost|amount|temp|temperature|reading|quantity|import|export|delivered|received|net$|duration|min$|max$|avg|mean|high|low/i.test(k) && !SENSITIVE.test(k) && !/id$|number/i.test(k);

/** 每一行输出前的最后一道：不管从哪来的文字都过一遍 */
function scrub(s) {
  return String(s)
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]*/g, '<jwt>')
    .replace(/\b(Bearer|Basic)\s+[^\s"',;]+/gi, '$1 <redacted>')
    .replace(/'?nonce-[^'\s;]*'?/g, "'nonce-<redacted>'")
    .replace(/([\w.%-]*(?:token|secret|passw|session|sid|auth|code|key|signature|nonce|ticket|saml|assertion|credential|cookie|jwt|otp)[\w.%-]*)(=|%3D|":\s*")(?!str\(\d+\)|<\d+>|<key>|<redacted>)([^&\s"';,)]+)/gi, '$1$2<redacted>')
    .replace(/[\w.+-]+(@|%40)[\w-]+\.[\w.-]+/g, '<email>')
    .replace(/\(?\b\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g, '<phone>')
    .replace(/\d{7,}/g, '<digits>')
    .replace(/[A-Za-z0-9_\-+=%]{24,}/g, m => (/\d/.test(m) && /[A-Za-z]/.test(m) ? '<opaque>' : m));
}
const out = (...parts) => console.log(scrub(parts.join(' ')));

// ---------- 网址 ----------
/** 路径的一段：只有像单词拼起来的（DataBrowser-v1、usageandconsumption-homepage、MyAcct_VF_BillInsights_OpowerDataBrowser）原样输出 */
function cleanSeg(raw) {
  if (raw === '') return '';
  let s;
  try { s = decodeURIComponent(raw); } catch (e) { return '{seg}'; }
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(s)) return '{uuid}';
  if (/^\d+$/.test(s)) return s.length <= 3 ? s : '{num}';
  if (!/^[A-Za-z0-9._-]+$/.test(s)) return s.includes('@') ? '{email}' : '{seg}';
  // 每一节是不超过 20 个字母的词，或者 v1、2 这样的短数字；大小写一半一半的长串像随机串
  const word = p => p === '' || /^v?\d{1,3}$/.test(p) || (/^[A-Za-z]{1,20}$/.test(p) && !(p.length >= 10 && (p.match(/[A-Z]/g) || []).length / p.length > 0.3));
  return s.length <= 60 && s.split(/[-_.]/).every(word) ? s : '{id}';
}
const cleanPath = p => p.split('/').map(cleanSeg).join('/');
const SAFE_PARAM_KEYS = /^(aggregateType|resolution|interval|granularity|numMonths|useCelsius|units?|format|locale|lang|language|type|view|page|size|limit|offset|sort|order|includeEnhancedBilling|includeMultiRegisterData|aura\.ApexAction\.execute)$/i;
const safeParam = (k, v) => !SENSITIVE.test(k) && ((DATE_KEY(k) && DATE.test(v)) || (SAFE_PARAM_KEYS.test(k) && (/^\d{1,3}$/.test(v) || UNIT(v))));
const query = u => { const p = [...u.searchParams].map(([k, v]) => `${cleanKey(k)}=${safeParam(k, v) ? v : `<${v.length}>`}`); return p.length ? '?' + p.join('&') : ''; };
/** 任何网址：主机、清理过的路径、只留安全值的参数；# 后面整段去掉；路径里 ;jsessionid=… 这类矩阵参数去掉；不是 http(s) 的只写协议 */
function cleanUrl(raw, base) {
  let u;
  try { u = new URL(String(raw).trim(), base); } catch (e) { return '<url>'; }
  if (!/^https?:$/.test(u.protocol)) return u.protocol + '<…>';
  return `${u.protocol}//${u.host}${cleanPath(u.pathname.replace(/;[^/]*/g, ''))}${/;/.test(u.pathname) ? ';<params>' : ''}${query(u)}${u.hash ? '#<fragment>' : ''}`;
}
/** 带网址的响应头：Location / Content-Location 整个值是网址；Refresh 是「秒数;url=…」；Link 只留 <网址> 和 rel 名 */
function urlHeader(name, value, base) {
  if (/^refresh$/i.test(name)) {
    const m = value.match(/^\s*(\d+)\s*[;,]?\s*(?:url\s*=\s*)?['"]?([^'"]*)/i);
    return m ? `${m[1]}${m[2].trim() ? ';url=' + cleanUrl(m[2], base) : ''}` : '<refresh>';
  }
  if (/^link$/i.test(name)) {
    return [...value.matchAll(/<([^>]*)>([^,<]*)/g)].map(m => {
      const rel = (m[2].match(/rel\s*=\s*"?([A-Za-z\s-]+)"?/i) || [])[1];
      return `<${cleanUrl(m[1], base)}>${rel ? '; rel=' + rel.trim() : ''}`;
    }).join(', ') || '<link>';
  }
  return cleanUrl(value, base);
}
/** CSP：指令名、关键字、来源的主机；nonce、hash、report-uri 的网址都不输出 */
function cleanCsp(value) {
  return value.split(';').map(d => d.trim()).filter(Boolean).map(d => {
    const [name, ...src] = d.split(/\s+/);
    if (/^report-(uri|to)$/i.test(name)) return name + ' <report>';
    return [cleanKey(name), ...src.map(x => {
      if (/^'(self|none|unsafe-inline|unsafe-eval|unsafe-hashes|strict-dynamic|wasm-unsafe-eval|report-sample)'$/i.test(x)) return x;
      if (/^'nonce-/i.test(x)) return "'nonce-<redacted>'";
      if (/^'sha\d+-/i.test(x)) return "'<hash>'";
      if (/^[a-z][a-z0-9+.-]*:$/i.test(x)) return x;
      const m = x.match(/^(?:([a-z][a-z0-9+.-]*):\/\/)?(\*\.)?([A-Za-z0-9.-]+)(?::(\d+|\*))?(?:\/.*)?$/);
      return m ? `${m[1] ? m[1] + '://' : ''}${m[2] || ''}${m[3]}${m[4] ? ':' + m[4] : ''}` : '<src>';
    })].join(' ');
  }).join('; ');
}
// 其他响应头（跨域、缓存、类型）：只留常见字符，本来就不该有个人信息；ACAO 是来源网址
const plainHeader = (name, v) => (/^access-control-allow-origin$/i.test(name) && v.trim() !== '*' ? cleanUrl(v).replace(/\/$/, '') : v.replace(/[^\w\s,;=/*.:+-]/g, '').slice(0, 600));

// ---------- JSON ----------
/** JSON 结构：对象列出键和类型；数组给长度和第一项的结构。敏感键下面整棵子树只给类型 */
function shape(v, depth = 0, key = '', hidden = false) {
  if (depth > 7) return '…';
  if (Array.isArray(v)) return v.length ? [`len=${v.length}`, shape(v[0], depth + 1, key, hidden)] : [];
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).slice(0, 60).map(([k, x]) => [cleanKey(k), shape(x, depth + 1, k, hidden || SENSITIVE.test(k))]));
  if (typeof v === 'number') return 'number';
  if (typeof v === 'string') return !hidden && safeValue(key, v) ? `str "${v}"` : `str(${v.length})`;
  return v === null ? 'null' : typeof v;
}
/** JWT：只看声明的名字和 iat / exp，不输出签名和内容 */
function jwtInfo(s) {
  const m = String(s).match(/eyJ[\w-]+\.(eyJ[\w-]+)\.[\w-]+/);
  if (!m) return null;
  try {
    const claims = JSON.parse(Buffer.from(m[1], 'base64url').toString());
    const time = x => (typeof x === 'number' && Number.isFinite(x) ? new Date(x * 1000).toISOString() : null);
    return { claims: Object.keys(claims).map(cleanKey), iat: time(claims.iat), exp: time(claims.exp), lifetimeMin: typeof claims.exp === 'number' && typeof claims.iat === 'number' ? (claims.exp - claims.iat) / 60 : null };
  } catch (e) { return { claims: 'unreadable' }; }
}
function body(entry) {
  const c = entry?.response?.content || {};
  if (typeof c.text !== 'string' || !c.text) return null;
  return c.encoding === 'base64' ? Buffer.from(c.text, 'base64').toString('utf8') : c.text;
}
const headersOf = list => (Array.isArray(list) ? list : []).filter(h => h && typeof h.name === 'string' && typeof h.value === 'string');
const HEADERS = /^(access-control-|cross-origin-|x-frame-options$|cache-control$|content-type$|vary$|strict-transport-security$)/i;
const URL_HEADERS = /^(location|content-location|refresh|link)$/i;

// ---------- 输出 ----------
const hosts = new Map();
for (const [i, e] of entries.entries()) {
  let u;
  try { u = new URL(e?.request?.url); } catch (err) { continue; }
  if (!/^https?:$/.test(u.protocol)) continue;
  hosts.set(u.host, (hosts.get(u.host) || 0) + 1);
  const type = String(e?.response?.content?.mimeType || '').split(';')[0].replace(/[^\w/.+-]/g, '');
  if (/^(image|font)\//.test(type) || /\.(png|jpe?g|svg|woff2?|gif|ico)$/i.test(u.pathname)) continue;
  const status = Number(e?.response?.status) || '', size = Number(e?.response?.content?.size);
  const started = typeof e.startedDateTime === 'string' && DATE.test(e.startedDateTime) ? e.startedDateTime : '';
  const method = /^[A-Z]{3,7}$/.test(e?.request?.method || '') ? e.request.method : '?';
  out(`\n#${i} ${method} ${cleanUrl(u.href).replace(/^https?:\/\//, '')} → ${status} ${type} ${Number.isFinite(size) ? size : ''}B ${started}`);
  const reqH = headersOf(e.request.headers);
  out('  request headers:', [...new Set(reqH.map(h => h.name.toLowerCase()))].filter(n => !n.startsWith(':')).map(cleanKey).join(', '));
  for (const h of reqH) if (/^(origin|referer)$/i.test(h.name)) out(`  ${h.name.toLowerCase()}:`, cleanUrl(h.value));
  const resH = headersOf(e?.response?.headers);
  for (const h of resH) {
    if (URL_HEADERS.test(h.name)) out(`  ${h.name.toLowerCase()}:`, urlHeader(h.name, h.value, u.href));
    else if (/^content-security-policy(-report-only)?$/i.test(h.name)) out(`  ${h.name.toLowerCase()}:`, cleanCsp(h.value));
    else if (HEADERS.test(h.name)) out(`  ${h.name.toLowerCase()}:`, plainHeader(h.name, h.value));
  }
  for (const h of resH) if (/^set-cookie$/i.test(h.name)) {
    const first = h.value.split(';')[0];
    out('  set-cookie:', first.includes('=') ? cleanKey(first.split('=')[0].trim()) : '<nameless>', '(' + h.value.split(';').slice(1).map(s => cleanKey(s.trim().split('=')[0])).join(', ') + ')');
  }
  for (const h of reqH) { const j = /^authorization$/i.test(h.name) && jwtInfo(h.value); if (j) out('  auth token:', JSON.stringify(j)); }
  const post = e?.request?.postData?.text;
  let gql = null;
  try { gql = typeof post === 'string' && /^\s*[[{]/.test(post) ? JSON.parse(post) : null; } catch (err) { gql = null; }
  if (gql && !Array.isArray(gql) && typeof gql.query === 'string') {
    // GraphQL：操作名、查询的结构（去掉字符串和数字字面量，只剩字段名、参数名和括号）、变量的结构
    const structure = gql.query.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/#[^\n]*/g, '').replace(/-?\b\d+(\.\d+)?\b/g, '0').replace(/\s+/g, ' ').trim();
    out('  graphql:', typeof gql.operationName === 'string' ? cleanKey(gql.operationName) : '-', '| query:', structure.slice(0, 3000));
    if (gql.variables && typeof gql.variables === 'object') out('  graphql variables:', JSON.stringify(shape(gql.variables)));
  } else if (typeof post === 'string' && post) {
    const names = re => [...new Set([...post.matchAll(re)].map(m => m[1] || m[2]).filter(x => /^[\w$.:/]{1,80}$/.test(x)))];
    const actions = names(/(?:classname|descriptor)%22%3A%22([^%]+)%22|"(?:classname|descriptor)":"([^"]+)"/g);
    const methods = names(/method%22%3A%22(\w+)|"method":"(\w+)"/g);
    out('  post body:', post.length + ' chars', actions.length ? 'actions: ' + actions.join(', ') : '', methods.length ? 'methods: ' + methods.join(', ') : '');
  }
  const text = body(e);
  if (!text) continue;
  if (/json/.test(type) || /^\s*[[{]/.test(text)) {
    let j; try { j = JSON.parse(text.replace(/^while\(1\);/, '')); } catch (err) { j = null; }
    if (j) out('  json:', JSON.stringify(shape(j)).slice(0, 4000));
  } else if (/html|javascript/.test(type)) {
    const marks = ['tokenFromApex', 'opower', 'weather', 'temperature', 'iframe', 'postMessage', 'Bearer'].filter(k => text.includes(k));
    if (marks.length) out('  mentions:', marks.join(', '));
    for (const m of text.matchAll(/(?:src|href)=["'](https:\/\/[^/"'?#]+)/g)) { let host = ''; try { host = new URL(m[1]).host; } catch (err) { continue; } if (!/pge\.com$/.test(host)) out('  external:', host); }
  }
  const j = jwtInfo(text); if (j) out('  jwt in body:', JSON.stringify(j));
}
out('\nhosts:', [...hosts].map(([h, n]) => `${h} (${n})`).join(', '));

// 读数：只输出时间、用量 / 温度这类数值和质量标记
if (readsAt) {
  for (const e of entries) {
    const url = e?.request?.url;
    if (typeof url !== 'string' || !url.includes(readsAt)) continue;
    const text = body(e); if (!text) continue;
    let j; try { j = JSON.parse(text); } catch (err) { continue; }
    const rows = [];
    (function walk(v, hidden) {
      if (Array.isArray(v)) return v.forEach(x => walk(x, hidden));
      if (!v || typeof v !== 'object' || hidden) return;
      const list = Object.entries(v);
      const times = list.filter(([k, x]) => DATE_KEY(k) && !SENSITIVE.test(k) && typeof x === 'string' && DATE.test(x));
      const nums = list.filter(([k, x]) => VALUE_KEY(k) && (typeof x === 'number' || (x && typeof x === 'object' && typeof x.value === 'number')));
      if (times.length && nums.length) rows.push(Object.fromEntries([...times, ...nums.map(([k, x]) => [k, typeof x === 'number' ? x : x.value]),
        ...list.filter(([k, x]) => !times.some(t => t[0] === k) && safeValue(k, x)), ...list.filter(([k, x]) => typeof x === 'boolean' && ENUM_KEY(k))].map(([k, x]) => [cleanKey(k), x])));
      else list.forEach(([k, x]) => walk(x, SENSITIVE.test(k)));
    })(j, false);
    let u; try { u = new URL(url); } catch (err) { continue; }
    out(`\nreads ${cleanUrl(u.href).replace(/^https?:\/\/[^/]+/, '')}`);
    for (const r of rows) out('  ' + JSON.stringify(r));
  }
}
