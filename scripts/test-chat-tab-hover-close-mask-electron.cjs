#!/usr/bin/env node
/**
 * Real production-pipeline Electron visual & pixel regression test for top
 * conversation tabs (.conversation-tab) hover + right-side close fade mask:
 *   - Mounts actual src/components/ChatTab.jsx + src/shortcuts/store.js +
 *     unified-nav-focus.css + trackpad-tab-swipe.css + app.css + theme-desktop.css
 *     in the exact production src/index.js import order.
 *   - Verifies both Light and Dark themes across:
 *       1. Unselected long title + mouse hover (truncation, fade, close hit,
 *          zero outline/ring, 0-delta pixel match between tab body and close mask)
 *       2. Unselected short title + mouse hover (0-delta pixel match)
 *       3. Active/selected (.is-active) long title + mouse hover (active fill & inset ring preserved)
 *       4. Pre-selected ([data-trackpad-preview] via real Cmd/Alt+ArrowRight) + mouse hover
 *          + Cmd shortcut badges (preview ring & badge preserved, 0-delta pixel match)
 *       5. Keyboard focus ([data-global-tab-nav-focus="true"] + settle animation) + mouse hover
 *          (focus ring & settle animation preserved, 0-delta pixel match)
 *       6. Clicking close button on hovered unselected tab closes that tab cleanly.
 *
 * Run:
 *   node scripts/test-chat-tab-hover-close-mask-electron.cjs
 * Optional screenshots:
 *   FLOPS_SHOT_DIR=/tmp/tab-shots node scripts/test-chat-tab-hover-close-mask-electron.cjs
 */

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");

