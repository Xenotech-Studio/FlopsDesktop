'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { HistoryStore, historyUrl, RETENTION } = require('../main/cobrowserHistory');
const { bindHistory } = require('../main/cobrowserHistoryNavigation');
const { seal, open } = require('../main/passwords/PasswordVault');
async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'flops-history-test-'));
  const osKey = crypto.randomBytes(32);
  const safeStorage = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async s => Buffer.from(JSON.stringify(seal(osKey, Buffer.from(s), ['test-keychain']))),
    decryptStringAsync: async b => ({result:open(osKey, JSON.parse(b), ['test-keychain']).toString()}),
  };
  let time = Date.now();
  const options = { directory, safeStorage, now: () => time, delay: 60000, platform:'darwin' };
  const store = new HistoryStore(options), stores = [store];
  t.after(async () => { for (const s of stores) { clearTimeout(s.timer); await s.worker?.terminate(); s.key?.fill(0); } osKey.fill(0); await fs.rm(directory, {recursive:true,force:true}); });
  return { store, directory, safeStorage, advance: n => { time += n; }, reopen: () => { const s = new HistoryStore(options); stores.push(s); return s; } };
}
test('encrypted snapshot reopens with URL/title/time/source; no plaintext or raw key on disk', async t => {
  const f = await fixture(t);
  f.store.record({url:'https://example.test/private?secret=marker', title:'secret-title', source:'agent',tab:'one'});
  assert.equal((await f.store.list({query:'SECRET-TITLE',source:'agent'})).total,1);
  const disk = await fs.readFile(f.store.file,'utf8');
  assert(!disk.includes('example.test')); assert(!disk.includes('secret-title')); assert(!disk.includes(f.store.key.toString('base64')));
  assert.equal((await fs.stat(f.store.file)).mode & 0o777,0o600);
  const loaded = await f.reopen().list({query:'private'}); assert.equal(loaded.entries[0].source,'agent'); assert.equal(loaded.total,1);
});
test('coalesce only same tab/url/source within five seconds; title is not another visit', async t => {
  const {store,advance}=await fixture(t);
  store.record({url:'https://example.test',tab:'a'}); advance(100);
  const id=store.record({url:'https://example.test/#anchor',tab:'a'}); store.title(id,'final title');
  assert.equal((await store.list()).total,1); assert.equal((await store.list()).entries[0].title,'final title');
  store.record({url:'https://example.test',tab:'b'}); store.record({url:'https://example.test',tab:'a',source:'agent'});
  advance(5001); store.record({url:'https://example.test',tab:'a',source:'agent'});
  assert.equal((await store.list()).total,4);
});
test('single and half-open time-range deletion; clear includes queued writes and leaves no WAL/temp', async t => {
  const f=await fixture(t); const a=f.store.record({url:'https://a.test',tab:'a'});
  await f.store.flush(); const first=(await f.store.list()).entries[0].at;
  f.advance(10000); f.store.record({url:'https://b.test',tab:'b'});
  await f.store.remove({from:first,to:first+10000}); assert.equal((await f.store.list()).total,1);
  await f.store.remove({id:a}); assert.equal((await f.store.list()).total,1);
  const id=(await f.store.list()).entries[0].id; await f.store.remove({id}); assert.equal((await f.store.list()).total,0);
  f.store.record({url:'https://queued.test'}); await f.store.remove({all:true});
  assert.equal((await f.reopen().list()).total,0); assert.deepEqual(await fs.readdir(f.directory),['history.json']);
  f.store.title(id,'do not resurrect'); assert.equal((await f.store.list()).total,0);
});
test('90 day expiration removes stored entries even without new visits', async t => {
  const f=await fixture(t); f.store.record({url:'https://expired.test'}); await f.store.flush();
  f.advance(RETENTION+1); assert.equal((await f.store.list()).total,0); assert.equal((await f.reopen().list()).total,0);
});
test('pause persists across restart and drops queued startup visits; private/non-web excluded', async t => {
  const f=await fixture(t); await f.store.pause(true); assert.equal(f.store.record({url:'https://paused.test'}),null);
  const next=f.reopen(); next.record({url:'https://before-unlock.test'}); assert.equal((await next.list()).total,0);
  await next.pause(false); next.record({url:'https://private.test',recordHistory:false});
  next.record({url:'file:///private'}); next.record({url:'https://user:password@example.test'});
  assert.equal((await next.list()).total,0); next.record({url:'https://normal.test'}); assert.equal((await next.list()).total,1);
});
test('unavailable Keychain never creates plaintext fallback; corrupt file is not replaced', async t => {
  const f=await fixture(t); f.safeStorage.isAsyncEncryptionAvailable=async()=>false;
  f.store.record({url:'https://secret.test'}); await assert.rejects(f.store.flush());
  await assert.rejects(fs.stat(f.store.file),{code:'ENOENT'});
  f.safeStorage.isAsyncEncryptionAvailable=async()=>true; await f.store.flush();
  const original=JSON.parse(await fs.readFile(f.store.file)); original.payload.tag=Buffer.alloc(16).toString('base64');
  const corrupt=JSON.stringify(original); await fs.writeFile(f.store.file,corrupt);
  await assert.rejects(f.reopen().list()); assert.equal(await fs.readFile(f.store.file,'utf8'),corrupt);
});
test('pagination and source filters; invalid ranges rejected', async t => {
  const f=await fixture(t);
  for(let n=0;n<205;n++) f.store.record({url:`https://example.test/${n}`,source:n%2?'agent':'user',tab:String(n)});
  assert.equal((await f.store.list()).entries.length,200); assert.equal((await f.store.list({offset:200})).entries.length,5);
  assert.equal((await f.store.list({source:'agent'})).total,102);
  await assert.rejects(f.store.remove({from:3,to:2}));
});
test('clear rotates encryption keys; stale encrypted temp files removed on reopen', async t => {
  const f=await fixture(t); f.store.record({url:'https://erase.test'}); await f.store.flush();
  const oldKey=Buffer.from(f.store.key), before=JSON.parse(await fs.readFile(f.store.file));
  const stale=path.join(f.directory,`history.${crypto.randomUUID()}.tmp`); await fs.writeFile(stale,JSON.stringify(before));
  const next=f.reopen(); await next.remove({all:true});
  assert(!next.key.equals(oldKey)); oldKey.fill(0);
  assert.deepEqual(await fs.readdir(f.directory),['history.json']); assert.equal((await f.reopen().list()).total,0);
});
test('failed snapshot write preserves old file and can retry without duplicate visits', async t => {
  const f=await fixture(t); f.store.record({url:'https://original.test'}); await f.store.flush();
  const before=await fs.readFile(f.store.file,'utf8'), save=f.store.save.bind(f.store);
  f.store.record({url:'https://queued.test'}); f.store.save=async()=>{throw Error('simulated disk failure');};
  await assert.rejects(f.store.flush()); assert.equal(await fs.readFile(f.store.file,'utf8'),before);
  f.store.save=save; assert.equal((await f.store.list()).total,2);
});
test('normal close flushes pending visits; subsequent restart reads them', async t => {
  const f=await fixture(t); f.store.record({url:'https://shutdown.test'}); await f.store.close();
  assert.equal((await f.reopen().list()).total,1);
});
test('navigation adapter: top-level commits + SPA, no iframe/hash/title visits; private gate', () => {
  const wc=new EventEmitter(); let url='https://example.test/a', source='user', allowed=true;
  wc.getURL=()=>url; wc.getTitle=()=>'';
  const visits=[], titles=[]; const store={record:r=>{visits.push(r);return String(visits.length);},title:(...args)=>titles.push(args)};
  bindHistory(wc,{store,tab:'one',source:()=>source,allowed:()=>allowed});
  source='agent'; wc.emit('did-start-navigation',{isMainFrame:true,isSameDocument:false}); wc.emit('did-navigate',{},url);
  wc.emit('did-navigate-in-page',{},'https://iframe.test',false);
  wc.emit('did-navigate-in-page',{},url+'#anchor',true);
  assert.equal(visits.length,1); assert.equal(visits[0].source,'agent');
  source='user'; url='https://example.test/b?q=1'; wc.emit('did-navigate-in-page',{},url,true);
  wc.emit('page-title-updated',{},'new title'); assert.equal(visits.length,2); assert.deepEqual(titles.at(-1),['2','new title']);
  allowed=false; wc.emit('did-navigate',{},'https://private.test'); assert.equal(visits.length,2);
  assert.equal(historyUrl('about:blank'),null);
});
test('history IPC accepts only chromeView main frame and requires delete confirmation', async () => {
  const source=require('node:fs').readFileSync(path.join(__dirname,'../main/browserView.js'),'utf8');
  const start=source.indexOf("  ipcMain.handle('cobrowserChrome:history'");
  const end=source.indexOf("  ipcMain.handle('cobrowserChrome:permissions'",start);
  assert(start>=0 && end>start);
  let handler; const calls=[]; const wc={mainFrame:{}};
  require('node:vm').runInNewContext(source.slice(start,end),{
    ipcMain:{handle:(_name,fn)=>{handler=fn;}}, chromeView:{view:{webContents:wc}},
    browserHistory:{list:async()=>{calls.push('list');return {entries:[]};}, remove:async()=>calls.push('remove')},
  });
  assert.equal((await handler({sender:{},senderFrame:{}},{operation:'list'})).ok,false);
  assert.equal((await handler({sender:wc,senderFrame:{}},{operation:'list'})).ok,false);
  const trusted={sender:wc,senderFrame:wc.mainFrame};
  assert.equal((await handler(trusted,{operation:'remove',all:true})).ok,false); assert.deepEqual(calls,[]);
  assert.equal((await handler(trusted,{operation:'list'})).ok,true);
  assert.equal((await handler(trusted,{operation:'remove',all:true,confirm:true})).ok,true);
  assert.deepEqual(calls,['list','remove']);
});
