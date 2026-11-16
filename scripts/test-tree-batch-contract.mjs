// node --experimental-vm-modules scripts/test-tree-batch-contract.mjs
// Real client, manager and cache; only auth provider and network are isolated.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
const desktop=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
for(const host of [desktop,path.resolve(desktop,'../FlopsWeb')]) {
  const requests=[];let failure=false,deleted=false,routeMissing=false,storageStatus=0;
  const context=vm.createContext({console,URL,fetch:async(url,options={})=>{
    requests.push({url,...options});
    if(options.method==='POST') {
      if(storageStatus)return {ok:false,status:storageStatus,json:async()=>({success:false,error:'Outcome unknown',error_code:'batch_delete_outcome_unknown',operation_id:'isolated-operation'})};
      if(routeMissing)return {ok:false,status:404,json:async()=>({detail:'Not Found'})};
      if(failure)return {ok:false,json:async()=>({success:false,error:'No permission for item 7'})};
      deleted=true;return {ok:true,json:async()=>({success:true,deleted_ids:['a','child'],deleted_root_ids:['a']})};
    }
    return {ok:true,json:async()=>({ok:true,item:{id:url.includes('/child')?'child':'a',type:'document',name:deleted?'fresh':'cached',parentId:'root',children:[]}})};
  }});
  const modules=new Map();
  async function load(file){
    if(modules.has(file))return modules.get(file);
    const source=file.includes('/userSystem/')?'export const getAuthHeaders=()=>({});':await readFile(file,'utf8');
    const mod=new vm.SourceTextModule(source,{context,identifier:file});modules.set(file,mod);
    await mod.link((specifier,ref)=>load(path.resolve(path.dirname(ref.identifier),specifier)));
    return mod;
  }
  const module=await load(path.join(host,'src/tree/DocTreeManager.js'));await module.evaluate();
  const manager=new module.namespace.DocTreeManager({baseUrl:'/isolated/api/flowdoc/tx',getAuthHeaders:()=>({Authorization:'isolated-test'}),getConversationId:()=> 'test scope'});
  await manager.getItem('a');await manager.getItem('child');await manager.getItem('a');assert.equal(requests.length,2);
  failure=true;await assert.rejects(()=>manager.deleteItems(['a']),/No permission for item 7/);
  await manager.getItem('a');assert.equal(requests.length,3,'failed batch preserves cache');
  failure=false;const pending=manager.deleteItems(['a','a']);
  await assert.rejects(()=>manager.deleteItems(['a']),/正在删除/);
  const result=await pending;
  const post=requests.at(-1);assert.equal(post.method,'POST');assert.equal(post.url,'/isolated/api/flowdoc/tx/items/batch-delete?conversation_id=test%20scope');
  assert.deepEqual(JSON.parse(post.body),{item_ids:['a']});assert.equal(post.headers.Authorization,'isolated-test');
  assert.deepEqual(Array.from(result.deleted_ids),['a','child']);
  assert.equal((await manager.getItem('a')).name,'fresh');assert.equal((await manager.getItem('child')).name,'fresh');
  assert.equal(requests.length,6,'all actual deleted IDs invalidate item cache');
  await assert.rejects(()=>manager.deleteItems([]),/请选择/);assert.equal(requests.length,6);
  routeMissing=true;await assert.rejects(()=>manager.deleteItems(['a']),/批量删除服务暂不可用/);
  routeMissing=false;
  for (const status of [502,503]) {
    storageStatus=status;const count=requests.length;
    await assert.rejects(()=>manager.deleteItems(['a']),/Outcome unknown.*刷新文档树核实后再操作/);
    assert.equal(requests.length,count+1,'uncertain outcome sends no automatic retry');
    await manager.getItem('a');assert.equal(requests.length,count+1,'uncertain result never pretends deletion succeeded');
  }
  console.log(path.basename(host)+': manager/client POST, auth, scope, dedup, error, cache invalidation PASS');
}
