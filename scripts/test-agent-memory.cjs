// 真实设置组件在隐藏 Electron 窗口中运行，以手动完成的请求验证渐进渲染和竞态。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const webpack = require('webpack');
const root = path.resolve(__dirname, '..');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-agent-memory-'));
fs.writeFileSync(path.join(out, 'index.html'), '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="bundle.js"></script>');
fs.writeFileSync(path.join(out, 'electron.cjs'), `
const { app, BrowserWindow } = require('electron');
app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const win = new BrowserWindow({show:false, webPreferences:{backgroundThrottling:false}});
  await win.loadFile(${JSON.stringify(path.join(out, 'index.html'))});
  console.log(await win.webContents.executeJavaScript('window.runTests()'));
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
`);
const config = require('../config/webpack.config.js');
webpack({ ...config, mode:'development', entry:path.join(__dirname, 'fixtures/agent-memory.jsx'),
  output:{path:out,filename:'bundle.js'}, devtool:false,
  plugins:config.plugins.filter((plugin) => plugin.constructor.name !== 'HtmlWebpackPlugin'),
}, (error, stats) => {
  if (error || stats.hasErrors()) { console.error(error || stats.toString()); process.exitCode=1; return; }
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const run = spawnSync(require('electron'), [path.join(out, 'electron.cjs')], {env,stdio:'inherit',timeout:60000});
  fs.rmSync(out, {recursive:true,force:true});
  process.exitCode = run.status ?? 1;
});
