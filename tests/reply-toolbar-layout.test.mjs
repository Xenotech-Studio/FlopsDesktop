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
import React from 'react';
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
  const params = new URLSearchParams(window.location.search);
  const isCowriter = params.get('mode') === 'cowriter';
  return (
    <div className="app-content" style={{ width: '100vw', height: '100vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      <div className={isCowriter ? 'chat-body chat-body--cowriter' : 'chat-body'} style={{ flex: 1, minHeight: 0, display: 'flex' }}>
        <div className="chat-body-main" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
          <div className="chat-area" style={{ flex: 1, minHeight: 0 }}>
            <div className="chat-area-scroll">
              <div className="chat-area-scroll-inner">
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

test('reply-end toolbar icons are compact, zero-gap adjacent, and visually left-aligned with body text in light and dark modes', async () => {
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

async function probeCase(win, { name, theme, mode, width, height }) {
  win.setContentSize(width, height);
  const htmlFile = path.join(workDir, name + '.html');
  const attr = theme === 'dark' ? ' data-theme="dark"' : '';
  fs.writeFileSync(htmlFile, \`<!doctype html><html\${attr}><head><meta charset="utf-8">
    <style>html,body{margin:0;padding:0;overflow:hidden;height:100%}
    #user-row .user-bubble-toolbar{opacity:1!important;pointer-events:auto!important}</style>
  </head><body><div id="root"></div><script src="./bundle.js"></script></body></html>\`);
  await win.loadURL('file://' + htmlFile + '?mode=' + mode);
  await new Promise(r => setTimeout(r, 200));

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
      const timeRect = timeEl ? timeEl.getBoundingClientRect() : null;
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
              title: timeEl.title,
              color: getComputedStyle(timeEl).color,
              left: timeRect.left,
              right: timeRect.right,
              top: timeRect.top,
              bottom: timeRect.bottom,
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
            svgW: s.width,
            svgH: s.height,
          };
        }),
      };
    };
    const userBtns = Array.from(document.querySelectorAll('#user-row .user-bubble-toolbar button')).map(b => {
      const r = b.getBoundingClientRect();
      const s = b.querySelector('svg').getBoundingClientRect();
      return { w: r.width, h: r.height, svgW: s.width, svgH: s.height, left: r.left, right: r.right };
    });
    return {
      scrollLeft: scrollRect.left,
      scrollWidth: scroll.scrollWidth,
      clientWidth: scroll.clientWidth,
      full: readBlock('reply-full'),
      copyFirst: readBlock('reply-copy-first'),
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
  win.webContents.sendInputEvent({ type: 'mouseMove', x: Math.floor(b0.right) - 1, y: midY });
  await new Promise(r => setTimeout(r, 60));
  const hoverAtB0RightEdge = await readState();

  win.webContents.sendInputEvent({ type: 'mouseMove', x: Math.ceil(b1.left) + 1, y: midY });
  await new Promise(r => setTimeout(r, 60));
  const hoverAtB1LeftEdge = await readState();

  // Click regen and continue buttons to confirm clickability
  const b2 = rest.full.btns[2];
  await win.webContents.executeJavaScript(\`(() => {
    const btns = document.querySelectorAll('#reply-full .markdown-content-toolbar-end > button');
    btns[0].click();
    btns[2].click();
    return window.__clicks;
  })()\`);
  const clicks = await win.webContents.executeJavaScript('window.__clicks');

  win.webContents.sendInputEvent({ type: 'mouseMove', x: 1, y: 1 });
  return {
    pngPath,
    width,
    rest,
    hoverB0Bg: hoverAtB0RightEdge.full.btns[0].bg,
    hoverB1Bg: hoverAtB1LeftEdge.full.btns[1].bg,
    clicks,
  };
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 660, height: 480, webPreferences: { nodeIntegration: false, contextIsolation: true } });
  const cases = {
    lightNormal: await probeCase(win, { name: 'light-normal', theme: 'light', mode: 'normal', width: 660, height: 480 }),
    darkNormal: await probeCase(win, { name: 'dark-normal', theme: 'dark', mode: 'normal', width: 660, height: 480 }),
    lightCowriter: await probeCase(win, { name: 'light-cowriter', theme: 'light', mode: 'cowriter', width: 460, height: 480 }),
    darkCowriter: await probeCase(win, { name: 'dark-cowriter', theme: 'dark', mode: 'cowriter', width: 460, height: 480 }),
  };
  process.stdout.write(JSON.stringify(cases));
  win.destroy();
  app.quit();
}).catch(err => { console.error(err); app.exit(1); });
`,
    );

    const res = spawnSync(electronPath, [runnerPath], { encoding: 'utf8', timeout: 30000 });
    assert.equal(res.status, 0, `electron probe failed: ${res.stderr}`);
    const cases = JSON.parse(res.stdout);

    for (const [name, c] of Object.entries(cases)) {
      const isDark = name.startsWith('dark');
      const { rest } = c;

      // No horizontal overflow introduced in scroll container
      assert.ok(
        rest.scrollWidth <= rest.clientWidth,
        `${name}: unexpected horizontal overflow (${rest.scrollWidth} > ${rest.clientWidth})`,
      );

      for (const [blockName, block] of [
        ['full', rest.full],
        ['copyFirst', rest.copyFirst],
      ]) {
        // Button box size: 24x24 (compact, comfortably clickable) with 6px radius; SVG icon: 13x13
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

        // Button box starts left of body text (not flush with body text), without clipping left of scroll container
        assert.ok(
          block.btns[0].left < block.pLeft,
          `${name}.${blockName}: first button box should shift left of text`,
        );
        assert.ok(
          block.btns[0].left >= rest.scrollLeft,
          `${name}.${blockName}: first button box must not clip past scroll container left edge`,
        );

        // Right-aligned usage hint stays flush with right edge of body text
        assert.equal(
          Math.round(block.usageRight),
          Math.round(block.pRight),
          `${name}.${blockName}: usage row right alignment`,
        );

        // Actual rendered pixel ink edge of visible icon aligns with body text left ink edge (<= 1px)
        const ink = await measureInkEdge(c.pngPath, c.width, block);
        assert.notEqual(ink.textInkX, null, `${name}.${blockName}: text ink detected`);
        assert.notEqual(ink.iconInkX, null, `${name}.${blockName}: icon ink detected`);
        assert.ok(
          Math.abs(ink.iconInkX - ink.textInkX) <= 1,
          `${name}.${blockName}: visible icon left edge (${ink.iconInkX}) should align with text left edge (${ink.textInkX})`,
        );
      }

      // Hover triggers right up to the shared boundary of adjacent buttons
      const expectedHoverBg = isDark ? 'rgb(38, 38, 38)' : 'rgb(249, 250, 251)';
      assert.equal(c.hoverB0Bg, expectedHoverBg, `${name}: hover near right edge of button 0`);
      assert.equal(c.hoverB1Bg, expectedHoverBg, `${name}: hover near left edge of button 1`);

      // Click wiring intact
      assert.deepEqual(c.clicks, { regen: 1, cont: 1 }, `${name}: clicks fire handlers`);

      // Reply completion time appears after the last action button and before usage row
      const fullTime = rest.full.completedTime;
      assert.ok(fullTime, `${name}: completed time should render on full reply`);
      assert.equal(fullTime.text, '29 分钟前', `${name}: relative completion text`);
      assert.ok(fullTime.title && fullTime.title.length > 0, `${name}: absolute completion tooltip`);
      const lastBtn = rest.full.btns[rest.full.btns.length - 1];
      assert.ok(fullTime.left > lastBtn.right, `${name}: completed time follows last action button`);
      assert.ok(fullTime.right < rest.full.usageLeft, `${name}: completed time precedes usage row`);
      assert.ok(
        Math.abs((fullTime.top + fullTime.bottom) / 2 - (lastBtn.top + lastBtn.bottom) / 2) <= 2,
        `${name}: completed time vertically centered with action buttons`,
      );
      assert.equal(
        fullTime.color,
        isDark ? 'rgb(145, 145, 145)' : 'rgb(115, 115, 115)',
        `${name}: completed time theme color`,
      );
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
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
