const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const webpack = require('webpack');

const root = path.resolve(__dirname, '..');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-draft-electron-'));
fs.writeFileSync(path.join(out, 'entry.jsx'), `
import React, {useEffect, useRef, useState} from ${JSON.stringify(path.join(root, 'node_modules/react'))};
import {createRoot} from ${JSON.stringify(path.join(root, 'node_modules/react-dom/client'))};
import MiniSlateComposer from ${JSON.stringify(path.join(root, 'src/components/MiniSlateComposer.jsx'))};
import PendingImageAttachmentsRow from ${JSON.stringify(path.join(root, 'src/components/PendingImageAttachmentsRow.jsx'))};
import {createComposerDraft, restoreComposerDraft} from ${JSON.stringify(path.join(root, 'src/utils/composerDraft.js'))};
import ${JSON.stringify(path.join(root, 'src/app.css'))};
const refData={key:'flowdoc_full:d1',kind:'flowdoc_full',title:'设计稿',mention_text:'@设计稿',content_md:'body',source:{doc_id:'d1'}};
const original=createComposerDraft({document:[{type:'paragraph',children:[{text:'前 '},{type:'ref-pill',refKey:refData.key,mention:'@设计稿',title:'设计稿',kind:'flowdoc_full',children:[{text:''}]},{text:' 后'}]}],refs:[refData],attachments:[{id:'img',name:'pic.png',kind:'image',mimeType:'image/png',status:'ready',cosUrl:'https://example.test/pic.png'},{id:'file',name:'spec.pdf',kind:'file',mimeType:'application/pdf',status:'error',error:'上传失败'}]});
const restored=restoreComposerDraft(JSON.parse(JSON.stringify(original)));
function App(){const composer=useRef(null);const [snapshot,setSnapshot]=useState(null);useEffect(()=>{composer.current.setDraftDocument(restored.document);requestAnimationFrame(()=>{window.probeResult={text:composer.current.getText(),keys:composer.current.getRefKeys(),pillCount:document.querySelectorAll('[data-slate-node="element"]').length,imageCount:document.querySelectorAll('.attachment-chip-image:not(.attachment-chip-file)').length,fileCount:document.querySelectorAll('.attachment-chip-file').length,errorCount:document.querySelectorAll('.attachment-thumb-badge--err').length};});},[]);return <main><MiniSlateComposer ref={composer} onChange={setSnapshot}/><PendingImageAttachmentsRow items={restored.attachments} onRemove={()=>{}}/><pre>{snapshot?.text}</pre></main>}
createRoot(document.getElementById('root')).render(<App/>);`);
fs.writeFileSync(path.join(out, 'index.html'), '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="bundle.js"></script>');
fs.writeFileSync(path.join(out, 'electron.cjs'), `
const {app,BrowserWindow}=require('electron');
app.whenReady().then(async()=>{const w=new BrowserWindow({show:false,width:900,height:700});await w.loadFile(${JSON.stringify(path.join(out, 'index.html'))});for(let i=0;i<100;i++){const r=await w.webContents.executeJavaScript('window.probeResult||null');if(r){if(r.text!=='前 @设计稿 后'||r.keys[0]!=='flowdoc_full:d1'||r.imageCount!==1||r.fileCount!==1||r.errorCount!==1)throw Error(JSON.stringify(r));console.log('electron composer draft restore:',JSON.stringify(r));app.exit(0);return;}await new Promise(resolve=>setTimeout(resolve,50));}throw Error('probe timeout')}).catch(e=>{console.error(e);app.exit(1)});`);
const base = require('../config/webpack.config.js');
webpack({...base,mode:'development',devtool:false,entry:path.join(out,'entry.jsx'),output:{path:out,filename:'bundle.js'},plugins:[],optimization:{minimize:false}},(error,stats)=>{
  if(error||stats.hasErrors()){console.error(error||stats.toString({all:false,errors:true}));process.exitCode=1;return;}
  const result=spawnSync(path.join(root,'node_modules/.bin/electron'),[path.join(out,'electron.cjs'),`--user-data-dir=${path.join(out,'profile')}`],{stdio:'inherit'});
  process.exitCode=result.status??1;
});
