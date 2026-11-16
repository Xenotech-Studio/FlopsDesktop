import React from 'react';
import { createRoot } from 'react-dom/client';
import Tree from 'tree-under-test';
import 'host-base';
import 'host-theme';
import 'tree-style';
import { createDocTreeClient } from 'tree-client';
import { useDeletedTreeTabs } from 'tree-delete-tabs';

const results = [];
const check = (condition, message) => { if (!condition) throw new Error(message); results.push(message); };
const tick = () => new Promise(resolve => setTimeout(resolve, 65));
const style = document.createElement('style');
style.textContent = `body { margin:0; background:var(--color-bg, white); color:var(--color-text, #222); font:14px sans-serif }
.cowriter-flowdoc-tree-panel { position:relative!important; transform:none!important; width:340px!important; height:500px!important; max-height:500px!important; opacity:1!important; visibility:visible!important }
.cowriter-flowdoc-tree-backdrop { display:none!important }
.cowriter-flowdoc-tree-panel-body { overflow-y:auto!important; flex:1; min-height:0 }
.cowriter-flowdoc-tree-row { flex-shrink:0 }`;
document.head.append(style);
const root = createRoot(document.getElementById('root'));
let tabIds=[],closedTabs=[];
function TabProbe() {
  const [tabs,setTabs]=React.useState([]);const ref=React.useRef(tabs);ref.current=tabs;tabIds=tabs;
  window.setProbeTabs=setTabs;
  useDeletedTreeTabs(tabs,id=>{closedTabs.push(id);const next=ref.current.filter(x=>x!==id);setTabs(next);
    if(props.activeDocId===id)void render({activeDocId:next[0]??null});
  });
  return null;
}

let data = [{ id:'root', type:'folder', parentId:null, children:[] }];
for (let i=0;i<90;i++) {
  const id=`d${i}`; data[0].children.push(id);
  data.push({ id, type:'document', name:`Document ${i}`, parentId:'root', children:[] });
}
data[0].children.splice(50,0,'folder');
data.push({ id:'folder',type:'folder',name:'Operation folder',parentId:'root',children:['nested'] },
  {id:'nested',type:'document',name:'Nested document',parentId:'folder',children:[]});
let release = null, hold = false, serial = 0;
const deletionCalls=[], batchCalls=[], moveCalls=[], previews=[], invalidated=[];
let batchRelease=null, holdBatch=false, routeMissing=false;
let failDelete=false, treeReads=0;
const batchClient = createDocTreeClient({baseUrl:'/isolated/api/tree',getAuthHeaders:()=>({'X-Probe':'isolated'}),getConversationId:()=> 'probe conversation'});
window.fetch = async (url, options) => {
  if(!url.startsWith('/isolated/api/tree/items/batch-delete?'))throw new Error('Unexpected network '+url);
  batchCalls.push({url,method:options.method,body:JSON.parse(options.body),headers:options.headers});
  if(holdBatch)await new Promise(resolve=>{batchRelease=resolve;});
  if(routeMissing)return {ok:false,status:404,json:async()=>({detail:'Not Found'})};
  if(failDelete)return {ok:false,json:async()=>({success:false,error:'Test permission failure'})};
  const roots=JSON.parse(options.body).item_ids,remove=new Set(roots);let changed=true;
  while(changed){changed=false;for(const n of data)if(remove.has(n.parentId)&&!remove.has(n.id)){remove.add(n.id);changed=true;}}
  data=data.filter(n=>!remove.has(n.id));for(const n of data)n.children=n.children.filter(id=>!remove.has(id));
  return {ok:true,json:async()=>({success:true,deleted_ids:[...remove],deleted_root_ids:roots})};
};
const manager = {
  deleteItems: ids=>batchClient.deleteItems(ids),
  invalidateItemCache: id=>invalidated.push(String(id)),
  getRootFolder: async()=>data[0],
  getTree: async()=> { treeReads++; if(hold) await new Promise(r=>{release=r}); return structuredClone(data); },
  createFolder: async(name,parentId)=>create(name,parentId,'folder'),
  createDoc: async(name,parentId)=>create(name,parentId,'document'),
  updateDocTitle: async(id,name)=>{data.find(n=>n.id===id).name=name;},
  moveItem: async(id,parentId)=>{
    moveCalls.push([id,parentId]);
    const node=data.find(n=>n.id===id);
    data.find(n=>n.id===node.parentId).children=data.find(n=>n.id===node.parentId).children.filter(x=>x!==id);
    node.parentId=parentId;data.find(n=>n.id===parentId).children.push(id);
  },
  updateChildrenOrder: async(id,children)=>{data.find(n=>n.id===id).children=children;},
  deleteItem: async(id)=>{
    deletionCalls.push(id);if(failDelete) throw new Error('Test permission failure');
    const remove=new Set([id]);let changed=true;
    while(changed) {changed=false;for(const n of data)if(remove.has(n.parentId)&&!remove.has(n.id)){remove.add(n.id);changed=true;}}
    data=data.filter(n=>!remove.has(n.id));for(const n of data)n.children=n.children.filter(x=>!remove.has(x));
  },
};
function create(name,parentId,type) { const node={id:`new${++serial}`,name,parentId,type,children:[]};data.push(node);data.find(n=>n.id===parentId).children.push(node.id);return node; }
let props={ open:true, activeDocId:'d0', treeManager:manager, onClose:()=>{}, onOpenDocument:id=>{previews.push(id);return render({activeDocId:id});} };
const render = async changes => { props={...props,...changes};root.render(<React.StrictMode><TabProbe/><Tree {...props}/></React.StrictMode>);await tick(); };
const body = ()=>document.querySelector('.cowriter-flowdoc-tree-panel-body');
const row = id=>document.querySelector(`[data-fdt-id="${id}"]`);
const refresh = async()=>{window.dispatchEvent(new CustomEvent('flowdocDocTreeChanged'));await tick();};
const calls=[];
const original=Element.prototype.scrollIntoView;
Element.prototype.scrollIntoView=function(options){calls.push(this.dataset.fdtId);return original.call(this,options);};
const near=(a,b)=>Math.abs(a-b)<2;
const visible=id=>{const r=row(id)?.getBoundingClientRect(),b=body().getBoundingClientRect();return r && r.top>=b.top-1 && r.bottom<=b.bottom+1;};
const browse=async()=>{body().scrollTop=1400;body().dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaY:1}));await tick();};
async function menu(id,label) {
  row(id).dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,button:2}));
  row(id).dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:180,clientY:300}));await tick();
  const button=Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()===label);
  check(!!button,`menu ${label} available`);button.click();await tick();
}
const chosen = ()=>Array.from(document.querySelectorAll('[data-fdt-id][data-selected="true"]')).map(el=>el.dataset.fdtId);
const sameIds=(a,b)=>JSON.stringify([...a].sort())===JSON.stringify([...b].sort());
const clickRow=async(id,mods={})=>{row(id).dispatchEvent(new MouseEvent('click',{bubbles:true,...mods}));await tick();};
const context=async(id)=>{
  row(id).dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,button:2}));
  row(id).dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:180,clientY:250}));await tick();
};
const closeMenu=async()=>{document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await tick();};
const confirmDelete=()=>document.querySelector('.fdt-delete-dialog .confirm-dialog-button-confirm');
const cancelDelete=()=>document.querySelector('.fdt-delete-dialog .confirm-dialog-button-cancel');
window.confirm=()=>{throw new Error('Native confirm must not be used');};
const groupDelete=()=>Array.from(document.querySelectorAll('[role="menu"] button')).find(button=>button.textContent.startsWith('删除所选'));

