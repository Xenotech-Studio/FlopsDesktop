// 真实 Chromium FileList + CDP 点击/文件选择；本地 HTTP 接收上传，不访问用户服务。
// node scripts/test-chat-file-picker.cjs [desktop|web] [development|production]
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const webpack = require('webpack');
const babel = require('@babel/core');
const host = process.argv[2] || 'desktop';
const mode = process.argv[3] || 'development';
if (!['desktop', 'web'].includes(host) || !['development', 'production'].includes(mode)) throw Error('invalid host/mode');
const root = path.resolve(__dirname, '..');
const hostRoot = host === 'web' ? path.resolve(root, '../FlopsWeb') : root;
const out = fs.mkdtempSync(path.join(os.tmpdir(), `flops-picker-${host}-`));
const source = fs.readFileSync(path.join(hostRoot, host === 'desktop' ? 'src/components/ComposerAttachWithFlowdoc.jsx' : 'src/pages/Chat.jsx'), 'utf8');
const handlerName = host === 'desktop' ? 'onLocal' : 'onComposerPickLocalFiles';
let handler, button;
babel.traverse(babel.parseSync(source, {filename: 'composer.jsx'}), {
  VariableDeclarator(p) { if (p.node.id.name === handlerName) handler = source.slice(p.node.start, p.node.end); },
  JSXElement(p) {
    if (p.node.openingElement.name.name === 'button' && source.slice(p.node.start, p.node.end).includes(handlerName + '();')) button = source.slice(p.node.start, p.node.end);
  },
});
if (!handler || !button) throw Error('production upload entry not found');
fs.writeFileSync(path.join(out, 'entry.jsx'), `
import React, {useCallback, useState} from '${root}/node_modules/react';
import {createRoot} from '${root}/node_modules/react-dom/client';
import {Upload} from '${root}/node_modules/lucide-react';
import {useChatImageAttachments} from '${hostRoot}/src/utils/chatImageAttachments.js';
function App() {
  const api = useChatImageAttachments({getServerBaseUrl: () => location.origin});
  const {attachmentInputRef, handleAttachmentSelected, handleAttachmentFiles, handlePickAttachments} = api;
  const [menuOpen,setMenuOpen] = useState(false);
  const setComposerAttachMenuOpen = setMenuOpen;
  const ${handler};
  window.pending = api.pendingAttachments;
  window.clearPending = api.clearPendingAttachments;
  return <main onDrop={e => {e.preventDefault();handleAttachmentFiles(e.dataTransfer.files)}} onDragOver={e => e.preventDefault()} onPaste={e => {e.preventDefault();handleAttachmentFiles(e.clipboardData.files)}}>
    <input type="file" multiple ref={attachmentInputRef} style={{display:'none'}} onChange={e => {window.selection={before:e.target.files.length};handleAttachmentSelected(e);window.selection.after=e.target.files.length}} />
    <button id="plus" onClick={() => setMenuOpen(v => !v)}>添加附件</button>
    {menuOpen && <div role="menu">${button}</div>}
    <button id="direct" onClick={handlePickAttachments}>直接选择（hook 回归入口）</button>
    <pre>{JSON.stringify(api.pendingAttachments.map(({name,status,kind,error}) => ({name,status,kind,error})))}</pre>
  </main>;
}
createRoot(document.getElementById('root')).render(<App/>);
`);
fs.writeFileSync(path.join(out, 'index.html'), '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="bundle.js"></script>');
const base = require('../config/webpack.config.js');
webpack({...base, mode, entry:path.join(out,'entry.jsx'), output:{path:out,filename:'bundle.js'}, plugins:[],
  resolve:{...base.resolve,alias:{...base.resolve.alias,react:path.join(root,'node_modules/react'),'react-dom':path.join(root,'node_modules/react-dom')}},
  resolveLoader:{modules:[path.join(root,'node_modules')]}, devtool:false}, (error,stats)=>{
  if(error || stats.hasErrors()){console.error(error || stats.toString({all:false,errors:true}));process.exitCode=1;return;}
  console.log('Artifacts:',out);
  const child=spawn(require('electron'),[path.join(__dirname,'fixtures/chat-file-picker-electron.cjs'),out,host],{stdio:'inherit'});
  child.on('exit',code=>{process.exitCode=code===0?0:1});
});
