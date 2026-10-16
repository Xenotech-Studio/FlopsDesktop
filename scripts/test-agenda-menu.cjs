// 真实日程组件的隔离 Electron 验证；沿用禁止网络的测试宿主。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { spawnSync } = require('node:child_process');
const webpack = require('webpack');
const root = path.resolve(__dirname, '..');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-agenda-'));
fs.writeFileSync(path.join(out, 'entry.js'), `import { runAgendaTests } from '${root}/src/flowtask-core/tests/agendaMenu.browser.jsx'; window.run = runAgendaTests;`);
fs.writeFileSync(path.join(out, 'index.html'), '<meta charset="utf-8"><script src="bundle.js"></script>');
const base = require('../config/webpack.config.js');
webpack({ ...base, mode: 'development', entry: path.join(out, 'entry.js'), output: { path: out, filename: 'bundle.js' }, plugins: [], resolveLoader: { modules: [path.join(root, 'node_modules')] }, devtool: 'source-map', optimization: { minimize: false } }, (error, stats) => {
  if (error || stats.hasErrors()) { console.error(error || stats.toString({all:false,errors:true})); process.exitCode = 1; return; }
  console.log('Artifacts:', out);
  const child = spawnSync(require('electron'), [path.join(__dirname, 'fixtures/overlay-events-electron.cjs'), out], { stdio: 'inherit', timeout: 60000 });
  process.exitCode = child.status === 0 ? 0 : 1;
});
