// Small isolated Electron renderer; no user profile, system clipboard or server access.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const webpack = require('webpack');
const root = path.resolve(__dirname, '..');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-paste-'));
const base = require('../config/webpack.config');
const baseline = process.argv.includes('--baseline');
const plugins = [];
if (baseline) {
  const source = execFileSync('git', ['show', '2782f63:src/components/MiniSlateComposer.jsx'], { cwd: root, encoding: 'utf8' })
    .replaceAll('../', root.replaceAll('\\', '/') + '/src/');
  fs.writeFileSync(path.join(out, 'baseline.jsx'), source);
  plugins.push(new webpack.NormalModuleReplacementPlugin(/MiniSlateComposer\.jsx$/, path.join(out, 'baseline.jsx')));
}
webpack({ ...base, mode: 'development', devtool: false,
  entry: path.join(__dirname, 'fixtures/flowdoc-paste.jsx'),
  output: { path: out, filename: 'bundle.js' }, plugins,
  optimization: { minimize: false }, parallelism: 1,
}, (err, stats) => {
  if (err || stats.hasErrors()) { console.error(err || stats.toString('errors-only')); process.exitCode = 1; return; }
  fs.writeFileSync(path.join(out, 'index.html'), '<meta charset="utf-8"><div id="root"></div><script src="bundle.js"></script>');
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require('electron'), [path.join(__dirname, 'fixtures/flowdoc-paste-electron.cjs'), out,
    '--user-data-dir=' + path.join(out, 'profile'), ...(baseline ? ['--baseline'] : [])], { env, stdio: 'inherit', windowsHide: true });
  child.on('exit', code => { process.exitCode = code ?? 1; });
});
