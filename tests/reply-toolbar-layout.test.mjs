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
const webpack = require('webpack');
const electronPath = require('electron');
const sharp = require('sharp');

async function bundleFixture(workDir) {
  const entryPath = join(workDir, 'entry.jsx');
  writeFileSync(
    entryPath,
    `
import React, { useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import ${JSON.stringify(join(root, 'src/app.css'))};
import ${JSON.stringify(join(root, 'src/flops-chat-ui/chat-ui.css'))};
import ${JSON.stringify(join(root, 'src/cowriter-desktop.css'))};
import ${JSON.stringify(join(root, 'src/theme-desktop.css'))};
import { configureChatTime } from ${JSON.stringify(join(root, 'src/flops-chat-ui/utils/formatMessageTime.js'))};
import { parseInstant } from ${JSON.stringify(join(root, 'src/flowtask-core/utils/timezone.js'))};
import { getUserTimeZone } from ${JSON.stringify(join(root, 'src/utils/timeZoneState.js'))};
import MarkdownContent from ${JSON.stringify(join(root, 'src/flops-chat-ui/MarkdownContent.jsx'))};
import UserMessageBubbleRow from ${JSON.stringify(join(root, 'src/flops-chat-ui/UserMessageBubbleRow.jsx'))};
import ReplyCompletedTime from ${JSON.stringify(join(root, 'src/components/ReplyCompletedTime.jsx'))};

configureChatTime({ getUserTimeZone, parseUserInstant: parseInstant });
const FIXED_NOW = Date.parse('2026-11-22T09:30:00.000Z');
window.__clicks = { regen: 0, cont: 0 };

function App() {
  useLayoutEffect(() => { window.__fixtureReady = true; }, []);
  const params = new URLSearchParams(window.location.search);
  const isCowriter = params.get('mode') === 'cowriter';
  const topEdge = params.get('edge') === 'top';
  return (
    <div className="app-content" style={{ width: '100vw', height: '100vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      <div className={isCowriter ? 'chat-body chat-body--cowriter' : 'chat-body'} style={{ flex: 1, minHeight: 0, display: 'flex' }}>
        <div className="chat-body-main" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
          <div className="chat-area" style={{ flex: 1, minHeight: 0, ...(topEdge ? { paddingTop: 0 } : {}) }}>
            <div className="chat-area-scroll" style={topEdge ? { paddingTop: 0 } : undefined}>
              <div className="chat-area-scroll-inner">
                {topEdge ? (
                  <div id="reply-edge" className="assistant-bubble-wrap">
                    <div className="bubble assistant-bubble">
                      <div className="assistant-text-block">
                        <MarkdownContent
                          text=""
                          showRegenerateButton={true}
                          onRegenerate={() => {}}
                          showCopyButton={true}
                          toolbarAfterActions={<ReplyCompletedTime timestamp="2026-11-22T09:01:00.000Z" nowMs={FIXED_NOW} />}
                        />
                      </div>
                    </div>
                  </div>
                ) : (
                  <>
                    <div id="user-row">
                      <UserMessageBubbleRow content="用户消息" metadata={{ timestamp: '2026-11-22T08:55:00.000Z' }} onStartEdit={() => {}} />
                    </div>
                    <div id="reply-full" className="assistant-bubble-wrap">
                      <div className="bubble assistant-bubble">
                        <div className="assistant-text-block">
                          <MarkdownContent
                            text={"这是一段中文回复正文，验收回复末尾操作按钮排版。\\n\\nEnglish reply paragraph."}
                            showRegenerateButton={true}
                            onRegenerate={() => { window.__clicks.regen += 1; }}
                            showCopyButton={true}
                            showContinueAgentButton={true}
                            onContinueAgent={() => { window.__clicks.cont += 1; }}
                            audio={{ segments: ['https://example.invalid/a.mp3'], encrypted: false }}
                            toolbarAfterActions={<ReplyCompletedTime timestamp="2026-11-22T09:01:00.000Z" nowMs={FIXED_NOW} />}
                            usageHint="1.2k tokens"
                          />
                        </div>
                      </div>
                    </div>
                    <div id="reply-history" className="assistant-bubble-wrap">
                      <div className="bubble assistant-bubble">
                        <div className="assistant-text-block">
                          <MarkdownContent
                            text="历史消息时间验收。"
                            showRegenerateButton={true}
                            onRegenerate={() => {}}
                            showCopyButton={true}
                            toolbarAfterActions={<ReplyCompletedTime timestamp="2026-10-01T00:30:00.000Z" nowMs={FIXED_NOW} />}
                          />
                        </div>
                      </div>
                    </div>
                    <div id="reply-copy-first" className="assistant-bubble-wrap">
                      <div className="bubble assistant-bubble">
                        <div className="assistant-text-block">
                          <MarkdownContent
                            text="仅复制与继续按钮时的首图标对齐验收。"
                            showRegenerateButton={false}
                            showCopyButton={true}
                            showContinueAgentButton={true}
                            onContinueAgent={() => {}}
                            usageHint="850 tokens"
                          />
                        </div>
                      </div>
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')).render(<App />);
`,
  );

  await new Promise((resolvePromise, rejectPromise) => {
    webpack(
      {
        mode: 'development',
        devtool: false,
        entry: entryPath,
        output: { path: workDir, filename: 'bundle.js' },
        resolve: {
          modules: [join(root, 'node_modules'), 'node_modules'],
          extensions: ['.js', '.jsx', '.json', '.wasm'],
          alias: {
            '@flops/overlay-events': join(root, 'src/flowtask-core/ui/overlay/overlayEvents.js'),
            '@': join(root, 'src'),
          },
        },
        module: {
          rules: [
            { test: /pdf\.worker\.min\.mjs$/, type: 'asset/resource' },
            {
              test: /\.(js|jsx)$/,
              exclude: /node_modules/,
              use: {
                loader: join(root, 'node_modules/babel-loader'),
                options: {
                  presets: [
                    join(root, 'node_modules/@babel/preset-env'),
                    [join(root, 'node_modules/@babel/preset-react'), { runtime: 'automatic' }],
                  ],
                },
              },
            },
            {
              test: /\.css$/,
              use: [join(root, 'node_modules/style-loader'), join(root, 'node_modules/css-loader')],
            },
            { test: /\.(png|jpe?g|gif|webp|svg|woff2?|ttf|eot)$/i, type: 'asset/resource' },
          ],
        },
      },
      (err, stats) => {
        if (err) return rejectPromise(err);
        if (stats.hasErrors()) return rejectPromise(new Error(stats.toString('errors-only')));
        resolvePromise();
      },
    );
  });
}

