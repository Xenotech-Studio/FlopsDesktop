// 隔离 Electron：运行共享事件契约及真实迁移调用配置；不连接用户服务。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { spawnSync } = require('node:child_process');
const webpack = require('webpack'), babel = require('@babel/core');
const root = path.resolve(__dirname, '..');
const files = ['cocoder-ui-core/components/CocoderFileTree.jsx', 'components/CowriterFlowDocTreeSidebar.jsx', 'cocoder-ui-core/components/SelectionFloatMenu.jsx', 'flops-chat-ui/ToolBlock/cards/ExecCommandCard.jsx', 'cocoder-ui-core/git-util-ui-core/components/GitGraphCanvas.jsx', 'flowtask-core/sidebar/TaskInspectorSidebar.jsx', 'flowdoc-editor-core/FileDownloadControl.jsx'];
const migrations = [];
for (const file of files) {
  const source = fs.readFileSync(path.join(root, 'src', file), 'utf8');
  babel.traverse(babel.parseSync(source, { filename: 'overlay.jsx' }), { CallExpression(p) {
    if (p.node.callee.name === 'useOverlayEvents') { const arg = p.node.arguments[0]; migrations.push({ file, line: arg.loc.start.line, options: source.slice(arg.start, arg.end) }); }
  }});
}
if (migrations.length !== 10) throw Error('Expected 10 migrations, got '+migrations.length);
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-overlay-'));
fs.writeFileSync(path.join(out, 'entry.js'), `import {runOverlayTests} from '${root}/src/cocoder-ui-core/git-util-ui-core/tests/overlayEvents.browser.js'; window.run = () => runOverlayTests(${JSON.stringify(migrations)});`);
fs.writeFileSync(path.join(out, 'index.html'), '<meta charset="utf-8"><script src="bundle.js"></script>');
const base = require('../config/webpack.config.js');
webpack({ ...base, mode: 'development', entry: path.join(out, 'entry.js'), output: { path: out, filename: 'bundle.js' }, plugins: [], resolveLoader: { modules: [path.join(root, 'node_modules')] }, devtool: 'source-map', optimization: { minimize: false } }, (error, stats) => {
  if (error || stats.hasErrors()) { console.error(error || stats.toString({all:false,errors:true})); process.exitCode = 1; return; }
  console.log('Artifacts:', out);
  const child = spawnSync(require('electron'), [path.join(__dirname, 'fixtures/overlay-events-electron.cjs'), out], { stdio: 'inherit', timeout: 30000 });
  process.exitCode = child.status === 0 ? 0 : 1;
});
