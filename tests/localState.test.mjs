import test from 'node:test';
import assert from 'node:assert/strict';
import { blankState, normalizeState, saveStoredState, deletedRecord, canon } from '../src/core/store.js';
import { mergeReadings, dayStart } from '../src/core/usage.js';
import { withoutSavedUsage } from '../src/core/usageStore.js';

test('明细成功落盘后才从 localStorage 移除；内存、备份和迟到的旧窗口读数都保留', () => {
  const state = blankState(), start = dayStart('2026-01-01');
  const [rec] = mergeReadings({}, { providerId: 'p', kind: 'kwh', at: 10,
    readings: [{ start, end: start + 3600, value: 1 }] }).records;
  state.data.usageIntervals[rec.id] = { ...rec, updatedAt: 10 };
  let disk = JSON.stringify(state);
  const storage = { getItem: () => disk, setItem: (_, value) => { disk = value; } };
  const saved = new Map(), project = s => withoutSavedUsage(s, saved);
  saveStoredState(storage, 'test', state, null, project);
  assert.ok(JSON.parse(disk).data.usageIntervals[rec.id], 'IndexedDB 尚未成功时继续保留 localStorage 副本');
  saved.set('usageIntervals/' + rec.id, state.data.usageIntervals[rec.id]);
  const full = saveStoredState(storage, 'test', state, state, project);
  assert.equal(JSON.parse(disk).data.usageIntervals, undefined, '旧快照不会把已迁移明细带回来');
  assert.equal(full.data.usageIntervals[rec.id].v[0], 1, '返回完整内存账本，备份和同步仍有读数');
  const [other] = mergeReadings({}, { providerId: 'p', kind: 'kwh', at: 20,
    readings: [{ start: start + 3600, end: start + 7200, value: 2 }] }).records;
  const incoming = blankState(); incoming.data.usageIntervals[rec.id] = { ...other, updatedAt: 20 };
  const merged = saveStoredState(storage, 'test', full, incoming, project);
  assert.equal(merged.data.usageIntervals[rec.id].v[0], 1);
  assert.equal(JSON.parse(disk).data.usageIntervals[rec.id].v[1], 2, '另一窗口未写入 IndexedDB 的新读数暂存本机，不能提前删');
  saved.set('usageIntervals/' + rec.id, merged.data.usageIntervals[rec.id]);
  saveStoredState(storage, 'test', merged, null, project);
  assert.equal(JSON.parse(disk).data.usageIntervals, undefined);
});

test('两个旧窗口交替保存不同记录，重新打开仍保留两边的记录和设置', () => {
  let disk = null, writes = 0;
  const storage = { getItem: () => disk, setItem: (_, value) => { disk = value; writes++; } };
  const a = blankState(), b = blankState();
  a.data.providers.a = { id: 'a', name: 'A', category: 'internet', updatedAt: 10 };
  a.settings.propertyName = 'House'; a.settingsAt.propertyName = 10;
  b.data.providers.b = { id: 'b', name: 'B', category: 'water', updatedAt: 20 };
  b.settings.graceDays = 5; b.settingsAt.graceDays = 20;
  saveStoredState(storage, 'test', a);
  const merged = saveStoredState(storage, 'test', b);
  assert.deepEqual(Object.keys(merged.data.providers).sort(), ['a', 'b']);
  assert.deepEqual(merged.settings, { propertyName: 'House', graceDays: 5 });
  assert.equal(canon(normalizeState(JSON.parse(disk))), canon(merged));
  const notified = saveStoredState(storage, 'test', a);
  assert.deepEqual(Object.keys(notified.data.providers).sort(), ['a', 'b'], '旧窗口收到通知后也合并另一窗口的记录');
  const before = writes;
  saveStoredState(storage, 'test', notified);
  assert.equal(writes, before, '相同内容不重复写，避免窗口间触发保存循环');
});

test('迟到的旧快照不会覆盖另一个窗口刚修改的同一条记录', () => {
  let disk = null;
  const storage = { getItem: () => disk, setItem: (_, value) => { disk = value; } };
  const old = blankState(), recent = blankState();
  old.data.providers.a = { id: 'a', name: 'Before', category: 'internet', updatedAt: 10 };
  recent.data.providers.a = { ...old.data.providers.a, name: 'After', updatedAt: 20 };
  saveStoredState(storage, 'test', recent);
  assert.equal(saveStoredState(storage, 'test', old).data.providers.a.name, 'After');
});

test('同时写入时，即使另一窗口已关闭，事件快照里的记录也不会丢失', () => {
  let disk = null;
  const storage = { getItem: () => disk, setItem: (_, value) => { disk = value; } };
  const a = blankState(), b = blankState();
  a.data.providers.a = { id: 'a', name: 'A', category: 'internet', updatedAt: 10 };
  b.data.providers.b = { id: 'b', name: 'B', category: 'water', updatedAt: 20 };
  const event = JSON.stringify(a);
  disk = JSON.stringify(b); // 两个窗口都在旧版本上写完，磁盘只留下最后一次写入。
  const merged = saveStoredState(storage, 'test', b, JSON.parse(event));
  assert.deepEqual(Object.keys(merged.data.providers).sort(), ['a', 'b']);
  assert.equal(canon(JSON.parse(disk)), canon(merged));
});

test('旧窗口保存时不复活已删除的记录，也不撤销已删除的设置', () => {
  let disk = null;
  const storage = { getItem: () => disk, setItem: (_, value) => { disk = value; } };
  const old = blankState();
  old.data.providers.a = { id: 'a', name: 'A', category: 'internet', updatedAt: 10 };
  old.settings.propertyName = 'House'; old.settingsAt.propertyName = 10;
  const removed = structuredClone(old);
  removed.data.providers.a = deletedRecord(removed.data.providers.a, 20);
  delete removed.settings.propertyName; removed.settingsAt.propertyName = 20;
  saveStoredState(storage, 'test', removed);
  const merged = saveStoredState(storage, 'test', old);
  assert.equal(merged.data.providers.a.deleted, true);
  assert.equal(merged.settings.propertyName, undefined);
});
