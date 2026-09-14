// node scripts/test-conversation-hover-card.cjs /path/to/backend-generated-fixtures.json
// 使用真实组件和 app.css，在隐藏 Electron 窗口中检查布局并保存截图。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const webpack = require('webpack');
const root = path.resolve(__dirname, '..');
const fixtures = JSON.parse(fs.readFileSync(process.argv[2] || path.join(__dirname, 'fixtures/conversation-hover.json'), 'utf8'));
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-hover-'));
fs.writeFileSync(path.join(out, 'entry.jsx'), `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import Card from ${JSON.stringify(path.join(root, 'src/components/ConversationTabHoverCard.jsx'))};
import ${JSON.stringify(path.join(root, 'src/app.css'))};
const root = createRoot(document.getElementById('root'));
window.renderCase = (conversation, edge = false) => {
  flushSync(() => root.render(<Card conversation={conversation} tasks={[]} now={Date.now()}
    style={{left: edge ? 790 : 24, top: edge ? 590 : 64}} />));
};
`);
fs.writeFileSync(path.join(out, 'index.html'), '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="bundle.js"></script>');
fs.writeFileSync(path.join(out, 'electron.cjs'), `
const {app, BrowserWindow} = require('electron');
const fs = require('fs');
const assert = require('assert/strict');
app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const win = new BrowserWindow({show:false, width:800, height:600, webPreferences:{backgroundThrottling:false}});
  await win.loadFile(${JSON.stringify(path.join(out, 'index.html'))});
  const cases = ${JSON.stringify(fixtures)};
  cases.push({...cases[2], id:'legacy-json', preview:'{"ok": true, "command": "' + 'x'.repeat(80) + '…'});
  const results = [];
  for (const c of cases) {
    await win.webContents.executeJavaScript('window.renderCase(' + JSON.stringify(c) + ')');
    const m = await win.webContents.executeJavaScript(\`new Promise(resolve => requestAnimationFrame(() => {
      const card = document.querySelector('.conversation-tab-hover-card');
      const rect = card.getBoundingClientRect();
      const last = card.lastElementChild.getBoundingClientRect();
      const css = getComputedStyle(card);
      const preview = card.querySelector('.conversation-tab-hover-preview');
      resolve({width:rect.width, height:rect.height, blank:rect.bottom-last.bottom-parseFloat(css.paddingBottom)-parseFloat(css.borderBottomWidth),
        bottom:css.bottom, text:card.innerText, preview:preview?.textContent || '', previewHeight:preview?.getBoundingClientRect().height || 0});
    }))\`);
    assert.ok(Math.abs(m.blank) < 1, JSON.stringify(m));
    assert.ok(!m.text.includes('"ok"'), m.text);
    if (c.id === 'tool-result' || c.id === 'normal-text') assert.equal(m.preview, c.preview);
    else assert.equal(m.previewHeight, 0);
    assert.ok(m.previewHeight <= 34);
    await new Promise(resolve => setTimeout(resolve, 100));
    fs.writeFileSync(${JSON.stringify(out)} + '/' + c.id + '.png', (await win.webContents.capturePage()).toPNG());
    results.push({id:c.id, ...m});
  }
  assert.ok(results[1].height > results[2].height);
  await win.webContents.executeJavaScript('window.renderCase(' + JSON.stringify(cases[1]) + ', true)');
  const edge = await win.webContents.executeJavaScript(\`new Promise(resolve => requestAnimationFrame(() => {
    const r = document.querySelector('.conversation-tab-hover-card').getBoundingClientRect();
    resolve({right:r.right,bottom:r.bottom});
  }))\`);
  assert.ok(edge.right <= 792 && edge.bottom <= 592, JSON.stringify(edge));
  console.log(JSON.stringify({out:${JSON.stringify(out)}, results, edge}, null, 2));
  app.exit(0);
}).catch(e => {console.error(e);app.exit(1);});
`);
webpack({mode:'development', entry:path.join(out,'entry.jsx'), output:{path:out,filename:'bundle.js'},
  resolve:{modules:[path.join(root,'node_modules')]}, resolveLoader:{modules:[path.join(root,'node_modules')]},
  module:{rules:[{test:/\.jsx$/,use:{loader:'babel-loader',options:{presets:[require.resolve('@babel/preset-react')]}}},
    {test:/\.css$/,use:['style-loader','css-loader']}]}, devtool:false}, (error, stats) => {
  if (error || stats.hasErrors()) { console.error(error || stats.toString()); process.exitCode=1; return; }
  const env = {...process.env}; delete env.ELECTRON_RUN_AS_NODE;
  const run = spawnSync(require('electron'), [path.join(out,'electron.cjs')], {env,stdio:'inherit'});
  process.exitCode = run.status ?? 1;
});
