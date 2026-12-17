#!/usr/bin/env node
/**
 * Real webpack-bundled Electron DOM, pixel, scrollbar & scroll-behavior regression test
 * for narrow/normal chat layout right-edge alignment and top/bottom gradient fade masks.
 *
 * Verifies in BOTH dark and light themes, across CoWriter narrow/min/normal and single-column
 * narrow/normal widths:
 *   1. `.chat-area-scroll` keeps its deterministic 9px `::-webkit-scrollbar` gutter
 *      (`offsetWidth - clientWidth === 9`) with zero horizontal overflow.
 *   2. Top fade mask (`.chat-body-main::before`) and bottom composer fade mask
 *      (`.chat-composer-backdrop`) both stop cleanly at the scrollbar track left edge
 *      (`main.right - 9px`), never overlapping the scrollbar.
 *   3. `.chat-area-scroll-inner` and right-aligned `.user-bubble` stay strictly inside
 *      both fade masks (`scrollInner.right <= maskRight - 6`), with ZERO bitmap pixel leak
 *      at the top or bottom fade zones (reproducing and ruling out the reference.png leak).
 *   4. Scrollbar thumb is invisible at rest, visibly appears on hover in both themes,
 *      responds to wheel scrolling (down & up), and responds to thumb drag scrolling.
 *
 * Run: cd FlopsDesktop && node scripts/test-chat-narrow-fade-scrollbar-electron.cjs
 */

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");

