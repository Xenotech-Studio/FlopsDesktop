// 隔离 Electron/CDP 回归：不连接用户服务、不发送真实消息。
// node scripts/test-chat-performance.cjs [development|production] [desktop|web]
// 固定 260 条消息、43 个面板订阅、3 个协同编辑器；报告/trace 留在输出临时目录。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const mode = process.argv[2] || 'development';
const host = process.argv[3] || 'desktop';
if (!['development', 'production'].includes(mode) || !['desktop', 'web'].includes(host)) throw Error('invalid mode/host');
const webpack = require('webpack');
const babel = require('@babel/core');
const base = require('../config/webpack.config.js');
const out = fs.mkdtempSync(path.join(os.tmpdir(), `flops-performance-${host}-${mode}-`));
const source = fs.readFileSync(path.join(root, 'src/components/ChatConversationPanel.jsx'), 'utf8');
let loadOlder;
babel.traverse(babel.parseSync(source, { filename: 'panel.jsx' }), {
  VariableDeclarator(p) {
    if (p.node.id.name === 'loadOlderMessages') loadOlder = source.slice(p.node.init.start, p.node.init.end);
  },
});
if (!loadOlder) throw Error('loadOlderMessages not found');
const hostRoot = host === 'web' ? path.resolve(root, '../FlopsWeb') : root;
let entry = fs.readFileSync(path.join(__dirname, 'fixtures/chat-performance.jsx'), 'utf8')
  .replaceAll('__DESKTOP_ROOT__', root).replace('__PANEL_LOAD_OLDER__', loadOlder);
if (host === 'web') entry = entry.replace(root + '/src/flowdoc-editor-core/Editor.jsx', hostRoot + '/src/flowdoc-editor-core/Editor.jsx').replaceAll(root + '/node_modules/', hostRoot + '/node_modules/');
fs.writeFileSync(path.join(out, 'entry.jsx'), entry);
fs.writeFileSync(path.join(out, 'index.html'), '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="bundle.js"></script>');
const config = {
  ...base, mode, entry: path.join(out, 'entry.jsx'), output: { path: out, filename: 'bundle.js' },
  plugins: base.plugins.filter(p => p.constructor.name === 'NormalModuleReplacementPlugin'),
  resolve: { ...base.resolve, modules: [path.join(hostRoot, 'node_modules'), path.join(root, 'node_modules')],
    alias: { ...base.resolve.alias, '@': path.join(hostRoot, 'src'),
      react: path.join(hostRoot, 'node_modules/react'), 'react-dom': path.join(hostRoot, 'node_modules/react-dom'),
      yjs: path.join(hostRoot, 'node_modules/yjs'), slate: path.join(hostRoot, 'node_modules/slate'),
      'slate-react': path.join(hostRoot, 'node_modules/slate-react'), 'slate-dom': path.join(hostRoot, 'node_modules/slate-dom'),
      '@slate-yjs/core': path.join(hostRoot, 'node_modules/@slate-yjs/core') } },
  resolveLoader: { modules: [path.join(root, 'node_modules')] },
  devtool: 'source-map', optimization: { minimize: false },
};
webpack(config, (error, stats) => {
  if (error || stats.hasErrors()) { console.error(error || stats.toString({ all: false, errors: true })); process.exitCode = 1; return; }
  const electron = require('electron');
  console.log('Artifacts:', out);
  for (const scenario of (process.argv[4] ? [process.argv[4]] : ['list', 'runtime', 'editors', 'ready'])) {
    const child = spawnSync(electron, [path.join(__dirname, 'fixtures/chat-performance-electron.cjs'), out, scenario, scenario], { stdio: 'inherit', timeout: 90000 });
    if (child.status !== 0) { process.exitCode = 1; return; }
  }
});
