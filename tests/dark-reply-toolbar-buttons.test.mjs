import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const electronPath = require('electron');

test('dark mode reply-end toolbar buttons match continue-agent styling without rounded boxes', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'flops-dark-reply-toolbar-'));
  const runnerPath = join(workDir, 'probe.cjs');
  writeFileSync(runnerPath, `
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const repoRoot = ${JSON.stringify(root)};
const workDir = ${JSON.stringify(workDir)};

app.setPath('userData', path.join(workDir, 'user-data'));
app.disableHardwareAcceleration();
setTimeout(() => { console.error('TIMEOUT'); app.exit(2); }, 30000).unref();

function buildHtml(theme) {
  const appCss = fs.readFileSync(path.join(repoRoot, 'src/app.css'), 'utf8');
  const chatUiCss = fs.readFileSync(path.join(repoRoot, 'src/flops-chat-ui/chat-ui.css'), 'utf8');
  const themeDesktopCss = fs.readFileSync(path.join(repoRoot, 'src/theme-desktop.css'), 'utf8');
  const attr = theme === 'dark' ? ' data-theme="dark"' : '';
  return \`<!doctype html><html\${attr}><head><meta charset="utf-8">
<style>\${appCss}</style><style>\${chatUiCss}</style><style>\${themeDesktopCss}</style>
<style>body{overflow:auto!important;padding:16px}</style></head><body>
<div class="chat-area" style="height:auto;overflow:visible">
  <div class="chat-area-scroll" style="overflow:visible">
    <div class="chat-area-scroll-inner">
      <div class="user-bubble-wrap">
        <div class="bubble user-bubble">hello</div>
        <div class="user-bubble-toolbar" style="opacity:1;pointer-events:auto">
          <button type="button" id="user-copy" class="markdown-copy-btn">copy</button>
        </div>
      </div>
      <div class="assistant-bubble-wrap">
        <div class="bubble assistant-bubble">
          <div class="assistant-text-block">
            <div class="markdown-content-wrap has-copy-at-end">
              <div class="markdown-content"><p>reply</p></div>
              <div class="markdown-content-toolbar markdown-content-toolbar-end">
                <button type="button" id="btn-regen" class="markdown-regenerate-btn">r</button>
                <button type="button" id="btn-copy" class="markdown-copy-btn">c</button>
                <button type="button" id="btn-continue" class="markdown-continue-agent-btn">g</button>
                <button type="button" id="btn-audio" class="markdown-audio-btn">a</button>
                <button type="button" id="btn-audio-playing" class="markdown-audio-btn is-playing">p</button>
                <button type="button" id="btn-regen-disabled" class="markdown-regenerate-btn" disabled>rd</button>
                <button type="button" id="btn-continue-disabled" class="markdown-continue-agent-btn" disabled>gd</button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</div></body></html>\`;
}

async function probeTheme(win, theme) {
  const htmlFile = path.join(workDir, theme + '.html');
  fs.writeFileSync(htmlFile, buildHtml(theme));
  await win.loadFile(htmlFile);
  const moveMouse = (x, y) => win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await moveMouse(1, 1);
  const ids = ['btn-regen', 'btn-copy', 'btn-continue', 'btn-audio', 'btn-audio-playing', 'btn-regen-disabled', 'btn-continue-disabled', 'user-copy'];
  const read = () => win.webContents.executeJavaScript(\`(() => {
    const out = {};
    for (const id of \${JSON.stringify(ids)}) {
      const el = document.getElementById(id);
      const cs = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      out[id] = {
        backgroundColor: cs.backgroundColor,
        color: cs.color,
        borderTopWidth: cs.borderTopWidth,
        boxShadow: cs.boxShadow,
        opacity: cs.opacity,
        hovered: el.matches(':hover'),
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
      };
    }
    return out;
  })()\`);
  const rest = await read();
  const hover = {};
  for (const id of ids) {
    await moveMouse(rest[id].x, rest[id].y);
    await new Promise(r => setTimeout(r, 60));
    const cur = await read();
    hover[id] = cur[id];
  }
  return { rest, hover };
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 700, height: 400, webPreferences: { backgroundThrottling: false, nodeIntegration: false, contextIsolation: true } });
  win.webContents.debugger.attach();
  const light = await probeTheme(win, 'light');
  const dark = await probeTheme(win, 'dark');
  process.stdout.write(JSON.stringify({ light, dark }));
  win.destroy();
  app.quit();
}).catch(err => { console.error(err); app.exit(1); });
`);

  try {
    const res = spawnSync(electronPath, [runnerPath, '--user-data-dir=' + join(workDir, 'user-data')], { encoding: 'utf8', timeout: 30000 });
    if (res.error) throw res.error;
    assert.equal(res.status, 0, `electron probe failed: ${res.stderr}`);
    const { light, dark } = JSON.parse(res.stdout);
    for (const theme of [light, dark]) {
      for (const id of Object.keys(theme.rest)) {
        assert.equal(theme.rest[id].hovered, false, 'resting pointer for ' + id);
        assert.equal(theme.hover[id].hovered, true, 'hover hit target for ' + id);
      }
    }

    // Dark mode: all reply-end toolbar buttons match continue-agent (transparent rest, no box)
    const toolbarIds = ['btn-regen', 'btn-copy', 'btn-continue', 'btn-audio', 'btn-audio-playing', 'btn-regen-disabled', 'btn-continue-disabled'];
    for (const id of toolbarIds) {
      assert.equal(dark.rest[id].backgroundColor, 'rgba(0, 0, 0, 0)', `dark rest bg for ${id}`);
      assert.equal(dark.rest[id].borderTopWidth, '0px', `dark rest border for ${id}`);
      assert.equal(dark.rest[id].boxShadow, 'none', `dark rest shadow for ${id}`);
    }
    for (const id of ['btn-regen', 'btn-copy', 'btn-continue', 'btn-audio']) {
      assert.equal(dark.rest[id].color, dark.rest['btn-continue'].color, `dark rest color for ${id}`);
      assert.equal(dark.hover[id].backgroundColor, dark.hover['btn-continue'].backgroundColor, `dark hover bg for ${id}`);
      assert.equal(dark.hover[id].color, dark.hover['btn-continue'].color, `dark hover color for ${id}`);
    }
    // Active audio playback accent color preserved at rest and hover
    assert.equal(dark.rest['btn-audio-playing'].color, 'rgb(96, 165, 250)');
    assert.equal(dark.hover['btn-audio-playing'].color, 'rgb(96, 165, 250)');
    assert.equal(dark.hover['btn-audio-playing'].backgroundColor, dark.hover['btn-continue'].backgroundColor);
    // Disabled buttons do not gain hover background
    for (const id of ['btn-regen-disabled', 'btn-continue-disabled']) {
      assert.equal(dark.hover[id].backgroundColor, 'rgba(0, 0, 0, 0)', `dark disabled hover bg for ${id}`);
      assert.equal(dark.rest[id].opacity, '0.55');
    }

    // Light mode remains unchanged
    for (const id of ['btn-regen', 'btn-copy', 'btn-continue', 'btn-audio', 'btn-audio-playing']) {
      assert.equal(light.rest[id].backgroundColor, 'rgb(255, 255, 255)', `light rest bg for ${id}`);
      assert.equal(light.hover[id].backgroundColor, 'rgb(249, 250, 251)', `light hover bg for ${id}`);
    }

    // Other areas (user-bubble-toolbar) remain unchanged in dark mode
    assert.equal(dark.rest['user-copy'].backgroundColor, 'rgb(48, 48, 48)');
    assert.equal(dark.hover['user-copy'].backgroundColor, 'rgb(58, 58, 58)');
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
