#!/usr/bin/env node
/**
 * Real webpack-bundled Electron DOM & pixel regression test for Desktop chat top scroll spacing.
 *
 * Verifies in BOTH dark and light themes:
 *   1. New conversation (no timestamp, first user message with conversation ref chip + Thinking):
 *      first visible content sits strictly below `.chat-body-main::before` top fade mask (`50px`),
 *      with zero fade/clipping on the first bubble (verified by DOM geometry & real bitmap pixels).
 *   2. Historical conversation (short & long first messages, timestamps) scrolled to top (`scrollTop=0`):
 *      first visible content clears the top fade mask completely.
 *   3. Scrolled state (`scrollTop > 0`): top clearance scrolls out naturally, messages glide into
 *      `.chat-body-main::before`, solid top band masks cleanly to background, and gradient smoothly
 *      attenuates scrolled messages (preserving gradient & scroll fade effect).
 *   4. CoWriter split mode without capsules: `padding-top` matches `51px` CoWriter fade height
 *      instead of being clobbered to `16px` by `padding-block`.
 *   5. Status capsules active: `ConversationStatusCapsules.css` still overrides `padding-top` to `74.6px`.
 *   6. Deleted conversation: `padding-top` resets to `0px` so notice remains centered.
 *
 * Run: cd FlopsDesktop && node scripts/test-chat-top-spacing-electron.cjs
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
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-chat-top-spacing-"));
  const probeUserData = path.join(os.tmpdir(), `flops-probe-top-spacing-${crypto.randomUUID()}`);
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
import { ConversationReferencesProvider } from ${JSON.stringify(path.join(root, "src/flops-chat-ui/ConversationReferences.jsx"))};
import { UserMessageBubbleRow } from ${JSON.stringify(path.join(root, "src/flops-chat-ui"))};
import { configureChatTime } from ${JSON.stringify(path.join(root, "src/flops-chat-ui/utils/formatMessageTime.js"))};

import { parseInstant } from ${JSON.stringify(path.join(root, "src/flowtask-core/utils/timezone.js"))};

configureChatTime({ getUserTimeZone: () => 'Asia/Shanghai', parseUserInstant: parseInstant });

const REF_API = {
  openConversation: () => {},
  resolveConversationTitle: () => 'Orbit 重建',
};

const REF_METADATA = {
  flops_refs: [
    {
      key: 'ref-conv-1',
      kind: 'conversation',
      conversation_id: 'conv-orbit',
      title: 'Orbit 重建',
      label: '对话: Orbit 重建',
      mention_text: '@Orbit 重建',
    },
  ],
};

function Harness() {
  const [cfg, setCfg] = useState({
    theme: 'dark',
    cowriter: false,
    withCapsules: false,
    deleted: false,
    scenario: 'new-ref', // 'new-ref' | 'short-msg' | 'long-first' | 'history'
    scrollTop: 0,
  });
  const scrollRef = useRef(null);

  window.__SET_CFG__ = (next) => setCfg((prev) => ({ ...prev, ...next }));

  useLayoutEffect(() => {
    if (cfg.theme === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
    else document.documentElement.removeAttribute('data-theme');
  }, [cfg.theme]);

  useLayoutEffect(() => {
    if (scrollRef.current && typeof cfg.scrollTop === 'number') {
      scrollRef.current.scrollTop = cfg.scrollTop;
    }
  }, [cfg.scrollTop, cfg.scenario, cfg.cowriter, cfg.withCapsules, cfg.deleted]);

  window.__MEASURE__ = () => {
    const q = (s) => document.querySelector(s);
    const bar = q('.conversation-bar');
    const main = q('.chat-body-main');
    const scroll = q('.chat-area-scroll');
    const inner = q('.chat-area-scroll-inner');
    const firstRow = q('.chat-virtual-row') || q('.chat-conversation-deleted');
    const firstBubble = q('.user-bubble');
    const firstTime = q('.user-message-time');
    const beforeStyle = getComputedStyle(main, '::before');
    const scrollStyle = getComputedStyle(scroll);
    const rectOf = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: +r.left.toFixed(2), right: +r.right.toFixed(2), top: +r.top.toFixed(2), bottom: +r.bottom.toFixed(2), width: +r.width.toFixed(2), height: +r.height.toFixed(2) };
    };
    return {
      dpr: window.devicePixelRatio || 1,
      convBar: rectOf(bar),
      main: rectOf(main),
      fadeHeight: parseFloat(beforeStyle.height),
      fadeBackground: beforeStyle.backgroundImage,
      scroll: {
        ...rectOf(scroll),
        paddingTop: parseFloat(scrollStyle.paddingTop),
        scrollPaddingTop: parseFloat(scrollStyle.scrollPaddingTop),
        scrollTop: +scroll.scrollTop.toFixed(2),
        scrollHeight: scroll.scrollHeight,
        clientHeight: scroll.clientHeight,
      },
      inner: rectOf(inner),
      firstRow: rectOf(firstRow),
      firstBubble: rectOf(firstBubble),
      firstTime: rectOf(firstTime),
    };
  };

  const renderRows = () => {
    if (cfg.deleted) {
      return (
        <div className="chat-conversation-deleted">
          <p className="chat-conversation-deleted-text">对话已删除，点击关闭</p>
          <button type="button" className="chat-conversation-deleted-close">关闭</button>
        </div>
      );
    }
    if (cfg.scenario === 'new-ref') {
      return (
        <div className="chat-virtual-outer" style={{ position: 'relative', width: '100%' }}>
          <div className="chat-virtual-row chat-virtual-row--gapped">
            <UserMessageBubbleRow
              content="@Orbit 重建 你看下这个对话，最后我交付的任务，你接手"
              metadata={REF_METADATA}
              afterUserIndex={0}
              regenDisabled
            />
          </div>
          <div className="chat-virtual-row">
            <div className="assistant-bubble-wrap">
              <div className="bubble assistant-bubble">
                <span className="bubble-role">FLOPS (THINKING)</span>
                <div className="assistant-text-block">Thinking ...</div>
              </div>
            </div>
          </div>
        </div>
      );
    }
    if (cfg.scenario === 'short-msg') {
      return (
        <div className="chat-virtual-outer" style={{ position: 'relative', width: '100%' }}>
          <div className="chat-virtual-row chat-virtual-row--gapped">
            <UserMessageBubbleRow content="你好" metadata={{}} afterUserIndex={0} regenDisabled />
          </div>
          <div className="chat-virtual-row">
            <div className="assistant-bubble-wrap">
              <div className="bubble assistant-bubble">
                <span className="bubble-role">FLOPS</span>
                <div className="assistant-text-block">你好，有什么可以帮你的？</div>
              </div>
            </div>
          </div>
        </div>
      );
    }
    if (cfg.scenario === 'long-first') {
      const longText = Array.from({ length: 10 }, (_, i) => \`第 \${i + 1} 行：这是一条较长的首条用户消息，用于验证滚动置顶时首行完整可见、不落入顶部渐变遮罩，且向下滚动时上半部分能够平滑进入渐变遮罩。\`).join('\\n');
      return (
        <div className="chat-virtual-outer" style={{ position: 'relative', width: '100%' }}>
          <div className="chat-virtual-row chat-virtual-row--gapped">
            <UserMessageBubbleRow
              content={longText}
              metadata={{ timestamp: '2026-12-23T10:15:00.000Z' }}
              afterUserIndex={0}
              regenDisabled
            />
          </div>
          {Array.from({ length: 12 }, (_, i) => (
            <div key={i} className="chat-virtual-row chat-virtual-row--gapped">
              <div className="assistant-bubble-wrap">
                <div className="bubble assistant-bubble">
                  <span className="bubble-role">FLOPS</span>
                  <div className="assistant-text-block">历史回复片段 #{i + 1}：保持滚动空间充足。</div>
                </div>
              </div>
            </div>
          ))}
        </div>
      );
    }
    // history
    return (
      <div className="chat-virtual-outer" style={{ position: 'relative', width: '100%' }}>
        {Array.from({ length: 14 }, (_, i) => (
          <React.Fragment key={i}>
            <div className="chat-virtual-row chat-virtual-row--gapped">
              <UserMessageBubbleRow
                content={i === 0 ? '@Orbit 重建 第一条历史消息：验证滚动置顶与中段滚动渐隐效果' : \`第 \${i + 1} 条历史用户消息，用于撑满滚动高度以便验证顶部渐变遮罩。\`}
                metadata={i === 0 ? { ...REF_METADATA, timestamp: '2026-12-23T09:00:00.000Z' } : { timestamp: '2026-12-23T09:05:00.000Z' }}
                afterUserIndex={i}
                regenDisabled
              />
            </div>
            <div className="chat-virtual-row chat-virtual-row--gapped">
              <div className="assistant-bubble-wrap">
                <div className="bubble assistant-bubble">
                  <span className="bubble-role">FLOPS</span>
                  <div className="assistant-text-block">这是第 {i + 1} 轮回复正文内容，滚动时应顺滑进入顶部渐变遮罩。</div>
                </div>
              </div>
            </div>
          </React.Fragment>
        ))}
      </div>
    );
  };

  return (
    <ConversationReferencesProvider api={REF_API}>
      <div style={{ width: '100vw', height: '100vh', display: 'flex', flexDirection: 'column', background: 'var(--dt-bg, #ffffff)' }}>
        <div className="app-top-bar" style={{ paddingTop: 10, paddingBottom: 6 }}>
          <div />
          <div className="tabs">
            <button type="button" className="tab active">Chat</button>
            <button type="button" className="tab">设置</button>
          </div>
          <div />
        </div>
        <div className="app-content" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', padding: 0 }}>
          <div className={'chat-tab-layout' + (cfg.cowriter ? ' chat-tab-layout--cowriter' : '')}>
            <div className="chat-tab-body">
              <div className="chat-tab-main">
                <div className="conversation-bar">
                  <div className="conversation-tabs-wrap" style={{ display: 'flex', gap: 6, overflow: 'hidden' }}>
                    <button type="button" className="conversation-tab">Orbit 重建</button>
                    <button type="button" className="conversation-tab active">新对话</button>
                    <button type="button" className="conversation-tab">KIRI采集系统</button>
                  </div>
                </div>
                <div className="chat-panels-stack">
                  <div className="chat-panel-layer is-active">
                    <div className={'chat-body' + (cfg.cowriter ? ' chat-body--cowriter' : '')}>
                      {cfg.cowriter ? (
                        <div
                          className="cowriter-doc-pane-shell"
                          style={{
                            width: '440px',
                            background: 'var(--dt-raised, #f5f5f5)',
                            borderRadius: 16,
                            border: '1px solid var(--dt-border, #e5e5e5)',
                          }}
                        >
                          <div style={{ padding: 20, fontSize: 13, color: 'var(--dt-text-dim, #666)' }}>
                            CoWriter Left Pane
                          </div>
                        </div>
                      ) : null}
                      <div className="chat-body-main">
                        <div
                          className="conversation-status-capsules"
                          data-workspace-expanded={String(cfg.cowriter)}
                          data-scroll-hidden="false"
                        >
                          <div className="conversation-status-capsule-track">
                            {cfg.withCapsules ? (
                              <div className="conversation-status-capsule-slot">
                                <button type="button" className="reply-recommendations__option conversation-status-capsule">
                                  <span className="conversation-status-capsule__label">运行中的子任务</span>
                                </button>
                              </div>
                            ) : null}
                          </div>
                        </div>
                        <div className="chat-body-main__stack">
                          <div className={'chat-area' + (cfg.deleted ? ' chat-area--conversation-deleted' : '')}>
                            <div
                              className={'chat-area-scroll chat-area-scroll--nonvirtual' + (cfg.deleted ? ' chat-area-scroll--conversation-deleted' : '')}
                              ref={scrollRef}
                            >
                              <div className="chat-area-scroll-inner">
                                {renderRows()}
                              </div>
                            </div>
                          </div>
                          {!cfg.deleted ? (
                            <div className="chat-composer-wrap">
                              <div className="chat-composer-backdrop" />
                              <div className="chat-composer-chrome-parent">
                                <div className="chat-composer-chrome">
                                  <div className="composer-pill" style={{ height: 54, borderRadius: 27, border: '1px solid var(--dt-border, #e5e5e5)', background: 'var(--dt-raised, #fff)' }} />
                                </div>
                              </div>
                            </div>
                          ) : null}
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
    </ConversationReferencesProvider>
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
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "", FLOPS_TOP_SPACING_HTML: htmlPath },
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
  const shotDir = process.env.FLOPS_TOP_SPACING_SHOT_DIR || "";
  let win;
  const consoleErrors = [];
  try {
    setTimeout(() => {
      console.error("TIMEOUT: test-chat-top-spacing-electron exceeded 60s");
      app.exit(1);
    }, 60000).unref();

    win = new BrowserWindow({
      width: 1080,
      height: 680,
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
    await win.loadFile(process.env.FLOPS_TOP_SPACING_HTML);
    await wait(220);

    const setAndMeasure = async (cfg, shotName = "") => {
      await win.webContents.executeJavaScript(`window.__SET_CFG__(${JSON.stringify(cfg)})`);
      await wait(120);
      await win.webContents.executeJavaScript(
        `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`,
      );
      const m = await win.webContents.executeJavaScript(`window.__MEASURE__()`);
      const img = await win.webContents.capturePage();
      if (shotDir && shotName) {
        fs.mkdirSync(shotDir, { recursive: true });
        fs.writeFileSync(path.join(shotDir, `${shotName}.png`), img.toPNG());
      }
      return { m, img };
    };

    const summary = [];

    for (const theme of ["dark", "light"]) {
      const expectedBg = theme === "dark" ? { r: 22, g: 22, b: 22 } : { r: 255, g: 255, b: 255 };

      // 1. New conversation with conversation ref chip, NO timestamp (exact screenshot scenario)
      {
        const { m, img } = await setAndMeasure(
          { theme, cowriter: false, withCapsules: false, deleted: false, scenario: "new-ref", scrollTop: 0 },
          `${theme}_new_ref`,
        );
        const fadeBottom = m.main.top + m.fadeHeight;
        assert.equal(m.fadeHeight, 50, `${theme}/new-ref: top fade height must stay 50px`);
        assert.equal(m.scroll.paddingTop, 50, `${theme}/new-ref: scroll padding-top must be 50px`);
        assert.equal(m.scroll.scrollPaddingTop, 50, `${theme}/new-ref: scroll-padding-top must be 50px`);
        assert.ok(
          m.firstRow.top >= fadeBottom + 4,
          `${theme}/new-ref: firstRow.top (${m.firstRow.top}) must sit cleanly below top fade bottom (${fadeBottom})`,
        );
        assert.ok(
          m.firstBubble.top >= fadeBottom + 4,
          `${theme}/new-ref: firstBubble.top (${m.firstBubble.top}) must sit cleanly below top fade bottom (${fadeBottom})`,
        );
        // Pixel check: top edge of bubble vs bottom edge of bubble must match (zero top fade dimming!)
        const sampleX = m.firstBubble.right - 16;
        const topEdgePx = samplePixel(img, sampleX, m.firstBubble.top + 3, m.dpr);
        const botEdgePx = samplePixel(img, sampleX, m.firstBubble.bottom - 3, m.dpr);
        assert.ok(
          colorDist(topEdgePx, botEdgePx) <= 3,
          `${theme}/new-ref: bubble top edge (${JSON.stringify(topEdgePx)}) must not be dimmed by top fade (bottom=${JSON.stringify(botEdgePx)})`,
        );
        // Pixel check: clearance band between convBar bottom and fadeBottom must be pure bg
        const gapPx = samplePixel(img, sampleX, m.convBar.bottom + 14, m.dpr);
        assert.ok(
          colorDist(gapPx, expectedBg) <= 3,
          `${theme}/new-ref: clearance band above first bubble must be pure bg (got ${JSON.stringify(gapPx)})`,
        );
        summary.push({
          case: `${theme}/new-ref`,
          fadeH: m.fadeHeight,
          padTop: m.scroll.paddingTop,
          firstTop: m.firstRow.top,
          fadeBot: +fadeBottom.toFixed(2),
          clearPx: +(m.firstRow.top - fadeBottom).toFixed(2),
          gapBelowBar: +(m.firstRow.top - m.convBar.bottom).toFixed(2),
        });
      }

      // 2. Short single-line first message
      {
        const { m } = await setAndMeasure(
          { theme, cowriter: false, withCapsules: false, deleted: false, scenario: "short-msg", scrollTop: 0 },
          `${theme}_short_msg`,
        );
        const fadeBottom = m.main.top + m.fadeHeight;
        assert.ok(m.firstBubble.top >= fadeBottom + 4, `${theme}/short-msg: short bubble must clear top fade`);
        summary.push({
          case: `${theme}/short-msg`,
          fadeH: m.fadeHeight,
          padTop: m.scroll.paddingTop,
          firstTop: m.firstRow.top,
          fadeBot: +fadeBottom.toFixed(2),
          clearPx: +(m.firstRow.top - fadeBottom).toFixed(2),
          gapBelowBar: +(m.firstRow.top - m.convBar.bottom).toFixed(2),
        });
      }

      // 3. Long multi-line first message at scrollTop=0 AND scrolled into fade
      {
        const { m } = await setAndMeasure(
          { theme, cowriter: false, withCapsules: false, deleted: false, scenario: "long-first", scrollTop: 0 },
          `${theme}_long_first_top`,
        );
        const fadeBottom = m.main.top + m.fadeHeight;
        assert.ok(m.firstRow.top >= fadeBottom + 4, `${theme}/long-first: long first message must clear top fade at scrollTop=0`);
        assert.ok(m.firstTime.top >= fadeBottom + 4, `${theme}/long-first: timestamp must clear top fade at scrollTop=0`);

        const scrolled = await setAndMeasure(
          { theme, cowriter: false, withCapsules: false, deleted: false, scenario: "long-first", scrollTop: 96 },
          `${theme}_long_first_scrolled`,
        );
        assert.ok(scrolled.m.scroll.scrollTop >= 90, `${theme}/long-first: must scroll down cleanly`);
        assert.ok(
          scrolled.m.firstBubble.top < scrolled.m.main.top + 10 && scrolled.m.firstBubble.bottom > scrolled.m.main.top + 60,
          `${theme}/long-first: scrolled long bubble must span across top fade mask`,
        );
        // Pixel check inside solid top fade band (main.top + 11) right over the scrolled bubble -> masked to pure bg!
        const xOverBubble = scrolled.m.firstBubble.right - 16;
        const maskedPx = samplePixel(scrolled.img, xOverBubble, scrolled.m.main.top + 11, scrolled.m.dpr);
        const midFadePx = samplePixel(scrolled.img, xOverBubble, scrolled.m.main.top + 27, scrolled.m.dpr);
        const clearPx = samplePixel(scrolled.img, xOverBubble, scrolled.m.main.top + 65, scrolled.m.dpr);
        assert.ok(
          colorDist(maskedPx, expectedBg) <= 3,
          `${theme}/long-first-scrolled: solid top fade band must still mask scrolled bubble to pure bg (got ${JSON.stringify(maskedPx)})`,
        );
        const distClear = colorDist(clearPx, expectedBg);
        const distMid = colorDist(midFadePx, expectedBg);
        assert.ok(
          distClear >= 15 && distMid > 2 && distMid < distClear,
          `${theme}/long-first-scrolled: gradient mid-band must attenuate bubble smoothly (distMid=${distMid}, distClear=${distClear})`,
        );
      }

      // 4. Historical conversation scrolled down then back to scrollTop=0
      {
        await setAndMeasure({ theme, cowriter: false, withCapsules: false, deleted: false, scenario: "history", scrollTop: 320 });
        const { m } = await setAndMeasure(
          { theme, cowriter: false, withCapsules: false, deleted: false, scenario: "history", scrollTop: 0 },
          `${theme}_history_top`,
        );
        const fadeBottom = m.main.top + m.fadeHeight;
        assert.ok(m.firstRow.top >= fadeBottom + 4, `${theme}/history-top: returning to scrollTop=0 must keep first item below fade`);
        summary.push({
          case: `${theme}/history-top`,
          fadeH: m.fadeHeight,
          padTop: m.scroll.paddingTop,
          firstTop: m.firstRow.top,
          fadeBot: +fadeBottom.toFixed(2),
          clearPx: +(m.firstRow.top - fadeBottom).toFixed(2),
          gapBelowBar: +(m.firstRow.top - m.convBar.bottom).toFixed(2),
        });
      }

      // 5. CoWriter split mode WITHOUT status capsules (previously broken at 16px!)
      {
        const { m } = await setAndMeasure(
          { theme, cowriter: true, withCapsules: false, deleted: false, scenario: "new-ref", scrollTop: 0 },
          `${theme}_cowriter_top`,
        );
        const fadeBottom = m.main.top + m.fadeHeight;
        assert.equal(m.fadeHeight, 51, `${theme}/cowriter: top fade height must stay 51px`);
        assert.equal(m.scroll.paddingTop, 51, `${theme}/cowriter: scroll padding-top must be 51px`);
        assert.ok(
          m.firstRow.top >= fadeBottom + 4,
          `${theme}/cowriter: firstRow.top (${m.firstRow.top}) must sit cleanly below 51px CoWriter fade (${fadeBottom})`,
        );
        summary.push({
          case: `${theme}/cowriter`,
          fadeH: m.fadeHeight,
          padTop: m.scroll.paddingTop,
          firstTop: m.firstRow.top,
          fadeBot: +fadeBottom.toFixed(2),
          clearPx: +(m.firstRow.top - fadeBottom).toFixed(2),
          gapBelowBar: +(m.firstRow.top - m.convBar.bottom).toFixed(2),
        });
      }

      // 6. With status capsules -> ConversationStatusCapsules.css must still win (74.6px)
      {
        const { m } = await setAndMeasure(
          { theme, cowriter: false, withCapsules: true, deleted: false, scenario: "new-ref", scrollTop: 0 },
        );
        assert.ok(
          Math.abs(m.scroll.paddingTop - 74.6) <= 0.5,
          `${theme}/with-capsules: ConversationStatusCapsules.css must still set padding-top ~74.6px (got ${m.scroll.paddingTop})`,
        );
      }

      // 7. Deleted conversation -> padding-top resets to 0
      {
        const { m } = await setAndMeasure(
          { theme, cowriter: false, withCapsules: false, deleted: true, scenario: "new-ref", scrollTop: 0 },
        );
        assert.equal(m.scroll.paddingTop, 0, `${theme}/deleted: deleted conversation must reset padding-top to 0`);
      }
    }

    assert.equal(consoleErrors.length, 0, `Unexpected console errors: ${consoleErrors.join("; ")}`);
    console.log("PASS: test-chat-top-spacing-electron");
    console.table(summary);
  } catch (err) {
    console.error(err);
    if (consoleErrors.length) console.error("Renderer console errors:", consoleErrors);
    if (win && !win.isDestroyed()) win.destroy();
    app.exit(1);
    return;
  }
  if (win && !win.isDestroyed()) win.destroy();
  app.exit(0);
});
