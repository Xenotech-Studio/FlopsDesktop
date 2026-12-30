#!/usr/bin/env node
/**
 * Real Electron 45 native mouse-drag selection & reverse-regression test for UI chrome controls.
 *
 * Serves the active repository CSS files directly from `src/` over an ephemeral loopback port
 * (no scratch/tmp webpack build output) and drives real Chromium native mouse input via
 * `webContents.sendInputEvent` on an offscreen BrowserWindow (never disturbs active user windows).
 *
 * Verifies:
 *   1. Non-content chrome controls CANNOT be accidentally drag-selected:
 *      - Window top navigation bar (`.app-top-bar` / `.tabs`: `Chat`, `设置`, ChatGPT usage ring `<img>`)
 *      - External directory sidebar mode switcher (`.sidebar-mode-switcher`: `文档` / `代码` / `浏览器`)
 *      - Narrow-screen drawer header (`.cowriter-flowdoc-tree-panel-header`)
 *      - Top conversation tabs bar (`.conversation-bar`)
 *      - Chat top subagent status capsules (`.conversation-status-capsules`)
 *      - Wide-screen hanging expand capsule (`.cowriter-workspace-expand-capsule`)
 *      - Document tab strip (`.cowriter-doc-tabs`)
 *   2. Real content & interactive capabilities remain 100% intact:
 *      - FlowDoc / document `contentEditable` selection & copy
 *      - Code block `<pre><code>` selection
 *      - Terminal output text selection
 *      - Chat cross-line selection including `<a href>` link
 *      - Cross-control drag selection (dragging from above/across status capsule or inline button into chat messages selects ONLY chat content and never blocks cross-line selection)
 *      - Directory search `<input>` & composer `<textarea>` selection & typing
 *      - External CoWriter directory tree filename row retains existing selection behavior
 *      - Keyboard focus, click interaction, and `draggable="true"` conversation tabs stay intact
 *
 * Run directly in FlopsDesktop:
 *   ./node_modules/.bin/electron --user-data-dir=/tmp/flops-probe-select-test scripts/test-chrome-user-select-electron.cjs
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { app, BrowserWindow } = require("electron");

const ROOT = path.resolve(__dirname, "..");

const STATIC_FILES = {
  "/src/app.css": ["text/css; charset=utf-8", path.join(ROOT, "src/app.css")],
  "/src/flops-chat-ui/chat-ui.css": ["text/css; charset=utf-8", path.join(ROOT, "src/flops-chat-ui/chat-ui.css")],
  "/src/cowriter-desktop.css": ["text/css; charset=utf-8", path.join(ROOT, "src/cowriter-desktop.css")],
  "/src/theme-desktop.css": ["text/css; charset=utf-8", path.join(ROOT, "src/theme-desktop.css")],
  "/src/composer-software-rendering.css": ["text/css; charset=utf-8", path.join(ROOT, "src/composer-software-rendering.css")],
  "/src/components/ConversationStatusCapsules.css": ["text/css; charset=utf-8", path.join(ROOT, "src/components/ConversationStatusCapsules.css")],
  "/src/assets/chatgpt-brand.png": ["image/png", path.join(ROOT, "src/assets/chatgpt-brand.png")],
};

const HTML_DOC = `<!doctype html>
<html data-theme="dark">
<head>
  <meta charset="utf-8" />
  <link rel="stylesheet" href="/src/app.css" />
  <link rel="stylesheet" href="/src/flops-chat-ui/chat-ui.css" />
  <link rel="stylesheet" href="/src/cowriter-desktop.css" />
  <link rel="stylesheet" href="/src/theme-desktop.css" />
  <link rel="stylesheet" href="/src/composer-software-rendering.css" />
  <link rel="stylesheet" href="/src/components/ConversationStatusCapsules.css" />
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
  </style>
</head>
<body>
  <div class="app-content" style="height:100vh;display:flex;flex-direction:column;">
    <div class="app-top-bar" style="padding-top:8px;padding-bottom:4px;">
      <div class="app-top-bar__start" aria-hidden="true"></div>
      <div class="app-top-bar__center">
        <div class="main-mode-bar">
          <div class="tabs">
            <button id="top-chat-btn" type="button" class="tab-button is-active">Chat</button>
            <button id="top-settings-btn" type="button" class="tab-button">设置</button>
            <span id="top-usage-ring" class="subscription-usage-ring" role="img" aria-label="Codex usage" tabindex="0">
              <svg viewBox="0 0 32 32" width="32" height="32" aria-hidden="true">
                <circle class="subscription-usage-track" cx="16" cy="16" r="14" fill="none" stroke-width="2"></circle>
                <circle class="subscription-usage-remaining" cx="16" cy="16" r="14" fill="none" stroke-width="2"></circle>
              </svg>
              <img id="top-usage-img" src="/src/assets/chatgpt-brand.png" alt="" aria-hidden="true" />
            </span>
          </div>
        </div>
      </div>
      <div class="app-top-bar__end"></div>
    </div>

    <div class="chat-tab-layout" style="flex:1;min-height:0;display:flex;flex-direction:column;">
      <div class="conversation-bar">
        <div class="conversation-bar-actions conversation-bar-actions--left">
          <button type="button" class="conversation-icon-btn" aria-label="全部对话">≡</button>
          <button type="button" class="conversation-icon-btn" aria-label="新建对话">+</button>
        </div>
        <div class="conversation-tabs-wrap">
          <div class="conversation-tabs">
            <button id="conv-tab-1" type="button" class="conversation-tab is-active" draggable="true">
              <span class="conversation-tab-label">- FLOPS -</span>
            </button>
            <button id="conv-tab-2" type="button" class="conversation-tab" draggable="true">
              <span class="conversation-tab-label">COSDrive CLI</span>
            </button>
          </div>
        </div>
      </div>

      <div class="chat-body chat-body--cowriter chat-body--cowriter-wide-tree" style="flex:1;min-height:0;display:flex;--cowriter-external-tree-width:230px;">
        <div class="cowriter-external-tree-wrap">
          <div class="cowriter-flowdoc-tree-panel cowriter-flowdoc-tree-panel--open">
            <div class="cowriter-flowdoc-tree-panel-header">
              <div class="cowriter-flowdoc-tree-panel-header-slot">
                <div class="sidebar-mode-switcher" role="tablist" aria-label="左侧工作区模式">
                  <button id="mode-doc-btn" type="button" role="tab" aria-selected="true" class="sidebar-mode-switcher__seg sidebar-mode-switcher__seg--active">
                    <span class="sidebar-mode-switcher__label">文档</span>
                  </button>
                  <button id="mode-code-btn" type="button" role="tab" aria-selected="false" class="sidebar-mode-switcher__seg">
                    <span class="sidebar-mode-switcher__label">代码</span>
                  </button>
                  <button id="mode-browser-btn" type="button" role="tab" aria-selected="false" class="sidebar-mode-switcher__seg">
                    <span class="sidebar-mode-switcher__label">浏览器</span>
                  </button>
                </div>
              </div>
            </div>
            <div class="cowriter-flowdoc-tree-search" style="padding:4px 8px;">
              <input id="tree-search-input" type="text" class="cowriter-flowdoc-tree-search-input" value="搜索关键词" aria-label="搜索文档" />
            </div>
            <div class="cowriter-flowdoc-tree-panel-body">
              <div class="cowriter-flowdoc-tree-row">
                <span id="tree-folder-label" class="cowriter-flowdoc-tree-label">Holotech</span>
              </div>
              <div class="cowriter-flowdoc-tree-row">
                <span class="cowriter-flowdoc-tree-label">共享知识库</span>
              </div>
            </div>
          </div>
        </div>

        <div class="cowriter-doc-pane-shell" style="width:520px;position:relative;">
          <div class="cowriter-doc-pane" style="position:relative;height:100%;display:flex;flex-direction:column;">
            <div class="cowriter-doc-tabs" style="padding:10px 14px;">
              <div class="cowriter-doc-tabs-scroll">
                <div class="cowriter-doc-tabs-track">
                  <div class="cowriter-doc-catalog-in-track cowriter-doc-catalog-in-track--capsule">
                    <button type="button" class="cowriter-doc-catalog-inline-btn">目录</button>
                  </div>
                  <div class="cowriter-doc-tab-segment cowriter-doc-tab-segment--active">
                    <button type="button" class="cowriter-doc-tab-segment-main">单目 4DGS</button>
                  </div>
                </div>
              </div>
            </div>

            <div class="cowriter-rich-editor-content" contenteditable="true" style="padding:16px 20px;font-size:15px;line-height:1.6;">
              <p id="doc-para">文档正文可正常选择与复制：单目 4DGS 行业追踪</p>
              <pre id="code-block"><code>const result = computeLayout(1800);</code></pre>
            </div>
            <div id="terminal-output" class="xterm-rows" style="padding:8px 20px;font-family:monospace;font-size:13px;">
              <span>$ npm run test -- passed 31/31</span>
            </div>

            <div id="narrow-drawer" class="cowriter-flowdoc-tree-panel cowriter-flowdoc-tree-panel--open" style="display:none;position:absolute;top:0;bottom:0;left:0;width:220px;">
              <div class="cowriter-flowdoc-tree-panel-header">
                <span class="cowriter-flowdoc-tree-panel-title">文档目录</span>
                <div class="cowriter-flowdoc-tree-panel-header-actions">
                  <button type="button" class="cowriter-flowdoc-tree-panel-close">收起</button>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div class="chat-body-main" style="flex:1;position:relative;display:flex;flex-direction:column;">
          <div class="conversation-status-capsules" data-scroll-hidden="false" style="display:block;left:10px;right:20px;">
            <div class="conversation-status-capsule-track">
              <div class="conversation-status-tasks">
                <div class="conversation-status-capsule-slot">
                  <button type="button" class="reply-recommendations__option conversation-status-capsule">
                    <span class="conversation-status-capsule__label">目录顶部对齐气泡</span>
                    <span class="conversation-status-capsule__runtime">7m5s</span>
                  </button>
                </div>
              </div>
            </div>
          </div>

          <button type="button" class="reply-recommendations__option cowriter-workspace-expand-capsule" style="left:360px;">
            <span class="cowriter-workspace-expand-capsule__label">拉宽</span>
          </button>

          <div id="chat-scroll-box" class="chat-area-scroll" style="flex:1;padding:74px 20px 20px;overflow:auto;">
            <div id="msg-1" class="chat-message" style="margin-bottom:10px;font-size:14px;line-height:1.5;">
              第一段对话正文 AlphaBeta，包含链接 <a href="https://example.com" id="msg-link">https://example.com</a>
            </div>
            <div style="margin-bottom:10px;">
              <span class="composer-skill-token" id="inline-chip">只读标签</span>
            </div>
            <div id="msg-2" class="chat-message" style="margin-bottom:16px;font-size:14px;line-height:1.5;">
              第二段对话正文 GammaDelta 可跨行框选复制
            </div>
            <textarea id="composer-textarea" rows="2" style="width:320px;padding:8px;font-size:14px;">输入框草稿内容可选择编辑</textarea>
          </div>
        </div>
      </div>
    </div>
  </div>
  <script>
    window.__CLICKS = [];
    document.getElementById("top-settings-btn").addEventListener("click", () => window.__CLICKS.push("settings"));
    document.getElementById("mode-code-btn").addEventListener("click", () => window.__CLICKS.push("code"));
  </script>
</body>
</html>`;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (STATIC_FILES[req.url]) {
        const [ctype, filePath] = STATIC_FILES[req.url];
        res.writeHead(200, { "Content-Type": ctype });
        fs.createReadStream(filePath).pipe(res);
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(HTML_DOC);
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

async function clearSelection(win) {
  await win.webContents.executeJavaScript(`window.getSelection()?.removeAllRanges(); document.activeElement?.blur?.();`);
  await sleep(50);
}

async function nativeDragSelect(win, x1, y1, x2, y2) {
  await clearSelection(win);
  const steps = 12;
  win.webContents.sendInputEvent({ type: "mouseMove", x: Math.round(x1), y: Math.round(y1) });
  await sleep(25);
  win.webContents.sendInputEvent({ type: "mouseDown", x: Math.round(x1), y: Math.round(y1), button: "left", clickCount: 1 });
  await sleep(25);
  for (let i = 1; i <= steps; i++) {
    const x = Math.round(x1 + ((x2 - x1) * i) / steps);
    const y = Math.round(y1 + ((y2 - y1) * i) / steps);
    win.webContents.sendInputEvent({ type: "mouseMove", x, y, modifiers: ["leftButtonDown"] });
    await sleep(14);
  }
  win.webContents.sendInputEvent({ type: "mouseUp", x: Math.round(x2), y: Math.round(y2), button: "left", clickCount: 1 });
  await sleep(70);
  return win.webContents.executeJavaScript(`(() => {
    const sel = window.getSelection();
    const active = document.activeElement;
    let inputSel = "";
    if (active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA")) {
      inputSel = active.value.slice(active.selectionStart || 0, active.selectionEnd || 0);
    }
    const text = sel ? sel.toString() : "";
    let hasImgInRange = false;
    if (sel && sel.rangeCount > 0) {
      const frag = sel.getRangeAt(0).cloneContents();
      hasImgInRange = Boolean(frag.querySelector && frag.querySelector("img"));
    }
    return { text, inputSel, rangeCount: sel ? sel.rangeCount : 0, hasImgInRange };
  })()`);
}

async function rectOf(win, selector) {
  return win.webContents.executeJavaScript(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const b = el.getBoundingClientRect();
    return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height };
  })()`);
}

app.whenReady().then(async () => {
  const { server, port } = await startServer();
  const win = new BrowserWindow({
    width: 1360,
    height: 760,
    show: false,
    webPreferences: {
      offscreen: true,
      contextIsolation: false,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  win.webContents.setFrameRate(60);

  try {
    await win.loadURL(`http://127.0.0.1:${port}/`);
    win.webContents.focus();
    await sleep(400);
    await win.webContents.capturePage();
    await sleep(80);

    // 1. Non-content chrome controls: start drag OUTSIDE button bounds so Blink genuinely attempts range selection!
    const topTabsR = await rectOf(win, ".app-top-bar .tabs");
    const topBarDrag = await nativeDragSelect(
      win,
      topTabsR.left - 12,
      topTabsR.top + topTabsR.height / 2,
      topTabsR.right + 12,
      topTabsR.top + topTabsR.height / 2,
    );
    assert.equal(topBarDrag.text, "", `Top bar Chat/设置 must not be drag-selected, got: ${JSON.stringify(topBarDrag)}`);
    assert.equal(topBarDrag.hasImgInRange, false, "Top bar usage ring <img> must not be included in selection");

    const swR = await rectOf(win, ".cowriter-external-tree-wrap .sidebar-mode-switcher");
    const swDrag = await nativeDragSelect(
      win,
      swR.left - 8,
      swR.top + swR.height / 2,
      swR.right + 8,
      swR.top + swR.height / 2,
    );
    assert.equal(swDrag.text, "", `Sidebar mode switcher (文档/代码/浏览器) must not be drag-selected, got: ${JSON.stringify(swDrag)}`);

    const convBarR = await rectOf(win, ".conversation-bar .conversation-tabs");
    const convDrag = await nativeDragSelect(
      win,
      convBarR.left - 8,
      convBarR.top + convBarR.height / 2,
      convBarR.right + 8,
      convBarR.top + convBarR.height / 2,
    );
    assert.equal(convDrag.text, "", `Conversation tabs bar must not be drag-selected, got: ${JSON.stringify(convDrag)}`);

    const docTabsR = await rectOf(win, ".cowriter-doc-tabs .cowriter-doc-tabs-scroll");
    const docTabsDrag = await nativeDragSelect(
      win,
      docTabsR.left - 8,
      docTabsR.top + docTabsR.height / 2,
      docTabsR.right + 8,
      docTabsR.top + docTabsR.height / 2,
    );
    assert.equal(docTabsDrag.text, "", `Doc tabs bar must not be drag-selected, got: ${JSON.stringify(docTabsDrag)}`);

    const capR = await rectOf(win, ".conversation-status-capsule");
    const capDrag = await nativeDragSelect(
      win,
      capR.left - 10,
      capR.top + capR.height / 2,
      capR.right + 10,
      capR.top + capR.height / 2,
    );
    assert.equal(capDrag.text, "", `Status capsule must not be drag-selected, got: ${JSON.stringify(capDrag)}`);

    const expR = await rectOf(win, ".cowriter-workspace-expand-capsule");
    const expDrag = await nativeDragSelect(
      win,
      expR.left - 10,
      expR.top + expR.height / 2,
      expR.right + 10,
      expR.top + expR.height / 2,
    );
    assert.equal(expDrag.text, "", `Expand capsule must not be drag-selected, got: ${JSON.stringify(expDrag)}`);

    // Narrow drawer header
    await win.webContents.executeJavaScript(`document.getElementById("narrow-drawer").style.display = "flex";`);
    await sleep(80);
    const drHdrR = await rectOf(win, "#narrow-drawer .cowriter-flowdoc-tree-panel-header");
    const drHdrDrag = await nativeDragSelect(
      win,
      drHdrR.left + 2,
      drHdrR.top + drHdrR.height / 2,
      drHdrR.right - 2,
      drHdrR.top + drHdrR.height / 2,
    );
    assert.equal(drHdrDrag.text, "", `Drawer header must not be drag-selected, got: ${JSON.stringify(drHdrDrag)}`);
    await win.webContents.executeJavaScript(`document.getElementById("narrow-drawer").style.display = "none";`);
    await sleep(80);

    // 2. Reverse regressions: real content, code, terminal, links, cross-control chat selection, inputs, copy, focus & click!
    const docR = await rectOf(win, "#doc-para");
    const docDrag = await nativeDragSelect(win, docR.left + 2, docR.top + docR.height / 2, docR.left + 260, docR.top + docR.height / 2);
    assert.ok(docDrag.text.includes("文档正文"), `FlowDoc content must remain selectable: ${JSON.stringify(docDrag)}`);
    // Verify native Chromium copy event fires with the selected document text without overwriting the user's system clipboard
    await win.webContents.executeJavaScript(`(() => {
      window.__COPIED_TEXT = "";
      document.addEventListener("copy", (e) => {
        window.__COPIED_TEXT = window.getSelection()?.toString() || "";
        e.preventDefault();
      }, { once: true });
    })()`);
    win.webContents.copy();
    await sleep(80);
    const copiedDocText = await win.webContents.executeJavaScript(`window.__COPIED_TEXT`);
    assert.ok(copiedDocText.includes("文档正文"), `Native copy event must receive selected doc text, got: ${JSON.stringify(copiedDocText)}`);

    const codeR = await rectOf(win, "#code-block");
    const codeDrag = await nativeDragSelect(win, codeR.left + 2, codeR.top + codeR.height / 2, codeR.left + 320, codeR.top + codeR.height / 2);
    assert.ok(codeDrag.text.includes("computeLayout"), `Code block must remain selectable: ${JSON.stringify(codeDrag)}`);

    const termR = await rectOf(win, "#terminal-output");
    const termDrag = await nativeDragSelect(win, termR.left + 2, termR.top + termR.height / 2, termR.left + 220, termR.top + termR.height / 2);
    assert.ok(termDrag.text.includes("npm run test"), `Terminal output must remain selectable: ${JSON.stringify(termDrag)}`);

    // Chat cross-line drag across non-selectable inline chip (msg-1 -> msg-2, including link)
    const msg1R = await rectOf(win, "#msg-1");
    const msg2R = await rectOf(win, "#msg-2");
    const chatCrossDrag = await nativeDragSelect(win, msg1R.left + 2, msg1R.top + 8, msg2R.left + 220, msg2R.top + 10);
    assert.ok(
      chatCrossDrag.text.includes("AlphaBeta") &&
        chatCrossDrag.text.includes("https://example.com") &&
        chatCrossDrag.text.includes("GammaDelta") &&
        !chatCrossDrag.text.includes("只读标签"),
      `Cross-line chat drag across non-selectable chip failed: ${JSON.stringify(chatCrossDrag)}`,
    );

    // Drag starting in chat scroll margin to the left/above of status capsule down across capsule into msg-1 & msg-2!
    const chatAcrossCapDrag = await nativeDragSelect(
      win,
      capR.left - 8,
      capR.top + capR.height / 2,
      msg2R.left + 200,
      msg2R.top + 10,
    );
    assert.ok(
      chatAcrossCapDrag.text.includes("AlphaBeta") &&
        chatAcrossCapDrag.text.includes("GammaDelta") &&
        !chatAcrossCapDrag.text.includes("目录顶部对齐气泡"),
      `Drag starting near status capsule into chat messages failed: ${JSON.stringify(chatAcrossCapDrag)}`,
    );

    // Search input & composer textarea selection + typing
    const searchR = await rectOf(win, "#tree-search-input");
    const searchDrag = await nativeDragSelect(win, searchR.left + 4, searchR.top + searchR.height / 2, searchR.left + 120, searchR.top + searchR.height / 2);
    assert.ok(searchDrag.inputSel.length > 0, `Directory search input must remain selectable: ${JSON.stringify(searchDrag)}`);

    const taR = await rectOf(win, "#composer-textarea");
    const taDrag = await nativeDragSelect(win, taR.left + 4, taR.top + 12, taR.left + 180, taR.top + 12);
    assert.ok(taDrag.inputSel.length > 0, `Composer textarea must remain selectable: ${JSON.stringify(taDrag)}`);

    // External CoWriter directory tree filename row retains existing selection behavior
    const rowR = await rectOf(win, "#tree-folder-label");
    const rowDrag = await nativeDragSelect(win, rowR.left + 1, rowR.top + rowR.height / 2, rowR.right + 4, rowR.top + rowR.height / 2);
    assert.ok(rowDrag.text.includes("Holotech"), `CoWriter directory row label must preserve existing selection: ${JSON.stringify(rowDrag)}`);

    // Keyboard focus, click interaction, and draggable attribute on conversation tabs stay intact
    const interactive = await win.webContents.executeJavaScript(`(() => {
      const settingsBtn = document.getElementById("top-settings-btn");
      const codeBtn = document.getElementById("mode-code-btn");
      const usageRing = document.getElementById("top-usage-ring");
      const convTab = document.getElementById("conv-tab-1");
      settingsBtn.focus();
      const settingsFocused = document.activeElement === settingsBtn;
      settingsBtn.click();
      usageRing.focus();
      const usageFocused = document.activeElement === usageRing;
      codeBtn.focus();
      const codeFocused = document.activeElement === codeBtn;
      codeBtn.click();
      return {
        settingsFocused,
        usageFocused,
        codeFocused,
        clicks: window.__CLICKS,
        convTabDraggable: convTab.draggable,
      };
    })()`);
    assert.equal(interactive.settingsFocused, true, "top settings button must stay keyboard focusable");
    assert.equal(interactive.usageFocused, true, "usage ring must stay keyboard focusable");
    assert.equal(interactive.codeFocused, true, "sidebar mode tab must stay keyboard focusable");
    assert.deepEqual(interactive.clicks, ["settings", "code"], "chrome buttons must remain clickable");
    assert.equal(interactive.convTabDraggable, true, "conversation tab must preserve draggable=true");

    console.log(
      "CHROME_USER_SELECT_ALL_ASSERTIONS_PASSED",
      JSON.stringify({
        chromeBlocked: {
          topBar: topBarDrag.text,
          sidebarMode: swDrag.text,
          convTabs: convDrag.text,
          docTabs: docTabsDrag.text,
          statusCap: capDrag.text,
          expandCap: expDrag.text,
          drawerHeader: drHdrDrag.text,
        },
        contentPreserved: {
          docCopied: copiedDocText,
          code: codeDrag.text,
          terminal: termDrag.text,
          chatCross: chatCrossDrag.text.replace(/\n/g, " / "),
          chatAcrossCap: chatAcrossCapDrag.text.replace(/\n/g, " / "),
          searchInput: searchDrag.inputSel,
          textarea: taDrag.inputSel,
          treeLabel: rowDrag.text,
        },
      }),
    );
  } catch (err) {
    console.error("CHROME_USER_SELECT_TEST_FAILED:", err);
    process.exitCode = 1;
  } finally {
    win.destroy();
    server.close();
    app.quit();
  }
});
