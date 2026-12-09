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
import ${JSON.stringify(path.join(root, 'src/theme-desktop.css'))};
const root = createRoot(document.getElementById('root'));
window.metaRequests = 0;
const coreApi = {getConversationMeta: async () => { window.metaRequests++; }};
window.renderCase = (conversation, edge = false) => {
  flushSync(() => root.render(<Card key={conversation.id} conversation={conversation} coreApi={coreApi} tasks={[]} now={Date.now()}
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
  for (const theme of ['light', 'dark']) {
    const states = [
      ['encrypted', {encrypted: true, locked_reason: 'missing_key'}, 'shield-check', '端到端加密'],
      ['plain', {encrypted: false}, 'shield-off', '未端到端加密'],
      ['missing', {}, null, null],
      ['malformed', {encrypted: 'false'}, null, null],
    ];
    for (const [name, state, iconName, label] of states) {
      const conversation = {id: theme + '-' + name, title: '很长的对话标题'.repeat(30), ...state};
      const metrics = await win.webContents.executeJavaScript(\`(() => {
        document.documentElement.dataset.theme = '\${theme}';
        window.renderCase(\${JSON.stringify(conversation)});
        const card = document.querySelector('.conversation-tab-hover-card');
        const title = card.querySelector('.conversation-tab-hover-title-text');
        const status = card.querySelector('.conversation-tab-hover-encryption');
        const icon = status?.querySelector('svg');
        return {
          ellipsis: getComputedStyle(title).textOverflow,
          clipped: title.scrollWidth > title.clientWidth,
          icon: icon?.getAttribute('class'),
          width: icon?.getBoundingClientRect().width,
          strokeWidth: icon?.getAttribute('stroke-width'),
          centerOffset: icon && (icon.getBoundingClientRect().top + icon.getBoundingClientRect().bottom
            - title.getBoundingClientRect().top - title.getBoundingClientRect().bottom) / 2,
          gap: status && status.getBoundingClientRect().left - title.getBoundingClientRect().right,
          statusText: status?.textContent.trim(),
          statusHeight: status?.getBoundingClientRect().height,
          statusColor: status && getComputedStyle(status).color,
          color: icon && getComputedStyle(icon).stroke,
          cardColor: getComputedStyle(card).color,
          metaColor: getComputedStyle(card.querySelector('.conversation-tab-hover-meta')).color,
          label: card.getAttribute('aria-label').split('，')[1],
        };
      })()\`);
      assert.equal(metrics.ellipsis, 'ellipsis');
      assert.equal(metrics.clipped, true);
      assert.equal(metrics.label, label ?? undefined);
      if (iconName) {
        assert.ok(metrics.icon.split(' ').includes('lucide-' + iconName), metrics.icon);
        assert.equal(metrics.width, 12);
        assert.equal(metrics.strokeWidth, '2.25');
        assert.ok(Math.abs(metrics.centerOffset + 1) < 0.1);
        assert.equal(metrics.gap, 6);
        assert.equal(metrics.statusText, state.encrypted ? '已加密' : '未加密');
        assert.equal(metrics.statusHeight, 12);
        assert.equal(metrics.color, metrics.statusColor);
        assert.equal(metrics.color, metrics.metaColor);
        assert.notEqual(metrics.color, metrics.cardColor);
        await new Promise(resolve => setTimeout(resolve, 100));
        fs.writeFileSync(${JSON.stringify(out)} + '/' + theme + '-' + name + '.png', (await win.webContents.capturePage()).toPNG());
      } else {
        assert.equal(metrics.icon, undefined);
        assert.equal(metrics.statusText, undefined);
      }
    }
  }
  const snapshots = await win.webContents.executeJavaScript(\`[
    {id:'restoring', title:'恢复中'},
    {id:'restoring', title:'恢复中', encrypted:true},
    {id:'restoring', title:'恢复中', encrypted:false},
    {id:'other', title:'其他', encrypted:true},
    {id:'unknown', title:'未知'},
  ].map(conversation => {
    window.renderCase(conversation);
    return document.querySelector('.conversation-tab-hover-card').getAttribute('aria-label');
  })\`);
  assert.deepEqual(snapshots, ['恢复中详情', '恢复中详情，端到端加密', '恢复中详情，未端到端加密', '其他详情，端到端加密', '未知详情']);
  assert.equal(await win.webContents.executeJavaScript('window.metaRequests'), 0);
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
  const run = spawnSync(require('electron'), [path.join(out,'electron.cjs'), `--user-data-dir=${path.join(out, 'profile')}`], {env,stdio:'inherit'});
  process.exitCode = run.status ?? 1;
});