window.treeProbe=(async()=>{
try {
  await render({});await tick();
  await browse();const initial=body().scrollTop;const count=calls.length;
  for(let i=0;i<3;i++) await refresh();
  check(near(body().scrollTop,initial)&&calls.length===count,'ordinary refresh preserves viewport, no active reveal');
  const list=document.querySelector('.cowriter-flowdoc-tree-list'), savedRow=row('d20');
  hold=true;await refresh();
  check(list===document.querySelector('.cowriter-flowdoc-tree-list')&&savedRow===row('d20'),'pending background fetch keeps list and row DOM');
  hold=false;release();await tick();
  check(near(body().scrollTop,initial),'background response preserves viewport');
  await render({activeDocId:'d1'});check(visible('d1'),'new active navigation reveals offscreen target');
  const navCalls=calls.length;await browse();await refresh();
  check(calls.length===navCalls,'consumed navigation does not replay after refresh');
  row('folder').querySelector('button').click();await tick();
  const expandedCalls=calls.length;row('folder').querySelector('button').click();await tick();await refresh();
  check(!row('nested')&&calls.length===expandedCalls,'collapse stays collapsed across refresh and does not reveal old active');
  body().scrollTop=0;
  await render({activeDocId:'missing'});await refresh();
  const waitCount=calls.length;data.push({id:'missing',type:'document',name:'Late target',parentId:'folder',children:[]});data.find(n=>n.id==='folder').children.push('missing');
  await refresh();check(visible('missing')&&calls.length===waitCount+1,'late target expands and reveals exactly once');
  await refresh();check(calls.length===waitCount+1,'late target request consumed');
  row('folder').querySelector('button').click();await tick();const foldedCalls=calls.length;await refresh();
  check(!row('missing')&&calls.length===foldedCalls,'refresh does not reopen collapsed ACTIVE ancestor');
  await render({activeDocId:'never-arrived'});
  let acknowledged=0;
  await render({revealTarget:{docId:'d80',nonce:1},onRevealed:()=>{acknowledged++;}});
  check(visible('d80')&&acknowledged===1,'manual target supersedes pending active request');
  await render({revealTarget:null});await browse();const manualCount=calls.length;await refresh();
  check(calls.length===manualCount,'highlight and refresh never replay manual reveal');
  await render({revealTarget:{docId:'manual-late',nonce:2}});
  await render({revealTarget:null});
  data.push({id:'manual-late',type:'document',name:'Manual late',parentId:'root',children:[]});data[0].children.push('manual-late');
  await refresh();check(visible('manual-late'),'accepted manual request survives host clearing props until target arrives');
  await render({revealTarget:{docId:'obsolete',nonce:3}});await render({revealTarget:null,activeDocId:'d2'});
  await browse();const newestCount=calls.length;
  data.push({id:'obsolete',type:'document',name:'Obsolete',parentId:'root',children:[]});data[0].children.push('obsolete');await refresh();
  check(calls.length===newestCount,'new navigation cancels older manual request');
  await render({activeDocId:'cancelled'});await browse();const cancelledCount=calls.length;
  data.push({id:'cancelled',type:'document',name:'Cancelled',parentId:'root',children:[]});data[0].children.push('cancelled');await refresh();
  check(calls.length===cancelledCount,'user wheel cancels pending async navigation');
  await render({open:false,activeDocId:'d0'});await render({open:true});
  check(visible('d0'),'reopening sidebar reveals active once');
  await browse();const reopenCalls=calls.length;await refresh();
  check(calls.length===reopenCalls,'reopening request not replayed on refresh');
  await render({autoRevealActive:false,activeDocId:'d0'});const off=body().scrollTop;await render({activeDocId:'d3'});
  check(near(body().scrollTop,off),'auto reveal preference respected');
  await render({autoRevealActive:true,activeDocId:'d50'});
  const visibleTop=body().scrollTop,visibleCalls=calls.length;row('d50').querySelector('.cowriter-flowdoc-tree-label-btn').click();await tick();
  check(near(body().scrollTop,visibleTop)&&calls.length===visibleCalls,'click current visible row does not recenter');
  await browse();await clickRow('d48');
  check(sameIds(chosen(),['d48'])&&previews.at(-1)==='d48','plain row click selects and previews');
  const beforeSelect=previews.length, selectScroll=calls.length, selectTop=body().scrollTop;
  await clickRow('d49',{metaKey:true});
  check(sameIds(chosen(),['d48','d49'])&&previews.length===beforeSelect&&props.activeDocId==='d48','Cmd toggles selection without preview or active change');
  await clickRow('d49',{metaKey:true});check(sameIds(chosen(),['d48']),'Cmd toggles selected row off');
  await clickRow('d49',{metaKey:true});
  // folder is collapsed here, so none of its children belong to this range.
  await clickRow('d52',{shiftKey:true});
  check(sameIds(chosen(),['d49','folder','d50','d51','d52']),'Shift range includes folder and visible documents, excludes collapsed children');
  check(previews.length===beforeSelect&&calls.length===selectScroll&&near(body().scrollTop,selectTop),'modified selection neither previews nor steals scroll');
  const beforeExpand=chosen();row('folder').querySelector('button').click();await tick();
  check(sameIds(chosen(),beforeExpand)&&previews.length===beforeSelect,'expand arrow only expands');
  await clickRow('nested',{metaKey:true});await clickRow('d50',{shiftKey:true});
  check(sameIds(chosen(),['nested','missing','d50']),'expanded range follows visible nested order');
  row('folder').querySelector('button').click();await tick();
  await clickRow('d52',{shiftKey:true});
  check(sameIds(chosen(),['d52']),'hidden range anchor falls back to clicked row without hidden selection');
  await clickRow('d51',{metaKey:true});await context('d52');
  check(sameIds(chosen(),['d51','d52']),'right click selected row preserves group');
  check(!groupDelete()?.disabled,'independent-root batch delete available');
  check(!Array.from(document.querySelectorAll('[role="menu"] button')).some(b=>b.textContent.trim()==='重命名'),'multi menu hides single-object rename');
  if(!TREE_WEB) {
    const moved=moveCalls.length;
    const event=new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer:new DataTransfer()});row('d52').dispatchEvent(event);await tick();
    check(event.defaultPrevented&&moveCalls.length===moved,'unsupported multi-root drag blocked instead of moving only dragged row');
  }
  await context('d53');check(sameIds(chosen(),['d53']),'right click unselected row first selects only that row');
  await closeMenu();await clickRow('d54',{metaKey:true});await refresh();
  check(sameIds(chosen(),['d53','d54']),'refresh retains valid selected IDs');
  data=data.filter(n=>n.id!=='d54');data[0].children=data[0].children.filter(id=>id!=='d54');await refresh();
  check(sameIds(chosen(),['d53']),'refresh removes deleted selection IDs');
  data.push({id:'d54',name:'Restored 54',type:'document',parentId:'root',children:[]});data[0].children.push('d54');await refresh();
  check(sameIds(chosen(),['d53']),'reappearing ID does not resurrect stale selection');
  data.push({id:'batch-parent',name:'Batch parent',type:'folder',parentId:'root',children:['batch-child','unselected-child']},
    {id:'batch-child',name:'Batch child',type:'document',parentId:'batch-parent',children:[]},
    {id:'unselected-child',name:'Unselected child',type:'document',parentId:'batch-parent',children:[]});
  data[0].children.push('batch-parent');await refresh();
  await clickRow('batch-parent');const folderPreview=previews.length;
  row('batch-parent').querySelector('button').click();await tick();await clickRow('batch-child',{metaKey:true});
  check(sameIds(chosen(),['batch-parent','batch-child'])&&previews.length===folderPreview,'folder and document can be selected without preview');
  if(!TREE_WEB) {
    const priorMoves=moveCalls.length;const transfer=new DataTransfer();
    row('batch-child').dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer:transfer}));
    let target=row('batch-child'),bounds=target.getBoundingClientRect();
    target.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:transfer,clientY:bounds.top+bounds.height/2}));await tick();
    target.dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer:transfer}));await tick();
    check(moveCalls.length===priorMoves,'deduplicated parent cannot move into its own selected child');
    row('batch-child').dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer:transfer}));
    target=row('folder');bounds=target.getBoundingClientRect();
    target.dispatchEvent(new DragEvent('dragover',{bubbles:true,dataTransfer:transfer,clientY:bounds.top+bounds.height/2}));await tick();
    target.dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer:transfer}));await tick();
    check(moveCalls.length===priorMoves+1&&sameIds(moveCalls.at(-1),['batch-parent','folder']),'parent-child drag calls move once for selected root only');
    check(sameIds(chosen(),['batch-parent','batch-child']),'move refresh retains whole selected group');
  }
  await context('batch-child');check(!groupDelete().disabled,'parent-child selection enables one-subtree delete');
  const deleteCount=batchCalls.length;
  groupDelete().click();await tick();
  let confirmation=document.querySelector('.fdt-delete-dialog :is([role="dialog"],[role="alertdialog"])').textContent;
  check(confirmation.includes('2 项')&&confirmation.includes('未选中的后代')&&confirmation.includes('删除 1 项及其全部子项'),'confirmation states selection count, dedup roots and unselected descendant scope: '+confirmation);
  cancelDelete().click();await tick();check(batchCalls.length===deleteCount&&!confirmDelete(),'cancel confirmation issues no delete');
  await context('batch-child');groupDelete().click();await tick();failDelete=true;confirmDelete().click();await tick();
  check(batchCalls.length===deleteCount+1&&sameIds(batchCalls.at(-1).body.item_ids,['batch-parent']),'parent-child deduplicates to exactly one root API target');
  check(document.querySelector('[role="alert"]')?.textContent.includes('Test permission failure')&&sameIds(chosen(),['batch-parent','batch-child']),'failed operation preserves selection and reports error');
  failDelete=false;confirmDelete().click();await tick();
  check(batchCalls.length===deleteCount+2&&!row('batch-parent')&&!row('batch-child')&&chosen().length===0,'successful subtree delete refreshes and prunes entire selection');
  const thirteen=Array.from({length:13},(_,i)=>`bulk-${i}`);
  for(const id of thirteen){data.push({id,name:id,type:'document',parentId:'root',children:[]});data[0].children.push(id);}
  data.push({id:'bulk-descendant',name:'Unselected descendant',type:'document',parentId:'bulk-0',children:[]});data.find(n=>n.id==='bulk-0').children.push('bulk-descendant');
  await refresh();window.setProbeTabs(['bulk-0','bulk-1','bulk-descendant','d80']);await tick();
  await clickRow(thirteen[0]);for(const id of thirteen.slice(1))await clickRow(id,{metaKey:true});await context(thirteen[0]);
  const beforeBatch=batchCalls.length,singleCount=deletionCalls.length;
  groupDelete().click();await tick();confirmation=document.querySelector('.fdt-delete-dialog :is([role="dialog"],[role="alertdialog"])').textContent;
  check(confirmation.includes('13 项')&&confirmation.includes('未选中的后代')&&batchCalls.length===beforeBatch,'13 item confirmation sends no request');
  document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await tick();
  check(!confirmDelete()&&batchCalls.length===beforeBatch&&sameIds(chosen(),thirteen),'Escape cancels without request or selection change');
  await context(thirteen[0]);groupDelete().click();await tick();failDelete=true;confirmDelete().click();await tick();
  check(sameIds(chosen(),thirteen)&&thirteen.every(id=>row(id))&&tabIds.length===4,'whole-batch failure preserves 13 selected rows and tabs');
  check(document.querySelector('[role="alert"]')?.textContent.includes('Test permission failure'),'batch server error displayed');
  failDelete=false;holdBatch=true;const deleteButton=confirmDelete();deleteButton.click();deleteButton.click();await tick();
  check(batchCalls.length===beforeBatch+2&&sameIds(batchCalls.at(-1).body.item_ids,thirteen),'double click sends one batch POST with all 13 IDs');
  cancelDelete().click();document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await tick();
  check(confirmDelete()?.disabled&&cancelDelete()?.disabled,'pending confirmation disables both actions and Escape cannot dismiss');
  check(batchCalls.at(-1).method==='POST'&&batchCalls.at(-1).url.endsWith('conversation_id=probe%20conversation'),'batch preserves transport method and conversation query');
  const beforeDeleteReveal=calls.length;
  holdBatch=false;batchRelease();await tick();await tick();
  check(chosen().length===0&&thirteen.every(id=>!row(id))&&!row('bulk-descendant'),'batch success refreshes tree and clears deleted selection');
  check(sameIds(tabIds,['d80'])&&sameIds(closedTabs,['bulk-0','bulk-1','bulk-descendant']),'only actual deleted IDs close tabs, including unselected descendant');
  check(calls.length===beforeDeleteReveal,'deleted active tab fallback does not reveal or steal scroll');
  check(deletionCalls.length===singleCount&&invalidated.includes('root'),'batch never loops single delete and invalidates surviving parent');
  // Mixed types use the same real row handlers and the actual batch client.
  addMixedNodes();await refresh();
  const mixedPreview=previews.length,mixedReveals=calls.length;
  await clickRow('mixed-folder');
  check(sameIds(chosen(),['mixed-folder'])&&!row('mixed-child')&&previews.length===mixedPreview,'plain folder click selects without preview or expansion');
  await clickRow('mixed-base',{metaKey:true});await clickRow('mixed-doc',{metaKey:true});
  await clickRow('mixed-folder',{metaKey:true});
  check(sameIds(chosen(),['mixed-base','mixed-doc']),'Cmd folder toggles out of mixed selection');
  await clickRow('mixed-base',{metaKey:true});
  check(sameIds(chosen(),['mixed-doc']),'Cmd FlowBase toggles out without preview');
  await clickRow('mixed-base',{metaKey:true});
  await clickRow('mixed-folder',{metaKey:true});await context('mixed-base');
  check(sameIds(chosen(),['mixed-folder','mixed-base','mixed-doc'])&&!groupDelete().disabled,'right click FlowBase preserves mixed selection and enables deletion');
  await closeMenu();await clickRow('mixed-folder');await clickRow('mixed-doc',{shiftKey:true});
  check(sameIds(chosen(),['mixed-folder','mixed-base','mixed-doc']),'collapsed Shift includes folder and FlowBase but no hidden descendants');
  await clickRow('mixed-folder',{shiftKey:true});
  check(sameIds(chosen(),['mixed-folder']),'Shift can end on folder without preview');
  row('mixed-folder').querySelector('.cowriter-flowdoc-tree-chevron').click();await tick();
  await clickRow('mixed-child',{metaKey:true});await clickRow('mixed-base',{metaKey:true});await clickRow('mixed-doc',{metaKey:true});
  const mixedSelection=['mixed-folder','mixed-child','mixed-base','mixed-doc'];
  check(sameIds(chosen(),mixedSelection)&&previews.length===mixedPreview&&calls.length===mixedReveals,'mixed parent-child selection never previews or reveals');
  window.setProbeTabs(['mixed-child','mixed-hidden-base','mixed-base','mixed-doc','d80']);await tick();
  await context('mixed-folder');groupDelete().click();await tick();
  const mixedCount=batchCalls.length;
  check(document.querySelector('.fdt-delete-scope').textContent.includes('删除 3 项及其全部子项'),'mixed confirmation counts four selections as three targets and descendants');
  cancelDelete().click();await tick();
  check(batchCalls.length===mixedCount&&sameIds(chosen(),mixedSelection),'mixed cancellation makes zero requests and preserves selection');
  await context('mixed-base');groupDelete().click();await tick();failDelete=true;confirmDelete().click();await tick();
  check(batchCalls.length===mixedCount+1&&sameIds(batchCalls.at(-1).body.item_ids,['mixed-folder','mixed-base','mixed-doc']),'one mixed POST contains folder document and FlowBase with child deduplicated');
  check(sameIds(chosen(),mixedSelection)&&tabIds.length===5&&row('mixed-hidden-base')&&document.querySelector('[role="alert"]'),'mixed failure retains rows selection and all tabs');
  failDelete=false;confirmDelete().click();await tick();await tick();
  check(batchCalls.length===mixedCount+2&&chosen().length===0&&!row('mixed-folder')&&!row('mixed-base')&&!row('mixed-doc'),'mixed success refreshes and clears deleted selections');
  check(sameIds(tabIds,['d80'])&&['mixed-child','mixed-hidden-base','mixed-base','mixed-doc'].every(id=>closedTabs.includes(id)),'mixed deleted_ids closes document and FlowBase tabs including unselected descendant only');
  check(calls.length===mixedReveals,'mixed deletion does not reveal old active');
  if(!TREE_WEB) {
    await render({activeDocId:'d0'});await browse();
    const operationTop=row('folder').getBoundingClientRect().top;
    for(const kind of ['新建子文档','新建子文件夹','新建子文档']) {
      const before=calls.length;await menu('folder',kind);
      check(!calls.slice(before).includes('d0'),'create does not reveal old active');
      check(near(row('folder').getBoundingClientRect().top,operationTop),'consecutive creates preserve operation viewport');
      const input=document.querySelector('.cowriter-flowdoc-tree-edit-input');
      check(input===document.activeElement,'new row rename input focused');
      input.dispatchEvent(new KeyboardEvent('keydown',{bubbles:true,key:'Enter'}));await tick();
    }
    // Exercise actual drag/drop handler and manager mutation (not direct setFlat).
    const before=calls.length;const source=row('d55'),target=row('folder');
    const transfer=new DataTransfer();source.dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer:transfer}));
    const r=target.getBoundingClientRect();target.dispatchEvent(new DragEvent('dragover',{bubbles:true,dataTransfer:transfer,clientY:r.top+r.height/2}));await tick();
    target.dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer:transfer}));await tick();
    check(data.find(n=>n.id==='d55').parentId==='folder','actual drag/drop moves document');
    check(!calls.slice(before).includes('d0'),'move does not reveal old active');
    const mutationCalls=calls.length;
    await menu('new1','重命名');
    const input=document.querySelector('.cowriter-flowdoc-tree-edit-input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'Renamed document');
    input.dispatchEvent(new Event('input',{bubbles:true}));await tick();
    input.dispatchEvent(new KeyboardEvent('keydown',{bubbles:true,key:'Enter'}));await tick();
    check(data.find(n=>n.id==='new1').name==='Renamed document','rename input updates document through real handler');
    await menu('new1','删除');confirmDelete().click();await tick();
    check(!row('new1')&&!calls.slice(mutationCalls).includes('d0'),'delete and rename do not reveal old active');
  }
  await closeMenu();
  await render({activeDocId:'d50',openDocIds:['d50','d51','d52']});
  await clickRow('d50');await clickRow('d51',{metaKey:true});await clickRow('d53',{metaKey:true});
  const openStyle = id => {
    const el=row(id),label=el.querySelector('.cowriter-flowdoc-tree-label-btn');
    return {weight:getComputedStyle(label).fontWeight,background:getComputedStyle(el).backgroundColor,
      checks:el.querySelectorAll('.cowriter-flowdoc-tree-active-check').length,
      dots:el.querySelectorAll('.cowriter-flowdoc-tree-open-marker').length};
  };
  const openCalls=calls.length,openPreviews=previews.length,openSelection=chosen();
  for(const theme of ['light','dark']) {
    document.documentElement.dataset.theme=theme;await tick();
    const a=openStyle('d50'),b=openStyle('d51'),c=openStyle('d52'),d=openStyle('d53');
    check([a,b,c].every(x=>x.weight==='600'&&x.checks===1&&x.dots===0),`${theme}: active and all background tabs have bold text and one check`);
    check(a.background===b.background&&b.background===d.background&&c.background==='rgba(0, 0, 0, 0)',`${theme}: only active or selected gets gray background`);
    check(d.weight==='400'&&d.checks===0,`${theme}: selected unopened document stays normal without check`);
    check(row('d51').querySelector('[aria-label="已打开"][title="已打开"]'),`${theme}: background check announces opened, not current preview`);
  }
  await render({openDocIds:['d50']});
  check(['d51','d52'].every(id=>openStyle(id).weight==='400'&&openStyle(id).checks===0),'closing background tabs removes bold and check, including selected tab');
  check(sameIds(chosen(),openSelection)&&calls.length===openCalls&&previews.length===openPreviews,'open/close tab decoration does not change selection, preview, or reveal');
  await render({activeDocId:null,openDocIds:[]});
  check(openStyle('d50').weight==='400'&&openStyle('d50').checks===0,'closing current tab removes opened decoration');
  await render({activeDocId:'d50',openDocIds:['d50','d51']});await clickRow('d50');await clickRow('d51',{metaKey:true});
  window.setProbeTabs(['d50','d51']);await tick();await context('d51');
  const clearButton=()=>Array.from(document.querySelectorAll('[role="menu"] button')).find(button=>button.textContent.trim()==='取消选择');
  const clearSnapshot={previews:previews.length,active:props.activeDocId,scroll:body().scrollTop,reveals:calls.length,
    reads:treeReads,batches:batchCalls.length,deletes:deletionCalls.length,moves:moveCalls.length,closed:closedTabs.length};
  check(!!clearButton(),'multi selection menu has explicit clear selection action');
  clearButton().click();await tick();
  check(chosen().length===0&&!document.querySelector('[role="menu"]'),'clear selection empties selected IDs and closes menu');
  check(sameIds(tabIds,['d50','d51'])&&closedTabs.length===clearSnapshot.closed&&props.activeDocId===clearSnapshot.active&&previews.length===clearSnapshot.previews,'clear selection preserves open tabs and active preview');
  check(near(body().scrollTop,clearSnapshot.scroll)&&calls.length===clearSnapshot.reveals,'clear selection never scrolls or reveals');
  const activeAfterClear=openStyle('d50');
  check(activeAfterClear.weight==='600'&&activeAfterClear.checks===1&&activeAfterClear.background!=='rgba(0, 0, 0, 0)'&&row('d50').dataset.selected!=='true','cleared active keeps gray bold check without belonging to selection');
  await clickRow('d53',{shiftKey:true});
  check(sameIds(chosen(),['d53'])&&previews.length===clearSnapshot.previews,'Shift after clear has no old anchor and does not preview');
  await context('d53');check(!!clearButton(),'single selection menu also offers clear selection');clearButton().click();await tick();
  check(chosen().length===0&&!document.querySelector('[role="menu"]'),'single clear also empties selection and closes menu');
  check(treeReads===clearSnapshot.reads&&batchCalls.length===clearSnapshot.batches&&deletionCalls.length===clearSnapshot.deletes&&moveCalls.length===clearSnapshot.moves,'clear selection and subsequent Shift make no backend requests');
  await runHoverProbe();
  document.documentElement.dataset.theme='light';
  await browse();await clickRow('folder');await clickRow('d51',{metaKey:true});await context('folder');
  return {ok:true,host:TREE_WEB?'Web':'Desktop',assertions:results,scrollCalls:calls,deletionCalls,batchCalls,moveCalls,selected:chosen()};
} catch(error) {return {ok:false,error:error.stack,assertions:results,scrollCalls:calls};}
})();

