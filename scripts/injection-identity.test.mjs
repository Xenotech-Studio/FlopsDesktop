import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {injectionText, injectionBlocks, reconcileInjections, upsertInjection, withoutPersistedInjections} from '../src/utils/injectionIdentity.mjs';
// Load renderer ES modules across Desktop's CommonJS package boundary.
function rendererModuleUrl(file) {
  const source = readFileSync(file, 'utf8').replace(/from\s+(['"])(\.[^'"]+)\1/g,
    (_match, _quote, relative) => `from ${JSON.stringify(rendererModuleUrl(resolve(dirname(file), relative)))}`);
  return `data:text/javascript,${encodeURIComponent(source)}`;
}
const {rawMessagesToLocal} = await import(rendererModuleUrl(fileURLToPath(new URL('../src/utils/messageTransform.js', import.meta.url))));
const event={type:'user_injection',_msg_id:'persisted-a',metadata:{client_msg_id:'input-a'},content:'canonical text'};
test('identity reconciles text changes without merging distinct equal-text inputs',()=>{
 const pins=[{id:'input-a',text:'different optimistic text'},{id:'input-b',text:'canonical text'}];
 assert.deepEqual(reconcileInjections(pins,[event]),[pins[1]]);
});
test('empty shells are ignored; media and unreadable content have readable labels',()=>{
 assert.deepEqual(upsertInjection([],{content:null}),[]);
 assert.equal(injectionText({content:'  '}),'');
 assert.equal(injectionText({content:[{type:'image_url',image_url:{url:'fixture'}}]}),'图片消息');
 assert.match(injectionText({content_ciphertext:'opaque'}),/解密/);
});
test('multimodal replay keeps one block with both durable identities',()=>{
 const frame={...event,content:[{type:'text',text:'one'},{type:'image_url',image_url:{url:'fixture'}}]};
 const blocks=upsertInjection(upsertInjection([],frame),{...frame,content:[{type:'text',text:'changed'}]});
 assert.equal(blocks.length,1);assert.equal(blocks[0]._msg_id,'persisted-a');
 assert.equal(injectionText(blocks[0]),'changed');
 assert.equal(reconcileInjections([{id:'input-a',text:'one'}],blocks).length,0);
});
test('history hydration and active stream select the persisted copy',()=>{
 const raw=[{role:'assistant',content:'answer',_msg_id:'answer'},
  {...event,role:'user',arrival:'injection'}, {...event,role:'user',arrival:'injection'}];
 const messages=rawMessagesToLocal(raw);
 const blocks=injectionBlocks(messages);
 assert.equal(blocks.length,1);assert.equal(blocks[0]._msg_id,'persisted-a');
 assert.equal(withoutPersistedInjections(upsertInjection([],event),messages).length,0);
 assert.equal(reconcileInjections([{id:'input-a',text:'other'}],blocks).length,0);
});

test('structured content survives stream, reconciliation and history hydration', () => {
 for (const content of [
   [{type:'textblock',children:[{type:'paragraph',children:[{text:'FlowDoc 正文'}]}]}],
   [{type:'ref-pill',refKey:'selection',mention:'@摘录',children:[{text:''}]}],
   [{type:'flops_attachment',url:'fixture.pdf',filename:'fixture.pdf'}],
   [{type:'future-content',payload:{id:'resource'}}],
   {type:'document',children:[{text:'正文'}]},
 ]) {
   const frame = {...event,content};
   const live = upsertInjection([],frame);
   assert.equal(live.length,1);
   assert.deepEqual(live[0].content,content);
   assert.ok(injectionText(live[0]));
   assert.equal(reconcileInjections([{id:'input-a',content}],live).length,0);
   const saved = injectionBlocks(rawMessagesToLocal([
     {role:'assistant',content:'answer'}, {...frame,role:'user',arrival:'injection'},
   ]));
   assert.equal(saved.length,1);
   assert.deepEqual(saved[0].content,content);
 }
});

test('empty receipts cannot remove visible input or overwrite a populated block', () => {
 const live = upsertInjection([],event);
 const empty = {...event,content:null};
 assert.equal(upsertInjection(live,empty),live);
 const pending = [{id:'input-a',text:'正文'}];
 assert.equal(reconcileInjections(pending,[empty]),pending);
 for (const content of [null,'','  ',[],[{type:'text',text:'  '}]]) {
   assert.equal(upsertInjection([],{...event,content}).length,0);
 }
});

test('nested text, pills, image and locked reference metadata remain readable', () => {
 assert.equal(injectionText({content:[{type:'textblock',children:[{type:'paragraph',children:[{text:'正文'}]}]}]}),'正文');
 assert.equal(injectionText({content:[{type:'ref-pill',mention:'@摘录',children:[{text:''}]}]}),'@摘录');
 assert.equal(injectionText({content:'',metadata:{flops_refs:[{kind:'flowdoc_selection'}]}}),'引用消息');
 assert.match(injectionText({content:'',metadata:{flops_refs_ciphertext:'opaque'}}),/解密/);
 assert.match(injectionText({content:'',metadata:{flops_refs_decryption_error:true}}),/解密/);
 const media={...event,content:[{type:'image_url',image_url:{url:'fixture'}}]};
 assert.equal(injectionBlocks(rawMessagesToLocal([{role:'assistant',content:'answer'},
   {...media,role:'user',arrival:'injection'}])).length,1);
});

test('a reloaded reference-only steering bubble wins over the live injection', () => {
  const input = {
    role: 'user', arrival: 'injection', _msg_id: 'ref-message', content: '',
    metadata: { flops_refs: [{ kind: 'browser_tab_full' }], client_msg_id: 'ref-input' },
  };
  const history = rawMessagesToLocal([input]);
  const live = upsertInjection([], input);
  assert.equal(history.length, 1);
  assert.equal(live.length, 1);
  assert.deepEqual(withoutPersistedInjections(live, history), []);
});
