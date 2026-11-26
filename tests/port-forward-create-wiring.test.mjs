import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const ports = await readFile(new URL('../src/components/CocoderPorts.jsx', import.meta.url), 'utf8');
const preload = await readFile(new URL('../bridge/preload.js', import.meta.url), 'utf8');
const control = await readFile(new URL('../main/portForwardControl.js', import.meta.url), 'utf8');

test('create form has two numeric ports separated by an arrow and an advisory placeholder', () => {
  assert.match(ports, /aria-label="源机端口"/);
  assert.match(ports, /aria-label="本机端口"/);
  assert.match(ports, /<ArrowRight className="port-forward-form-arrow"/);
  assert.match(ports, /placeholder=\{suggestedPort \|\| "本机端口"\}/);
  assert.match(ports, /setTargetPort\(e\.target\.value/);
});

test('remote creation exports then imports and compensates every failed post-export path', () => {
  const exportAt = ports.indexOf('deviceExport?.({ device_id: deviceId');
  const importAt = ports.indexOf('importPort?.({ export: exported.result.export');
  assert.ok(exportAt >= 0 && importAt > exportAt);
  assert.match(ports, /deviceStop\?\.\(\{ device_id: deviceId, id: exported\.result\.export \}\)/);
  assert.match(ports, /cleanupAttempted/);
  assert.match(ports, /远端导出撤销失败/);
});

test('availability suggestion stays on the private Core control bridge', () => {
  assert.match(preload, /suggestLocalPort: payload => ipcRenderer\.invoke\("core:ports:control"/);
  assert.match(control, /"suggest_local_port"/);
  assert.doesNotMatch(ports, /fetch\(|XMLHttpRequest|https?:\/\//);
});
