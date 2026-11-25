// Real ChatConversationPanel instances in isolated Electron renderers. Exercises native mouse drag,
// mounted-session switching, per-window layout caps, refresh hydration and cross-window propagation.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const webpack = require('webpack');
const webpackConfig = require('../config/webpack.config');

const root = path.resolve(__dirname, '..');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-chat-width-sync-'));
fs.writeFileSync(path.join(out, 'entry.jsx'), `
import React from 'react';
import {createRoot} from 'react-dom/client';
import Panel from ${JSON.stringify(path.join(root, 'src/components/ChatConversationPanel.jsx'))};
${['app.css', 'flops-chat-ui/chat-ui.css', 'cowriter-desktop.css', 'theme-desktop.css', 'components/conversation-sidebar.css'].map((x) => `import ${JSON.stringify(path.join(root, 'src', x))};`).join('\n')}
window.fetch=async(url)=>({ok:true,json:async()=>{const raw=String(url);const id=decodeURIComponent((raw.split('/item/')[1]||'').split('?')[0]);return{ok:true,item:{id,type:id.includes('flow')?'flowbase':'document',name:id,meta:{}},projects:[],sessions:[],items:[]}}});
window.WebSocket=class{static OPEN=1;constructor(){this.readyState=1;queueMicrotask(()=>this.onopen?.())}addEventListener(){}removeEventListener(){}send(){}close(){this.readyState=3}};
const layouts={
  normal:{active_mode:'cowriter',cowriter:{doc_ids:['doc-normal'],active_doc_id:'doc-normal'}},
  flow:{active_mode:'cowriter',cowriter:{doc_ids:['doc-flow'],active_doc_id:'doc-flow'}},
  xwide:{active_mode:'coplanner',coplanner:{project_ids:['project-one'],active_project_id:'project-one'}},
  sibling:{active_mode:'cowriter',cowriter:{doc_ids:['doc-sibling'],active_doc_id:'doc-sibling'}},
};
const api={getConversation:async(id)=>({conversation:{id,title:id,messages:[],cowriter_layout:layouts[id],cowriter_layout_seq:1}}),getComposerDraft:async()=>'',saveComposerDraft:async()=>{}};
const session={access_token:'probe',server_base_url:'https://probe.invalid',device_id:'probe-device'};
function App(){const [active,setActive]=React.useState('normal');window.selectPanel=setActive;return <div className="app app-content" style={{height:'100vh'}}>{Object.keys(layouts).map(id=><div key={id} data-panel={id} style={{display:id===active?'flex':'none',height:'100%',minHeight:0,flexDirection:'column'}}><Panel panelId={id} isActive={id===active} initialCowriterLayout={layouts[id]} session={session} coreApi={api} effectiveModelOptions={[]} selectedModel="test" selectedModelLabel="Test" showTokenUsageInChat={false} onError={console.error}/></div>)}</div>}
createRoot(document.getElementById('root')).render(<App/>);
`);
fs.writeFileSync(path.join(out, 'index.html'), '<!doctype html><meta charset="utf-8"><style>html,body,#root{margin:0;width:100%;height:100%;overflow:hidden}</style><div id="root"></div><script src="bundle.js"></script>');
fs.copyFileSync(path.join(__dirname, 'fixtures/chat-width-sync-electron.cjs'), path.join(out, 'electron.cjs'));

webpack({ ...webpackConfig, mode: 'development', devtool: false, entry: path.join(out, 'entry.jsx'), output: { path: out, filename: 'bundle.js' }, plugins: [], optimization: { minimize: false } }, (error, stats) => {
  if (error || stats.hasErrors()) {
    console.error(error || stats.toString({ all: false, errors: true }));
    process.exitCode = 1;
    return;
  }
  const result = spawnSync(path.join(root, 'node_modules/.bin/electron'), [path.join(out, 'electron.cjs'), `--user-data-dir=${path.join(out, 'profile')}`, `--probe-root=${root}`], { stdio: 'inherit' });
  process.exitCode = result.status ?? 1;
});