if (!process.versions.electron) {
  const webpack = require(path.join(root, "node_modules/webpack"));
  const baseConfig = require(path.join(root, "config/webpack.config.js"));
  const electronBin = require(path.join(root, "node_modules/electron"));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-chat-narrow-test-"));
  const probeUserData = path.join(os.tmpdir(), `flops-probe-narrow-test-${crypto.randomUUID()}`);
  const entryPath = path.join(workDir, "entry.jsx");
  const bundleDir = path.join(workDir, "dist");
  const htmlPath = path.join(workDir, "index.html");

  fs.writeFileSync(
    entryPath,
    `
import React, { useState, useLayoutEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import ${JSON.stringify(path.join(root, "src/app.css"))};
import ${JSON.stringify(path.join(root, "src/flops-chat-ui/chat-ui.css"))};
import ${JSON.stringify(path.join(root, "src/cowriter-desktop.css"))};
import ${JSON.stringify(path.join(root, "src/theme-desktop.css"))};
import ${JSON.stringify(path.join(root, "src/components/ReplyRecommendations.css"))};
import ${JSON.stringify(path.join(root, "src/components/ConversationStatusCapsules.css"))};
import { maxCowriterChatContentWidthForMainPx } from ${JSON.stringify(path.join(root, "src/lib/cowriterLayoutStorage.js"))};

function Harness() {
  const [cfg, setCfg] = useState({
    theme: 'dark',
    cowriter: true,
    leftPaneWidth: 720,
    contentMaxWidth: 'auto', // 'auto' | number
    withCapsules: true,
    scrollTop: 54,
  });
  const mainRef = useRef(null);
  const stackRef = useRef(null);
  const contentRef = useRef(null);
  const scrollRef = useRef(null);
  const capsulesRef = useRef(null);
  const [mainWidth, setMainWidth] = useState(0);

  window.__SET_CFG__ = (next) => setCfg((prev) => ({ ...prev, ...next }));

  useLayoutEffect(() => {
    if (cfg.theme === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
    else document.documentElement.removeAttribute('data-theme');
  }, [cfg.theme]);

  useLayoutEffect(() => {
    const main = mainRef.current;
    const stack = stackRef.current;
    const content = contentRef.current;
    const row = capsulesRef.current;
    const sync = () => {
      if (!main) return;
      const col = main.getBoundingClientRect();
      setMainWidth(Math.round(col.width));
      if (content && row) {
        const msg = content.getBoundingClientRect();
        row.style.setProperty('--status-content-left', (msg.left - col.left) + 'px');
        row.style.setProperty('--status-content-right', (col.right - msg.right) + 'px');
        row.style.setProperty('--status-viewport-cutoff', Math.max(0, col.right - document.documentElement.clientWidth) + 'px');
      }
      if (stack && content) {
        const frame = stack.getBoundingClientRect();
        const msg = content.getBoundingClientRect();
        stack.style.setProperty('--chat-composer-content-left', (msg.left - frame.left) + 'px');
        stack.style.setProperty('--chat-composer-content-right', (frame.right - msg.right) + 'px');
      }
    };
    sync();
    const ro = new ResizeObserver(sync);
    if (main) ro.observe(main);
    if (stack) ro.observe(stack);
    if (content) ro.observe(content, { box: 'border-box' });
    window.addEventListener('resize', sync);
    return () => { ro.disconnect(); window.removeEventListener('resize', sync); };
  }, [cfg]);

  useLayoutEffect(() => {
    if (scrollRef.current && typeof cfg.scrollTop === 'number') {
      scrollRef.current.scrollTop = cfg.scrollTop;
    }
  }, [cfg.scrollTop, cfg.cowriter, cfg.leftPaneWidth, cfg.contentMaxWidth]);

  const effectiveMaxPx =
    typeof cfg.contentMaxWidth === 'number'
      ? cfg.contentMaxWidth
      : mainWidth > 0
        ? maxCowriterChatContentWidthForMainPx(mainWidth)
        : 640;

  window.__MEASURE__ = () => {
    const q = (s) => document.querySelector(s);
    const main = q('.chat-body-main');
    const scroll = q('.chat-area-scroll');
    const inner = q('.chat-area-scroll-inner');
    const bubble = q('.user-bubble');
    const composerPill = q('.composer-pill');
    const backdrop = q('.chat-composer-backdrop');
    const capsules = q('.conversation-status-capsules');
    const mainRect = main.getBoundingClientRect();
    const scrollRect = scroll.getBoundingClientRect();
    const innerRect = inner.getBoundingClientRect();
    const bubbleRect = bubble.getBoundingClientRect();
    const pillRect = composerPill.getBoundingClientRect();
    const backdropRect = backdrop.getBoundingClientRect();
    const capRect = capsules ? capsules.getBoundingClientRect() : null;
    const beforeStyle = getComputedStyle(main, '::before');
    const beforeRightPx = parseFloat(beforeStyle.right);
    return {
      dpr: window.devicePixelRatio || 1,
      main: { left: +mainRect.left.toFixed(2), right: +mainRect.right.toFixed(2), top: +mainRect.top.toFixed(2), bottom: +mainRect.bottom.toFixed(2), width: +mainRect.width.toFixed(2) },
      mainBefore: {
        rightCss: beforeStyle.right,
        heightCss: beforeStyle.height,
        rightEdge: +(mainRect.right - beforeRightPx).toFixed(2),
      },
      backdrop: { left: +backdropRect.left.toFixed(2), right: +backdropRect.right.toFixed(2), top: +backdropRect.top.toFixed(2) },
      scroll: {
        left: +scrollRect.left.toFixed(2),
        right: +scrollRect.right.toFixed(2),
        top: +scrollRect.top.toFixed(2),
        bottom: +scrollRect.bottom.toFixed(2),
        offsetWidth: scroll.offsetWidth,
        clientWidth: scroll.clientWidth,
        scrollWidth: scroll.scrollWidth,
        scrollbarW: scroll.offsetWidth - scroll.clientWidth,
        trackLeftEdge: +(scrollRect.left + scroll.clientWidth).toFixed(2),
        scrollTop: +scroll.scrollTop.toFixed(2),
        scrollHeight: scroll.scrollHeight,
        clientHeight: scroll.clientHeight,
        isHovered: scroll.matches(':hover'),
      },
      inner: { left: +innerRect.left.toFixed(2), right: +innerRect.right.toFixed(2), width: +innerRect.width.toFixed(2) },
      bubble: { left: +bubbleRect.left.toFixed(2), right: +bubbleRect.right.toFixed(2), top: +bubbleRect.top.toFixed(2), bottom: +bubbleRect.bottom.toFixed(2) },
      composerPill: { left: +pillRect.left.toFixed(2), right: +pillRect.right.toFixed(2), top: +pillRect.top.toFixed(2) },
      capsules: capRect ? { left: +capRect.left.toFixed(2), right: +capRect.right.toFixed(2) } : null,
    };
  };

  return (
    <div style={{ width: '100vw', height: '100vh', display: 'flex', flexDirection: 'column', background: 'var(--dt-bg, #ffffff)' }}>
      <div className="app-content" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', padding: 0 }}>
        <div className={'chat-tab-layout' + (cfg.cowriter ? ' chat-tab-layout--cowriter' : '')}>
          <div className="chat-tab-body">
            <div className="chat-tab-main">
              <div className="chat-panels-stack" style={{ marginTop: 0 }}>
                <div className="chat-panel-layer is-active">
                  <div className={'chat-body' + (cfg.cowriter ? ' chat-body--cowriter' : '')}>
                    {cfg.cowriter ? (
                      <div
                        className="cowriter-doc-pane-shell"
                        style={{
                          width: cfg.leftPaneWidth + 'px',
                          background: 'var(--dt-raised, #f5f5f5)',
                          borderRadius: 16,
                          border: '1px solid var(--dt-border, #e5e5e5)',
                        }}
                      >
                        <div style={{ padding: 16, fontSize: 13, color: 'var(--dt-text-dim, #666)' }}>
                          Left workspace pane ({cfg.leftPaneWidth}px)
                        </div>
                      </div>
                    ) : null}
                    <div
                      className="chat-body-main"
                      ref={mainRef}
                      style={cfg.cowriter ? { '--chat-content-max-width': effectiveMaxPx + 'px' } : undefined}
                    >
                      <div
                        className="conversation-status-capsules"
                        ref={capsulesRef}
                        data-workspace-expanded={String(cfg.cowriter)}
                        data-scroll-hidden="false"
                      >
                        <div className="conversation-status-capsule-track">
                          {cfg.withCapsules ? (
                            <>
                              <div className="conversation-status-capsule-slot">
                                <button type="button" className="reply-recommendations__option conversation-status-capsule">
                                  <span className="conversation-status-capsule__label">提示胶囊样式</span>
                                  <span className="conversation-status-capsule__runtime">4m41s</span>
                                </button>
                              </div>
                              <div className="conversation-status-capsule-slot">
                                <button type="button" className="reply-recommendations__option conversation-status-capsule">
                                  <span className="conversation-status-capsule__label">新建对话菜单精简</span>
                                  <span className="conversation-status-capsule__runtime">5m45s</span>
                                </button>
                              </div>
                            </>
                          ) : null}
                        </div>
                      </div>
                      <div className="chat-body-main__stack" ref={stackRef}>
                        <div className="chat-area">
                          <div className="chat-area-scroll chat-area-scroll--nonvirtual" ref={scrollRef}>
                            <div className="chat-area-scroll-inner" ref={contentRef}>
                              <div className="user-bubble-wrap">
                                <div className="bubble user-bubble">
                                  我想要这个新建时候的下拉框，确认按钮有一个回车快捷键，以及所用身份和所属项目都做成一个向右箭头的圆角矩形，点了才会有二级菜单来选择
                                </div>
                              </div>
                              <div style={{ padding: 14, borderRadius: 12, border: '1px solid var(--dt-border, #e5e5e5)', background: 'var(--dt-raised, #fafafa)' }}>
                                FLOPS · 下载附件 reference.png — 成功
                              </div>
                              {Array.from({ length: 18 }).map((_, i) => (
                                <div key={i} className="user-bubble-wrap">
                                  <div className="bubble user-bubble">
                                    第 {i + 2} 条测试消息：验证深浅色、窄宽和正常宽下顶部/底部渐变遮罩、滚动条槽位与滚动行为。
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        </div>
                        <div className="chat-composer-wrap">
                          <div className="chat-composer-backdrop" />
                          <div className="chat-composer-chrome-parent">
                            <div className="chat-composer-chrome">
                              <div className="composer-pill" style={{ height: 54, borderRadius: 27, border: '1px solid var(--dt-border, #e5e5e5)', background: 'var(--dt-raised, #fff)' }} />
                            </div>
                          </div>
                        </div>
                      </div>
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

createRoot(document.getElementById('root')).render(<Harness />);
`,
  );
  fs.writeFileSync(
    htmlPath,
    `<!doctype html><html><head><meta charset="utf-8" /></head><body style="margin:0;overflow:hidden"><div id="root"></div><script src="dist/bundle.js"></script></body></html>`,
  );

  const compiler = webpack({
    ...baseConfig,
    mode: "development",
    devtool: false,
    entry: entryPath,
    output: { path: bundleDir, filename: "bundle.js" },
  });

  compiler.run((err, stats) => {
    try {
      if (err) throw err;
      if (stats.hasErrors()) throw new Error(stats.toString("errors-only"));
      fs.mkdirSync(probeUserData, { recursive: true });
      const res = spawnSync(
        electronBin,
        [`--user-data-dir=${probeUserData}`, __filename],
        {
          cwd: root,
          stdio: "inherit",
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "", FLOPS_NARROW_TEST_HTML: htmlPath },
        },
      );
      process.exit(res.status ?? 1);
    } catch (e) {
      console.error(e);
      process.exit(1);
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
      fs.rmSync(probeUserData, { recursive: true, force: true });
    }
  });
  return;
}

