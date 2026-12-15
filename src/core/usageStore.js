// 用电明细在这台设备上存 IndexedDB，不和账本其他数据一起放 localStorage：
// 多年的逐小时（或 15 分钟）读数有几百 KB 到几 MB，Safari 的 localStorage 每个网站约 5 MB，含中文的内容按两字节计。
// 内存里的账本（S）仍是完整的：同步、备份、导入都照旧带上明细；这里只负责本机的读写。
import { mergeRecord, canon } from './store.js';

export const USAGE_COLLECTIONS = ['usageIntervals', 'usageSeries'];

let opening, dbName = 'house-ledger-usage';
/** 只给浏览器里的检查页面用：换一个数据库名，不碰真实的明细 */
export function useDatabase(name) { dbName = name; opening = null; }
function database() {
  if (!opening) opening = new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('records', { keyPath: 'key' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => { opening = null; reject(req.error); };
  });
  return opening;
}
async function request(mode, action) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('records', mode), req = action(tx.objectStore('records'));
    tx.oncomplete = () => resolve(req && req.result);
    tx.onabort = () => reject(tx.error || req?.error);
    tx.onerror = () => reject(tx.error || req?.error);
  });
}

/** → { usageIntervals: {}, usageSeries: {} } */
export async function loadUsage() {
  const rows = await request('readonly', s => s.getAll());
  const out = Object.fromEntries(USAGE_COLLECTIONS.map(c => [c, {}]));
  for (const { c, rec } of rows || []) if (out[c] && rec?.id) out[c][rec.id] = rec;
  return out;
}
/** 写入有变化的记录：changes = [{ c, rec }] */
export const saveUsage = changes => (changes.length ? request('readwrite', s => {
  const saved = [];
  for (const { c, rec } of changes) {
    const key = c + '/' + rec.id, read = s.get(key);
    // 同一个 readwrite 事务里先读再合并：两个窗口各取半个月，也不会整块覆盖。
    read.onsuccess = () => {
      const merged = mergeRecord(c, read.result?.rec, rec);
      saved.push({ c, rec: merged });
      s.put({ key, c, rec: merged });
    };
  }
  return { result: saved };
}) : Promise.resolve([]));
export const clearUsage = () => request('readwrite', s => s.clear());

/**
 * 和上次存下的版本（key → 记录对象）比，哪些记录要写。按对象比，不按 updatedAt：
 * 同步合并出的分块内容变了、修改时间却沿用较新的一边（见 core/usage.js 的 mergeChunk），只比时间会漏存
 */
export function usageChanges(saved, state) {
  const out = [];
  for (const c of USAGE_COLLECTIONS) for (const rec of Object.values(state.data[c] || {})) {
    if (saved.get(c + '/' + rec.id) !== rec) out.push({ c, rec });
  }
  return out;
}
/** localStorage 里存的账本：不含明细 */
export const withoutUsage = s => ({ ...s, data: Object.fromEntries(Object.entries(s.data).filter(([c]) => !USAGE_COLLECTIONS.includes(c))) });

/** 只移除已经确认写入 IndexedDB 的明细；新读数或旧窗口带来的补充先保留本机副本。 */
export function withoutSavedUsage(state, saved) {
  const local = withoutUsage(state);
  for (const c of USAGE_COLLECTIONS) {
    const pending = Object.entries(state.data[c] || {}).filter(([id, rec]) => canon(saved.get(c + '/' + id)) !== canon(rec));
    if (pending.length) local.data[c] = Object.fromEntries(pending);
  }
  return local;
}
