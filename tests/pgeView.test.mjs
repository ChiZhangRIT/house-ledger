// 「添加到程序坞」的网页 App 没有书签栏：不给获取按钮，说明去 Safari 浏览器里取
import test from 'node:test';
import assert from 'node:assert/strict';
import { installDom, all } from './helpers/dom.mjs';
import { setLang } from '../src/i18n.js';
import { pgeActions } from '../src/views/pge.js';

const ctx = { pge: { running: false, fetchBill() {}, backfill() {}, refresh() {}, status: () => document.createTextNode('status') } };
const buttons = el => all(el, x => x.tag === 'button').map(b => b.textContent);
for (const standalone of [true, false]) {
  test(standalone ? '网页 App 里只显示去 Safari 的说明和复制网址' : 'Safari 浏览器里显示获取按钮', () => {
    const env = installDom();
    const saved = Object.getOwnPropertyDescriptor(globalThis, 'matchMedia');
    globalThis.location = { origin: 'https://example.github.io', pathname: '/house-ledger/' };
    globalThis.matchMedia = q => ({ matches: standalone && q === '(display-mode: standalone)' });
    try {
      setLang('zh-Hans');
      const el = pgeActions(ctx, { rows: [{ bill: { providerId: 'p' } }], series: null });
      if (standalone) {
        assert.deepEqual(buttons(el), ['复制 House Ledger 网址']);
        assert.match(el.textContent, /没有书签栏/);
      } else assert.deepEqual(buttons(el), ['补齐全部历史明细', '更新最近数据']);
    } finally {
      if (saved) Object.defineProperty(globalThis, 'matchMedia', saved); else delete globalThis.matchMedia;
      delete globalThis.location;
      env.restore();
    }
  });
}