async function measureInkEdge(pngPath, widthCss, block) {
  const { data, info } = await sharp(pngPath).raw().toBuffer({ resolveWithObject: true });
  const scale = Math.round(info.width / widthCss);
  const bgY = Math.max(0, Math.floor((block.pTop + 2) * scale));
  const bgX = Math.max(0, Math.floor((block.pLeft - 10) * scale));
  const bgIdx = (bgY * info.width + bgX) * info.channels;
  const [bgR, bgG, bgB] = [data[bgIdx], data[bgIdx + 1], data[bgIdx + 2]];

  const findMinInkX = (yTop, yBot, xMin, xMax) => {
    const y0 = Math.max(0, Math.floor(yTop * scale));
    const y1 = Math.min(info.height - 1, Math.ceil(yBot * scale));
    const x0 = Math.max(0, Math.floor(xMin * scale));
    const x1 = Math.min(info.width - 1, Math.ceil(xMax * scale));
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        const idx = (y * info.width + x) * info.channels;
        if (
          Math.abs(data[idx] - bgR) +
            Math.abs(data[idx + 1] - bgG) +
            Math.abs(data[idx + 2] - bgB) >
          40
        ) {
          return x / scale;
        }
      }
    }
    return null;
  };

  const textInkX = findMinInkX(block.pTop, block.pTop + 18, block.pLeft - 4, block.pLeft + 24);
  const b0 = block.btns[0];
  const iconInkX = findMinInkX(b0.top + 1, b0.bottom - 1, b0.left - 2, b0.right);
  return { textInkX, iconInkX };
}

