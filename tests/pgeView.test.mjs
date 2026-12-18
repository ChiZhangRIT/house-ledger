// 「添加到程序坞」的网页 App 没有书签栏：不给获取按钮，说明去 Safari 浏览器里取
import test from 'node:test';
import assert from 'node:assert/strict';
import { installDom, all } from './helpers/dom.mjs';
import { setLang, t, LANGS } from '../src/i18n.js';
import { pgeActions, pgeSettings, createPge } from '../src/views/pge.js';

const ctx = { pge: { running: false, fetchBill() {}, backfill() {}, refresh() {}, status: () => document.createTextNode('status') } };
const buttons = el => all(el, x => x.tag === 'button').map(b => b.textContent);
for (const standalone of [true, false]) {
  test(standalone ? '网页 App 里的明细只说明去 Mac 更新，不显示本窗口未连接' : 'Safari 浏览器里显示获取按钮', () => {
    const env = installDom();
    const saved = Object.getOwnPropertyDescriptor(globalThis, 'matchMedia');
    globalThis.location = { origin: 'https://example.github.io', pathname: '/house-ledger/' };
    globalThis.matchMedia = q => ({ matches: standalone && q === '(display-mode: standalone)' });
    try {
      setLang('zh-Hans');
      const el = pgeActions(ctx, { rows: [{ bill: { providerId: 'p' } }], series: null });
      if (standalone) {
        assert.deepEqual(buttons(el), []);
        assert.match(el.textContent, /Mac 的 Safari/);
        assert.ok(!el.textContent.includes('status'), '不把本窗口的 PG&E 状态当作同步失败');
      } else assert.deepEqual(buttons(el), ['补齐全部历史明细', '更新最近数据']);
    } finally {
      if (saved) Object.defineProperty(globalThis, 'matchMedia', saved); else delete globalThis.matchMedia;
      delete globalThis.location;
      env.restore();
    }
  });
}

for (const lang of LANGS) {
  test(`iPhone 主屏幕设置不要求拖书签或重新连接，Mac 指南默认收起：${lang}`, () => {
    const env = installDom();
    const saved = Object.fromEntries(['navigator', 'matchMedia', 'location'].map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { standalone: true } });
    globalThis.matchMedia = () => ({ matches: false });
    globalThis.location = { origin: 'https://example.github.io', pathname: '/house-ledger/' };
    try {
      setLang(lang);
      const el = pgeSettings(ctx);
      assert.ok(el.textContent.includes(t('pge.standalone')));
      assert.ok(el.textContent.includes(t('pge.sessionNote')));
      assert.ok(!el.textContent.includes(t('pge.step1', { name: 'House Ledger ⇄ PG&E' })));
      assert.ok(!el.textContent.includes('status'));
      assert.deepEqual(all(el, x => x.tag === 'a' && (x.attrs.href || '').startsWith('javascript:')), []);
      const details = all(el, x => x.tag === 'details');
      assert.equal(details.length, 1);
      assert.equal(details[0].open, false);
      assert.deepEqual(buttons(el), [t('pge.copyUrl')]); // 复制网址放在收起的 Mac 指南中。
    } finally {
      for (const [key, desc] of Object.entries(saved)) {
        if (desc) Object.defineProperty(globalThis, key, desc); else delete globalThis[key];
      }
      env.restore(); setLang('zh-Hans');
    }
  });
}

test('Safari 当前窗口未连接时说明已保存明细仍可查看', () => {
  const env = installDom();
  try {
    setLang('zh-Hans');
    const status = createPge({}).status();
    assert.match(status.textContent, /当前窗口未连接/);
    assert.match(status.textContent, /已保存的明细仍可查看/);
  } finally { env.restore(); }
});
