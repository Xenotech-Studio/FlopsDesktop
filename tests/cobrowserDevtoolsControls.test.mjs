import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const browserView = readFileSync(new URL('../main/browserView.js', import.meta.url), 'utf8');
const preload = readFileSync(new URL('../bridge/preload.js', import.meta.url), 'utf8');
const chromeRoot = readFileSync(new URL('../src/components/CobrowserChromeRoot.jsx', import.meta.url), 'utf8');
const settingsModal = readFileSync(new URL('../src/components/CobrowserSettingsModal.jsx', import.meta.url), 'utf8');

test('ordinary DevTools keeps the standard Electron connection and exposes app-owned controls', () => {
  assert.match(browserView, /wc\.setDevToolsWebContents\(view\.webContents\)[\s\S]*?wc\.openDevTools\(\{ mode: "detach" \}\)/);
  assert.match(preload, /setDevtoolsDock: \(dock\) => ipcRenderer\.invoke\("cobrowserChrome:setDevtoolsDock"/);
  for (const dock of ['left', 'right', 'bottom', 'undock']) {
    assert.match(chromeRoot, new RegExp(`id: "${dock}"`));
  }
  assert.doesNotMatch(chromeRoot, /cbchrome-devtools-hint|F12 开关；开发者工具 ⋮ 可停靠/);
  assert.match(chromeRoot, /关闭开发者工具/);
  assert.match(browserView, /__flops-devtools-host-controls/);
  assert.match(browserView, /__flops-devtools-dock-row/);
  assert.match(browserView, /get-devtools-mcp/);
  assert.match(browserView, /soft-context-menu/);
  assert.match(browserView, /pointer-events:auto!important/);
  assert.match(browserView, /__flopsInstallDockPointerRoot/);
  assert.match(browserView, /__flops-devtools-dock-hit-overlay/);
  assert.match(browserView, /dataset\.flopsDockHit/);
  assert.match(browserView, /addEventListener\("pointerdown", onDockPointerDown, true\)/);
  assert.match(browserView, /side === "undocked" \|\| side === "undock"/);
  assert.doesNotMatch(browserView, /__flops-devtools-dock-menu/);
  assert.match(browserView, /wireDevToolsDockBridge\(win, view\);/);
  assert.match(browserView, /wc\.getURL\(\)\.includes\("ws="\)/);
});

test('DevTools control IPC is local-main-frame only and targets the visible conversation tab', () => {
  const start = browserView.indexOf('ipcMain.handle("cobrowserChrome:setDevtoolsDock"');
  const end = browserView.indexOf('ipcMain.handle("cobrowserChrome:dismiss"', start);
  assert.ok(start > 0 && end > start);
  const block = browserView.slice(start, end);
  assert.match(block, /event\.sender !== chromeView\.view\?\.webContents/);
  assert.match(block, /event\.senderFrame !== event\.sender\.mainFrame/);
  assert.match(block, /activeWindowOf\(chromeView\.gkey \|\| ""\)/);
  assert.match(block, /\["left", "right", "bottom", "undock", "close"\]/);
  assert.doesNotMatch(block, /remote-debugging-port|loadEnhancedDevTools/);
});

test('settings explain that enhanced mode is optional and carries the local CDP risk', () => {
  assert.match(settingsModal, /普通模式已可完整使用 F12/);
  assert.match(settingsModal, /开发者工具自身的 ⋮ 菜单可直接选择左\/右\/下停靠或独立窗口/);
  assert.match(settingsModal, /不增加调试面板功能/);
  assert.match(settingsModal, /本机上以你的身份运行的其它程序可以连上这个端口/);
});
