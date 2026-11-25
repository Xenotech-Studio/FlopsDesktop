import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const panel = await readFile(new URL('../src/components/ChatConversationPanel.jsx', import.meta.url), 'utf8');
const ports = await readFile(new URL('../src/components/CocoderPorts.jsx', import.meta.url), 'utf8');
const tree = await readFile(new URL('../src/cocoder-ui-core/components/CocoderFileTree.jsx', import.meta.url), 'utf8');
const browser = await readFile(new URL('../src/components/CobrowserPane.jsx', import.meta.url), 'utf8');
const chrome = await readFile(new URL('../src/components/CobrowserChromeRoot.jsx', import.meta.url), 'utf8');

test('root devices are deduplicated and the expander reveals all available executors', () => {
  assert.match(panel, /new Set\(cocoderRoots\.map\(\(root\) => root\.deviceId\)\.filter\(Boolean\)\)/);
  assert.match(ports, /const unique = \(items\) => \[\.\.\.new Set/);
  assert.match(ports, /hasMore \? <button className="port-forward-more"/);
  assert.match(tree, />\s*端口转发\s*</);
});

test('both browser entries open the same all-device dialog and count-driven icons collapse when empty', () => {
  assert.match(browser, /openPortForwardDialog\(\{ showAllDevices: true \}\)/);
  assert.match(chrome, /bridge\.openPortForward\(\)/);
  assert.match(ports, /if \(!visible \|\| !count\) return null/);
  assert.match(ports, /portForwardCount = \(status\)/);
  assert.match(panel, /endControls=\{<CocoderPortIndicator visible=\{isActive\}/);
});

test('remote creation and revoke use the selected device control chain', () => {
  assert.match(ports, /deviceExport\(\{ device_id: selected, port:/);
  assert.match(ports, /deviceStop\(\{ device_id: selected, id \}\)/);
  assert.match(ports, /deviceStatus\?\.\(\{ device_id: deviceId \}\)/);
});