window.prepareBatchScreenshot = async () => {
  await closeMenu();
  const ids=Array.from({length:13},(_,i)=>`screenshot-${i}`);
  for(const [i,id] of ids.entries()){data.push({id,name:`批量文档 ${i+1} — V G G T World: Transforming Long Research Titles into Documents with All Descendants and Notes`,type:'document',parentId:'root',children:[]});data[0].children.push(id);}
  await refresh();await clickRow(ids[0]);for(const id of ids.slice(1))await clickRow(id,{metaKey:true});
  body().scrollTop=body().scrollHeight;await tick();await context(ids[3]);
};

window.prepareDeletionVisual = async (theme, state) => {
  document.documentElement.dataset.theme=theme;
  const ids=Array.from({length:13},(_,i)=>`screenshot-${i}`);
  if(state==='confirm') {
    if(cancelDelete()) {cancelDelete().click();await tick();}
    await context(ids[0]);groupDelete().click();await tick();
    check(document.querySelector('.fdt-delete-dialog .confirm-dialog-title').textContent==='删除13项？','compact Chinese confirmation title');
    const list=document.querySelector('.fdt-delete-names');
    check(list.scrollHeight>list.clientHeight&&list.clientHeight<=180,'13 long names use bounded scrolling list');
    check([...list.children].every(el=>el.title&&getComputedStyle(el).textOverflow==='ellipsis'),'long names truncate with full title available');
  }
  if(state==='busy'){routeMissing=true;holdBatch=true;confirmDelete().click();await tick();}
  if(state==='error'){holdBatch=false;batchRelease();await tick();check(document.querySelector('[role="alert"]').textContent==='批量删除服务暂不可用','404 explains unavailable batch service');}
  if(state==='cancel'){cancelDelete().click();await tick();check(!confirmDelete(),'cancel closes error dialog');await context(ids[0]);check(groupDelete().textContent.includes('13'),'cancel after error retains all 13 selected IDs including hidden descendants');await closeMenu();}
  if(state==='subtree') {
    data.find(n=>n.id===ids[1]).parentId=ids[0];data.find(n=>n.id===ids[0]).children=[ids[1]];
    data[0].children=data[0].children.filter(id=>id!==ids[1]);await refresh();
    await context(ids[0]);groupDelete().click();await tick();
    check(document.querySelector('.fdt-delete-scope').textContent.includes('删除 12 项及其全部子项'),'13 selected parent-child IDs show 12 deduplicated roots');
  }
  await new Promise(resolve=>setTimeout(resolve,250));
  await tick();
};

