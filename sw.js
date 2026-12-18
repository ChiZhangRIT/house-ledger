// 离线缓存：有网时取最新版本（页面 3 秒内没响应就先用缓存），没网时用缓存。
// pdf.js 很大，不在安装时预先缓存；第一次读 PDF 时下载，之后也能离线用。
// 版本号和 src/version.js 的 BUILD 一样（设置页面底部的关于卡片显示它），两处一起改
const CACHE = 'house-ledger-v30';
// 程序文件全部预先缓存（tests/sw.test.mjs 检查这张表和磁盘上的文件一致），第一次打开之后就能离线用
const CORE = ['./', './index.html', './styles.css', './manifest.webmanifest', './manifest.zh-Hant-TW.webmanifest', './icons/icon.svg', './icons/icon-180-v3.png', './icons/icon-512-v3.png', './src/app.js', './src/core/alerts.js', './src/core/analytics.js', './src/core/checks.js', './src/core/dates.js', './src/core/documents.js', './src/core/ledger.js', './src/core/payments.js', './src/core/pge.js', './src/core/pgeBookmarklet.js', './src/core/pgeLink.js', './src/core/pgeQueries.js', './src/core/providers.js', './src/core/rent.js', './src/core/rentPeriods.js', './src/core/sourceNotes.js', './src/core/split.js', './src/core/statement.js', './src/core/store.js', './src/core/sync.js', './src/core/usage.js', './src/core/usageStore.js', './src/core/utilities.js', './src/i18n.js', './src/pdf/loader.js', './src/pdf/parse.js', './src/pdf/parsers/att.js', './src/pdf/parsers/pge.js', './src/pdf/parsers/sunnyvale.js', './src/pdf/parsers/util.js', './src/pdf/parsers/xfinity.js', './src/pdf/text.js', './src/strings.js', './src/strings.zh-Hant-TW.js', './src/ui/charts.js', './src/ui/colors.js', './src/ui/dom.js', './src/ui/parse.js', './src/version.js', './src/views/add.js', './src/views/analysis.js', './src/views/billDetail.js', './src/views/billForm.js', './src/views/bills.js', './src/views/collect.js', './src/views/deleted.js', './src/views/documents.js', './src/views/money.js', './src/views/notes.js', './src/views/overview.js', './src/views/parts.js', './src/views/person.js', './src/views/pge.js', './src/views/providerHistory.js', './src/views/rentDetail.js', './src/views/rentHistory.js', './src/views/residents.js', './src/views/settings.js', './src/views/tenants.js', './src/views/usage.js'];

self.addEventListener('install', e => {
  // 下载失败就让安装失败，浏览器继续使用旧 worker 和完整的旧缓存。
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(CORE)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  // 只清自己的旧版本：同一个 github.io 域名下的其它网页 app（比如虚拟书架）也用 Cache Storage
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('house-ledger-') && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  let stored = Promise.resolve();
  const net = fetch(req, { cache: 'no-cache' }).then(res => {
    if (res.ok) {
      const copy = res.clone();
      stored = caches.open(CACHE).then(c => c.put(req, copy));
    }
    return res;
  });
  e.waitUntil(net.then(() => stored, () => {}).catch(() => {}));
  if (req.mode !== 'navigate') {
    e.respondWith(net.catch(() => caches.match(req, { ignoreSearch: true }).then(r => r || Response.error())));
    return;
  }
  const cached = () => caches.match(req, { ignoreSearch: true }).then(r => r || caches.match('./index.html'));
  e.respondWith(new Promise(resolve => {
    let settled = false;
    const finish = r => { if (!settled && r) { settled = true; resolve(r); } };
    const timer = setTimeout(() => cached().then(finish), 3000);
    net.then(res => { clearTimeout(timer); finish(res); })
      .catch(() => { clearTimeout(timer); cached().then(r => finish(r || Response.error())); });
  }));
});
