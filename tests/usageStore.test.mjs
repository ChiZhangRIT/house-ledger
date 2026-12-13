import { test } from 'node:test';
import assert from 'node:assert/strict';
import { usageChanges, withoutUsage } from '../src/core/usageStore.js';
import { blankState, mergeStates } from '../src/core/store.js';
import { mergeReadings, dayStart } from '../src/core/usage.js';

test('明细按记录对象判断要不要重写：同步合并出新内容、修改时间不变时也写；没动过的不写；localStorage 那份不含明细', () => {
  const s = blankState(), H = 3600;
  const [c] = mergeReadings({}, { providerId: 'p', kind: 'kwh', readings: [{ start: dayStart('2026-01-01'), end: dayStart('2026-01-01') + H, value: 1 }], at: 1 }).records;
  s.data.usageIntervals[c.id] = { ...c, updatedAt: 100 };
  s.data.bills.b = { id: 'b', updatedAt: 1 };
  const saved = new Map(usageChanges(new Map(), s).map(({ c: col, rec }) => [col + '/' + rec.id, rec]));
  assert.equal(usageChanges(saved, s).length, 0);
  const [other] = mergeReadings({}, { providerId: 'p', kind: 'kwh', readings: [{ start: dayStart('2026-01-02'), end: dayStart('2026-01-02') + H, value: 2 }], at: 2 }).records;
  const remote = blankState(); remote.data.usageIntervals[c.id] = { ...other, updatedAt: 90 };
  const merged = mergeStates(s, remote);
  assert.equal(merged.data.usageIntervals[c.id].updatedAt, 100);
  assert.deepEqual(usageChanges(saved, merged).map(x => x.rec.id), [c.id]);
  assert.deepEqual(Object.keys(withoutUsage(s).data).filter(k => k.startsWith('usage')), []);
  assert.ok(withoutUsage(s).data.bills.b);
});
