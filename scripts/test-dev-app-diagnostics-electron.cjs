'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

if (process.versions.electron) {
  const { app } = require('electron');
  const expected = process.argv.includes('--expect-presentation-diagnostics');
  assert.equal(app.commandLine.hasSwitch('cobrowser-presentation-diagnostics'), expected);
  assert.equal(app.commandLine.hasSwitch('remote-debugging-port'), false);
  console.log(JSON.stringify({ electronMain: true, presentationDiagnostics: expected, windowCount: 0 }));
  app.exit(0);
} else {
  const { developmentSwitches, PRESENTATION_DIAGNOSTICS_ENV } = require('./dev-app.cjs');
  const electron = path.join(__dirname, '..', 'node_modules', '.bin', process.platform === 'win32' ? 'electron.cmd' : 'electron');
  const run = (enabled) => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-probe-dev-argv-'));
    const args = [__filename, `--user-data-dir=${profile}`];
    if (enabled) args.push('--expect-presentation-diagnostics');
    args.push(...developmentSwitches(enabled ? { [PRESENTATION_DIAGNOSTICS_ENV]: '1' } : {}));
    const result = spawnSync(electron, args, {
      cwd: path.join(__dirname, '..'),
      encoding: 'utf8',
      shell: process.platform === 'win32',
      timeout: 30000,
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    return result.stdout.trim();
  };
  const disabled = run(false);
  const enabled = run(true);
  assert.match(disabled, /"presentationDiagnostics":false/);
  assert.match(enabled, /"presentationDiagnostics":true/);
  console.log(JSON.stringify({ pass: true, disabled, enabled }));
}