const { app, BrowserWindow } = require("electron");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function samplePixel(img, cssX, cssY, dpr) {
  const { width, height } = img.getSize();
  const px = Math.max(0, Math.min(width - 1, Math.round(cssX * dpr)));
  const py = Math.max(0, Math.min(height - 1, Math.round(cssY * dpr)));
  const buf = img.toBitmap(); // BGRA
  const off = (py * width + px) * 4;
  return { r: buf[off + 2], g: buf[off + 1], b: buf[off], a: buf[off + 3] };
}

function colorDist(a, b) {
  return Math.max(Math.abs(a.r - b.r), Math.abs(a.g - b.g), Math.abs(a.b - b.b));
}

app.whenReady().then(async () => {
  const shotDir = process.env.FLOPS_NARROW_SHOT_DIR || "";
  let win;
  const consoleErrors = [];
  try {
    setTimeout(() => {
      console.error("TIMEOUT: test-chat-narrow-fade-scrollbar-electron exceeded 60s");
      app.exit(1);
    }, 60000).unref();
    win = new BrowserWindow({
      width: 1400,
      height: 700,
      useContentSize: true,
      show: false,
      x: -4000,
      y: -4000,
      webPreferences: {
        contextIsolation: false,
        nodeIntegration: false,
        offscreen: true,
        backgroundThrottling: false,
      },
    });
    win.webContents.on("console-message", (_e, level, msg) => {
      if (level >= 3) consoleErrors.push(msg);
    });
    await win.loadFile(process.env.FLOPS_NARROW_TEST_HTML);
    await wait(250);
    win.webContents.focus();

    const cases = [
      { name: "cowriter-narrow-372", winW: 1120, cfg: { cowriter: true, leftPaneWidth: 720, contentMaxWidth: "auto", withCapsules: true, scrollTop: 58 } },
      { name: "cowriter-min-360", winW: 1120, cfg: { cowriter: true, leftPaneWidth: 732, contentMaxWidth: "auto", withCapsules: true, scrollTop: 58 } },
      { name: "cowriter-normal-450", winW: 1400, cfg: { cowriter: true, leftPaneWidth: 530, contentMaxWidth: 450, withCapsules: true, scrollTop: 58 } },
      { name: "cowriter-normal-full", winW: 1400, cfg: { cowriter: true, leftPaneWidth: 530, contentMaxWidth: "auto", withCapsules: true, scrollTop: 58 } },
      { name: "single-narrow-380", winW: 380, cfg: { cowriter: false, leftPaneWidth: 0, contentMaxWidth: "auto", withCapsules: true, scrollTop: 58 } },
      { name: "single-normal-1120", winW: 1120, cfg: { cowriter: false, leftPaneWidth: 0, contentMaxWidth: "auto", withCapsules: true, scrollTop: 58 } },
    ];

    const summary = [];
    for (const theme of ["dark", "light"]) {
      const expectedBg = theme === "dark" ? { r: 22, g: 22, b: 22 } : { r: 255, g: 255, b: 255 };

      for (const tc of cases) {
        win.setContentSize(tc.winW, 700);
        // Move cursor outside scroll area first so scrollbar starts at rest
        win.webContents.sendInputEvent({ type: "mouseMove", x: 5, y: 5 });
        await wait(80);
        await win.webContents.executeJavaScript(
          `window.__SET_CFG__(${JSON.stringify({ ...tc.cfg, theme })})`,
        );
        await wait(160);
        await win.webContents.executeJavaScript(
          `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`,
        );

        const m = await win.webContents.executeJavaScript(`window.__MEASURE__()`);
        const tag = `${theme}/${tc.name}`;

        // 1. Scrollbar gutter & zero horizontal overflow
        assert.equal(m.scroll.scrollbarW, 9, `${tag}: scrollbar gutter must be 9px`);
        assert.equal(m.scroll.scrollWidth, m.scroll.clientWidth, `${tag}: scroll container must not overflow horizontally`);

        // 2. Fade masks align strictly to scrollbar track left edge (zero overlap with scrollbar)
        assert.ok(
          Math.abs(m.mainBefore.rightEdge - m.scroll.trackLeftEdge) <= 0.5,
          `${tag}: top fade rightEdge (${m.mainBefore.rightEdge}) must align to scrollbar track left (${m.scroll.trackLeftEdge})`,
        );
        assert.ok(
          Math.abs(m.backdrop.right - m.scroll.trackLeftEdge) <= 0.5,
          `${tag}: bottom backdrop right (${m.backdrop.right}) must align to scrollbar track left (${m.scroll.trackLeftEdge})`,
        );

        // 3. Message column & user bubble stay strictly inside fade masks & clear of scrollbar
        assert.ok(
          m.inner.right <= m.mainBefore.rightEdge - 6,
          `${tag}: inner.right (${m.inner.right}) must stay >=6px inside top fade (${m.mainBefore.rightEdge})`,
        );
        assert.ok(
          m.bubble.right <= m.mainBefore.rightEdge - 6,
          `${tag}: userBubble.right (${m.bubble.right}) must stay >=6px inside top fade (${m.mainBefore.rightEdge})`,
        );
        assert.ok(
          m.inner.right <= m.backdrop.right - 6,
          `${tag}: inner.right (${m.inner.right}) must stay >=6px inside bottom backdrop (${m.backdrop.right})`,
        );

        // 4. Composer pill right edge matches scroll-inner right edge
        assert.ok(
          Math.abs(m.composerPill.right - m.inner.right) <= 1,
          `${tag}: composerPill.right (${m.composerPill.right}) must match inner.right (${m.inner.right})`,
        );

        // 5. Real pixel verification in top solid fade strip (y = main.top + 8)
        const restImg = await win.webContents.capturePage();
        const topSolidY = m.main.top + 8;
        let maxTopLeakDist = 0;
        for (let x = Math.ceil(m.inner.left); x <= Math.floor(m.main.right - 1); x += 1) {
          const px = samplePixel(restImg, x, topSolidY, m.dpr);
          const d = colorDist(px, expectedBg);
          if (d > maxTopLeakDist) maxTopLeakDist = d;
        }
        assert.ok(
          maxTopLeakDist <= 3,
          `${tag}: top solid fade zone must have ZERO leak (max RGB diff from bg=${maxTopLeakDist})`,
        );

        // 6. Real pixel verification in bottom solid backdrop right of pill / bubble right edge
        //    (allow tiny <=10 soft halo from .composer-pill's own box-shadow; any leaked bubble border is >=30)
        const botSolidY = m.composerPill.top + 10;
        let maxBotLeakDist = 0;
        for (let x = Math.ceil(m.inner.right + 1); x <= Math.floor(m.scroll.trackLeftEdge - 1); x += 1) {
          const px = samplePixel(restImg, x, botSolidY, m.dpr);
          const d = colorDist(px, expectedBg);
          if (d > maxBotLeakDist) maxBotLeakDist = d;
        }
        assert.ok(
          maxBotLeakDist <= 10,
          `${tag}: bottom solid backdrop right margin must have ZERO bubble leak (max RGB diff=${maxBotLeakDist})`,
        );

        // 7. At rest (not hovered), scrollbar thumb should be invisible
        const sbCenterX = m.scroll.trackLeftEdge + 4.5;
        let maxRestSbDist = 0;
        for (let y = Math.ceil(m.scroll.top + 20); y < Math.floor(m.scroll.bottom - 20); y += 8) {
          const px = samplePixel(restImg, sbCenterX, y, m.dpr);
          const d = colorDist(px, expectedBg);
          if (d > maxRestSbDist) maxRestSbDist = d;
        }
        assert.ok(
          maxRestSbDist <= 3,
          `${tag}: scrollbar thumb should be transparent at rest (max diff=${maxRestSbDist})`,
        );

        // 8. Hover over scroll area -> scrollbar thumb becomes visible!
        const hoverX = Math.round(m.scroll.left + m.scroll.clientWidth / 2);
        const hoverY = Math.round(m.scroll.top + 160);
        win.webContents.sendInputEvent({ type: "mouseMove", x: hoverX, y: hoverY });
        await wait(260); // wait for 0.2s thumb opacity transition
        const hoverState = await win.webContents.executeJavaScript(`window.__MEASURE__().scroll`);
        const hoverImg = await win.webContents.capturePage();
        if (shotDir) {
          fs.mkdirSync(shotDir, { recursive: true });
          fs.writeFileSync(path.join(shotDir, `${theme}_${tc.name}.png`), hoverImg.toPNG());
        }
        let maxHoverSbDist = 0;
        let thumbY = -1;
        for (let y = Math.ceil(m.scroll.top + 4); y < Math.floor(m.scroll.bottom - 4); y += 4) {
          const px = samplePixel(hoverImg, sbCenterX, y, m.dpr);
          const d = colorDist(px, expectedBg);
          if (d > maxHoverSbDist) {
            maxHoverSbDist = d;
            thumbY = y;
          }
        }
        assert.ok(
          maxHoverSbDist >= 18,
          `${tag}: hovered scrollbar thumb must be clearly visible (max diff=${maxHoverSbDist}, isHovered=${hoverState.isHovered})`,
        );

        // 9. Verify wheel scrolling (down & up) and scrollbar thumb drag on narrow & normal cases
        if (tc.name === "cowriter-narrow-372" || tc.name === "single-narrow-380" || tc.name === "cowriter-normal-450") {
          const beforeWheel = await win.webContents.executeJavaScript(`document.querySelector('.chat-area-scroll').scrollTop`);
          win.webContents.sendInputEvent({ type: "mouseWheel", x: hoverX, y: hoverY, deltaX: 0, deltaY: -180, canScroll: true });
          await wait(160);
          const afterWheelDown = await win.webContents.executeJavaScript(`document.querySelector('.chat-area-scroll').scrollTop`);
          assert.ok(
            afterWheelDown > beforeWheel + 40,
            `${tag}: wheel down must increase scrollTop (${beforeWheel} -> ${afterWheelDown})`,
          );

          win.webContents.sendInputEvent({ type: "mouseWheel", x: hoverX, y: hoverY, deltaX: 0, deltaY: 100, canScroll: true });
          await wait(160);
          const afterWheelUp = await win.webContents.executeJavaScript(`document.querySelector('.chat-area-scroll').scrollTop`);
          assert.ok(
            afterWheelUp < afterWheelDown - 20,
            `${tag}: wheel up must decrease scrollTop (${afterWheelDown} -> ${afterWheelUp})`,
          );

          // Drag scrollbar thumb downward (compute live thumb center after wheel scrolling)
          const liveScroll = await win.webContents.executeJavaScript(
            `(() => { const s = document.querySelector('.chat-area-scroll'); const r = s.getBoundingClientRect(); return { top: r.top, scrollTop: s.scrollTop, scrollHeight: s.scrollHeight, clientHeight: s.clientHeight }; })()`,
          );
          const dragStartX = Math.round(sbCenterX);
          const thumbTop = liveScroll.top + (liveScroll.scrollTop / liveScroll.scrollHeight) * liveScroll.clientHeight;
          const thumbH = Math.max(24, (liveScroll.clientHeight / liveScroll.scrollHeight) * liveScroll.clientHeight);
          const dragStartY = Math.round(thumbTop + thumbH / 2);
          const beforeDrag = liveScroll.scrollTop;
          win.webContents.sendInputEvent({ type: "mouseMove", x: dragStartX, y: dragStartY });
          await wait(40);
          win.webContents.sendInputEvent({ type: "mouseDown", x: dragStartX, y: dragStartY, button: "left", clickCount: 1 });
          await wait(40);
          win.webContents.sendInputEvent({ type: "mouseMove", x: dragStartX, y: dragStartY + 120, button: "left" });
          await wait(60);
          win.webContents.sendInputEvent({ type: "mouseUp", x: dragStartX, y: dragStartY + 120, button: "left", clickCount: 1 });
          await wait(120);
          const afterDrag = await win.webContents.executeJavaScript(`document.querySelector('.chat-area-scroll').scrollTop`);
          assert.ok(
            afterDrag > beforeDrag + 60,
            `${tag}: dragging scrollbar thumb must increase scrollTop (${beforeDrag} -> ${afterDrag})`,
          );
        }

        summary.push({
          tag,
          mainW: m.main.width,
          scrollbarW: m.scroll.scrollbarW,
          innerRight: m.inner.right,
          maskRight: m.mainBefore.rightEdge,
          trackLeft: m.scroll.trackLeftEdge,
          marginInsideMask: +(m.mainBefore.rightEdge - m.inner.right).toFixed(2),
          maxTopLeakDist,
          maxBotLeakDist,
          maxHoverSbDist,
        });
      }
    }

    assert.equal(consoleErrors.length, 0, `Unexpected console errors: ${consoleErrors.join("; ")}`);
    console.log("PASS: test-chat-narrow-fade-scrollbar-electron");
    console.table(summary);
  } catch (err) {
    console.error(err);
    if (win && !win.isDestroyed()) win.destroy();
    app.exit(1);
    return;
  }
  if (win && !win.isDestroyed()) win.destroy();
  app.exit(0);
});
