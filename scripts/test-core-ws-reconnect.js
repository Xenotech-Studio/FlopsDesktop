// Launch only an isolated test harness; never connect to the user's core/profile.
const { app } = require('electron');
const { spawn } = require('node:child_process');
const path = require('node:path');
const profile = app.commandLine.getSwitchValue('user-data-dir');
if (!profile.startsWith('/tmp/flops-probe-')) throw Error('isolated profile required');
app.setPath('userData', profile);
app.whenReady().then(() => {
  const child = spawn(process.env.PROBE_PYTHON || 'python3', ['-m', 'unittest', 'python_core.tests.test_executor_reconnect', '-v'], {
    cwd: path.resolve(__dirname, '..'), stdio: 'inherit',
  });
  child.on('error', error => { console.error(error); app.exit(1); });
  child.on('exit', code => app.exit(Number.isInteger(code) ? code : 1));
});