if (!process.versions.electron) {
  const webpack = require("webpack");
  const baseConfig = require(path.join(root, "config/webpack.config.js"));
  const electronBin = require("electron");
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-chattab-hover-mask-"));
  const probeUserData = path.join(os.tmpdir(), `flops-probe-chattab-hover-mask-${crypto.randomUUID()}`);
  const stubDir = path.join(workDir, "stubs");
  const entryPath = path.join(workDir, "entry.jsx");
  const bundleDir = path.join(workDir, "dist");
  const htmlPath = path.join(workDir, "index.html");

  fs.mkdirSync(stubDir, { recursive: true });
  if (process.env.FLOPS_SHOT_DIR) {
    fs.mkdirSync(process.env.FLOPS_SHOT_DIR, { recursive: true });
  }

  fs.writeFileSync(
    path.join(stubDir, "ChatConversationPanel.jsx"),
    `import React from 'react';
export default function ChatConversationPanelStub({ conversationId, isActive }) {
  return <div data-testid="panel-stub" data-conv-id={conversationId || ''} data-active={isActive ? '1' : '0'} style={{ flex: 1 }} />;
}
`,
  );
  fs.writeFileSync(path.join(stubDir, "ProjectWorkspace.jsx"), `import React from 'react'; export default function Stub() { return null; }`);
  fs.writeFileSync(path.join(stubDir, "ProjectChatDock.jsx"), `import React from 'react'; export default function Stub() { return null; }`);
  fs.writeFileSync(path.join(stubDir, "DocsWorkspace.jsx"), `import React from 'react'; export default function Stub() { return null; }`);

  // Exact production stylesheet load order from src/index.js:
  // SubscriptionUsageRing (unified-nav-focus.css) -> ChatTab (trackpad-tab-swipe.css) -> app.css -> theme-desktop.css
  fs.writeFileSync(
    entryPath,
    `
import React, { useCallback, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import ${JSON.stringify(path.join(root, "src/components/unified-nav-focus.css"))};
import ChatTab from ${JSON.stringify(path.join(root, "src/components/ChatTab.jsx"))};
import { useShortcutHost } from ${JSON.stringify(path.join(root, "src/shortcuts/store.js"))};
import ${JSON.stringify(path.join(root, "src/app.css"))};
import ${JSON.stringify(path.join(root, "src/theme-desktop.css"))};

const INITIAL_CONVS = [
  { id: 'c1', title: '选中态超长标题用于验证黑底与暗灰渐隐遮罩效果', updated_at: '2026-12-16T05:00:00Z' },
  { id: 'c2', title: '短标题', updated_at: '2026-12-16T04:50:00Z' },
  { id: 'c3', title: '未选中超长对话标题用于验证截断省略与关闭按钮渐隐遮罩匹配父背景', updated_at: '2026-12-16T04:40:00Z' },
  { id: 'c4', title: '键盘焦点与预选态测试的超长对话标签标题文本', updated_at: '2026-12-16T04:30:00Z' },
];

const mockCoreApi = {
  platform: ${JSON.stringify(process.platform === "darwin" ? "darwin" : "win32")},
  getKeymap: async () => ({ overrides: {} }),
  setKeymap: async ({ overrides }) => ({ overrides }),
  getLayoutPreferences: async () => ({ ok: true, preferences: {} }),
  setLayoutPreferences: async () => ({ ok: true }),
  browser: { onNavigationKey: () => () => {} },
};

function Harness() {
  useShortcutHost(mockCoreApi);
  const [convs, setConvs] = useState(INITIAL_CONVS);
  const [conversationId, setConversationId] = useState('c1');
  const [historyDropdownOpen, setHistoryDropdownOpen] = useState(false);
  const historyDropdownRef = useRef(null);
  const noop = useCallback(() => {}, []);

  const closeConversation = useCallback((id) => {
    window.__CLOSED_IDS__ = [...(window.__CLOSED_IDS__ || []), id];
    setConvs((prev) => prev.filter((c) => c.id !== id));
  }, []);

  window.__SET_THEME__ = (t) => {
    if (t === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
    else document.documentElement.removeAttribute('data-theme');
  };
  window.__SET_ACTIVE__ = (id) => setConversationId(id);
  window.__GET_STATE__ = () => ({
    activeId: conversationId,
    tabIds: Array.from(document.querySelectorAll('.conversation-tab[data-tab-id]')).map((el) => el.dataset.tabId),
    closedIds: window.__CLOSED_IDS__ || [],
  });

  return (
    <div className="app-page" style={{ width: '100vw', height: '100vh', paddingTop: 14 }}>
      <ChatTab
        hidden={false}
        session={{ server_base_url: 'http://127.0.0.1:1', access_token: 'tok', user_id: 'u1' }}
        coreApi={mockCoreApi}
        conversationId={conversationId}
        conversationList={convs}
        historyConversations={convs}
        openTabIds={convs.map((c) => c.id)}
        historyDropdownOpen={historyDropdownOpen}
        setHistoryDropdownOpen={setHistoryDropdownOpen}
        historyDropdownRef={historyDropdownRef}
        selectConversation={setConversationId}
        openOrSelectConversation={setConversationId}
        onNewConversation={noop}
        onCloseConversation={closeConversation}
        closeConversationTab={closeConversation}
        onDeleteConversation={noop}
        onRenameConversation={noop}
        onReorderConversationTabs={noop}
        onRefreshConversation={noop}
        panelStreamingById={{}}
        panelRunningTasksById={{}}
        panelUnreadById={{}}
        audibleConversations={new Set()}
        availableModels={[]}
        availableAgents={[]}
        defaultModel=""
        defaultAgent=""
        ttsAutoplay={false}
        bootRestoring={false}
        restoreError=""
      />
    </div>
  );
}

createRoot(document.getElementById('root')).render(<Harness />);
`,
  );

  fs.writeFileSync(
    htmlPath,
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /></head><body><div id="root"></div><script src="./dist/bundle.js"></script></body></html>`,
  );

  const config = {
    ...baseConfig,
    mode: "development",
    devtool: false,
    entry: entryPath,
    output: { path: bundleDir, filename: "bundle.js" },
    resolve: {
      ...(baseConfig.resolve || {}),
      alias: {
        ...((baseConfig.resolve && baseConfig.resolve.alias) || {}),
        [path.join(root, "src/components/ChatConversationPanel.jsx")]: path.join(stubDir, "ChatConversationPanel.jsx"),
        [path.join(root, "src/components/ChatConversationPanel")]: path.join(stubDir, "ChatConversationPanel.jsx"),
        [path.join(root, "src/components/ProjectWorkspace.jsx")]: path.join(stubDir, "ProjectWorkspace.jsx"),
        [path.join(root, "src/components/ProjectWorkspace")]: path.join(stubDir, "ProjectWorkspace.jsx"),
        [path.join(root, "src/components/ProjectChatDock.jsx")]: path.join(stubDir, "ProjectChatDock.jsx"),
        [path.join(root, "src/components/ProjectChatDock")]: path.join(stubDir, "ProjectChatDock.jsx"),
        [path.join(root, "src/components/DocsWorkspace.jsx")]: path.join(stubDir, "DocsWorkspace.jsx"),
        [path.join(root, "src/components/DocsWorkspace")]: path.join(stubDir, "DocsWorkspace.jsx"),
      },
    },
  };

  webpack(config, (err, stats) => {
    if (err || stats.hasErrors()) {
      console.error(err || stats.toString({ colors: true }));
      process.exit(1);
    }
    const res = spawnSync(
      electronBin,
      [__filename, `--user-data-dir=${probeUserData}`],
      {
        stdio: "inherit",
        env: { ...process.env, TEST_HTML: htmlPath },
      },
    );
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(probeUserData, { recursive: true, force: true });
    process.exit(res.status ?? 1);
  });
} else {
  const { app, BrowserWindow } = require("electron");
  const isMac = process.platform === "darwin";
  const modKey = isMac ? "Meta" : "Alt";
  const modFlag = isMac ? "meta" : "alt";
  const shotDir = process.env.FLOPS_SHOT_DIR || "";

  function maxRgbDelta(a, b) {
    return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
  }

  function parseRgbaAlpha(colorStr) {
    const m = /^rgba?\(([^)]+)\)$/.exec(String(colorStr || "").trim());
    if (!m) return 1;
    const parts = m[1].split(",").map((s) => Number.parseFloat(s.trim()));
    return parts.length >= 4 && Number.isFinite(parts[3]) ? parts[3] : 1;
  }

  app.whenReady().then(async () => {
    const WIN_W = 860;
    const WIN_H = 140;
    const win = new BrowserWindow({
      width: WIN_W,
      height: WIN_H,
      show: false,
      backgroundColor: "#ffffff",
      webPreferences: { contextIsolation: false, nodeIntegration: false },
    });
    const js = (code) => win.webContents.executeJavaScript(code, true);
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    await win.loadFile(process.env.TEST_HTML);
    await wait(300);

    async function moveMouse(x, y) {
      win.webContents.sendInputEvent({ type: "mouseMove", x: Math.round(x), y: Math.round(y) });
      await wait(90);
    }

    async function inspectAndSample(tabId, shotName) {
      const info = await js(`(() => {
        const t = document.querySelector('.conversation-tab[data-tab-id="${tabId}"]');
        const label = t.querySelector('.conversation-tab-label');
        const grad = t.querySelector('.conversation-tab-close-gradient');
        const hit = t.querySelector('.conversation-tab-close-hit');
        const badge = t.querySelector('.conversation-tab-cmd-badge');
        const ts = getComputedStyle(t);
        const ls = getComputedStyle(label);
        const gs = getComputedStyle(grad);
        const hs = getComputedStyle(hit);
        return {
          tabBg: ts.backgroundColor,
          tabVar: ts.getPropertyValue('--conversation-tab-bg').trim(),
          tabShadow: ts.boxShadow,
          tabOutline: ts.outlineStyle,
          tabAnim: ts.animationName,
          hasPreview: t.hasAttribute('data-trackpad-preview'),
          hasNavFocus: t.getAttribute('data-global-tab-nav-focus') === 'true',
          labelOverflow: ls.overflow,
          labelEllipsis: ls.textOverflow,
          labelTruncated: label.scrollWidth > label.clientWidth,
          gradBg: gs.backgroundImage,
          gradOpacity: gs.opacity,
          hitOpacity: hs.opacity,
          hitPointerEvents: hs.pointerEvents,
          badgeText: badge ? badge.textContent.trim() : null,
          badgeZ: badge ? getComputedStyle(badge).zIndex : null,
          rect: t.getBoundingClientRect().toJSON(),
        };
      })()`);

      const img = await win.webContents.capturePage();
      if (shotDir && shotName) {
        fs.writeFileSync(path.join(shotDir, `${shotName}.png`), img.toPNG());
      }
      const { width, height } = img.getSize();
      const bmp = img.toBitmap();
      const scale = width / WIN_W;
      const sampleRgb = (xCss, yCss) => {
        const pxX = Math.max(0, Math.min(width - 1, Math.round(xCss * scale)));
        const pxY = Math.max(0, Math.min(height - 1, Math.round(yCss * scale)));
        const off = (pxY * width + pxX) * 4;
        return [bmp[off + 2], bmp[off + 1], bmp[off]];
      };

      // Sample solid tab body (top inner margin, left side) vs right close-gradient solid zone (top inner margin, right side)
      const r = info.rect;
      const bodyRgb = sampleRgb(r.left + 8, r.top + 4);
      const maskRgb = sampleRgb(r.right - 5, r.top + 4);
      // Sample mid-vertical right close-mask solid zone (just right of fade stop, left of × stroke)
      const maskMidRgb = sampleRgb(r.right - 22, r.top + r.height / 2);
      // Sample right-edge inset ring pixel (1px inside right edge at vertical midpoint)
      const rightEdgeRgb = sampleRgb(r.right - 1, r.top + r.height / 2);
      return { info, bodyRgb, maskRgb, maskMidRgb, rightEdgeRgb };
    }

    async function verifyTheme(theme) {
      await js(`window.__SET_THEME__(${JSON.stringify(theme)})`);
      await js(`window.__SET_ACTIVE__('c1')`);
      await wait(80);

      // Read resting unselected background color first (mouse parked off tabs)
      await moveMouse(4, 4);
      const restingBg = await js(`getComputedStyle(document.querySelector('.conversation-tab[data-tab-id="c3"]')).backgroundColor`);

      // 1. Unselected LONG title + mouse hover
      const c3Rect = await js(`document.querySelector('.conversation-tab[data-tab-id="c3"]').getBoundingClientRect().toJSON()`);
      await moveMouse(c3Rect.left + c3Rect.width * 0.4, c3Rect.top + c3Rect.height / 2);
      const sLong = await inspectAndSample("c3", `${theme}-1-unselected-hover-long`);
      assert.equal(parseRgbaAlpha(sLong.info.tabBg), 1, `${theme} unselected hover bg must be opaque`);
      assert.notEqual(sLong.info.tabBg, restingBg, `${theme} unselected hover bg must visibly differ from resting bg`);
      assert.equal(sLong.info.tabShadow, "none", `${theme} mouse hover must NOT add box-shadow ring`);
      assert.equal(sLong.info.tabOutline, "none", `${theme} mouse hover must NOT add outline`);
      assert.equal(sLong.info.labelOverflow, "hidden");
      assert.equal(sLong.info.labelEllipsis, "ellipsis");
      assert.equal(sLong.info.labelTruncated, true, `${theme} long title must remain truncated`);
      assert.equal(sLong.info.gradOpacity, "1", `${theme} close gradient must be visible on hover`);
      assert.equal(sLong.info.hitOpacity, "1", `${theme} close hit must be visible on hover`);
      assert.equal(sLong.info.hitPointerEvents, "auto", `${theme} close hit must be clickable on hover`);
      assert.ok(sLong.info.gradBg.includes(sLong.info.tabBg), `${theme} close gradient must use exact tabBg (${sLong.info.tabBg}), got ${sLong.info.gradBg}`);
      assert.ok(maxRgbDelta(sLong.bodyRgb, sLong.maskRgb) <= 1, `${theme} long unselected hover body ${sLong.bodyRgb} vs mask ${sLong.maskRgb} must match`);
      assert.ok(maxRgbDelta(sLong.bodyRgb, sLong.maskMidRgb) <= 1, `${theme} long unselected hover body ${sLong.bodyRgb} vs solid mask mid ${sLong.maskMidRgb} must match`);

      // 2. Unselected SHORT title + mouse hover
      const c2Rect = await js(`document.querySelector('.conversation-tab[data-tab-id="c2"]').getBoundingClientRect().toJSON()`);
      await moveMouse(c2Rect.left + c2Rect.width * 0.4, c2Rect.top + c2Rect.height / 2);
      const sShort = await inspectAndSample("c2", `${theme}-2-unselected-hover-short`);
      assert.equal(sShort.info.labelTruncated, false, `${theme} short title must not truncate`);
      assert.equal(sShort.info.tabShadow, "none");
      assert.equal(sShort.info.tabOutline, "none");
      assert.equal(sShort.info.hitOpacity, "1");
      assert.ok(maxRgbDelta(sShort.bodyRgb, sShort.maskRgb) <= 1, `${theme} short unselected hover body ${sShort.bodyRgb} vs mask ${sShort.maskRgb} must match`);

      // 3. Active (.is-active) LONG title + mouse hover
      const c1Rect = await js(`document.querySelector('.conversation-tab[data-tab-id="c1"]').getBoundingClientRect().toJSON()`);
      await moveMouse(c1Rect.left + c1Rect.width * 0.4, c1Rect.top + c1Rect.height / 2);
      const sActive = await inspectAndSample("c1", `${theme}-3-active-hover-long`);
      const expectedActiveBg = theme === "dark" ? "rgb(56, 56, 56)" : "rgb(0, 0, 0)";
      assert.equal(sActive.info.tabBg, expectedActiveBg, `${theme} active tab bg must remain preserved`);
      assert.equal(sActive.info.hitOpacity, "1");
      assert.ok(sActive.info.gradBg.includes(expectedActiveBg), `${theme} active close gradient must match active bg`);
      assert.ok(maxRgbDelta(sActive.bodyRgb, sActive.maskRgb) <= 1, `${theme} active hover body ${sActive.bodyRgb} vs mask ${sActive.maskRgb} must match`);

      // 4. Pre-selected ([data-trackpad-preview]) via real Cmd/Alt+ArrowRight + shortcut badges + mouse hover
      // Step right twice from c1 -> c2 -> c3 so c3 is pre-selected while still unselected (c1 remains active)
      win.webContents.sendInputEvent({ type: "keyDown", keyCode: modKey });
      await wait(40);
      win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Right", modifiers: [modFlag] });
      win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Right", modifiers: [modFlag] });
      await wait(40);
      win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Right", modifiers: [modFlag] });
      win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Right", modifiers: [modFlag] });
      await wait(80);
      await moveMouse(c3Rect.left + c3Rect.width * 0.4, c3Rect.top + c3Rect.height / 2);
      const sPreview = await inspectAndSample("c3", `${theme}-4-preview-shortcut-hover`);
      assert.equal(sPreview.info.hasPreview, true, `${theme} c3 must have data-trackpad-preview`);
      assert.match(sPreview.info.tabShadow, /0px 0px 0px 1\.5px inset/, `${theme} preview tab must keep 1.5px inset ring (got ${sPreview.info.tabShadow})`);
      assert.ok(sPreview.info.gradBg.includes(sPreview.info.tabBg), `${theme} preview close gradient must match preview tabBg (${sPreview.info.tabBg})`);
      assert.ok(maxRgbDelta(sPreview.bodyRgb, sPreview.maskRgb) <= 1, `${theme} preview+hover body ${sPreview.bodyRgb} vs mask ${sPreview.maskRgb} must match`);
      if (isMac) {
        assert.equal(sPreview.info.badgeText, "3", `${theme} held Cmd must show shortcut badge 3 on 3rd tab`);
        assert.equal(sPreview.info.badgeZ, "3", `${theme} shortcut badge must sit above close mask`);
      }
      // Cancel preview with Escape before releasing modifier so active stays c1
      win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape", modifiers: [modFlag] });
      win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Escape", modifiers: [modFlag] });
      win.webContents.sendInputEvent({ type: "keyUp", keyCode: modKey });
      await wait(80);

      // 5. Keyboard-focused unselected tab ([data-global-tab-nav-focus="true"] + settle anim) + mouse hover
      const c4Rect = await js(`document.querySelector('.conversation-tab[data-tab-id="c4"]').getBoundingClientRect().toJSON()`);
      await js(`(() => {
        const t = document.querySelector('.conversation-tab[data-tab-id="c4"]');
        t.setAttribute('data-global-tab-nav-focus', 'true');
        t.setAttribute('data-global-tab-nav-settle', 'true');
      })()`);
      await moveMouse(c4Rect.left + c4Rect.width * 0.4, c4Rect.top + c4Rect.height / 2);
      const animDuringSettle = await js(`getComputedStyle(document.querySelector('.conversation-tab[data-tab-id="c4"]')).animationName`);
      assert.equal(
        animDuringSettle,
        theme === "dark" ? "navFocusRingSettleDark" : "navFocusRingSettleLight",
        `${theme} keyboard focus settle animation must remain intact`,
      );
      await wait(360);
      await js(`document.querySelector('.conversation-tab[data-tab-id="c4"]').removeAttribute('data-global-tab-nav-settle')`);
      await wait(50);
      const sFocus = await inspectAndSample("c4", `${theme}-5-keyboard-focus-hover`);
      assert.equal(sFocus.info.hasNavFocus, true);
      assert.match(sFocus.info.tabShadow, /0px 0px 0px 1\.5px inset/, `${theme} keyboard-focused tab must keep 1.5px inset ring (got ${sFocus.info.tabShadow})`);
      assert.ok(sFocus.info.gradBg.includes(sFocus.info.tabBg), `${theme} focused close gradient must match focused tabBg (${sFocus.info.tabBg})`);
      assert.ok(maxRgbDelta(sFocus.bodyRgb, sFocus.maskRgb) <= 1, `${theme} focused+hover body ${sFocus.bodyRgb} vs mask ${sFocus.maskRgb} must match`);
      // Verify 1.5px inset ring on right edge is NOT painted over by the close gradient!
      assert.ok(
        maxRgbDelta(sFocus.rightEdgeRgb, sFocus.bodyRgb) >= 6,
        `${theme} focused+hover right-edge inset ring ${sFocus.rightEdgeRgb} must stay visible over body ${sFocus.bodyRgb}`,
      );
      await js(`document.querySelector('.conversation-tab[data-tab-id="c4"]').removeAttribute('data-global-tab-nav-focus')`);

      console.log(
        `PASS [${theme}]:`,
        JSON.stringify({
          restingBg,
          unselectedHoverBg: sLong.info.tabBg,
          unselectedHoverDelta: maxRgbDelta(sLong.bodyRgb, sLong.maskRgb),
          shortHoverDelta: maxRgbDelta(sShort.bodyRgb, sShort.maskRgb),
          activeHoverBg: sActive.info.tabBg,
          activeHoverDelta: maxRgbDelta(sActive.bodyRgb, sActive.maskRgb),
          previewHoverBg: sPreview.info.tabBg,
          previewHoverDelta: maxRgbDelta(sPreview.bodyRgb, sPreview.maskRgb),
          focusHoverBg: sFocus.info.tabBg,
          focusHoverDelta: maxRgbDelta(sFocus.bodyRgb, sFocus.maskRgb),
          focusRightRingContrast: maxRgbDelta(sFocus.rightEdgeRgb, sFocus.bodyRgb),
        }),
      );
    }

    await verifyTheme("light");
    await verifyTheme("dark");

    // 6. Real click on hovered unselected tab's close button closes that tab cleanly
    await js(`window.__SET_THEME__('light')`);
    await wait(50);
    const hitRect = await js(`(() => {
      const t = document.querySelector('.conversation-tab[data-tab-id="c2"]');
      return t.querySelector('.conversation-tab-close-hit').getBoundingClientRect().toJSON();
    })()`);
    const clickX = Math.round(hitRect.left + hitRect.width / 2);
    const clickY = Math.round(hitRect.top + hitRect.height / 2);
    await moveMouse(clickX, clickY);
    win.webContents.sendInputEvent({ type: "mouseDown", x: clickX, y: clickY, button: "left", clickCount: 1 });
    win.webContents.sendInputEvent({ type: "mouseUp", x: clickX, y: clickY, button: "left", clickCount: 1 });
    await wait(120);
    const stAfterClose = await js(`window.__GET_STATE__()`);
    assert.deepEqual(stAfterClose.closedIds, ["c2"], "clicking close hit on hovered unselected tab must close c2");
    assert.equal(stAfterClose.tabIds.includes("c2"), false, "c2 must be removed from tab bar");
    assert.equal(stAfterClose.activeId, "c1", "closing unselected tab must keep c1 active");

    console.log("PASS: real production ChatTab Electron hover close-mask verification (light/dark, selected/unselected, long/short, preview/shortcut/focus, click-to-close)");
    await win.close();
    app.quit();
  }).catch((err) => {
    console.error(err);
    app.exit(1);
  });
}
