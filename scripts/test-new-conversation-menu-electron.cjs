#!/usr/bin/env node
/**
 * Real webpack-bundled Electron regression test for the top-left "+"
 * NewConversationMenu dropdown:
 *   1. Clicking "+" opens the dropdown and does NOT immediately create a conversation.
 *   2. Cancel (button, Esc LIFO without opening sidebar, outside click) creates nothing
 *      and restores focus cleanly.
 *   3. Explicit creation with chosen Agent + "无项目" (default).
 *   4. Explicit creation with encrypted Agent + Project root.
 *   5. Explicit creation with chosen Agent + 3-level nested folder inside a project
 *      (real HTTP GET /projects, GET /projects/:pid/folders, POST /conversations/:cid/placement).
 *   6. Full keyboard flow: ArrowDown open, Agent radiogroup Arrow/Space, single Tab to
 *      Location tree, ArrowRight/ArrowLeft expand/collapse nested folders, Enter select,
 *      Tab to confirm button / Cmd+Enter submit, Tab trap inside popover.
 *   7. Missing K_user encryption guard disables creation & shows alert.
 *   8. Agent permission/load error (403) blocks creation until retry succeeds.
 *   9. Creation failure & placement failure show inline errors; retry placement reuses
 *      already-created conversation ID without duplicate creation.
 *
 * Run: node scripts/test-new-conversation-menu-electron.cjs
 */

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");

