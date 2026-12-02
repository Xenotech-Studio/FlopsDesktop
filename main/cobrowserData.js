'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const psl = require('psl');

function originOf(value) {
  try { const u = new URL(value); return /^https?:$/.test(u.protocol) && !u.username && !u.password ? u.origin : null; } catch { return null; }
}
function domainOf(value) {
  const origin = originOf(value);
  if (!origin) return null;
  const host = new URL(origin).hostname;
  return psl.get(host) || host;
}
async function diskBytes(file) {
  try {
    const stat = await fs.lstat(file);
    if (stat.isSymbolicLink()) return 0;
    if (!stat.isDirectory()) return stat.size;
    let total = 0;
    for (const name of await fs.readdir(file)) total += await diskBytes(path.join(file, name));
    return total;
  } catch { return 0; }
}
const LEGACY = /^flopsbrowser%3[aA][a-f0-9]{32}$/;
const DATA_TYPES = ['cookies', 'localStorage', 'indexedDB', 'serviceWorkers', 'fileSystems', 'backgroundFetch'];

function createDataManager({ session, userData, tabs, measure, clearSessionStorage, captureIconScope, beginIconClear, clearIconCache, trash, legacyInUse }) {
  let lease = null, runningAgents = 0, clearing = false;
  const pending = () => { if (lease && lease.expires < Date.now() && !clearing) lease = null; return lease; };
  const beginAgent = () => {
    if (pending() || clearing) throw Error('浏览数据维护中，agent 操作已暂停，请稍后重试');
    runningAgents++;
    let done = false;
    return () => { if (!done) { done = true; runningAgents--; } };
  };
  const root = () => session().getStoragePath();
  async function inventory() {
    const ses = session(), origins = new Set(), counts = new Map();
    // Values never leave this function. Do not log native Cookie objects/errors.
    for (const c of await ses.cookies.get({})) {
      const host = String(c.domain || '').replace(/^\./, '');
      const origin = originOf(`${c.secure ? 'https' : 'http'}://${host}`);
      if (!origin) continue;
      origins.add(origin);
      const domain = domainOf(origin);
      counts.set(domain, (counts.get(domain) || 0) + 1);
    }
    for (const tab of tabs()) { const origin = originOf(tab.url); if (origin) origins.add(origin); }
    const warnings = [];
    const storagePath = root();
    if (storagePath) {
      // Only names/keys are read, never IndexedDB records or page content.
      for (const name of await fs.readdir(path.join(storagePath, 'IndexedDB')).catch(() => [])) {
        const m = /^(https?)_(.+)_(\d+)\.indexeddb\.(?:leveldb|blob)$/.exec(name);
        if (m) { const origin = originOf(`${m[1]}://${m[2]}${m[3] === '0' ? '' : ':' + m[3]}`); if (origin) origins.add(origin); }
      }
      let db;
      try {
        const { DatabaseSync } = require('node:sqlite');
        db = new DatabaseSync(path.join(storagePath, 'WebStorage', 'QuotaManager'), { readOnly: true });
        for (const row of db.prepare('SELECT DISTINCT storage_key FROM buckets').all()) {
          const origin = originOf(String(row.storage_key).split('^')[0]);
          if (origin) origins.add(origin);
        }
      } catch { warnings.push('存储索引不可读或被占用：列表可能遗漏未打开且没有 Cookie 的站点。'); }
      finally { db?.close(); }
    }
    const rows = [];
    for (const origin of origins) {
      let usage = null;
      try { usage = await measure(origin); } catch { /* Never expose CDP exception payloads. */ }
      rows.push({ origin, domain: domainOf(origin), cookieCount: counts.get(domainOf(origin)) || 0,
        usage: usage?.usage ?? null, breakdown: usage?.breakdown || [], measured: !!usage });
    }
    warnings.push('Cookie 按可注册域名计数（同一域名各行共享计数）；Cookie 推导的协议不代表访问记录。用量不包含 HTTP/代码缓存和所有 Blob，未知不等于零。');
    return { rows, warnings };
  }
  async function disk() {
    const storagePath = root();
    const categories = [];
    if (storagePath) for (const name of ['blob_storage', 'Service Worker', 'Cache', 'Code Cache', 'IndexedDB', 'Local Storage', 'Session Storage', 'File System']) {
      categories.push({ type: name, bytes: await diskBytes(path.join(storagePath, name)) });
    }
    const legacy = [];
    const parent = path.join(userData, 'Partitions');
    for (const name of await fs.readdir(parent).catch(() => [])) {
      if (!LEGACY.test(name)) continue;
      const file = path.join(parent, name), stat = await fs.lstat(file);
      if (stat.isDirectory() && !stat.isSymbolicLink()) legacy.push({ id: name, bytes: await diskBytes(file) });
    }
    return { categories, total: storagePath ? await diskBytes(storagePath) : 0, legacy };
  }
  function cancel(token) { if (!clearing && lease?.token === token) lease = null; }
  function prepare({ action, origin, legacyId }) {
    if (clearing || pending() || runningAgents) throw Error('浏览器正在操作或已有确认，请稍后重试');
    if (!['cookies', 'data', 'cache', 'httpCache', 'legacy'].includes(action)) throw Error('不支持的操作');
    origin = originOf(origin);
    if (!['httpCache', 'legacy'].includes(action) && !origin) throw Error('需要 HTTP(S) 站点');
    if (action === 'legacy' && !LEGACY.test(legacyId || '')) throw Error('无效旧分区');
    const domain = origin && domainOf(origin);
    const affected = tabs().filter(t => action === 'httpCache' || (domain && domainOf(t.url) === domain));
    const iconScope = captureIconScope ? captureIconScope() : undefined;
    lease = { token: crypto.randomUUID(), action, origin, domain, legacyId, iconScope, expires: Date.now() + 120000 };
    return { ...lease, tabs: affected.map(t => ({ id: t.id, origin: originOf(t.url) })),
      message: action === 'legacy' ? '将此旧分区移到废纸篓，可从废纸篓恢复。不会清理当前分区。' :
        action === 'httpCache' ? '影响本机所有 Cobrowser 标签，仅清 HTTP 缓存，不清 Cookie。' :
          `目标 ${origin}。${['cookies', 'data'].includes(action) ? `Cookie 影响整个 ${domain}（含兄弟子域），可能全部退出登录。` : '缓存包含 HTTP 与 CacheStorage 离线缓存。'}${action === 'data' ? '网站数据可能包含未同步草稿、离线内容。' : ''}活动页面可能重新写入数据。` };
  }
  async function commit(token) {
    const plan = pending();
    if (!plan || plan.token !== token || clearing) throw Error('确认已过期，请重新检查范围');
    if (captureIconScope && plan.iconScope !== undefined && captureIconScope() !== plan.iconScope) {
      lease = null;
      throw Error('账号已切换，请重新检查清理范围');
    }
    clearing = true;
    try {
      const ses = session();
      if (plan.action === 'legacy') {
        const file = path.join(userData, 'Partitions', plan.legacyId);
        const stat = await fs.lstat(file);
        if (!stat.isDirectory() || stat.isSymbolicLink() || await legacyInUse(file)) throw Error('旧分区正在使用或无法确认安全，不清理');
        await trash(file);
        return { message: '旧分区已移至废纸篓，可恢复。', verification: [] };
      }
      if (['httpCache', 'cache', 'data'].includes(plan.action)) {
        beginIconClear?.({ action: plan.action, origin: plan.origin, scopeId: plan.iconScope });
      }
      if (plan.action === 'httpCache') {
        await ses.clearCache();
        await clearIconCache?.({ action: 'httpCache', scopeId: plan.iconScope });
      } else if (plan.action === 'cache') {
        await ses.clearData({ origins: [plan.origin], dataTypes: ['cache'] });
        await clearIconCache?.({ action: 'cache', origin: plan.origin, scopeId: plan.iconScope });
      } else {
        await ses.clearData({ origins: [plan.origin], dataTypes: plan.action === 'cookies' ? ['cookies'] : DATA_TYPES });
        if (plan.action === 'data') {
          await ses.clearStorageData({ origin: plan.origin, storages: ['cachestorage'] });
          await clearSessionStorage(plan.origin);
          await clearIconCache?.({ action: 'data', origin: plan.origin, scopeId: plan.iconScope });
        }
      }
      const verification = [];
      if (['cookies', 'data'].includes(plan.action)) {
        const remaining = (await ses.cookies.get({})).filter(c => domainOf(`https://${String(c.domain).replace(/^\./, '')}`) === plan.domain).length;
        verification.push({ type: 'Cookie', remaining });
      }
      if (['data', 'cache'].includes(plan.action)) {
        try { const usage = await measure(plan.origin); verification.push(...usage.breakdown.map(x => ({ type: x.type, remaining: x.bytes }))); }
        catch { verification.push({ type: '站点存储', remaining: null }); }
      }
      if (plan.action === 'httpCache') verification.push({ type: 'HTTP 缓存', remaining: await ses.getCacheSize() });
      const affected = tabs().filter(t => plan.action === 'httpCache' || domainOf(t.url) === plan.domain).map(t => ({ id: t.id, origin: originOf(t.url) }));
      return { message: '清理接口已完成。下列标签建议重载；页面可能重新写入。Blob/文件句柄占用须关闭相关标签才能释放，不能据此宣称全部磁盘痕迹已清零。',
        tabs: affected, verification, fullyVerified: false };
    } finally { clearing = false; lease = null; }
  }
  return { inventory, disk, prepare, commit, cancel, beginAgent };
}
module.exports = { createDataManager, originOf, domainOf, diskBytes, LEGACY };