window.listViewport = () => {
  const list=document.querySelector('.fdt-delete-names'),rect=list.getBoundingClientRect();
  const modal=document.querySelector('.fdt-delete-dialog .confirm-dialog-modal');
  check(getComputedStyle(modal).borderRadius==='12px'&&getComputedStyle(modal).overflow==='hidden','12px modal clips inner backgrounds');
  check(!list.closest('[inert]'),'confirmation never marks itself inert');
  check(list.tabIndex===0&&getComputedStyle(list).overflowY==='auto','list retains keyboard access and native scrolling');
  return {x:Math.round(rect.left+rect.width/2),y:Math.round(rect.top+rect.height/2)};
};
window.checkListScroll = () => {
  const list=document.querySelector('.fdt-delete-names');
  check(list.scrollTop>0,'real wheel or keyboard scroll changes scrollTop');
  check(getComputedStyle(list).scrollbarWidth==='none'&&getComputedStyle(list,'::-webkit-scrollbar').display==='none'&&list.offsetWidth===list.clientWidth,'no native scrollbar or gutter while hovering and scrolling');
  return list.scrollTop;
};
window.focusDeleteCancel = () => cancelDelete().focus();
window.checkListFocus = () => check(document.activeElement === document.querySelector('.fdt-delete-names'), 'Shift+Tab reaches the scrollable list from cancel');
window.focusList = () => {const list=document.querySelector('.fdt-delete-names');list.focus({preventScroll:true});list.scrollTop=0;};

