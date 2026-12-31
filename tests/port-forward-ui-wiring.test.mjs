import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const panel = await readFile(new URL('../src/components/ChatConversationPanel.jsx', import.meta.url), 'utf8');
const ports = await readFile(new URL('../src/components/CocoderPorts.jsx', import.meta.url), 'utf8');
const tree = await readFile(new URL('../src/cocoder-ui-core/components/CocoderFileTree.jsx', import.meta.url), 'utf8');
const browser = await readFile(new URL('../src/components/CobrowserPane.jsx', import.meta.url), 'utf8');
const chrome = await readFile(new URL('../src/components/CobrowserChromeRoot.jsx', import.meta.url), 'utf8');
const browserView = await readFile(new URL('../main/browserView.js', import.meta.url), 'utf8');

test('root devices are deduplicated and the expander reveals all available executors', () => {
  assert.match(panel, /new Set\(cocoderRoots\.map\(\(root\) => root\.deviceId\)\.filter\(Boolean\)\)/);
  assert.match(ports, /const unique = \(items\) => \[\.\.\.new Set/);
  assert.match(ports, /hasMore \? <button className="port-forward-more"/);
  assert.match(ports, /d\.id !== localDeviceId/);
  assert.match(ports, /filter\(\(id\) => id !== localDeviceId\)/);
  assert.match(ports, /d\.id !== localDeviceId && d\.online/);
  assert.doesNotMatch(ports, /className=\{d\.online \? "is-online"/);
  assert.match(tree, />\s*端口转发\s*</);
});

test('tabs show cached forwarding counts and only consume a useful vertical wheel', () => {
  assert.match(ports, /remoteKnown: Boolean/);
  assert.match(ports, /className="port-forward-tab-count"/);
  assert.match(ports, /if \(max <= 0\) return/);
  assert.match(ports, /if \(next === tabs\.scrollLeft\) return/);
  assert.match(ports, /event\.preventDefault\(\)/);
});

test('identical refreshes are coalesced and empty state adds no extra copy', () => {
  assert.match(ports, /if \(refreshFlight\) return refreshFlight/);
  assert.match(ports, /return sameValue\(current, next\) \? current : next/);
  assert.doesNotMatch(ports, /此设备还没有端口转发/);
});

test('dialog reuses the actual workspace-picker shell and body portal', () => {
  assert.match(ports, /createPortal\(<div className="cocoder-add-backdrop port-forward-backdrop"/);
  assert.match(ports, /className="cocoder-add-modal port-forward-dialog"/);
  assert.match(ports, /className="cocoder-add-close"/);
  assert.match(ports, /backdropDismiss\(\(\) => setOpen\(false\)\)/);
  assert.match(ports, /document\.body\)/);
  assert.doesNotMatch(ports, /cowriter-flowdoc-tree-backdrop/);
});

test('both browser entries open the same all-device dialog and count-driven icons collapse when empty', () => {
  assert.match(browser, /openPortForwardDialog\(\{ showAllDevices: true \}\)/);
  assert.match(chrome, /bridge\.openPortForward\(\)/);
  assert.match(browserView, /ipcMain\.handle\('cobrowserChrome:openPortForward'/);
  assert.match(browserView, /getMainWindow\(\)\?\.webContents\.send\('core:ports:open'\)/);
  assert.match(ports, /if \(!visible \|\| !count\) return null/);
  assert.match(ports, /portForwardCount = \(status\)/);
  assert.match(panel, /const cocoderPortIndicator = useMemo\(\(\) => <CocoderPortIndicator visible=\{isActive\} \/>, \[isActive\]\)/);
  assert.match(panel, /endControls=\{\(\s*<div className="cowriter-doc-close-slot">\s*\{cocoderPortIndicator\}/);
});

test('remote creation and revoke use the selected device control chain', () => {
  assert.match(ports, /const deviceId = selected/);
  assert.match(ports, /deviceExport\?\.\(\{ device_id: deviceId, port:/);
  assert.match(ports, /deviceStop\(\{ device_id: selected, id \}\)/);
  assert.match(ports, /deviceStatus\?\.\(\{ device_id: deviceId \}\)/);
});

test('port rows distinguish source, local mapping and listener state without a name field', () => {
  assert.match(ports, />源端口</);
  assert.match(ports, />本机端口</);
  assert.match(ports, /source_listener/);
  assert.match(ports, /mapping\?\.local_port/);
  assert.doesNotMatch(ports, /placeholder="名称（可选）"/);
  assert.match(ports, /name: ""/);
});
