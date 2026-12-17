#!/usr/bin/env node
/**
 * Real webpack-bundled Electron regression test for the top-left "+"
 * NewConversationMenu dropdown (minimalist 2-row popover + Level-2 submenus +
 * Enter-to-confirm + Cmd/Ctrl+N + cross-device account-level preferences):
 *
 *   1. Clicking "+" opens compact 2-row main popover (lists NOT expanded inline),
 *      shows <CornerDownLeft /> Enter icon, does NOT immediately create.
 *   2. Layered Esc LIFO: Esc #1 closes Level-2 submenu (focus -> main row),
 *      Esc #2 closes main popover (focus -> "+"), Esc #3 opens sidebar.
 *   3. Full zero-mouse keyboard path: Cmd+N / Ctrl+N -> immediate Enter creates;
 *      ArrowRight/Space opens Level-2 submenu -> Arrow/Enter selects item (NEVER creates)
 *      -> main menu Enter creates with chosen Agent & 3-level nested folder.
 *   4. Cross-device / re-login account preferences via /api/user/layout-preferences
 *      (NEVER localStorage): restores last Agent + Project/Folder on fresh mount.
 *   5. Cancel, creation error, placement failure, and "直接打开" NEVER overwrite
 *      saved preferences; retry placement reuses created cid and updates preference on success.
 *   6. Strict per-account isolation (Account A <-> Account B).
 *   7. Deleted folder, deleted/unauthorized project, and revoked agent block silent
 *      creation with explicit warning until user explicitly re-selects.
 *   8. Network/sync failure on GET/POST layout-preferences preserves visible selection
 *      and displays non-destructive notice.
 *   9. IME guard, anti-duplicate rapid Enter, K_user guard, 403 agent guard,
 *      modal/overlay/xterm shortcut priority, dark theme, and narrow viewport bounds.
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
  const chatTabSrc = fs.readFileSync(path.join(root, "src/components/ChatTab.jsx"), "utf8");
  assert.match(chatTabSrc, /import NewConversationMenu from "\.\/NewConversationMenu\.jsx";/);
  assert.match(
    chatTabSrc,
    /<NewConversationMenu[\s\S]*onCreatedConversation=[\s\S]*shortcutEnabled=\{tabPreviewActive\}/,
  );
  const mainJsSrc = fs.readFileSync(path.join(root, "main.js"), "utf8");
  assert.doesNotMatch(
    mainJsSrc,
    /accelerator\s*:\s*["'][^"']*(?:CmdOrCtrl|CommandOrControl|Command|Cmd|Control|Ctrl)\+N["']/i,
  );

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
import React, { useMemo, useRef, useState } from 'react';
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
  getLayoutPrefsCount: 0,
  setLayoutPrefsCalls: [],
};

window.__MOCK_CONFIG__ = {
  agentIdsByUser: {
    u_a: ['default', 'research', 'coder', 'secret_agent'],
    u_b: ['default', 'research', 'coder'],
  },
  agentIdsError: null,
  startError: null,
  startDelayMs: 0,
  startDeferred: null,
  instantEmptyPrefs: false,
  nextConvSeq: 1,
  useIpcLayoutPrefs: true,
};

const params = new URLSearchParams(window.location.search);
const serverBaseUrl = params.get('apiBase') || '';

function Harness() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [shortcutEnabled, setShortcutEnabled] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [otherOverlayOpen, setOtherOverlayOpen] = useState(false);
  const [mountKey, setMountKey] = useState(1);
  const [session, setSession] = useState({
    server_base_url: serverBaseUrl,
    access_token: 'token-u_a',
    user_id: 'u_a',
  });
  const [useIpcPrefs, setUseIpcPrefs] = useState(true);

  const sessionRef = useRef(session);
  sessionRef.current = session;
  const sidebarRef = useRef(false);
  sidebarRef.current = sidebarOpen;

  useEscClaim(otherOverlayOpen, () => setOtherOverlayOpen(false));
  window.__SET_SHORTCUT_ENABLED__ = (v) => setShortcutEnabled(Boolean(v));
  window.__SET_MODAL__ = (v) => setModalOpen(Boolean(v));
  window.__SET_OTHER_OVERLAY__ = (v) => setOtherOverlayOpen(Boolean(v));
  window.__SET_PLATFORM__ = (p) => {
    window.flopsCore = { ...(window.flopsCore || {}), platform: p };
  };
  window.__REMOUNT_MENU__ = () => setMountKey((k) => k + 1);
  window.__SET_ACCOUNT__ = (userId) => {
    setSession(
      userId
        ? {
            server_base_url: serverBaseUrl,
            access_token: 'token-' + userId,
            user_id: userId,
          }
        : null,
    );
  };
  window.__SET_USE_IPC_PREFS__ = (v) => setUseIpcPrefs(Boolean(v));

  const coreApi = useMemo(() => {
    const api = {
      getAgentIds: async () => {
        window.__CALLS__.getAgentIdsCount += 1;
        if (window.__MOCK_CONFIG__.agentIdsError) {
          throw new Error(window.__MOCK_CONFIG__.agentIdsError);
        }
        const uid = sessionRef.current?.user_id || 'u_a';
        const list = window.__MOCK_CONFIG__.agentIdsByUser[uid] || ['default'];
        return { ok: true, agent_ids: [...list] };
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
        window.__CALLS__.startConversation.push({
          ...payload,
          user_id: sessionRef.current?.user_id || '',
        });
        if (window.__MOCK_CONFIG__.startDeferred) {
          await window.__MOCK_CONFIG__.startDeferred.promise;
        }
        if (window.__MOCK_CONFIG__.startDelayMs > 0) {
          await new Promise((r) => setTimeout(r, window.__MOCK_CONFIG__.startDelayMs));
        }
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

    if (useIpcPrefs) {
      api.getLayoutPreferences = async () => {
        window.__CALLS__.getLayoutPrefsCount += 1;
        if (window.__MOCK_CONFIG__.instantEmptyPrefs) {
          // Same-microtask-window empty preference resolution (reproduces P0 React 18 batch race)
          await Promise.resolve();
          return { ok: true, preferences: {} };
        }
        const tok = sessionRef.current?.access_token || '';
        const res = await fetch(serverBaseUrl + '/api/user/layout-preferences', {
          headers: tok ? { Authorization: 'Bearer ' + tok } : {},
        });
        if (!res.ok) {
          let detail = 'HTTP ' + res.status;
          try {
            const j = await res.json();
            if (j?.detail) detail = j.detail;
          } catch {}
          return { ok: false, error: detail };
        }
        const data = await res.json();
        return { ok: true, preferences: data };
      };
      api.setLayoutPreferences = async (patch) => {
        window.__CALLS__.setLayoutPrefsCalls.push({
          user_id: sessionRef.current?.user_id || '',
          patch,
        });
        const tok = sessionRef.current?.access_token || '';
        const res = await fetch(serverBaseUrl + '/api/user/layout-preferences', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(tok ? { Authorization: 'Bearer ' + tok } : {}),
          },
          body: JSON.stringify(patch),
        });
        if (!res.ok) {
          let detail = 'HTTP ' + res.status;
          try {
            const j = await res.json();
            if (j?.detail) detail = j.detail;
          } catch {}
          return { ok: false, error: detail };
        }
        const data = await res.json();
        return { ok: true, ...data };
      };
    }

    return api;
  }, [useIpcPrefs]);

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
    const submenu = document.querySelector('[data-new-conv-submenu]');
    const trigger = document.querySelector('button[aria-label="新建对话"]');
    const agentRow = document.querySelector('[data-main-row="agent"]');
    const locationRow = document.querySelector('[data-main-row="location"]');
    const confirmBtn = document.querySelector('[data-new-conv-confirm="true"]');
    const active = document.activeElement;
    const popRect = popover ? popover.getBoundingClientRect() : null;
    const subRect = submenu ? submenu.getBoundingClientRect() : null;
    return {
      open: Boolean(popover),
      submenuKind: submenu?.getAttribute('data-new-conv-submenu') || null,
      sidebarOpen: sidebarRef.current,
      triggerExpanded: trigger?.getAttribute('aria-expanded') || null,
      agentRowText: agentRow?.querySelector('.new-conv-selector-value')?.textContent?.trim() || '',
      agentRowWarning: agentRow?.getAttribute('data-row-warning') === 'true',
      agentRowHasShieldBadge: Boolean(
        agentRow?.querySelector('[aria-label="端到端加密身份"] svg.lucide-shield-check'),
      ),
      agentRowHasLockBadge: Boolean(
        agentRow?.querySelector('[aria-label="端到端加密身份"] svg.lucide-lock'),
      ),
      footerSummaryHasShield: Boolean(
        popover?.querySelector('.new-conv-menu-summary svg.lucide-shield-check'),
      ),
      footerSummaryHasLock: Boolean(
        popover?.querySelector('.new-conv-menu-summary svg.lucide-lock'),
      ),
      footerSummaryAriaLabel:
        popover?.querySelector('.new-conv-menu-summary')?.getAttribute('aria-label') || '',
      footerSummaryColor: popover?.querySelector('.new-conv-menu-summary')
        ? window.getComputedStyle(popover.querySelector('.new-conv-menu-summary')).color
        : '',
      kUserAlertHasLock: Boolean(
        popover?.querySelector('.new-conv-menu-alert--top svg.lucide-lock'),
      ),
      locationRowText: locationRow?.querySelector('.new-conv-selector-value')?.textContent?.trim() || '',
      locationRowWarning: locationRow?.getAttribute('data-row-warning') === 'true',
      hasEnterIcon: Boolean(confirmBtn?.querySelector('[data-new-conv-enter-icon="true"]')),
      confirmDisabled: Boolean(confirmBtn?.disabled),
      confirmText: confirmBtn?.textContent?.trim() || '',
      prefWarningText: document.querySelector('[data-new-conv-pref-warning="true"]')?.textContent?.trim() || '',
      prefNoticeText: document.querySelector('[data-new-conv-pref-notice="true"]')?.textContent?.trim() || '',
      errorText: document.querySelector('[data-new-conv-error="true"]')?.textContent?.trim() || '',
      agentErrorText: document.querySelector('[data-new-conv-agent-error="true"]')?.textContent?.trim() || '',
      alerts: Array.from(document.querySelectorAll('[role="alert"]')).map((el) => el.textContent.trim()),
      activeTag: active?.tagName || '',
      activeId: active?.id || '',
      activeAriaLabel: active?.getAttribute?.('aria-label') || '',
      activeMainRow: active?.getAttribute?.('data-main-row') || null,
      activeAgentOption: active?.getAttribute?.('data-agent-option') || null,
      activeLocationOption: active?.getAttribute?.('data-location-option') || null,
      activeConfirm: active?.hasAttribute?.('data-new-conv-confirm') || false,
      activeCancel: active?.hasAttribute?.('data-new-conv-cancel') || false,
      activeInsidePopover: Boolean(popover && active && popover.contains(active)),
      activeInsideSubmenu: Boolean(submenu && active && submenu.contains(active)),
      popoverRect: popRect ? { left: popRect.left, right: popRect.right, top: popRect.top, bottom: popRect.bottom, width: popRect.width, height: popRect.height } : null,
      submenuRect: subRect ? { left: subRect.left, right: subRect.right, top: subRect.top, bottom: subRect.bottom, width: subRect.width, height: subRect.height } : null,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      agentOptions: Array.from(document.querySelectorAll('[data-agent-option]')).map((el) => ({
        id: el.getAttribute('data-agent-option'),
        text: el.textContent.trim(),
        checked: el.getAttribute('aria-checked'),
        hasShield: Boolean(el.querySelector('[aria-label="端到端加密身份"] svg.lucide-shield-check')),
        hasLock: Boolean(el.querySelector('[aria-label="端到端加密身份"] svg.lucide-lock')),
      })),
      locationOptions: Array.from(document.querySelectorAll('[data-location-option]')).map((el) => ({
        key: el.getAttribute('data-location-option'),
        text: el.textContent.trim(),
        selected: el.getAttribute('aria-selected'),
        level: el.getAttribute('aria-level'),
        depth: el.getAttribute('data-folder-depth'),
        expanded: el.getAttribute('aria-expanded'),
      })),
      localStorageKeys: Object.keys(window.localStorage),
      calls: {
        startConversation: [...window.__CALLS__.startConversation],
        setConversationFlowtaskProject: [...window.__CALLS__.setConversationFlowtaskProject],
        created: [...window.__CALLS__.created],
        errors: [...window.__CALLS__.errors],
        setLayoutPrefsCalls: [...window.__CALLS__.setLayoutPrefsCalls],
      },
    };
  };

  window.__RESET_CALLS__ = () => {
    window.__CALLS__.startConversation.length = 0;
    window.__CALLS__.setConversationFlowtaskProject.length = 0;
    window.__CALLS__.created.length = 0;
    window.__CALLS__.errors.length = 0;
    window.__CALLS__.setLayoutPrefsCalls.length = 0;
  };

  return (
    <div style={{ padding: 20 }}>
      <div className="conversation-bar">
        <div className="conversation-bar-actions conversation-bar-actions--left">
          <button type="button" className="conversation-icon-btn" aria-label="全部对话">≡</button>
          <NewConversationMenu
            key={mountKey}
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
      { stdio: "inherit", timeout: 120000 },
    );
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(probeUserData, { recursive: true, force: true });
    process.exit(child.status ?? 1);
  });
} else {
  const { app, BrowserWindow } = require("electron");
  const bundleDir = process.argv[process.argv.length - 1];

  // Authoritative server-side state keyed by account token (mirrors backend Redis per-user isolation)
  const prefsByUser = {
    u_a: {},
    u_b: {},
  };
  let serverProjects = [
    { id: "proj_alpha", name: "项目 Alpha", archived: false },
    { id: "proj_beta", name: "项目 Beta", archived: false },
    { id: "proj_arch", name: "归档项目", archived: true },
  ];
  let serverFoldersByProject = {
    proj_alpha: [
      { id: "f_dev", project_id: "proj_alpha", parent_id: null, name: "研发" },
      { id: "f_fe", project_id: "proj_alpha", parent_id: "f_dev", name: "前端" },
      { id: "f_ui", project_id: "proj_alpha", parent_id: "f_fe", name: "交互组件" },
      { id: "f_design", project_id: "proj_alpha", parent_id: null, name: "设计" },
    ],
    proj_beta: [],
  };

  const placementRequests = [];
  const prefPostHistory = [];
  let failNextPlacement = false;
  let failNextPrefGet = false;
  let failNextPrefPost = false;

  function userFromAuth(req) {
    const auth = String(req.headers.authorization || "");
    const m = auth.match(/^Bearer\s+token-(.+)$/);
    return m ? m[1] : "u_a";
  }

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

    const uid = userFromAuth(req);

    if (req.method === "GET" && url.pathname === "/api/user/layout-preferences") {
      if (failNextPrefGet) {
        failNextPrefGet = false;
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "偏好读取服务异常" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(prefsByUser[uid] || {}));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/user/layout-preferences") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const parsed = body ? JSON.parse(body) : {};
        prefPostHistory.push({ uid, body: parsed });
        if (failNextPrefPost) {
          failNextPrefPost = false;
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ detail: "偏好同步服务不可用" }));
          return;
        }
        prefsByUser[uid] = { ...(prefsByUser[uid] || {}), ...parsed };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "ok", preferences: prefsByUser[uid] }));
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/flowtask/projects") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ projects: serverProjects }));
      return;
    }

    const foldersMatch = url.pathname.match(/^\/api\/flowtask\/projects\/([^/]+)\/folders$/);
    if (req.method === "GET" && foldersMatch) {
      const pid = decodeURIComponent(foldersMatch[1]);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ folders: serverFoldersByProject[pid] || [] }));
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
        placementRequests.push({ cid: decodeURIComponent(placeMatch[1]), uid, body: parsed });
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
    const debugState = await wc.executeJavaScript(`window.__GET_STATE__ && window.__GET_STATE__()`);
    throw new Error(`Timed out waiting for: ${predicateJs}\nState: ${JSON.stringify(debugState)}`);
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

      await wc.executeJavaScript(`window.localStorage.setItem('flowuser_kUser', 'dummy-k-user-base64');`);
      await waitFor(wc, `document.querySelector('button[aria-label="新建对话"]')`);

      // ── 1. Compact 2-row main popover (NO inline expanded lists) + Enter icon ──
      await wc.executeJavaScript(`document.querySelector('button[aria-label="新建对话"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().open && !window.__GET_STATE__().confirmDisabled`);
      let st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.open, true);
      assert.equal(st.triggerExpanded, "true");
      assert.equal(st.submenuKind, null, "Level-2 submenu must be closed initially");
      assert.equal(st.agentOptions.length, 0, "Agent list must NOT be expanded directly in main popover");
      assert.equal(st.locationOptions.length, 0, "Project list must NOT be expanded directly in main popover");
      assert.equal(st.agentRowText, "FLOPS");
      assert.equal(st.locationRowText, "无项目");
      assert.equal(st.footerSummaryHasShield, true, "Footer encryption indicator must use ShieldCheck icon matching Tab hover");
      assert.equal(st.footerSummaryHasLock, false, "Footer encryption indicator must NOT use Lock icon");
      assert.equal(st.footerSummaryAriaLabel, "端到端加密对话", "Footer encryption indicator must preserve accessible label");
      const lightFooterColor = st.footerSummaryColor;
      assert.equal(st.hasEnterIcon, true, "Confirm button must display Return/Enter icon");
      assert.equal(st.calls.startConversation.length, 0, "Clicking + must NOT immediately create");
      assert.equal(st.activeMainRow, "agent", "Opening focuses Row 1 (所用身份)");

      // Click Row 1 -> opens Agent Level-2 submenu (shows encrypted shield badge matching Tab hover)
      await wc.executeJavaScript(`document.querySelector('[data-main-row="agent"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().submenuKind === 'agent' && window.__GET_STATE__().agentOptions.length === 4`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.agentOptions[3].hasShield, true, "Encrypted agent must show ShieldCheck badge in submenu");
      assert.equal(st.agentOptions[3].hasLock, false, "Encrypted agent must NOT show Lock badge in submenu");

      // Select encrypted agent temporarily to verify main Row 1 also shows ShieldCheck badge, then revert to default
      await wc.executeJavaScript(`document.querySelector('[data-agent-option="secret_agent"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().submenuKind === null && window.__GET_STATE__().agentRowText === '私密助手'`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.agentRowHasShieldBadge, true, "Main Row 1 must show ShieldCheck badge for encrypted agent");
      assert.equal(st.agentRowHasLockBadge, false, "Main Row 1 must NOT show Lock badge for encrypted agent");
      await wc.executeJavaScript(`document.querySelector('[data-main-row="agent"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().submenuKind === 'agent'`);
      await wc.executeJavaScript(`document.querySelector('[data-agent-option="default"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().submenuKind === null && window.__GET_STATE__().agentRowText === 'FLOPS'`);

      // Click Row 2 -> switches to Location Level-2 submenu
      await wc.executeJavaScript(`document.querySelector('[data-main-row="location"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().submenuKind === 'location' && window.__GET_STATE__().locationOptions.length === 4`);

      // ── 2. Layered Esc LIFO: Esc #1 closes submenu ONLY, Esc #2 closes main popover, Esc #3 opens sidebar ──
      await sendKey(wc, "Escape");
      await waitFor(wc, `window.__GET_STATE__().open && window.__GET_STATE__().submenuKind === null`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.open, true, "First Esc closes submenu ONLY");
      assert.equal(st.activeMainRow, "location", "Closing location submenu restores focus to Row 2");
      assert.equal(st.sidebarOpen, false, "First Esc must NOT open sidebar");

      await sendKey(wc, "Escape");
      await waitFor(wc, `!window.__GET_STATE__().open`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.sidebarOpen, false, "Second Esc closes main popover without opening sidebar");
      assert.equal(st.activeAriaLabel, "新建对话", "Closing main popover restores focus to + trigger");
      assert.equal(st.calls.startConversation.length, 0, "Cancel creates nothing");
      assert.equal(prefPostHistory.length, 0, "Cancel must NOT save preference");

      // Third Esc -> sidebar opens normally
      await sendKey(wc, "Escape");
      await waitFor(wc, `window.__GET_STATE__().sidebarOpen === true`);
      await sendKey(wc, "Escape");
      await waitFor(wc, `window.__GET_STATE__().sidebarOpen === false`);

      // Cancel button & outside click create nothing
      await wc.executeJavaScript(`document.querySelector('button[aria-label="新建对话"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().open`);
      await wc.executeJavaScript(`document.querySelector('[data-new-conv-cancel="true"]').click()`);
      await waitFor(wc, `!window.__GET_STATE__().open`);
      await wc.executeJavaScript(`document.querySelector('button[aria-label="新建对话"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().open`);
      await wc.executeJavaScript(`document.getElementById('outside-area').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
      await waitFor(wc, `!window.__GET_STATE__().open`);
      assert.equal(prefPostHistory.length, 0, "Cancel / outside click must NOT save preference");

      // ── 3. Zero-mouse full keyboard path: Cmd+N -> Enter immediate create; then Level-2 submenus + Enter ──
      await wc.executeJavaScript(`window.__SET_PLATFORM__('darwin'); window.__RESET_CALLS__(); document.getElementById('mock-composer').focus();`);
      await sendKey(wc, "N", ["meta"]);
      await waitFor(wc, `window.__GET_STATE__().open && !window.__GET_STATE__().confirmDisabled`);
      // Press Enter right on main popover -> immediately creates default + 无项目!
      await sendKey(wc, "Return");
      await waitFor(wc, `!window.__GET_STATE__().open && window.__GET_STATE__().calls.created.length === 1`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.calls.startConversation.length, 1);
      assert.equal(st.calls.startConversation[0].bound_agent_id, "default");
      assert.equal(prefsByUser.u_a.new_conversation_defaults.agent_id, "default");
      assert.equal(prefsByUser.u_a.new_conversation_defaults.project_id, null);

      // Zero-mouse full submenu flow: Cmd+N -> ArrowRight (Agent submenu) -> ArrowDown x2 (coder) -> Enter (selects ONLY!)
      // -> ArrowDown (Location row) -> ArrowRight (Location submenu) -> ArrowDown (Alpha) -> ArrowRight (expand)
      // -> ArrowDown x3 (研发 -> 前端 -> 交互组件) -> Enter (selects ONLY!) -> Enter on main menu (creates!)
      await wc.executeJavaScript(`window.__RESET_CALLS__();`);
      placementRequests.length = 0;
      await sendKey(wc, "N", ["meta"]);
      await waitFor(wc, `window.__GET_STATE__().open && !window.__GET_STATE__().confirmDisabled`);

      // IME composition Enter must NOT create
      await wc.executeJavaScript(`
        document.querySelector('[data-main-row="agent"]').dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })
        );
      `);
      await sleep(50);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.open, true, "IME Enter must NOT submit");
      assert.equal(st.calls.startConversation.length, 0);

      // Open Agent submenu via ArrowRight
      await sendKey(wc, "Right");
      await waitFor(wc, `window.__GET_STATE__().submenuKind === 'agent' && window.__GET_STATE__().activeAgentOption === 'default'`);
      await sendKey(wc, "Down"); // research
      await sendKey(wc, "Down"); // coder
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.activeAgentOption, "coder");

      // Enter in submenu selects coder and closes ONLY submenu — MUST NOT create!
      await sendKey(wc, "Return");
      await waitFor(wc, `window.__GET_STATE__().open && window.__GET_STATE__().submenuKind === null`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.calls.startConversation.length, 0, "Enter inside Agent submenu must NOT create conversation");
      assert.equal(st.agentRowText, "工程助手");
      assert.equal(st.activeMainRow, "agent");

      // ArrowDown to Row 2 (所属项目) -> ArrowRight opens Location submenu
      await sendKey(wc, "Down");
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.activeMainRow, "location");
      await sendKey(wc, "Right");
      await waitFor(wc, `window.__GET_STATE__().submenuKind === 'location' && window.__GET_STATE__().activeLocationOption === 'none'`);

      // Navigate to 项目 Alpha -> expand -> 研发 -> 前端 -> 交互组件
      await sendKey(wc, "Down"); // project:proj_alpha
      await sendKey(wc, "Right"); // expand proj_alpha & fetch folders
      await waitFor(wc, `window.__GET_STATE__().locationOptions.some((r) => r.key === 'folder:proj_alpha:f_ui')`);
      await sendKey(wc, "Down"); // f_dev
      await sendKey(wc, "Down"); // f_fe
      await sendKey(wc, "Down"); // f_ui
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.activeLocationOption, "folder:proj_alpha:f_ui");

      // Enter inside Location submenu selects nested folder and closes ONLY submenu — MUST NOT create!
      await sendKey(wc, "Return");
      await waitFor(wc, `window.__GET_STATE__().open && window.__GET_STATE__().submenuKind === null`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.calls.startConversation.length, 0, "Enter inside Location submenu must NOT create conversation");
      assert.equal(st.locationRowText, "项目 Alpha / 研发 / 前端 / 交互组件");
      assert.equal(st.activeMainRow, "location");

      // Rapid double-Enter on main menu -> anti-duplicate guard creates strictly 1 conversation!
      await wc.executeJavaScript(`window.__MOCK_CONFIG__.startDelayMs = 120;`);
      wc.sendInputEvent({ type: "keyDown", keyCode: "Return" });
      wc.sendInputEvent({ type: "char", keyCode: "\r" });
      wc.sendInputEvent({ type: "keyUp", keyCode: "Return" });
      await sleep(20);
      wc.sendInputEvent({ type: "keyDown", keyCode: "Return" });
      wc.sendInputEvent({ type: "char", keyCode: "\r" });
      wc.sendInputEvent({ type: "keyUp", keyCode: "Return" });

      await waitFor(wc, `!window.__GET_STATE__().open && window.__GET_STATE__().calls.created.length === 1`);
      await wc.executeJavaScript(`window.__MOCK_CONFIG__.startDelayMs = 0;`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.calls.startConversation.length, 1, "Rapid double-Enter must create strictly 1 conversation");
      assert.equal(st.calls.startConversation[0].bound_agent_id, "coder");
      assert.equal(placementRequests.length, 1);
      assert.deepEqual(placementRequests[0].body, {
        flowtask_project_id: "proj_alpha",
        flowtask_folder_id: "f_ui",
      });
      // Verify persisted on server AND NOT in localStorage!
      assert.equal(prefsByUser.u_a.new_conversation_defaults.agent_id, "coder");
      assert.equal(prefsByUser.u_a.new_conversation_defaults.project_id, "proj_alpha");
      assert.equal(prefsByUser.u_a.new_conversation_defaults.folder_id, "f_ui");
      assert.deepEqual(st.localStorageKeys, ["flowuser_kUser"], "Preference must NEVER be written to localStorage");

      // ── 4. Cross-device / Re-login restoration (fresh component mount) + instant Enter ──
      await wc.executeJavaScript(`window.__RESET_CALLS__(); window.__REMOUNT_MENU__();`);
      placementRequests.length = 0;
      await sleep(60);
      await sendKey(wc, "N", ["meta"]);
      await waitFor(
        wc,
        `window.__GET_STATE__().open && !window.__GET_STATE__().confirmDisabled && window.__GET_STATE__().agentRowText === '工程助手' && window.__GET_STATE__().locationRowText === '项目 Alpha / 研发 / 前端 / 交互组件'`,
      );
      await sendKey(wc, "Return");
      await waitFor(wc, `!window.__GET_STATE__().open && window.__GET_STATE__().calls.created.length === 1`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.calls.startConversation[0].bound_agent_id, "coder");
      assert.deepEqual(placementRequests[0].body, {
        flowtask_project_id: "proj_alpha",
        flowtask_folder_id: "f_ui",
      });

      // ── 5. Cancel, creation error, placement failure & "直接打开" MUST NOT overwrite preference; retry succeeds & saves ──
      await wc.executeJavaScript(`window.__RESET_CALLS__();`);
      const prefPostCountBefore = prefPostHistory.length;

      // 5a. Change selection then Esc cancel
      await sendKey(wc, "N", ["meta"]);
      await waitFor(wc, `window.__GET_STATE__().open && !window.__GET_STATE__().confirmDisabled`);
      await wc.executeJavaScript(`document.querySelector('[data-main-row="agent"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().submenuKind === 'agent'`);
      await wc.executeJavaScript(`document.querySelector('[data-agent-option="research"]').click()`);
      await sendKey(wc, "Escape");
      await waitFor(wc, `!window.__GET_STATE__().open`);
      assert.equal(prefPostHistory.length, prefPostCountBefore, "Cancel must NOT post preference");
      assert.equal(prefsByUser.u_a.new_conversation_defaults.agent_id, "coder");

      // 5b. Creation failure must NOT overwrite preference
      await wc.executeJavaScript(`window.__MOCK_CONFIG__.startError = '权限不足：无法使用该身份';`);
      await sendKey(wc, "N", ["meta"]);
      await waitFor(wc, `window.__GET_STATE__().open && !window.__GET_STATE__().confirmDisabled`);
      await wc.executeJavaScript(`document.querySelector('[data-main-row="agent"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().submenuKind === 'agent'`);
      await wc.executeJavaScript(`document.querySelector('[data-agent-option="secret_agent"]').click()`);
      await sendKey(wc, "Return");
      await waitFor(wc, `window.__GET_STATE__().errorText.includes('权限不足')`);
      assert.equal(prefPostHistory.length, prefPostCountBefore, "Creation failure must NOT post preference");
      await wc.executeJavaScript(`window.__MOCK_CONFIG__.startError = null;`);

      // 5c. Placement failure + "直接打开" must NOT overwrite preference AND must NOT leak failed project/folder in seed!
      failNextPlacement = true;
      await wc.executeJavaScript(`window.__RESET_CALLS__(); document.querySelector('[data-main-row="location"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().submenuKind === 'location'`);
      await waitFor(wc, `window.__GET_STATE__().locationOptions.some((r) => r.key === 'folder:proj_alpha:f_design')`);
      await wc.executeJavaScript(`document.querySelector('[data-location-option="folder:proj_alpha:f_design"]').click()`);
      await sendKey(wc, "Return");
      await waitFor(wc, `window.__GET_STATE__().errorText.includes('对话已创建')`);
      assert.equal(prefPostHistory.length, prefPostCountBefore, "Placement failure must NOT post preference");
      // Click "直接打开" -> still must NOT overwrite preference AND seed must have NO flowtask_project_id / flowtask_folder_id
      await wc.executeJavaScript(`Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === '直接打开').click()`);
      await waitFor(wc, `!window.__GET_STATE__().open && window.__GET_STATE__().calls.created.length === 1`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(prefPostHistory.length, prefPostCountBefore, "Opening unbound after bind failure must NOT overwrite preference");
      assert.equal(prefsByUser.u_a.new_conversation_defaults.agent_id, "coder");
      assert.equal("flowtask_project_id" in st.calls.created[0].seed, false, "Direct-open seed must NOT contain failed flowtask_project_id");
      assert.equal("flowtask_folder_id" in st.calls.created[0].seed, false, "Direct-open seed must NOT contain failed flowtask_folder_id");

      // 5c-2. Placement failure on proj_alpha/f_design -> change to "无项目" & retry -> seed must drop both IDs;
      //       then placement failure on proj_alpha/f_design -> change to proj_alpha root & retry -> seed must drop folder_id!
      await wc.executeJavaScript(`window.__RESET_CALLS__();`);
      placementRequests.length = 0;
      failNextPlacement = true;
      await sendKey(wc, "N", ["meta"]);
      await waitFor(wc, `window.__GET_STATE__().open && !window.__GET_STATE__().confirmDisabled`);
      await wc.executeJavaScript(`document.querySelector('[data-main-row="location"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().locationOptions.some((r) => r.key === 'folder:proj_alpha:f_design')`);
      await wc.executeJavaScript(`document.querySelector('[data-location-option="folder:proj_alpha:f_design"]').click()`);
      await sendKey(wc, "Return");
      await waitFor(wc, `window.__GET_STATE__().errorText.includes('FlowTask 归属服务暂不可用')`);
      // Switch to 无项目 and retry placement
      await wc.executeJavaScript(`document.querySelector('[data-main-row="location"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().submenuKind === 'location'`);
      await wc.executeJavaScript(`document.querySelector('[data-location-option="none"]').click()`);
      await sendKey(wc, "Return");
      await waitFor(wc, `!window.__GET_STATE__().open && window.__GET_STATE__().calls.created.length === 1`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.calls.startConversation.length, 1, "Retry to 无项目 must NOT duplicate conversation");
      assert.equal("flowtask_project_id" in st.calls.created[0].seed, false, "Retry to 无项目 seed must NOT keep stale flowtask_project_id");
      assert.equal("flowtask_folder_id" in st.calls.created[0].seed, false, "Retry to 无项目 seed must NOT keep stale flowtask_folder_id");
      assert.equal(prefsByUser.u_a.new_conversation_defaults.project_id, null);

      // Placement failure on proj_alpha/f_design -> switch to proj_alpha root -> retry
      await wc.executeJavaScript(`window.__RESET_CALLS__();`);
      placementRequests.length = 0;
      failNextPlacement = true;
      await sendKey(wc, "N", ["meta"]);
      await waitFor(wc, `window.__GET_STATE__().open && !window.__GET_STATE__().confirmDisabled`);
      await wc.executeJavaScript(`document.querySelector('[data-main-row="location"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().submenuKind === 'location'`);
      await wc.executeJavaScript(`document.querySelector('[data-location-toggle="project:proj_alpha"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().locationOptions.some((r) => r.key === 'folder:proj_alpha:f_design')`);
      await wc.executeJavaScript(`document.querySelector('[data-location-option="folder:proj_alpha:f_design"]').click()`);
      await sendKey(wc, "Return");
      await waitFor(wc, `window.__GET_STATE__().errorText.includes('FlowTask 归属服务暂不可用')`);
      await wc.executeJavaScript(`document.querySelector('[data-main-row="location"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().submenuKind === 'location'`);
      await wc.executeJavaScript(`document.querySelector('[data-location-option="project:proj_alpha"]').click()`);
      await sendKey(wc, "Return");
      await waitFor(wc, `!window.__GET_STATE__().open && window.__GET_STATE__().calls.created.length === 1`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.calls.startConversation.length, 1, "Retry to project root must NOT duplicate conversation");
      assert.equal(st.calls.created[0].seed.flowtask_project_id, "proj_alpha");
      assert.equal("flowtask_folder_id" in st.calls.created[0].seed, false, "Retry to project root seed must NOT keep stale flowtask_folder_id");
      assert.equal(prefsByUser.u_a.new_conversation_defaults.project_id, "proj_alpha");
      assert.equal(prefsByUser.u_a.new_conversation_defaults.folder_id, null);

      // 5d. Placement failure + "重试归属" reuses same cid without duplicate creation AND updates preference on success!
      await wc.executeJavaScript(`window.__RESET_CALLS__();`);
      placementRequests.length = 0;
      failNextPlacement = true;
      await sendKey(wc, "N", ["meta"]);
      await waitFor(wc, `window.__GET_STATE__().open && !window.__GET_STATE__().confirmDisabled`);
      await wc.executeJavaScript(`document.querySelector('[data-main-row="agent"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().submenuKind === 'agent'`);
      await wc.executeJavaScript(`document.querySelector('[data-agent-option="secret_agent"]').click()`);
      await wc.executeJavaScript(`document.querySelector('[data-main-row="location"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().locationOptions.some((r) => r.key === 'folder:proj_alpha:f_design')`);
      await wc.executeJavaScript(`document.querySelector('[data-location-option="folder:proj_alpha:f_design"]').click()`);
      await sendKey(wc, "Return");
      await waitFor(wc, `window.__GET_STATE__().errorText.includes('FlowTask 归属服务暂不可用')`);
      const firstCid = placementRequests[0].cid;

      // Retry placement via Confirm / Enter -> must NOT call startConversation again!
      await sendKey(wc, "Return");
      await waitFor(wc, `!window.__GET_STATE__().open && window.__GET_STATE__().calls.created.length === 1`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.calls.startConversation.length, 1, "Placement retry must NOT duplicate conversation");
      assert.equal(placementRequests.length, 2);
      assert.equal(placementRequests[1].cid, firstCid);
      assert.equal(prefsByUser.u_a.new_conversation_defaults.agent_id, "secret_agent");
      assert.equal(prefsByUser.u_a.new_conversation_defaults.folder_id, "f_design");

      // ── 6. Strict Per-Account Isolation (Account A -> Account B -> Account A) ──
      await wc.executeJavaScript(`window.__RESET_CALLS__(); window.__SET_ACCOUNT__('u_b');`);
      await sleep(60);
      await sendKey(wc, "N", ["meta"]);
      await waitFor(wc, `window.__GET_STATE__().open && !window.__GET_STATE__().confirmDisabled`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.agentRowText, "FLOPS", "Account B must NOT inherit Account A's agent preference");
      assert.equal(st.locationRowText, "无项目", "Account B must NOT inherit Account A's project preference");

      // Account B creates with research + proj_beta
      await wc.executeJavaScript(`document.querySelector('[data-main-row="agent"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().submenuKind === 'agent'`);
      await wc.executeJavaScript(`document.querySelector('[data-agent-option="research"]').click()`);
      await wc.executeJavaScript(`document.querySelector('[data-main-row="location"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().locationOptions.some((r) => r.key === 'project:proj_beta')`);
      await wc.executeJavaScript(`document.querySelector('[data-location-option="project:proj_beta"]').click()`);
      await sendKey(wc, "Return");
      await waitFor(wc, `!window.__GET_STATE__().open`);
      assert.equal(prefsByUser.u_b.new_conversation_defaults.agent_id, "research");
      assert.equal(prefsByUser.u_b.new_conversation_defaults.project_id, "proj_beta");
      // Account A untouched
      assert.equal(prefsByUser.u_a.new_conversation_defaults.agent_id, "secret_agent");
      assert.equal(prefsByUser.u_a.new_conversation_defaults.folder_id, "f_design");

      // Switch back to Account A -> restores Account A's exact preference!
      await wc.executeJavaScript(`window.__SET_ACCOUNT__('u_a');`);
      await sleep(60);
      await sendKey(wc, "N", ["meta"]);
      await waitFor(
        wc,
        `window.__GET_STATE__().open && !window.__GET_STATE__().confirmDisabled && window.__GET_STATE__().agentRowText === '私密助手' && window.__GET_STATE__().locationRowText === '项目 Alpha / 设计'`,
      );
      await sendKey(wc, "Escape");
      await waitFor(wc, `!window.__GET_STATE__().open`);

      // ── 7. Stale / Deleted / Unauthorized target guards (MUST block silent creation!) ──
      // 7a. Folder deleted on server
      serverFoldersByProject.proj_alpha = serverFoldersByProject.proj_alpha.filter((f) => f.id !== "f_design");
      await wc.executeJavaScript(`window.__RESET_CALLS__(); window.__REMOUNT_MENU__();`);
      await sleep(60);
      await sendKey(wc, "N", ["meta"]);
      await waitFor(wc, `window.__GET_STATE__().open && window.__GET_STATE__().prefWarningText.includes('文件夹')`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.confirmDisabled, true, "Deleted saved folder must block creation");
      assert.equal(st.locationRowWarning, true);
      await sendKey(wc, "Return");
      await sleep(60);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.calls.startConversation.length, 0, "Enter must NOT silently create when saved folder is deleted");

      // User explicitly re-selects proj_alpha root -> block clears & Enter succeeds
      await wc.executeJavaScript(`document.querySelector('[data-main-row="location"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().submenuKind === 'location'`);
      await wc.executeJavaScript(`document.querySelector('[data-location-option="project:proj_alpha"]').click()`);
      await waitFor(wc, `!window.__GET_STATE__().confirmDisabled && window.__GET_STATE__().prefWarningText === ''`);
      await sendKey(wc, "Return");
      await waitFor(wc, `!window.__GET_STATE__().open && window.__GET_STATE__().calls.created.length === 1`);
      assert.equal(prefsByUser.u_a.new_conversation_defaults.project_id, "proj_alpha");
      assert.equal(prefsByUser.u_a.new_conversation_defaults.folder_id, null);

      // 7b. Project deleted / unauthorized on server
      serverProjects = serverProjects.filter((p) => p.id !== "proj_alpha");
      await wc.executeJavaScript(`window.__RESET_CALLS__(); window.__REMOUNT_MENU__();`);
      await sleep(60);
      await sendKey(wc, "N", ["meta"]);
      await waitFor(wc, `window.__GET_STATE__().open && window.__GET_STATE__().prefWarningText.includes('项目')`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.confirmDisabled, true, "Deleted saved project must block creation");
      assert.equal(st.locationRowWarning, true);
      await sendKey(wc, "Return");
      await sleep(60);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.calls.startConversation.length, 0, "Enter must NOT silently create when saved project is deleted");

      // Re-select 无项目 -> unblocks and creates
      await wc.executeJavaScript(`document.querySelector('[data-main-row="location"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().submenuKind === 'location'`);
      await wc.executeJavaScript(`document.querySelector('[data-location-option="none"]').click()`);
      await waitFor(wc, `!window.__GET_STATE__().confirmDisabled`);
      await sendKey(wc, "Return");
      await waitFor(wc, `!window.__GET_STATE__().open && window.__GET_STATE__().calls.created.length === 1`);
      assert.equal(prefsByUser.u_a.new_conversation_defaults.project_id, null);

      // 7c. Saved Agent revoked / unavailable
      await wc.executeJavaScript(`
        window.__MOCK_CONFIG__.agentIdsByUser.u_a = ['default', 'research', 'coder'];
        window.__RESET_CALLS__();
        window.__REMOUNT_MENU__();
      `);
      await sleep(60);
      await sendKey(wc, "N", ["meta"]);
      await waitFor(wc, `window.__GET_STATE__().open && window.__GET_STATE__().prefWarningText.includes('身份')`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.confirmDisabled, true, "Revoked saved agent must block creation");
      assert.equal(st.agentRowWarning, true);
      await sendKey(wc, "Return");
      await sleep(60);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.calls.startConversation.length, 0, "Enter must NOT silently fall back to another agent");

      // User explicitly picks coder -> unblocks and creates
      await wc.executeJavaScript(`document.querySelector('[data-main-row="agent"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().submenuKind === 'agent'`);
      await wc.executeJavaScript(`document.querySelector('[data-agent-option="coder"]').click()`);
      await waitFor(wc, `!window.__GET_STATE__().confirmDisabled && window.__GET_STATE__().prefWarningText === ''`);
      await sendKey(wc, "Return");
      await waitFor(wc, `!window.__GET_STATE__().open && window.__GET_STATE__().calls.created.length === 1`);
      assert.equal(prefsByUser.u_a.new_conversation_defaults.agent_id, "coder");

      // ── 8. Network / sync failure resilience (POST fail & GET fail + direct HTTP fallback) ──
      // 8a. POST save failure: creation still succeeds, warning emitted, reopening keeps user's visible choice!
      failNextPrefPost = true;
      await wc.executeJavaScript(`window.__RESET_CALLS__();`);
      await sendKey(wc, "N", ["meta"]);
      await waitFor(wc, `window.__GET_STATE__().open && !window.__GET_STATE__().confirmDisabled`);
      await wc.executeJavaScript(`document.querySelector('[data-main-row="agent"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().submenuKind === 'agent'`);
      await wc.executeJavaScript(`document.querySelector('[data-agent-option="research"]').click()`);
      await wc.executeJavaScript(`document.querySelector('[data-main-row="location"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().locationOptions.some((r) => r.key === 'project:proj_beta')`);
      await wc.executeJavaScript(`document.querySelector('[data-location-option="project:proj_beta"]').click()`);
      await sendKey(wc, "Return");
      await waitFor(wc, `!window.__GET_STATE__().open && window.__GET_STATE__().calls.created.length === 1`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.ok(
        st.calls.errors.some((e) => e.includes("偏好同步失败")),
        "POST preference failure should emit non-destructive sync warning",
      );

      // Reopen in same session -> visible choice (research + proj_beta) is NOT lost & notice shown
      await sendKey(wc, "N", ["meta"]);
      await waitFor(wc, `window.__GET_STATE__().open && window.__GET_STATE__().prefNoticeText.includes('同步失败')`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.agentRowText, "研究员", "Visible agent choice must be preserved after sync failure");
      assert.equal(st.locationRowText, "项目 Beta", "Visible location choice must be preserved after sync failure");
      await sendKey(wc, "Escape");
      await waitFor(wc, `!window.__GET_STATE__().open`);

      // 8b. GET read failure on fresh mount (also testing direct HTTP fallback when IPC lacks layout prefs)
      failNextPrefGet = true;
      await wc.executeJavaScript(`window.__SET_USE_IPC_PREFS__(false); window.__REMOUNT_MENU__();`);
      await sleep(60);
      await sendKey(wc, "N", ["meta"]);
      await waitFor(wc, `window.__GET_STATE__().open && window.__GET_STATE__().prefNoticeText.includes('未能读取')`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.confirmDisabled, false, "GET preference failure must NOT block manual creation");
      await sendKey(wc, "Escape");
      await waitFor(wc, `!window.__GET_STATE__().open`);

      // Retry direct HTTP GET now succeeds and restores coder + 无项目
      await sendKey(wc, "N", ["meta"]);
      await waitFor(
        wc,
        `window.__GET_STATE__().open && !window.__GET_STATE__().confirmDisabled && window.__GET_STATE__().agentRowText === '工程助手'`,
      );
      await sendKey(wc, "Escape");
      await waitFor(wc, `!window.__GET_STATE__().open`);

      // ── 9. K_user guard, 403 agent guard, Cmd/Ctrl+N priority, Dark theme & Narrow viewport ──
      // Missing K_user (lock warning icon stays Lock — only encryption indicators use ShieldCheck)
      await wc.executeJavaScript(`window.localStorage.removeItem('flowuser_kUser');`);
      await sendKey(wc, "N", ["meta"]);
      await waitFor(wc, `window.__GET_STATE__().open`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.confirmDisabled, true);
      assert.equal(st.kUserAlertHasLock, true, "Missing K_user warning alert must keep Lock icon unchanged");
      assert.ok(st.alerts.some((a) => a.includes("K_user")));
      await sendKey(wc, "Escape");
      await waitFor(wc, `!window.__GET_STATE__().open`);
      await wc.executeJavaScript(`window.localStorage.setItem('flowuser_kUser', 'dummy-k-user-base64');`);

      // 403 agent load error -> blocks until retry succeeds
      await wc.executeJavaScript(`window.__MOCK_CONFIG__.agentIdsError = '403 Forbidden: 账号权限已失效';`);
      await sendKey(wc, "N", ["meta"]);
      await waitFor(wc, `window.__GET_STATE__().open && window.__GET_STATE__().agentErrorText.includes('403')`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.confirmDisabled, true);
      await wc.executeJavaScript(`window.__MOCK_CONFIG__.agentIdsError = null; document.querySelector('[data-new-conv-agent-error="true"] button').click();`);
      await waitFor(wc, `!window.__GET_STATE__().confirmDisabled`);
      await sendKey(wc, "Escape");
      await waitFor(wc, `!window.__GET_STATE__().open`);

      // Modal blocks Cmd+N; other Esc overlay blocks open; Windows Ctrl+N yields to .xterm
      await wc.executeJavaScript(`window.__SET_MODAL__(true);`);
      await sleep(40);
      await sendKey(wc, "N", ["meta"]);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.open, false, "Modal must block Cmd+N");
      await wc.executeJavaScript(`window.__SET_MODAL__(false); window.__SET_OTHER_OVERLAY__(true);`);
      await sleep(40);
      await sendKey(wc, "N", ["meta"]);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.open, false, "Other Esc overlay must block Cmd+N");
      await wc.executeJavaScript(`window.__SET_OTHER_OVERLAY__(false);`);

      await wc.executeJavaScript(`window.__SET_PLATFORM__('win32'); document.getElementById('mock-xterm-input').focus();`);
      await sleep(30);
      await sendKey(wc, "N", ["control"]);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.open, false, "Windows Ctrl+N inside .xterm must yield to ^N");
      await wc.executeJavaScript(`document.getElementById('mock-composer').focus();`);
      await sendKey(wc, "N", ["control"]);
      await waitFor(wc, `window.__GET_STATE__().open`);
      await sendKey(wc, "N", ["control"]); // toggle close
      await waitFor(wc, `!window.__GET_STATE__().open`);

      // Dark theme & narrow viewport (360x560): submenu stays completely inside viewport bounds
      await wc.executeJavaScript(`document.documentElement.setAttribute('data-theme', 'dark');`);
      win.setContentSize(360, 560);
      await sleep(80);
      await wc.executeJavaScript(`document.querySelector('button[aria-label="新建对话"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().open`);
      await wc.executeJavaScript(`document.querySelector('[data-main-row="location"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().submenuKind === 'location'`);
      await sleep(60);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.ok(st.popoverRect.left >= 0 && st.popoverRect.right <= st.viewport.width, "Main popover must stay within narrow viewport");
      assert.ok(st.submenuRect.left >= 0 && st.submenuRect.right <= st.viewport.width, "Level-2 submenu must NOT clip horizontally on narrow viewport");
      assert.ok(st.submenuRect.bottom <= st.viewport.height, "Level-2 submenu must stay within viewport height");
      assert.equal(st.footerSummaryHasShield, true, "Dark theme narrow viewport retains ShieldCheck icon");
      assert.notEqual(st.footerSummaryColor, lightFooterColor, "Dark theme updates ShieldCheck footer color cleanly");

      // ── 10. Regression probes for c093ed75 NO-GO defects (P0 empty-pref microtask race & P1 mid-submit account switch) ──
      // 10a. P0: Fresh mount with empty preferences resolving 1 microtask after getAgentIds (same React 18 batch)
      await wc.executeJavaScript(`
        window.__SET_PLATFORM__('darwin');
        window.__SET_USE_IPC_PREFS__(true);
        window.__MOCK_CONFIG__.instantEmptyPrefs = true;
        window.__RESET_CALLS__();
        window.__REMOUNT_MENU__();
      `);
      await sleep(60);
      await wc.executeJavaScript(`document.querySelector('button[aria-label="新建对话"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().open && !window.__GET_STATE__().confirmDisabled`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.confirmDisabled, false, "P0: Empty prefs resolving in same batch as getAgentIds must NOT permanently disable confirm");
      await sendKey(wc, "Return");
      await waitFor(wc, `!window.__GET_STATE__().open && window.__GET_STATE__().calls.created.length === 1`);
      assert.equal(
        (await wc.executeJavaScript(`window.__GET_STATE__().calls.startConversation[0].bound_agent_id`)),
        "default",
      );
      await wc.executeJavaScript(`window.__MOCK_CONFIG__.instantEmptyPrefs = false;`);

      // 10b. P1: Switching account while startConversation is in-flight must NOT deadlock menu in "创建中…"
      await wc.executeJavaScript(`
        window.__RESET_CALLS__();
        let resolveStart;
        window.__MOCK_CONFIG__.startDeferred = {
          promise: new Promise((r) => { resolveStart = r; }),
          resolve: () => resolveStart(),
        };
        true;
      `);
      await wc.executeJavaScript(`document.querySelector('button[aria-label="新建对话"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().open && !window.__GET_STATE__().confirmDisabled`);
      await sendKey(wc, "Return");
      await waitFor(wc, `window.__GET_STATE__().confirmText === '创建中…' && window.__GET_STATE__().confirmDisabled === true`);

      // Switch account from u_a -> u_b while startConversation is still pending!
      await wc.executeJavaScript(`window.__SET_ACCOUNT__('u_b');`);
      await waitFor(wc, `!window.__GET_STATE__().open`);

      // Now resolve the stale u_a startConversation promise -> must NOT leak created or pref writes, and must NOT deadlock!
      await wc.executeJavaScript(`
        window.__MOCK_CONFIG__.startDeferred.resolve();
        window.__MOCK_CONFIG__.startDeferred = null;
      `);
      await sleep(80);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.open, false, "P1: Menu must remain closed after mid-submit account switch");
      assert.equal(st.calls.created.length, 0, "P1: Stale Account A creation must NOT leak onCreatedConversation after switch to Account B");
      assert.equal(st.calls.setLayoutPrefsCalls.length, 0, "P1: Stale Account A creation must NOT write preferences after switch to Account B");

      // Account B can immediately open, confirm, and close without any deadlock!
      await wc.executeJavaScript(`document.querySelector('button[aria-label="新建对话"]').click()`);
      await waitFor(wc, `window.__GET_STATE__().open && !window.__GET_STATE__().confirmDisabled`);
      st = await wc.executeJavaScript(`window.__GET_STATE__()`);
      assert.equal(st.confirmText, "创建对话", "P1: Account B menu must NOT be stuck in 创建中…");
      await sendKey(wc, "Escape");
      await waitFor(wc, `!window.__GET_STATE__().open`);

      console.log("PASS: NewConversationMenu Level-2 submenu, keyboard & cross-device account preference Electron tests passed.");
    } finally {
      if (win && !win.isDestroyed()) win.close();
      server.close();
    }
  })
    .then(() => app.exit(0))
    .catch((err) => {
      console.error("FAIL:", err);
      app.exit(1);
    });
}