function addMixedNodes() {
  const nodes=[
    {id:'mixed-folder',type:'folder',name:'项目文件夹',parentId:'root',children:['mixed-child','mixed-hidden-base']},
    {id:'mixed-child',type:'document',name:'文件夹内文档',parentId:'mixed-folder',children:[]},
    {id:'mixed-hidden-base',type:'flowbase',name:'文件夹内表格（未单独选择）',parentId:'mixed-folder',children:[]},
    {id:'mixed-base',type:'flowbase',name:'独立表格',parentId:'root',children:[]},
    {id:'mixed-doc',type:'document',name:'独立文档',parentId:'root',children:[]},
  ];
  data.push(...nodes);data[0].children.push('mixed-folder','mixed-base','mixed-doc');
}
window.prepareMixedDeletionVisual=async(theme)=>{
  if(cancelDelete()){cancelDelete().click();await tick();}
  await closeMenu();
  if(!data.some(n=>n.id==='mixed-folder')){addMixedNodes();await refresh();}
  document.documentElement.dataset.theme=theme;
  await clickRow('mixed-folder');
  if(!row('mixed-child')){row('mixed-folder').querySelector('.cowriter-flowdoc-tree-chevron').click();await tick();}
  for(const id of ['mixed-child','mixed-base','mixed-doc'])await clickRow(id,{metaKey:true});
  row('mixed-folder').scrollIntoView({block:'center',behavior:'instant'});await tick();
  await context('mixed-base');groupDelete().click();await tick();
  await new Promise(resolve=>setTimeout(resolve,300));
};

