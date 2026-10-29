// 隔离输入探针；不访问用户服务。可传入缓存的 Electron 可执行文件路径。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const webpack = require('webpack');
const root = path.resolve(__dirname, '..');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-composer-'));
const entry = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import Composer from '${root.replaceAll('\\', '/')}/src/components/MiniSlateComposer.jsx';
import * as diag from '${root.replaceAll('\\', '/')}/src/lib/composerPerfDebug.js';
import {usesSoftwareCompositing} from '${root.replaceAll('\\', '/')}/src/lib/composerRendering.js';
import '${root.replaceAll('\\', '/')}/src/app.css';
import '${root.replaceAll('\\', '/')}/src/composer-software-rendering.css';
window.diag=diag; window.usesSoftwareCompositing=usesSoftwareCompositing;
createRoot(document.getElementById('root')).render(<div style={{width:768,margin:'40px auto'}}>
<div style={{height:600,overflow:'auto'}}>{Array.from({length:39},(_,i)=><p key={i}>Message {i}: isolated composer fixture</p>)}</div>
<div className="composer-centered"><div className="composer-pill"><Composer ref={value=>window.composer=value} onChange={()=>{}} /></div></div>
<div className="slash-skill-menu" style={{position:'relative',bottom:'auto',marginTop:12}}>Skill menu preview</div>
</div>);
`;
fs.writeFileSync(path.join(out, 'entry.jsx'), entry);
fs.writeFileSync(path.join(out, 'index.html'), '<meta charset="utf-8"><div id="root"></div><script src="bundle.js"></script>');
const base = require('../config/webpack.config');
webpack({...base, mode:'production', entry:path.join(out,'entry.jsx'), output:{path:out,filename:'bundle.js'},
  plugins:[], resolveLoader:{modules:[path.join(root,'node_modules')]}, optimization:{minimize:false}}, (err,stats)=>{
  if(err || stats.hasErrors()) {console.error(err || stats.toString({all:false,errors:true}));process.exitCode=1;return;}
  console.log('Artifacts:',out);
  const electron = process.argv[2] || require('electron');
  const env={...process.env}; delete env.ELECTRON_RUN_AS_NODE;
  for(const mode of ['hardware','software']) {
    const result=spawnSync(electron,[path.join(__dirname,'fixtures/composer-rendering-electron.cjs'),out,mode],{env,stdio:'inherit',timeout:60000});
    if(result.status!==0){process.exitCode=1;return;}
  }
});
