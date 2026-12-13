// 程序文件、文案和说明里不能有乱码（U+FFFD 替换字符）：多字节文字在编辑时被截断会变成它，界面上显示成黑底问号
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = [];
(function walk(dir) {
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    if (fs.statSync(p).isDirectory()) { if (!['vendor', '.git', 'node_modules', 'icons'].includes(f)) walk(p); }
    else if (/\.(m?js|html|css|md|webmanifest|swift|py)$/.test(f)) files.push(p);
  }
})(repo);

test('仓库里的文本文件没有 U+FFFD 乱码', () => {
  assert.ok(files.length > 50);
  const bad = files.filter(f => fs.readFileSync(f, 'utf8').includes('\uFFFD')).map(f => path.relative(repo, f));
  assert.deepEqual(bad, []);
});