async function runHoverProbe() {
  await closeMenu();
  if(TREE_WEB) {
    check(!row('d50').draggable,'Web has no internal move DND entry; ordinary rows unchanged');
    return;
  }
  const nodes=[
    {id:'hover-source',type:'document',children:[]},
    {id:'hover-folder',type:'folder',children:['hover-deep']},
    {id:'hover-deep',type:'document',parentId:'hover-folder',children:['hover-leaf']},
    {id:'hover-leaf',type:'document',parentId:'hover-deep',children:[]},
    {id:'hover-doc',type:'document',children:['hover-doc-child']},
    {id:'hover-doc-child',type:'document',parentId:'hover-doc',children:[]},
    {id:'hover-late',type:'folder',children:['hover-late-child']},
  ].map(n=>({...n,name:n.id,parentId:n.parentId||'root'}));
  data.push(...nodes);data[0].children.unshift(...nodes.filter(n=>n.parentId==='root').map(n=>n.id));await refresh();
  body().scrollTop=0;await tick();
  const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  let transfer;
  const start=async(id='hover-source')=>{transfer=new DataTransfer();row(id).dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer:transfer}));await tick();};
  const over=id=>{const el=row(id),r=el.getBoundingClientRect();el.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:transfer,clientX:r.left+60,clientY:r.top+r.height/2}));};
  const end=async()=>{row('hover-source').dispatchEvent(new DragEvent('dragend',{bubbles:true,dataTransfer:transfer}));await tick();};
  const isOpen=id=>row(id).querySelector('.cowriter-flowdoc-tree-chevron')?.getAttribute('aria-expanded')==='true';
  const fold=async id=>{if(isOpen(id)){row(id).querySelector('.cowriter-flowdoc-tree-chevron').click();await tick();}};
  transfer=new DataTransfer();transfer.items.add(new File(['probe'],'external.txt'));
  over('hover-folder');row('hover-folder').dispatchEvent(new MouseEvent('mouseover',{bubbles:true}));await sleep(750);
  check(!isOpen('hover-folder'),'ordinary hover and external file drag do not expand');
  await start();
  over('hover-folder');await sleep(220);check(!isOpen('hover-folder'),'short internal hover does not expand');
  const label=row('hover-folder').querySelector('.cowriter-flowdoc-tree-label');
  label.dispatchEvent(new DragEvent('dragleave',{bubbles:true,relatedTarget:row('hover-folder').querySelector('.cowriter-flowdoc-tree-icon')}));
  const labelRect=label.getBoundingClientRect();
  label.dispatchEvent(new DragEvent('dragleave',{bubbles:true,clientX:labelRect.left+5,clientY:labelRect.top+5}));
  over('hover-folder');await sleep(540);
  check(isOpen('hover-folder'),'700ms hover survives child boundary and repeated dragover');
  await fold('hover-folder');over('hover-folder');await sleep(750);
  check(!isOpen('hover-folder'),'same hover intent expands only once, never reopens manually folded target');await end();
  await start();over('hover-folder');await sleep(350);over('hover-doc');await sleep(400);
  check(!isOpen('hover-folder')&&!isOpen('hover-doc'),'changing rows cancels old deadline');await sleep(350);
  check(isOpen('hover-doc'),'document with child content auto-expands');await end();await fold('hover-doc');
  for(const action of ['leave','end','escape','close','drop']) {
    await start();over('hover-folder');await sleep(150);
    if(action==='leave')row('hover-folder').dispatchEvent(new DragEvent('dragleave',{bubbles:true,relatedTarget:document.body}));
    if(action==='end')await end();
    if(action==='drop')document.body.dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer:transfer}));
    if(action==='escape')document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
    if(action==='close')await render({open:false});
    await sleep(750);if(action==='close')await render({open:true});
    check(!isOpen('hover-folder'),action+' cancels pending hover');await end();
  }
  const beforeIllegalMoves=moveCalls.length;
  await clickRow('hover-folder');await start('hover-folder');over('hover-folder');await sleep(750);
  check(!isOpen('hover-folder'),'dragged node cannot auto-expand itself');
  row('hover-folder').querySelector('.cowriter-flowdoc-tree-chevron').click();await tick();
  over('hover-deep');await sleep(750);
  row('hover-deep').dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:transfer}));await tick();
  check(!isOpen('hover-deep')&&moveCalls.length===beforeIllegalMoves,'descendant target neither expands nor accepts drop');await fold('hover-folder');
  await clickRow('hover-source');await start();over('hover-folder');await sleep(750);over('hover-deep');await sleep(750);
  check(isOpen('hover-folder')&&isOpen('hover-deep')&&!!row('hover-leaf'),'parent expansion allows successive deeper document expansion');await end();
  await start();over('hover-late');await sleep(750);
  check(isOpen('hover-late'),'declared children allow expansion before child records arrive');
  data.push({id:'hover-late-child',type:'document',name:'Async child',parentId:'hover-late',children:[]});await refresh();
  check(!!row('hover-late-child'),'async refreshed child appears under already expanded target');await end();
  // Only plain document clicks above preview; isolate another hover for invariants.
  const stable={selection:chosen(),previews:previews.length,reveals:calls.length,top:body().scrollTop};
  await fold('hover-doc');await start();over('hover-doc');await sleep(750);await end();
  check(sameIds(chosen(),stable.selection)&&previews.length===stable.previews&&calls.length===stable.reveals&&near(body().scrollTop,stable.top),'hover changes neither selection preview reveal nor scroll position');
  await fold('hover-doc');await start();over('hover-doc');
  root.render(null);await tick();await sleep(750);await render({});await tick();
  check(!isOpen('hover-doc'),'unmount cancels hover; remount preserves prior collapsed state');
}

window.prepareHoverVisual=async()=>{
  await closeMenu();
  if(cancelDelete()){cancelDelete().click();await tick();}
  document.documentElement.dataset.theme='dark';
  for(const id of ['hover-deep','hover-folder']) {
    const arrow=row(id)?.querySelector('.cowriter-flowdoc-tree-chevron');
    if(arrow?.getAttribute('aria-expanded')==='true'){arrow.click();await tick();}
  }
  await clickRow('hover-source');body().scrollTop=0;await tick();
  const transfer=new DataTransfer();
  row('hover-source').dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer:transfer}));await tick();
  const target=row('hover-folder'),r=target.getBoundingClientRect();
  target.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:transfer,clientX:r.left+60,clientY:r.top+r.height/2}));
  await new Promise(resolve=>setTimeout(resolve,150));
};