test('reply-end toolbar layout, hover feedback, zero-delay custom tooltip, keyboard focus, and edge flip work in light and dark modes', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'flops-reply-toolbar-layout-'));
  try {
    await bundleFixture(workDir);
    const runnerPath = join(workDir, 'probe.cjs');
    writeFileSync(
      runnerPath,
      `
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const workDir = ${JSON.stringify(workDir)};

app.setPath('userData', path.join(workDir, 'user-data'));
app.disableHardwareAcceleration();
setTimeout(() => { console.error('TIMEOUT'); app.exit(2); }, 30000).unref();

const nextPaint = (win) =>
  win.webContents.executeJavaScript('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
const moveMouse = (win, x, y) =>
  win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });

async function loadFixture(win, htmlFile, query) {
  await win.loadFile(htmlFile, { query });
  await win.webContents.executeJavaScript('(async () => { while (!window.__fixtureReady) await new Promise(requestAnimationFrame); await document.fonts.ready; })()');
  await moveMouse(win, 1, 1);
  await nextPaint(win);
}

async function probeCase(win, { name, theme, mode, width, height }) {
  win.setContentSize(width, height);
  const htmlFile = path.join(workDir, name + '.html');
  const attr = theme === 'dark' ? ' data-theme="dark"' : '';
  fs.writeFileSync(htmlFile, \`<!doctype html><html\${attr}><head><meta charset="utf-8">
    <style>html,body{margin:0;padding:0;overflow:hidden;height:100%}
    #user-row .user-bubble-toolbar{opacity:1!important;pointer-events:auto!important}</style>
  </head><body><div id="root"></div><script src="./bundle.js"></script></body></html>\`);
  await loadFixture(win, htmlFile, { mode });

  const readState = () => win.webContents.executeJavaScript(\`(() => {
    const scroll = document.querySelector('.chat-area-scroll');
    const scrollRect = scroll.getBoundingClientRect();
    const readBlock = (id) => {
      const root = document.getElementById(id);
      const p = root.querySelector('.markdown-content p');
      const pRect = p.getBoundingClientRect();
      const usage = root.querySelector('.markdown-usage-row');
      const usageRect = usage ? usage.getBoundingClientRect() : null;
      const timeEl = root.querySelector('.markdown-reply-completed-time');
      const timeInner = timeEl ? timeEl.querySelector('time') : null;
      const timeRect = timeEl ? timeEl.getBoundingClientRect() : null;
      const timeInnerRect = timeInner ? timeInner.getBoundingClientRect() : null;
      const timeCs = timeEl ? getComputedStyle(timeEl) : null;
      const btns = Array.from(root.querySelectorAll('.markdown-content-toolbar-end > button'));
      return {
        pLeft: pRect.left,
        pRight: pRect.right,
        pTop: pRect.top,
        usageLeft: usageRect ? usageRect.left : null,
        usageRight: usageRect ? usageRect.right : null,
        completedTime: timeEl
          ? {
              text: timeEl.textContent,
              triggerTitle: timeEl.getAttribute('title'),
              timeTitle: timeInner ? timeInner.getAttribute('title') : null,
              ariaDescribedBy: timeEl.getAttribute('aria-describedby'),
              tabIndex: timeEl.tabIndex,
              color: timeCs.color,
              bg: timeCs.backgroundColor,
              radius: timeCs.borderTopLeftRadius,
              h: timeRect.height,
              left: timeRect.left,
              right: timeRect.right,
              top: timeRect.top,
              bottom: timeRect.bottom,
              innerLeft: timeInnerRect ? timeInnerRect.left : timeRect.left,
            }
          : null,
        btns: btns.map(b => {
          const r = b.getBoundingClientRect();
          const s = b.querySelector('svg').getBoundingClientRect();
          const cs = getComputedStyle(b);
          return {
            left: r.left,
            right: r.right,
            top: r.top,
            bottom: r.bottom,
            w: r.width,
            h: r.height,
            radius: cs.borderTopLeftRadius,
            bg: cs.backgroundColor,
            color: cs.color,
            svgW: s.width,
            svgH: s.height,
          };
        }),
      };
    };
    const panel = document.querySelector('.usage-hover-tooltip-panel.reply-completed-time-tooltip');
    const panelRect = panel ? panel.getBoundingClientRect() : null;
    const userBtns = Array.from(document.querySelectorAll('#user-row .user-bubble-toolbar button')).map(b => {
      const r = b.getBoundingClientRect();
      const s = b.querySelector('svg').getBoundingClientRect();
      return { w: r.width, h: r.height, svgW: s.width, svgH: s.height, left: r.left, right: r.right };
    });
    return {
      scrollLeft: scrollRect.left,
      scrollWidth: scroll.scrollWidth,
      clientWidth: scroll.clientWidth,
      viewportW: window.innerWidth,
      viewportH: window.innerHeight,
      full: readBlock('reply-full'),
      history: readBlock('reply-history'),
      copyFirst: readBlock('reply-copy-first'),
      tooltip: panel
        ? {
            id: panel.id,
            role: panel.getAttribute('role'),
            text: panel.textContent,
            left: panelRect.left,
            top: panelRect.top,
            right: panelRect.right,
            bottom: panelRect.bottom,
            inBody: panel.parentElement === document.body,
          }
        : null,
      userBtns,
    };
  })()\`);

  const rest = await readState();
  const pngPath = path.join(workDir, name + '.png');
  const png = await win.webContents.capturePage();
  fs.writeFileSync(pngPath, png.toPNG());

  // Probe boundary between btn0 and btn1 for seamless adjacent hover hitboxes
  const b0 = rest.full.btns[0];
  const b1 = rest.full.btns[1];
  const midY = Math.round(b0.top + b0.h / 2);
  await moveMouse(win, Math.floor(b0.right) - 1, midY);
  await nextPaint(win);
  const hoverAtB0RightEdge = await readState();

  await moveMouse(win, Math.ceil(b1.left) + 1, midY);
  await nextPaint(win);
  const hoverAtB1LeftEdge = await readState();

  // Hover relative completion time: immediate custom tooltip (no setTimeout delay!) + matching hover background
  const tRect = rest.full.completedTime;
  await moveMouse(win, Math.round((tRect.left + tRect.right) / 2), Math.round((tRect.top + tRect.bottom) / 2));
  await nextPaint(win);
  const hoverTime = await readState();

  // Pointer leave: immediately dismisses tooltip and restores rest background
  await moveMouse(win, 1, 1);
  await nextPaint(win);
  const afterLeaveTime = await readState();

  // Hover historical (>30d) completion time
  const histRect = rest.history.completedTime;
  await moveMouse(win, Math.round((histRect.left + histRect.right) / 2), Math.round((histRect.top + histRect.bottom) / 2));
  await nextPaint(win);
  const hoverHistory = await readState();

  await moveMouse(win, 1, 1);
  await nextPaint(win);

  // Keyboard focus opens tooltip immediately, Escape closes it, blur closes it
  await win.webContents.executeJavaScript("document.querySelector('#reply-full .markdown-reply-completed-time').focus()");
  await nextPaint(win);
  const focusTime = await readState();

  for (const type of ['keyDown', 'keyUp']) {
    await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  }
  await nextPaint(win);
  const afterEscape = await readState();

  await win.webContents.executeJavaScript("document.querySelector('#reply-full .markdown-reply-completed-time').blur()");
  await win.webContents.executeJavaScript("document.querySelector('#reply-full .markdown-reply-completed-time').focus()");
  await nextPaint(win);
  const refocusTime = await readState();
  await win.webContents.executeJavaScript("document.querySelector('#reply-full .markdown-reply-completed-time').blur()");
  await nextPaint(win);
  const afterBlur = await readState();

  // Click regen and continue buttons to confirm clickability
  const clicks = await win.webContents.executeJavaScript(\`(() => {
    const btns = document.querySelectorAll('#reply-full .markdown-content-toolbar-end > button');
    btns[0].click();
    btns[2].click();
    return window.__clicks;
  })()\`);

  return {
    pngPath,
    width,
    rest,
    hoverB0Bg: hoverAtB0RightEdge.full.btns[0].bg,
    hoverB1Bg: hoverAtB1LeftEdge.full.btns[1].bg,
    hoverTime,
    afterLeaveTime,
    hoverHistory,
    focusTime,
    afterEscape,
    refocusTime,
    afterBlur,
    clicks,
  };
}

async function probeTopEdge(win, theme) {
  win.setContentSize(420, 180);
  const htmlFile = path.join(workDir, 'edge-' + theme + '.html');
  const attr = theme === 'dark' ? ' data-theme="dark"' : '';
  fs.writeFileSync(htmlFile, \`<!doctype html><html\${attr}><head><meta charset="utf-8">
    <style>html,body{margin:0;padding:0;overflow:hidden;height:100%}</style>
  </head><body><div id="root"></div><script src="./bundle.js"></script></body></html>\`);
  await loadFixture(win, htmlFile, { mode: 'cowriter', edge: 'top' });
  const rect = await win.webContents.executeJavaScript(\`(() => {
    const el = document.querySelector('#reply-edge .markdown-reply-completed-time');
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
  })()\`);
  await moveMouse(win, Math.round((rect.left + rect.right) / 2), Math.round((rect.top + rect.bottom) / 2));
  await nextPaint(win);
  const res = await win.webContents.executeJavaScript(\`(() => {
    const el = document.querySelector('#reply-edge .markdown-reply-completed-time');
    const tr = el.getBoundingClientRect();
    const panel = document.querySelector('.usage-hover-tooltip-panel.reply-completed-time-tooltip');
    const pr = panel ? panel.getBoundingClientRect() : null;
    return {
      viewportW: window.innerWidth,
      viewportH: window.innerHeight,
      triggerTop: tr.top,
      triggerBottom: tr.bottom,
      panel: pr ? { left: pr.left, top: pr.top, right: pr.right, bottom: pr.bottom, text: panel.textContent } : null,
    };
  })()\`);
  return res;
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 660, height: 520, webPreferences: { backgroundThrottling: false, nodeIntegration: false, contextIsolation: true } });
  win.webContents.debugger.attach();
  const cases = {
    lightNormal: await probeCase(win, { name: 'light-normal', theme: 'light', mode: 'normal', width: 660, height: 520 }),
    darkNormal: await probeCase(win, { name: 'dark-normal', theme: 'dark', mode: 'normal', width: 660, height: 520 }),
    lightCowriter: await probeCase(win, { name: 'light-cowriter', theme: 'light', mode: 'cowriter', width: 460, height: 520 }),
    darkCowriter: await probeCase(win, { name: 'dark-cowriter', theme: 'dark', mode: 'cowriter', width: 460, height: 520 }),
  };
  const topEdges = {
    light: await probeTopEdge(win, 'light'),
    dark: await probeTopEdge(win, 'dark'),
  };
  process.stdout.write(JSON.stringify({ cases, topEdges }));
  win.destroy();
  app.quit();
}).catch(err => { console.error(err); app.exit(1); });
`,
    );

    const res = spawnSync(electronPath, [runnerPath, '--user-data-dir=' + join(workDir, 'user-data')], { encoding: 'utf8', timeout: 30000 });
    if (res.error) throw res.error;
    assert.equal(res.status, 0, `electron probe failed: ${res.stderr}`);
    const { cases, topEdges } = JSON.parse(res.stdout);

    for (const [name, c] of Object.entries(cases)) {
      const isDark = name.startsWith('dark');
      const { rest } = c;
      const expectedHoverBg = isDark ? 'rgb(38, 38, 38)' : 'rgb(249, 250, 251)';
      const expectedHoverColor = isDark ? 'rgb(222, 222, 222)' : 'rgb(74, 74, 82)';

      // No horizontal overflow introduced in scroll container
      assert.ok(
        rest.scrollWidth <= rest.clientWidth,
        `${name}: unexpected horizontal overflow (${rest.scrollWidth} > ${rest.clientWidth})`,
      );

      for (const [blockName, block] of [
        ['full', rest.full],
        ['copyFirst', rest.copyFirst],
      ]) {
        // Button box size: 24x24 with 6px radius; SVG icon: 13x13
        for (const btn of block.btns) {
          assert.equal(btn.w, 24, `${name}.${blockName}: button width`);
          assert.equal(btn.h, 24, `${name}.${blockName}: button height`);
          assert.equal(btn.radius, '6px', `${name}.${blockName}: button radius`);
          assert.equal(btn.svgW, 13, `${name}.${blockName}: svg width`);
          assert.equal(btn.svgH, 13, `${name}.${blockName}: svg height`);
        }

        // Zero horizontal gap between adjacent button hover boxes
        for (let i = 1; i < block.btns.length; i++) {
          assert.equal(
            block.btns[i].left,
            block.btns[i - 1].right,
            `${name}.${blockName}: gap between button ${i - 1} and ${i}`,
          );
        }

        // First button shifts left so visible icon left ink aligns with text left ink (not button box left)
        assert.ok(
          block.btns[0].left < block.pLeft,
          `${name}.${blockName}: first button box should shift left of text`,
        );
        assert.ok(
          block.btns[0].left >= rest.scrollLeft,
          `${name}.${blockName}: first button box must not clip past scroll container left edge`,
        );

        // Usage hint stays flush-right
        assert.equal(
          Math.round(block.usageRight),
          Math.round(block.pRight),
          `${name}.${blockName}: usage row right alignment`,
        );

        // Rendered pixel ink edge of visible icon aligns with body text left ink edge (<= 1px)
        const ink = await measureInkEdge(c.pngPath, c.width, block);
        assert.notEqual(ink.textInkX, null, `${name}.${blockName}: text ink detected`);
        assert.notEqual(ink.iconInkX, null, `${name}.${blockName}: icon ink detected`);
        assert.ok(
          Math.abs(ink.iconInkX - ink.textInkX) <= 1,
          `${name}.${blockName}: visible icon left edge (${ink.iconInkX}) should align with text left edge (${ink.textInkX})`,
        );
      }

      // Hover triggers right up to shared boundary of adjacent buttons
      assert.equal(c.hoverB0Bg, expectedHoverBg, `${name}: hover near right edge of button 0`);
      assert.equal(c.hoverB1Bg, expectedHoverBg, `${name}: hover near left edge of button 1`);

      // Click wiring intact
      assert.deepEqual(c.clicks, { regen: 1, cont: 1 }, `${name}: clicks fire handlers`);

      // Relative completion time layout, matching hover pill, zero-delay custom tooltip, and no native title
      const fullTime = rest.full.completedTime;
      assert.ok(fullTime, `${name}: completed time should render on full reply`);
      assert.equal(fullTime.text, '29 分钟前', `${name}: relative completion text`);
      assert.equal(fullTime.triggerTitle, null, `${name}: no native title on trigger`);
      assert.equal(fullTime.timeTitle, null, `${name}: no native title on <time>`);
      assert.equal(fullTime.bg, 'rgba(0, 0, 0, 0)', `${name}: transparent rest background`);
      assert.equal(fullTime.h, 24, `${name}: completed time pill matches 24px button height`);
      assert.equal(fullTime.radius, '6px', `${name}: completed time pill matches 6px button radius`);
      assert.equal(fullTime.tabIndex, 0, `${name}: completed time is keyboard-focusable`);
      assert.equal(rest.tooltip, null, `${name}: no tooltip visible at rest`);

      const lastBtn = rest.full.btns[rest.full.btns.length - 1];
      assert.equal(fullTime.left, lastBtn.right, `${name}: completed time hover pill adjoins last action button`);
      assert.ok(fullTime.innerLeft > lastBtn.right, `${name}: inner text has breathing room after last button`);
      assert.ok(fullTime.right < rest.full.usageLeft, `${name}: completed time precedes usage row`);
      assert.equal(
        fullTime.color,
        isDark ? 'rgb(145, 145, 145)' : 'rgb(115, 115, 115)',
        `${name}: completed time rest theme color`,
      );

      // Pointer enter: hover background/color matches left buttons + zero-delay portaled tooltip appears
      assert.equal(c.hoverTime.full.completedTime.bg, expectedHoverBg, `${name}: time hover bg matches action buttons`);
      assert.equal(c.hoverTime.full.completedTime.color, expectedHoverColor, `${name}: time hover color matches action buttons`);
      assert.ok(c.hoverTime.tooltip, `${name}: custom tooltip appears immediately on hover`);
      assert.equal(c.hoverTime.tooltip.role, 'tooltip');
      assert.equal(c.hoverTime.tooltip.inBody, true, `${name}: tooltip portaled to document.body`);
      assert.ok(c.hoverTime.tooltip.text.startsWith('工作完成于：'), `${name}: tooltip has expected prefix (${c.hoverTime.tooltip.text})`);
      assert.ok(c.hoverTime.tooltip.text.includes('5:01'), `${name}: tooltip shows account-timezone time (${c.hoverTime.tooltip.text})`);
      assert.equal(c.hoverTime.full.completedTime.ariaDescribedBy, c.hoverTime.tooltip.id);
      assert.ok(c.hoverTime.tooltip.bottom <= fullTime.top, `${name}: tooltip renders above trigger when space permits`);
      assert.ok(c.hoverTime.tooltip.left >= 8 && c.hoverTime.tooltip.right <= rest.viewportW - 8, `${name}: tooltip stays inside horizontal viewport`);

      // Pointer leave: immediately hides tooltip and restores rest background
      assert.equal(c.afterLeaveTime.tooltip, null, `${name}: tooltip hides immediately on pointer leave`);
      assert.equal(c.afterLeaveTime.full.completedTime.bg, 'rgba(0, 0, 0, 0)', `${name}: rest bg restored after pointer leave`);

      // Historical message (>30d) shows account-timezone date and opens custom tooltip on hover
      assert.ok(rest.history.completedTime, `${name}: historical completed time rendered`);
      assert.ok(c.hoverHistory.tooltip, `${name}: historical message opens custom tooltip on hover`);
      assert.equal(c.hoverHistory.tooltip.text, `工作完成于：${rest.history.completedTime.text}`);

      // Keyboard focus opens tooltip immediately, Escape dismisses, blur dismisses
      assert.ok(c.focusTime.tooltip, `${name}: tooltip opens immediately on keyboard focus`);
      assert.equal(c.focusTime.full.completedTime.ariaDescribedBy, c.focusTime.tooltip.id);
      assert.equal(c.afterEscape.tooltip, null, `${name}: Escape dismisses focused tooltip`);
      assert.ok(c.refocusTime.tooltip, `${name}: refocusing opens tooltip again`);
      assert.equal(c.afterBlur.tooltip, null, `${name}: blur dismisses tooltip`);

      // Reply without completion timestamp must not fabricate one
      assert.equal(rest.copyFirst.completedTime, null, `${name}: missing completion time renders nothing`);

      // User message toolbar (other action area) remains untouched
      assert.equal(rest.userBtns.length, 2, `${name}: user toolbar button count`);
      for (const ub of rest.userBtns) {
        assert.equal(ub.w, 26, `${name}: user toolbar button width unchanged`);
        assert.equal(ub.h, 26, `${name}: user toolbar button height unchanged`);
        assert.equal(ub.svgW, 14, `${name}: user toolbar svg width unchanged`);
        assert.equal(ub.svgH, 14, `${name}: user toolbar svg height unchanged`);
      }
      assert.equal(
        rest.userBtns[1].left - rest.userBtns[0].right,
        1,
        `${name}: user toolbar gap unchanged`,
      );
    }

    // Near scroll/viewport top edge: tooltip flips below trigger without clipping
    for (const [theme, edge] of Object.entries(topEdges)) {
      assert.ok(edge.panel, `${theme} topEdge: tooltip rendered`);
      assert.ok(edge.panel.top >= edge.triggerBottom, `${theme} topEdge: tooltip flipped below trigger`);
      assert.ok(edge.panel.top >= 8 && edge.panel.bottom <= edge.viewportH - 8, `${theme} topEdge: tooltip vertically unclipped`);
      assert.ok(edge.panel.left >= 8 && edge.panel.right <= edge.viewportW - 8, `${theme} topEdge: tooltip horizontally unclipped`);
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