if (!process.versions.electron) {
  // Static check that ChatTab wires NewConversationMenu with shortcutEnabled in the top-left "+" slot,
  // and that Electron main menu does NOT bind CmdOrCtrl+N / Command+N / Control+N.
  const chatTabSrc = fs.readFileSync(path.join(root, "src/components/ChatTab.jsx"), "utf8");
  assert.match(chatTabSrc, /import NewConversationMenu from "\.\/NewConversationMenu\.jsx";/);
  assert.match(chatTabSrc, /<NewConversationMenu[\s\S]*onCreatedConversation=[\s\S]*shortcutEnabled=\{tabPreviewActive\}/);
  const mainJsSrc = fs.readFileSync(path.join(root, "main.js"), "utf8");
  assert.doesNotMatch(mainJsSrc, /accelerator\s*:\s*["'][^"']*(?:CmdOrCtrl|CommandOrControl|Command|Cmd|Control|Ctrl)\+N["']/i);

  const webpack = require("webpack");
  const baseConfig = require(path.join(root, "config/webpack.config.js"));
  const electronBin = require("electron");
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-new-conv-menu-"));
  const probeUserData = path.join(os.tmpdir(), `flops-probe-new-conv-menu-${crypto.randomUUID()}`);
  const entryPath = path.join(workDir, "entry.jsx");
  const bundleDir = path.join(workDir, "dist");
  const htmlPath = path.join(workDir, "index.html");

  fs.writeFileSync(
    entryPath,
    `
import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import ${JSON.stringify(path.join(root, "src/app.css"))};
import ${JSON.stringify(path.join(root, "src/theme-desktop.css"))};
import NewConversationMenu from ${JSON.stringify(path.join(root, "src/components/NewConversationMenu.jsx"))};
import { createSidebarShortcutController, isMac } from ${JSON.stringify(path.join(root, "src/shortcuts/core.mjs"))};
import { hasVisibleAriaModal, isEscClaimActive, useEscClaim } from ${JSON.stringify(path.join(root, "src/lib/escClaimRegistry.js"))};

window.__CALLS__ = {
  startConversation: [],
  setConversationFlowtaskProject: [],
  created: [],
  errors: [],
  getAgentIdsCount: 0,
};

window.__MOCK_CONFIG__ = {
  agentIdsError: null,
  startError: null,
  nextConvSeq: 1,
};

const params = new URLSearchParams(window.location.search);
const serverBaseUrl = params.get('apiBase') || '';

const session = {
  server_base_url: serverBaseUrl,
  access_token: 'test-token-123',
  user_id: 'u_test',
};

const coreApi = {
  getAgentIds: async () => {
    window.__CALLS__.getAgentIdsCount += 1;
    if (window.__MOCK_CONFIG__.agentIdsError) {
      throw new Error(window.__MOCK_CONFIG__.agentIdsError);
    }
    return { ok: true, agent_ids: ['default', 'research', 'coder', 'secret_agent'] };
  },
  getAgentProfile: async ({ agent_id }) => {
    const profiles = {
      default: { agent_id: 'default', display_name: '', call_name: '' },
      research: { agent_id: 'research', display_name: '研究员', call_name: '' },
      coder: { agent_id: 'coder', display_name: '工程助手', call_name: '' },
      secret_agent: { agent_id: 'secret_agent', display_name: '私密助手', encrypted: true },
    };
    return { ok: true, ...(profiles[agent_id] || { agent_id, display_name: '' }) };
  },
  startConversation: async (payload) => {
    window.__CALLS__.startConversation.push(payload);
    if (window.__MOCK_CONFIG__.startError) {
      throw new Error(window.__MOCK_CONFIG__.startError);
    }
    const id = 'conv_' + (window.__MOCK_CONFIG__.nextConvSeq++);
    return {
      ok: true,
      conversation: {
        id,
        title: '新对话',
        encrypted: Boolean(payload?.encrypted),
        bound_agent_id: payload?.bound_agent_id || 'default',
        agent_profile: { agent_id: payload?.bound_agent_id || 'default', display_name: '' },
      },
    };
  },
  setConversationFlowtaskProject: async (payload) => {
    window.__CALLS__.setConversationFlowtaskProject.push(payload);
    return { ok: true };
  },
};

function Harness() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [shortcutEnabled, setShortcutEnabled] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [otherOverlayOpen, setOtherOverlayOpen] = useState(false);
  const sidebarRef = useRef(false);
  sidebarRef.current = sidebarOpen;

  useEscClaim(otherOverlayOpen, () => setOtherOverlayOpen(false));
  window.__SET_SHORTCUT_ENABLED__ = (v) => setShortcutEnabled(Boolean(v));
  window.__SET_MODAL__ = (v) => setModalOpen(Boolean(v));
  window.__SET_OTHER_OVERLAY__ = (v) => setOtherOverlayOpen(Boolean(v));
  window.__SET_PLATFORM__ = (p) => {
    window.flopsCore = { ...(window.flopsCore || {}), platform: p };
  };

  React.useEffect(() => {
    const controller = createSidebarShortcutController({
      mac: isMac(),
      isOpen: () => sidebarRef.current,
      isBlocked: () => isEscClaimActive() || hasVisibleAriaModal(),
      onOpen: () => setSidebarOpen(true),
      onClose: () => setSidebarOpen(false),
    });
    window.addEventListener('keydown', controller.onCaptureKeyDown, true);
    window.addEventListener('keyup', controller.onCaptureKeyUp, true);
    window.addEventListener('keydown', controller.onBubbleKeyDown, false);
    window.addEventListener('keyup', controller.onBubbleKeyUp, false);
    return () => {
      window.removeEventListener('keydown', controller.onCaptureKeyDown, true);
      window.removeEventListener('keyup', controller.onCaptureKeyUp, true);
      window.removeEventListener('keydown', controller.onBubbleKeyDown, false);
      window.removeEventListener('keyup', controller.onBubbleKeyUp, false);
    };
  }, []);

  window.__GET_STATE__ = () => {
    const popover = document.querySelector('[data-new-conv-menu="true"]');
    const trigger = document.querySelector('button[aria-label="新建对话"]');
    const active = document.activeElement;
    return {
      open: Boolean(popover),
      sidebarOpen: sidebarRef.current,
      triggerExpanded: trigger?.getAttribute('aria-expanded') || null,
      activeTag: active?.tagName || '',
      activeId: active?.id || '',
      activeAriaLabel: active?.getAttribute?.('aria-label') || '',
      activeAgentOption: active?.getAttribute?.('data-agent-option') || null,
      activeLocationOption: active?.getAttribute?.('data-location-option') || null,
      activeConfirm: active?.hasAttribute?.('data-new-conv-confirm') || false,
      activeCancel: active?.hasAttribute?.('data-new-conv-cancel') || false,
      activeInsidePopover: Boolean(popover && active && popover.contains(active)),
      confirmDisabled: Boolean(document.querySelector('[data-new-conv-confirm="true"]')?.disabled),
      confirmText: document.querySelector('[data-new-conv-confirm="true"]')?.textContent?.trim() || '',
      errorText: document.querySelector('[data-new-conv-error="true"]')?.textContent?.trim() || '',
      alerts: Array.from(document.querySelectorAll('[role="alert"]')).map((el) => el.textContent.trim()),
      agentOptions: Array.from(document.querySelectorAll('[data-agent-option]')).map((el) => ({
        id: el.getAttribute('data-agent-option'),
        text: el.textContent.trim(),
        checked: el.getAttribute('aria-checked'),
        hasLock: Boolean(el.querySelector('[aria-label="端到端加密身份"]')),
      })),
      locationOptions: Array.from(document.querySelectorAll('[data-location-option]')).map((el) => ({
        key: el.getAttribute('data-location-option'),
        text: el.textContent.trim(),
        selected: el.getAttribute('aria-selected'),
        level: el.getAttribute('aria-level'),
        depth: el.getAttribute('data-folder-depth'),
        expanded: el.getAttribute('aria-expanded'),
      })),
      calls: {
        startConversation: [...window.__CALLS__.startConversation],
        setConversationFlowtaskProject: [...window.__CALLS__.setConversationFlowtaskProject],
        created: [...window.__CALLS__.created],
        errors: [...window.__CALLS__.errors],
      },
    };
  };

  window.__RESET_CALLS__ = () => {
    window.__CALLS__.startConversation.length = 0;
    window.__CALLS__.setConversationFlowtaskProject.length = 0;
    window.__CALLS__.created.length = 0;
    window.__CALLS__.errors.length = 0;
  };

  return (
    <div style={{ padding: 20 }}>
      <div className="conversation-bar">
        <div className="conversation-bar-actions conversation-bar-actions--left">
          <button type="button" className="conversation-icon-btn" aria-label="全部对话">≡</button>
          <NewConversationMenu
            session={session}
            coreApi={coreApi}
            shortcutEnabled={shortcutEnabled}
            onCreatedConversation={(cid, seed) => {
              window.__CALLS__.created.push({ cid, seed });
            }}
            onError={(msg) => {
              if (msg) window.__CALLS__.errors.push(msg);
            }}
          />
        </div>
      </div>
      <div style={{ marginTop: 20 }}>
        <textarea id="mock-composer" rows={2} defaultValue="draft" />
      </div>
      <div className="xterm" style={{ marginTop: 12 }}>
        <textarea id="mock-xterm-input" rows={1} />
      </div>
      {modalOpen ? (
        <div role="dialog" aria-modal="true" id="blocking-modal" style={{ position: 'fixed', inset: 0 }}>
          <button type="button" id="modal-close-btn" onClick={() => setModalOpen(false)}>关闭弹窗</button>
        </div>
      ) : null}
      <div id="outside-area" style={{ marginTop: 220, height: 60 }}>outside</div>
    </div>
  );
}

const container = document.getElementById('root');
createRoot(container).render(<Harness />);
`,
  );

  fs.writeFileSync(
    htmlPath,
    `<!doctype html><html><head><meta charset="utf-8"><title>NewConversationMenu Test</title></head><body><div id="root"></div><script src="./bundle.js"></script></body></html>`,
  );

  const compiler = webpack({
    ...baseConfig,
    mode: "development",
    devtool: false,
    entry: entryPath,
    output: { path: bundleDir, filename: "bundle.js" },
    plugins: [],
    resolveLoader: { modules: [path.join(root, "node_modules")] },
    optimization: { minimize: false },
  });

  compiler.run((err, stats) => {
    if (err || stats.hasErrors()) {
      console.error(err || stats.toString({ all: false, errors: true }));
      process.exit(1);
    }
    fs.copyFileSync(htmlPath, path.join(bundleDir, "index.html"));

    const child = spawnSync(
      electronBin,
      [__filename, `--user-data-dir=${probeUserData}`, bundleDir],
      { stdio: "inherit", timeout: 90000 },
    );
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(probeUserData, { recursive: true, force: true });
    process.exit(child.status ?? 1);
  });
} else {
  const { app, BrowserWindow } = require("electron");
  const bundleDir = process.argv[process.argv.length - 1];

  const placementRequests = [];
  let failNextPlacement = false;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/flowtask/projects") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          projects: [
            { id: "proj_alpha", name: "项目 Alpha", archived: false },
            { id: "proj_beta", name: "项目 Beta", archived: false },
            { id: "proj_arch", name: "归档项目", archived: true },
          ],
        }),
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/flowtask/projects/proj_alpha/folders") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          folders: [
            { id: "f_dev", project_id: "proj_alpha", parent_id: null, name: "研发" },
            { id: "f_fe", project_id: "proj_alpha", parent_id: "f_dev", name: "前端" },
            { id: "f_ui", project_id: "proj_alpha", parent_id: "f_fe", name: "交互组件" },
            { id: "f_design", project_id: "proj_alpha", parent_id: null, name: "设计" },
          ],
        }),
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/flowtask/projects/proj_beta/folders") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ folders: [] }));
      return;
    }

    const placeMatch = url.pathname.match(/^\/api\/conversations\/([^/]+)\/placement$/);
    if (req.method === "POST" && placeMatch) {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const parsed = body ? JSON.parse(body) : {};
        placementRequests.push({ cid: decodeURIComponent(placeMatch[1]), body: parsed });
        if (failNextPlacement) {
          failNextPlacement = false;
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ detail: "FlowTask 归属服务暂不可用" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, ...parsed }));
      });
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ detail: "Not Found" }));
  });

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function sendKey(wc, keyCode, modifiers = []) {
    wc.sendInputEvent({ type: "keyDown", keyCode, modifiers });
    if (keyCode === "Return") {
      wc.sendInputEvent({ type: "char", keyCode: "\r", modifiers });
    } else if (keyCode === "Space") {
      wc.sendInputEvent({ type: "char", keyCode: " ", modifiers });
    }
    wc.sendInputEvent({ type: "keyUp", keyCode, modifiers });
    await sleep(45);
  }

  async function waitFor(wc, predicateJs, timeoutMs = 4000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const ok = await wc.executeJavaScript(`Boolean(${predicateJs})`);
      if (ok) return;
      await sleep(30);
    }
    throw new Error(`Timed out waiting for: ${predicateJs}`);
  }

  app.whenReady().then(async () => {
    let win = null;
    try {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = server.address().port;
      const apiBase = `http://127.0.0.1:${port}`;

      win = new BrowserWindow({
        width: 960,
        height: 700,
        show: false,
        webPreferences: {
          contextIsolation: false,
          nodeIntegration: false,
        },
      });

      const fileUrl = `file://${path.join(bundleDir, "index.html")}?apiBase=${encodeURIComponent(apiBase)}`;
      await win.loadURL(fileUrl);
      const wc = win.webContents;
      wc.focus();
      await sleep(50);

      // Seed K_user in localStorage for encrypted conversation creation
      await wc.executeJavaScript(`window.localStorage.setItem('flowuser_kUser', 'dummy-k-user-base64');`);
      await waitFor(wc, `document.querySelector('button[aria-label="新建对话"]')`);

      // ── 1. Click "+" opens dropdown and does NOT immediately create ──
      await wc.executeJavaScript(`document.querySelector('button[aria-label="新建对话"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().agentOptions.length === 4 && window.__GET_STATE__().locationOptions.length === 4`);
      let st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.open, true);
      assert.equal(st.triggerExpanded, "true");
      assert.equal(st.calls.startConversation.length, 0, "Clicking + must NOT immediately create");
      assert.equal(st.agentOptions[0].checked, "true", "default agent pre-selected");
      assert.equal(st.agentOptions[3].hasLock, true, "encrypted agent shows lock badge");
      assert.equal(st.locationOptions[0].key, "none");
      assert.equal(st.locationOptions[0].selected, "true", "无项目 selected by default");

      // ── 2. Cancel via button / Esc LIFO / outside click creates nothing ──
      await wc.executeJavaScript(`document.querySelector('[data-new-conv-cancel="true"]').click()`);
      await sleep(50);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.open, false);
      assert.equal(st.calls.startConversation.length, 0);
      assert.equal(st.activeAriaLabel, "新建对话", "Cancel restores focus to + button");

      // Reopen, pick non-default agent, press Escape -> closes popover ONLY (sidebar stays closed)
      await wc.executeJavaScript(`document.querySelector('button[aria-label="新建对话"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().open`);
      await wc.executeJavaScript(`document.querySelector('[data-agent-option="coder"]').click()`);
      await sendKey(wc, "Escape");
      await sleep(60);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.open, false, "Escape closes popover");
      assert.equal(st.sidebarOpen, false, "Escape LIFO prevents opening sidebar");
      assert.equal(st.calls.startConversation.length, 0, "Escape cancel creates nothing");
      assert.equal(st.activeAriaLabel, "新建对话", "Escape restores focus to + button");

      // Second Escape after popover closed -> sidebar opens normally
      await sendKey(wc, "Escape");
      await sleep(60);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.sidebarOpen, true, "Esc sidebar still works once popover closed");
      await sendKey(wc, "Escape"); // close sidebar
      await sleep(60);

      // Reopen and click outside -> closes without creating
      await wc.executeJavaScript(`document.querySelector('button[aria-label="新建对话"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().open`);
      await wc.executeJavaScript(`document.getElementById('outside-area').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
      await sleep(50);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.open, false);
      assert.equal(st.calls.startConversation.length, 0);

      // ── 3. Explicit creation: chosen Agent + "无项目" ──
      await wc.executeJavaScript(`document.querySelector('button[aria-label="新建对话"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().agentOptions.length === 4`);
      await wc.executeJavaScript(`document.querySelector('[data-agent-option="research"]').click()`);
      await wc.executeJavaScript(`document.querySelector('[data-new-conv-confirm="true"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().calls.created.length === 1`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.open, false);
      assert.deepEqual(st.calls.startConversation, [{ encrypted: true, bound_agent_id: "research" }]);
      assert.equal(st.calls.setConversationFlowtaskProject.length, 0);
      assert.equal(placementRequests.length, 0);
      assert.equal(st.calls.created[0].seed.insertAtStart, true);

      // ── 4. Explicit creation: encrypted Agent + Project root ──
      await wc.executeJavaScript(`window.__RESET_CALLS__()`);
      await wc.executeJavaScript(`document.querySelector('button[aria-label="新建对话"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().locationOptions.length === 4`);
      await wc.executeJavaScript(`document.querySelector('[data-agent-option="secret_agent"]').click()`);
      await wc.executeJavaScript(`document.querySelector('[data-location-option="project:proj_alpha"]').click()`);
      await wc.executeJavaScript(`document.querySelector('[data-new-conv-confirm="true"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().calls.created.length === 1`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.open, false);
      assert.deepEqual(st.calls.startConversation, [{ encrypted: true, bound_agent_id: "secret_agent" }]);
      assert.deepEqual(st.calls.setConversationFlowtaskProject, [
        { conversation_id: st.calls.created[0].cid, flowtask_project_id: "proj_alpha" },
      ]);

      // ── 5. Explicit creation: Agent + 3-level nested folder inside project ──
      await wc.executeJavaScript(`window.__RESET_CALLS__()`);
      placementRequests.length = 0;
      await wc.executeJavaScript(`document.querySelector('button[aria-label="新建对话"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().locationOptions.length === 4`);
      await wc.executeJavaScript(`document.querySelector('[data-agent-option="coder"]').click()`);
      await wc.executeJavaScript(`document.querySelector('[data-location-option="project:proj_alpha"]').click()`);
      await waitFor(wc, `document.querySelector('[data-location-option="folder:proj_alpha:f_ui"]')`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      const uiRow = st.locationOptions.find((x) => x.key === "folder:proj_alpha:f_ui");
      assert.equal(uiRow.depth, "3", "Nested folder depth 3");
      assert.equal(uiRow.level, "4", "Nested folder aria-level 4");
      await wc.executeJavaScript(`document.querySelector('[data-location-option="folder:proj_alpha:f_ui"]').click()`);
      await wc.executeJavaScript(`document.querySelector('[data-new-conv-confirm="true"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().calls.created.length === 1`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.open, false);
      assert.deepEqual(st.calls.startConversation, [{ encrypted: true, bound_agent_id: "coder" }]);
      assert.equal(placementRequests.length, 1);
      assert.deepEqual(placementRequests[0].body, {
        flowtask_project_id: "proj_alpha",
        flowtask_folder_id: "f_ui",
      });

      // ── 6. Full Keyboard Flow (ArrowDown open, radiogroup, Tab, nested tree ArrowRight/Left, Enter) ──
      await wc.executeJavaScript(`window.__RESET_CALLS__()`);
      placementRequests.length = 0;
      await wc.executeJavaScript(`document.querySelector('button[aria-label="新建对话"]').focus()`);
      await sendKey(wc, "Down");
      await waitFor(wc, `window.__GET_STATE__().open && window.__GET_STATE__().agentOptions.length === 4`);
      // Move down twice in radiogroup (default -> research -> coder) and select with Space
      await sendKey(wc, "Down");
      await sendKey(wc, "Down");
      await sendKey(wc, "Space");
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(
        st.agentOptions.find((a) => a.id === "coder").checked,
        "true",
        "Keyboard Space selected coder",
      );
      assert.equal(st.calls.startConversation.length, 0, "Selecting agent via keyboard does NOT immediately create");

      // Single Tab jumps straight from Agent radiogroup to Location tree
      await sendKey(wc, "Tab");
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.activeLocationOption, "none", "Tab jumps directly to Location tree");

      // ArrowDown to proj_alpha -> ArrowRight expands & loads folders
      await sendKey(wc, "Down");
      await sendKey(wc, "Right");
      await waitFor(wc, `document.querySelector('[data-location-option="folder:proj_alpha:f_ui"]')`);

      // Navigate into nested folders: ArrowRight -> f_dev, ArrowDown -> f_fe, ArrowLeft collapses f_fe
      await sendKey(wc, "Right");
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.activeLocationOption, "folder:proj_alpha:f_dev");

      await sendKey(wc, "Down");
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.activeLocationOption, "folder:proj_alpha:f_fe");

      await sendKey(wc, "Left");
      await sleep(40);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(
        st.locationOptions.some((x) => x.key === "folder:proj_alpha:f_ui"),
        false,
        "ArrowLeft collapsed nested parent folder",
      );

      // ArrowRight expands f_fe again, ArrowRight enters f_ui, Enter selects f_ui
      await sendKey(wc, "Right");
      await waitFor(wc, `document.querySelector('[data-location-option="folder:proj_alpha:f_ui"]')`);
      await sendKey(wc, "Right");
      await sendKey(wc, "Return");
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(
        st.locationOptions.find((x) => x.key === "folder:proj_alpha:f_ui").selected,
        "true",
        "Enter selected nested folder",
      );
      assert.equal(st.calls.startConversation.length, 0, "Selecting folder via Enter does NOT prematurely create");

      // Tab -> Cancel, Tab -> Confirm, Tab wraps inside popover back to Agent radiogroup!
      await sendKey(wc, "Tab");
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.activeCancel, true, "Tab moves from tree to Cancel");
      await sendKey(wc, "Tab");
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.activeConfirm, true, "Tab moves to Confirm");
      await sendKey(wc, "Tab");
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.activeInsidePopover, true, "Tab wraps inside popover");
      // Shift+Tab wraps back to Confirm, press Return to create!
      await sendKey(wc, "Tab", ["shift"]);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.activeConfirm, true);
      await sendKey(wc, "Return");
      await waitFor(wc, `window.__GET_STATE__().calls.created.length === 1`);
      assert.equal(placementRequests.length, 1);
      assert.deepEqual(placementRequests[0].body, {
        flowtask_project_id: "proj_alpha",
        flowtask_folder_id: "f_ui",
      });

      // ── 7. Missing K_user encryption guard ──
      await wc.executeJavaScript(`window.__RESET_CALLS__(); window.localStorage.removeItem('flowuser_kUser');`);
      await wc.executeJavaScript(`document.querySelector('button[aria-label="新建对话"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().open`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.confirmDisabled, true, "Confirm disabled when K_user missing");
      assert.ok(
        st.alerts.some((t) => t.includes("K_user")),
        "Missing K_user warning alert displayed",
      );
      await sendKey(wc, "Escape");
      await sleep(50);

      // Restore K_user
      await wc.executeJavaScript(`window.localStorage.setItem('flowuser_kUser', 'dummy-k-user-base64');`);

      // ── 8. Agent permission/load error (403) blocks creation until retry ──
      await wc.executeJavaScript(`window.__MOCK_CONFIG__.agentIdsError = 'HTTP 403 无权访问 Agent 身份';`);
      await wc.executeJavaScript(`document.querySelector('button[aria-label="新建对话"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().alerts.some((t) => t.includes('403'))`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.confirmDisabled, true, "Confirm disabled on Agent 403 error");
      assert.equal(st.agentOptions.length, 0, "Stale agent identities cleared on 403");
      await wc.executeJavaScript(`window.__MOCK_CONFIG__.agentIdsError = null;`);
      await wc.executeJavaScript(`document.querySelector('[data-section="agent"] .new-conv-menu-inline-retry').click()`);
      await waitFor(wc, `window.__GET_STATE__().agentOptions.length === 4 && !window.__GET_STATE__().confirmDisabled`);
      await sendKey(wc, "Escape");
      await sleep(50);

      // ── 9. Creation failure & Placement failure + non-duplicate retry ──
      await wc.executeJavaScript(`window.__RESET_CALLS__(); window.__MOCK_CONFIG__.startError = '后端服务暂时不可用';`);
      await wc.executeJavaScript(`document.querySelector('button[aria-label="新建对话"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().open`);
      await wc.executeJavaScript(`document.querySelector('[data-new-conv-confirm="true"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().errorText.includes('后端服务暂时不可用')`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.open, true, "Popover stays open on create error");
      assert.equal(st.calls.created.length, 0);

      // Placement failure -> keeps created cid, retry placement does NOT call startConversation again!
      await wc.executeJavaScript(`window.__RESET_CALLS__(); window.__MOCK_CONFIG__.startError = null;`);
      placementRequests.length = 0;
      failNextPlacement = true;
      await wc.executeJavaScript(`document.querySelector('[data-location-option="project:proj_alpha"]').click()`);
      await waitFor(wc, `document.querySelector('[data-location-option="folder:proj_alpha:f_ui"]')`);
      await wc.executeJavaScript(`document.querySelector('[data-location-option="folder:proj_alpha:f_ui"]').click()`);
      await wc.executeJavaScript(`document.querySelector('[data-new-conv-confirm="true"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().errorText.includes('FlowTask 归属服务暂不可用')`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.open, true, "Popover stays open on placement failure");
      assert.equal(st.calls.startConversation.length, 1);
      assert.equal(st.confirmText, "重试归属");

      // Click Retry -> binds the SAME conversation ID without calling startConversation again
      await wc.executeJavaScript(`document.querySelector('[data-new-conv-confirm="true"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().calls.created.length === 1`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.open, false);
      assert.equal(st.calls.startConversation.length, 1, "Retry placement MUST NOT create duplicate conversation");
      assert.equal(placementRequests.length, 2);
      assert.equal(placementRequests[0].cid, placementRequests[1].cid);

      // ── 10. Mac Command+N & Windows Control+N shortcut, modal/overlay/xterm priority, focus restore, no native window conflict ──
      await wc.executeJavaScript(`window.__RESET_CALLS__(); window.__SET_PLATFORM__('darwin');`);
      placementRequests.length = 0;

      // 10a. Focus composer -> Mac Command+N opens the same dropdown, focuses inside it, does NOT create, does NOT open native window
      await wc.executeJavaScript(`document.getElementById('mock-composer').focus()`);
      await sendKey(wc, "N", ["meta"]);
      await waitFor(wc, `window.__GET_STATE__().open && window.__GET_STATE__().agentOptions.length === 4`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.open, true, "Mac Cmd+N opens NewConversationMenu");
      assert.equal(st.activeInsidePopover, true, "Mac Cmd+N moves focus into popover");
      assert.equal(st.activeAgentOption, "default", "Mac Cmd+N focuses default agent option");
      assert.equal(st.calls.startConversation.length, 0, "Mac Cmd+N must NOT immediately create");
      assert.equal(BrowserWindow.getAllWindows().length, 1, "Mac Cmd+N must NOT open native Electron window");

      // Wrong-platform Ctrl+N on Mac while closed & Cmd+Shift+N must NOT open
      await sendKey(wc, "N", ["meta"]); // toggle closed -> restores focus to composer!
      await sleep(50);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.open, false, "Second Mac Cmd+N toggles dropdown closed");
      assert.equal(st.activeId, "mock-composer", "Closing via Cmd+N restores focus to composer");
      assert.equal(st.calls.startConversation.length, 0, "Toggle close must NOT create");

      await sendKey(wc, "N", ["control"]);
      await sendKey(wc, "N", ["meta", "shift"]);
      await sleep(50);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.open, false, "Ctrl+N on Mac and Cmd+Shift+N must NOT open dropdown");

      // Mac Cmd+N -> Escape closes dropdown & restores focus to composer without opening sidebar
      await wc.executeJavaScript(`document.getElementById('mock-composer').focus()`);
      await sendKey(wc, "N", ["meta"]);
      await waitFor(wc, `window.__GET_STATE__().open`);
      await sendKey(wc, "Escape");
      await sleep(60);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.open, false);
      assert.equal(st.sidebarOpen, false);
      assert.equal(st.activeId, "mock-composer", "Escape restores focus back to composer");

      // 10b. Modal priority: aria-modal="true" blocks Cmd+N
      await wc.executeJavaScript(`window.__SET_MODAL__(true)`);
      await waitFor(wc, `document.getElementById('blocking-modal')`);
      await sendKey(wc, "N", ["meta"]);
      await sleep(50);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.open, false, "Blocking aria-modal must block Cmd+N");
      await wc.executeJavaScript(`window.__SET_MODAL__(false)`);
      await sleep(40);

      // 10c. Other Esc-claimed overlay blocks Cmd+N
      await wc.executeJavaScript(`window.__SET_OTHER_OVERLAY__(true)`);
      await sleep(40);
      await sendKey(wc, "N", ["meta"]);
      await sleep(50);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.open, false, "Active Esc-claimed overlay must block Cmd+N");
      await wc.executeJavaScript(`window.__SET_OTHER_OVERLAY__(false)`);
      await sleep(40);

      // 10d. Disabled surface (e.g. Settings tab / workspace active) blocks Cmd+N
      await wc.executeJavaScript(`window.__SET_SHORTCUT_ENABLED__(false)`);
      await sleep(30);
      await sendKey(wc, "N", ["meta"]);
      await sleep(50);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.open, false, "Disabled shortcutEnabled must block Cmd+N");
      await wc.executeJavaScript(`window.__SET_SHORTCUT_ENABLED__(true)`);
      await sleep(30);

      // 10e. Windows Control+N opens dropdown, yields inside .xterm, and does NOT open on Meta+N
      await wc.executeJavaScript(`window.__SET_PLATFORM__('win32'); document.getElementById('mock-xterm-input').focus();`);
      await sendKey(wc, "N", ["control"]);
      await sleep(50);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.open, false, "Windows Ctrl+N inside .xterm must yield to terminal ^N");

      await wc.executeJavaScript(`document.getElementById('mock-composer').focus();`);
      await sendKey(wc, "N", ["meta"]);
      await sleep(40);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.open, false, "Windows Meta+N must NOT open dropdown");

      await sendKey(wc, "N", ["control"]);
      await waitFor(wc, `window.__GET_STATE__().open && window.__GET_STATE__().agentOptions.length === 4`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.open, true, "Windows Ctrl+N opens NewConversationMenu");
      assert.equal(st.activeInsidePopover, true, "Windows Ctrl+N focuses inside popover");
      assert.equal(st.calls.startConversation.length, 0, "Windows Ctrl+N must NOT immediately create");
      assert.equal(BrowserWindow.getAllWindows().length, 1, "Windows Ctrl+N must NOT open native window");

      // Confirm creation via Cmd/Ctrl+Enter after opening via Windows Ctrl+N
      await sendKey(wc, "Down"); // research
      await sendKey(wc, "Space");
      await sendKey(wc, "Return", ["control"]);
      await waitFor(wc, `window.__GET_STATE__().calls.created.length === 1`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.open, false);
      assert.deepEqual(st.calls.startConversation, [{ encrypted: true, bound_agent_id: "research" }]);

      console.log("PASS: all real Electron NewConversationMenu tests succeeded!");
      win.close();
      server.close();
      app.exit(0);
    } catch (err) {
      console.error("FAIL:", err);
      if (win && !win.isDestroyed()) win.close();
      server.close();
      app.exit(1);
    }
  });
}
