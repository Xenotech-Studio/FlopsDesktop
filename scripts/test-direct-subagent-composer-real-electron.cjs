#!/usr/bin/env node
/**
 * Real production-pipeline Electron regression test for Direct Coding Agent Slash
 * Composer (`/codex`, `/cc`, `/cursor`, `/agy`) across BOTH switchable per-device
 * modes (`builder` default and `inline` with Slate capsule):
 *
 * Mounts ACTUAL production components bundled via webpack in a real Electron window
 * backed by a real ephemeral HTTP server:
 *   - `src/components/DesktopChatComposerPill.jsx`
 *   - `src/components/MiniSlateComposer.jsx`
 *   - `src/flops-chat-ui/DirectSubagentComposerBar.jsx`
 *   - `src/flops-chat-ui/useDirectSubagentComposer.js`
 *   - `src/lib/localSettings.js`
 *
 * Exercises real `win.webContents.sendInputEvent` keystrokes and verifies:
 *   1. Default mode is `builder`; `/` immediately lists Skills + 4 direct commands;
 *      `/c` shows `/codex` immediately (no 3-char `/cod` threshold).
 *   2. Builder mode selects command -> duplicate device (stable ID) -> @new,
 *      toggles foreground/--background, sends real foreground HTTP request with verbatim prompt.
 *   3. Switching to `inline` persists across Electron page reload and preserves active draft/attachments.
 *   4. Inline mode types `/` -> `co` -> Tab -> duplicate device (inserts stable `@dev_own_aaa111 `)
 *      -> Tab -> `@new` -> collapses into `[data-direct-subagent-pill="true"]` capsule (NO builder strip!),
 *      sends verbatim prompt with `--background` inside body NOT swallowed; Backspace unwraps capsule;
 *      `--b` + Tab completes `--background` and sends `background: true`.
 *   5. Previous-turn auto-resume `/codex <prompt>`:
 *      - Previous turn Claude (wrong agent): blocks send, recovers `/codex @ <prompt>` with caret
 *        after `@`, preserves attachments, opens device picker; picking device+@new sends intact prompt.
 *      - Previous turn Codex (online): auto-resumes exact `(device_id, session_id)` in foreground.
 *      - Previous turn Codex (offline): blocks send, recovers `/codex @ <prompt>` with offline notice.
 *   6. Skill completion (`/wr` + Tab) still produces `skill-pill` cleanly.
 *
 * Run: node scripts/test-direct-subagent-composer-real-electron.cjs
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
  const webpack = require("webpack");
  const baseConfig = require(path.join(root, "config/webpack.config.js"));
  const electronBin = require("electron");
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-direct-slash-e2e-"));
  const probeUserData = path.join(os.tmpdir(), `flops-probe-direct-slash-${crypto.randomUUID()}`);
  const entryPath = path.join(workDir, "entry.jsx");
  const bundleDir = path.join(workDir, "dist");
  const htmlPath = path.join(workDir, "index.html");

  fs.writeFileSync(
    entryPath,
    `
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import ${JSON.stringify(path.join(root, "src/app.css"))};
import ${JSON.stringify(path.join(root, "src/theme-desktop.css"))};
import ${JSON.stringify(path.join(root, "src/flops-chat-ui/chat-ui.css"))};
import {
  DEFAULT_DIRECT_SUBAGENT_COMPOSER_MODE,
  DIRECT_SUBAGENT_MODE_BUILDER,
  DIRECT_SUBAGENT_MODE_INLINE,
  DirectSubagentComposerBar,
  normalizeDirectSubagentComposerMode,
  useDirectSubagentComposer,
} from ${JSON.stringify(path.join(root, "src/flops-chat-ui/index.js"))};
import { lsGet, lsSet, LS_KEYS } from ${JSON.stringify(path.join(root, "src/lib/localSettings.js"))};
import DesktopChatComposerPill from ${JSON.stringify(path.join(root, "src/components/DesktopChatComposerPill.jsx"))};

const SERVER_URL = new URLSearchParams(window.location.search).get('server') || '';

function Harness() {
  const composerRef = useRef(null);
  const attachmentInputRef = useRef(null);
  const [mode, setMode] = useState(() =>
    normalizeDirectSubagentComposerMode(
      lsGet(LS_KEYS.directSubagentComposerMode, DEFAULT_DIRECT_SUBAGENT_COMPOSER_MODE),
    ),
  );
  const [messages, setMessages] = useState([]);
  const [composerRawText, setComposerRawText] = useState('');
  const [composerPill, setComposerPill] = useState(null);
  const [composerPrompt, setComposerPrompt] = useState('');
  const [composerCaretOffset, setComposerCaretOffset] = useState(null);
  const [pendingAttachments, setPendingAttachments] = useState([]);
  const [submittedLog, setSubmittedLog] = useState([]);

  const handleModeChange = useCallback((nextMode) => {
    const normalized = normalizeDirectSubagentComposerMode(nextMode);
    lsSet(LS_KEYS.directSubagentComposerMode, normalized);
    setMode(normalized);
  }, []);

  const fetchDevices = useCallback(async () => {
    const r = await fetch(SERVER_URL + '/api/local_executor/devices');
    const d = await r.json();
    return Array.isArray(d?.devices) ? d.devices : [];
  }, []);

  const fetchCodingSessions = useCallback(async ({ deviceId, agentType, conversationId }) => {
    const qs = new URLSearchParams({ agent_type: agentType, conversation_id: conversationId || '' });
    const r = await fetch(SERVER_URL + '/api/local_executor/' + encodeURIComponent(deviceId) + '/coding_sessions?' + qs.toString());
    return r.json();
  }, []);

  const directSubagent = useDirectSubagentComposer({
    mode,
    fetchDevices,
    fetchCodingSessions,
    defaultExecutorId: 'dev_own_aaa111',
    conversationId: 'conv-e2e-1',
    messages,
    composerText: composerRawText,
    composerPill,
    composerPrompt,
    composerCaretOffset,
    clearComposerText: () => {
      composerRef.current?.clear?.();
      setComposerRawText('');
      setComposerPill(null);
      setComposerPrompt('');
      setComposerCaretOffset(null);
    },
    replaceLeadingRange: (s, e, rep) => {
      composerRef.current?.replaceFirstParagraphRange?.(s, e, rep);
    },
    collapsePrefixToPill: (prefixEnd, pillData, opts) => {
      composerRef.current?.collapsePrefixToDirectSubagentPill?.(prefixEnd, pillData, opts);
    },
    unwrapPillToText: (rep, opts) => {
      composerRef.current?.unwrapDirectSubagentPillToText?.(rep, opts);
    },
    setTextWithCaret: (text, caret) => {
      composerRef.current?.setTextWithFirstParagraphCaret?.(text, caret);
    },
    focusComposer: () => composerRef.current?.focus?.(),
    disabled: false,
  });
  const directSubagentRef = useRef(directSubagent);
  directSubagentRef.current = directSubagent;

  const handleComposerChange = useCallback((snap) => {
    setComposerRawText(typeof snap?.text === 'string' ? snap.text : '');
    setComposerPill(snap?.directSubagentPill || null);
    setComposerPrompt(typeof snap?.directSubagentPrompt === 'string' ? snap.directSubagentPrompt : '');
    setComposerCaretOffset(
      typeof snap?.firstParagraphCaretOffset === 'number' ? snap.firstParagraphCaretOffset : null,
    );
  }, []);

  const handleSubmit = useCallback(async (ev) => {
    ev?.preventDefault?.();
    const raw = composerRef.current?.getText?.() || '';
    const check = await directSubagentRef.current?.prepareSubmissionAsync?.({
      rawPrompt: raw,
      hasAttachments: pendingAttachments.length > 0,
    });
    if (check?.intercept && !check.ok) {
      return;
    }
    const payload = check?.intercept && check.ok
      ? { message: check.displayMessage, direct_subagent: check.direct_subagent }
      : { message: raw };
    const r = await fetch(SERVER_URL + '/api/conversations/conv-e2e-1/chat_v2', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const resJson = await r.json();
    setSubmittedLog((prev) => [...prev, { payload, resJson }]);
    composerRef.current?.clear?.();
    directSubagentRef.current?.resetAll?.();
  }, [pendingAttachments.length]);

  useEffect(() => {
    window.__HARNESS__ = {
      focusComposer: () => composerRef.current?.focus?.(),
      clearTextOnly: () => composerRef.current?.clear?.(),
      clearComposer: () => {
        composerRef.current?.clear?.();
        directSubagentRef.current?.resetAll?.();
      },
      setMessages: (m) => setMessages(m),
      setAttachments: (a) => setPendingAttachments(a),
      getAttachmentsCount: () => pendingAttachments.length,
      setMode: handleModeChange,
      getMode: () => mode,
      getStoredMode: () => lsGet(LS_KEYS.directSubagentComposerMode, null),
      getText: () => composerRef.current?.getText?.() || '',
      getSkillSlug: () => composerRef.current?.getSkillSlug?.() || null,
      getPill: () => composerRef.current?.getDirectSubagentPill?.() || null,
      getPrompt: () => composerRef.current?.getDirectSubagentPrompt?.() || '',
      getCaretOffset: () => composerCaretOffset,
      getDirectState: () => ({
        mode: directSubagentRef.current.mode,
        stage: directSubagentRef.current.stage,
        menuOpen: directSubagentRef.current.menuOpen,
        hasSelection: directSubagentRef.current.hasSelection,
        hasBuilderSelection: directSubagentRef.current.hasBuilderSelection,
        hasPillSelection: directSubagentRef.current.hasPillSelection,
        background: directSubagentRef.current.background,
        errorMessage: directSubagentRef.current.errorMessage,
      }),
      getSubmittedLog: () => submittedLog,
    };
  }, [mode, handleModeChange, pendingAttachments.length, composerCaretOffset, submittedLog]);

  return (
    <div style={{ padding: 24, maxWidth: 760, margin: '40px auto' }}>
      <div className="settings-radio-pills" role="radiogroup" aria-label="Coding Agent 斜杠直调输入方式" style={{ marginBottom: 16 }}>
        <label className="settings-radio-pill">
          <input
            type="radio"
            name="direct-mode-test"
            value="builder"
            checked={mode === DIRECT_SUBAGENT_MODE_BUILDER}
            onChange={() => handleModeChange(DIRECT_SUBAGENT_MODE_BUILDER)}
          />
          <span>输入框上方构建条（默认）</span>
        </label>
        <label className="settings-radio-pill">
          <input
            type="radio"
            name="direct-mode-test"
            value="inline"
            checked={mode === DIRECT_SUBAGENT_MODE_INLINE}
            onChange={() => handleModeChange(DIRECT_SUBAGENT_MODE_INLINE)}
          />
          <span>输入框内联补全与胶囊</span>
        </label>
      </div>
      <div className="chat-composer-chrome" style={{ position: 'relative', marginTop: 220 }}>
        <DirectSubagentComposerBar controller={directSubagent} />
        <DesktopChatComposerPill
          composerRef={composerRef}
          directSubagent={directSubagent}
          onComposerChange={handleComposerChange}
          onSubmit={handleSubmit}
          loading={false}
          canSend={Boolean(composerRawText || directSubagent.hasSelection)}
          disabled={false}
          attachmentInputRef={attachmentInputRef}
          onAttachmentSelected={() => {}}
          getAuthHeaders={() => ({})}
          serverBaseUrl={SERVER_URL}
          pendingAttachments={pendingAttachments}
          conversationId="conv-e2e-1"
        />
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')).render(<Harness />);
`,
  );

  fs.writeFileSync(
    htmlPath,
    `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Direct Subagent E2E</title></head><body><div id="root"></div><script src="./dist/bundle.js"></script></body></html>`,
  );

  const compiler = webpack({
    ...baseConfig,
    mode: "development",
    devtool: false,
    entry: entryPath,
    output: { path: bundleDir, filename: "bundle.js" },
    plugins: [],
  });

  compiler.run((err, stats) => {
    if (err || stats.hasErrors()) {
      console.error(err || stats.toString({ colors: true }));
      process.exit(1);
    }
    const res = spawnSync(
      electronBin,
      [__filename, `--user-data-dir=${probeUserData}`],
      {
        stdio: "inherit",
        env: {
          ...process.env,
          FLOPS_DIRECT_E2E_HTML: htmlPath,
          FLOPS_DIRECT_E2E_WORKDIR: workDir,
        },
      },
    );
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(probeUserData, { recursive: true, force: true });
    process.exit(res.status ?? 1);
  });
} else {
  const { app, BrowserWindow } = require("electron");
  const htmlPath = process.env.FLOPS_DIRECT_E2E_HTML;

  let deviceOnline = true;
  let emptyDevices = false;
  const serverRequests = [];

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "*");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (url.pathname === "/api/global-skills") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        native_skills: [
          { slug: "paper-digest", description: "Paper digest skill" },
          { slug: "writing-coach", description: "Writing coach skill" },
        ],
        global_skills: [],
      }));
      return;
    }
    if (url.pathname === "/api/local_executor/devices") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        devices: emptyDevices ? [] : [
          {
            device_id: "dev_own_aaa111",
            device_name: "MacBook",
            online: deviceOnline,
            shared: false,
            capabilities: ["executor.codex.agent", "executor.claude.agent", "executor.cursor.agent", "executor.agy.agent"],
            workspace_root: "/Users/me/RepoA",
          },
          {
            device_id: "dev_own_bbb222",
            device_name: "MacBook",
            online: true,
            shared: false,
            capabilities: ["executor.codex.agent"],
            workspace_root: "/Users/me/RepoB",
          },
          {
            device_id: "dev_workstation_1",
            device_name: "WorkStation",
            online: true,
            shared: false,
            capabilities: ["executor.codex.agent", "executor.claude.agent"],
            workspace_root: "/Users/me/Work",
          },
        ],
      }));
      return;
    }
    if (url.pathname.endsWith("/coding_sessions")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        default_cwd: "/Users/me/RepoA",
        workspace_root: "/Users/me/RepoA",
        sessions: [
          {
            session_id: "sess-titled-001",
            title: "Fix auth",
            cwd: "/Users/me/RepoA",
            running: false,
          },
        ],
      }));
      return;
    }
    if (url.pathname.endsWith("/chat_v2") && req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const parsed = JSON.parse(body || "{}");
        serverRequests.push(parsed);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, count: serverRequests.length }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function typeText(win, str) {
    for (const ch of str) {
      win.webContents.sendInputEvent({ type: "keyDown", keyCode: ch });
      win.webContents.sendInputEvent({ type: "char", keyCode: ch });
      win.webContents.sendInputEvent({ type: "keyUp", keyCode: ch });
      await sleep(18);
    }
  }

  async function pressKey(win, keyCode, modifiers = []) {
    win.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
    win.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
    await sleep(45);
  }

  async function waitFor(fn, label, timeoutMs = 4000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const val = await fn();
      if (val) return val;
      await sleep(30);
    }
    throw new Error(`Timed out waiting for: ${label}`);
  }

  app.whenReady().then(async () => {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const serverUrl = `http://127.0.0.1:${port}`;
    const targetUrl = `file://${htmlPath}?server=${encodeURIComponent(serverUrl)}`;

    const win = new BrowserWindow({
      width: 960,
      height: 760,
      show: false,
      webPreferences: {
        contextIsolation: false,
        nodeIntegration: false,
      },
    });
    win.webContents.on("console-message", (_e, level, msg) => {
      if (level >= 2) console.error("[renderer]", msg);
    });

    const loadHarness = async () => {
      await win.loadURL(targetUrl);
      await waitFor(() => win.webContents.executeJavaScript(`Boolean(window.__HARNESS__)`), "Harness ready");
      await win.webContents.executeJavaScript(`window.__HARNESS__.focusComposer();`);
      await sleep(80);
    };

    await loadHarness();

    // ── 1. Default mode is `builder`; `/` immediately lists Skills + 4 direct commands ──
    const initialMode = await win.webContents.executeJavaScript(`window.__HARNESS__.getMode()`);
    assert.equal(initialMode, "builder", "Default direct-subagent composer mode MUST be builder");

    await typeText(win, "/");
    const bareItems = await waitFor(
      () => win.webContents.executeJavaScript(`
        (() => {
          const els = Array.from(document.querySelectorAll('.slash-skill-menu__item'));
          return els.length >= 6 ? els.map(e => ({ kind: e.dataset.slashKind, text: e.textContent.trim() })) : null;
        })()
      `),
      "Unified slash menu on bare /",
    );
    assert.ok(bareItems.some((i) => i.kind === "skill" && i.text.includes("/writing-coach")));
    assert.ok(bareItems.some((i) => i.kind === "direct_command" && i.text.includes("/codex")));
    assert.ok(bareItems.some((i) => i.kind === "direct_command" && i.text.includes("/cc")));
    assert.ok(bareItems.some((i) => i.kind === "direct_command" && i.text.includes("/cursor")));
    assert.ok(bareItems.some((i) => i.kind === "direct_command" && i.text.includes("/agy")));

    // Type `c` (1 char after `/` — NO 3-char `/cod` threshold!): `/codex` must immediately be #1 ahead of substring `writing-coach`
    await typeText(win, "c");
    const cItems = await waitFor(
      () => win.webContents.executeJavaScript(`
        (() => {
          const els = Array.from(document.querySelectorAll('.slash-skill-menu__item'));
          return els.length > 0 && els[0].dataset.slashCommand === '/codex'
            ? els.map(e => ({ kind: e.dataset.slashKind, cmd: e.dataset.slashCommand || '', text: e.textContent.trim() }))
            : null;
        })()
      `),
      "/c ranks /codex #1 immediately",
    );
    assert.equal(cItems[0].cmd, "/codex");
    assert.ok(cItems.some((i) => i.kind === "skill" && i.text.includes("/writing-coach")));

    // Shift+Tab in unified slash menu MUST NOT select `/codex`!
    await pressKey(win, "Tab", ["shift"]);
    await sleep(60);
    assert.equal(
      await win.webContents.executeJavaScript(`Boolean(document.querySelector('.slash-skill-menu')) && window.__HARNESS__.getText() === '/c'`),
      true,
      "Shift+Tab must NOT select item from unified slash menu",
    );
    // Re-focus composer (native Shift+Tab moves focus outward) before testing plain Tab select
    await win.webContents.executeJavaScript(`window.__HARNESS__.focusComposer();`);
    await sleep(40);

    // ── 2. Builder mode flow: Tab selects /codex -> builder strip appears WITHOUT auto-opening device menu -> bare space/text does NOT open -> `@` DOES open! ──
    await pressKey(win, "Tab");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        Boolean(document.querySelector('.direct-subagent-pills')) &&
        !document.querySelector('.direct-subagent-menu') &&
        window.__HARNESS__.getDirectState().stage === 'command_ready'
      `),
      "Builder strip opens WITHOUT popping up device menu before `@`",
    );
    // Typing normal prompt text after `/codex` in builder mode must STILL keep device menu closed!
    await typeText(win, "normal prompt");
    await sleep(60);
    assert.equal(
      await win.webContents.executeJavaScript(`Boolean(document.querySelector('.direct-subagent-menu'))`),
      false,
      "Normal prompt in builder mode must NOT pop up device menu",
    );
    // Clear prompt text only (keeping `/codex` builder chip!) and actively type `@` -> NOW device menu opens!
    await win.webContents.executeJavaScript(`window.__HARNESS__.clearTextOnly(); window.__HARNESS__.focusComposer();`);
    await sleep(40);
    await typeText(win, "@");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        window.__HARNESS__.getDirectState().stage === 'device' &&
        document.querySelectorAll('.direct-subagent-menu__item').length >= 3
      `),
      "Explicit `@` in builder mode opens Stage 2 device menu",
    );
    // Select default duplicate device MacBook (dev_own_aaa111) via Tab
    await pressKey(win, "Tab");
    await waitFor(
      () => win.webContents.executeJavaScript(`window.__HARNESS__.getDirectState().stage === 'session' && document.querySelectorAll('.direct-subagent-menu__item').length >= 2`),
      "Builder Stage 3 session menu open",
    );
    // Select @new via Tab
    await pressKey(win, "Tab");
    await waitFor(
      () => win.webContents.executeJavaScript(`window.__HARNESS__.getDirectState().stage === 'ready'`),
      "Builder ready stage",
    );
    await typeText(win, "  hello builder");
    await pressKey(win, "Return");
    await waitFor(() => serverRequests.length === 1, "Builder foreground submission received");
    assert.equal(serverRequests[0].direct_subagent.command, "/codex");
    assert.equal(serverRequests[0].direct_subagent.device_id, "dev_own_aaa111");
    assert.equal(serverRequests[0].direct_subagent.mode, "start");
    assert.equal(serverRequests[0].direct_subagent.background, false);
    assert.equal(serverRequests[0].direct_subagent.execution_mode, "foreground");
    assert.equal(serverRequests[0].direct_subagent.prompt, "  hello builder");

    // ── 3. Switch mode to `inline` preserving draft & attachments + verify persistence across Electron reload! ──
    await win.webContents.executeJavaScript(`window.__HARNESS__.setAttachments([{ id: 'att-1', status: 'ready', cosUrl: 'https://x/a.png' }]);`);
    await typeText(win, "draft kept across switch");
    await win.webContents.executeJavaScript(`
      document.querySelector('input[name="direct-mode-test"][value="inline"]').click();
    `);
    await waitFor(
      () => win.webContents.executeJavaScript(`window.__HARNESS__.getMode() === 'inline'`),
      "Switched to inline mode",
    );
    assert.equal(
      await win.webContents.executeJavaScript(`window.__HARNESS__.getText()`),
      "draft kept across switch",
      "Draft text must survive mode switch",
    );
    assert.equal(
      await win.webContents.executeJavaScript(`window.__HARNESS__.getAttachmentsCount()`),
      1,
      "Pending attachments must survive mode switch",
    );
    assert.equal(
      await win.webContents.executeJavaScript(`window.__HARNESS__.getStoredMode()`),
      "inline",
    );

    // Full Electron reload -> verify `inline` persisted!
    await loadHarness();
    assert.equal(
      await win.webContents.executeJavaScript(`window.__HARNESS__.getMode()`),
      "inline",
      "Inline mode MUST persist across Electron reload",
    );

    // ── 4. Inline mode: `/codex ` bare space & normal prompt do NOT open device menu; explicit `@` DOES -> Tab duplicate device -> Tab `@new` -> Slate capsule! ──
    await typeText(win, "/co");
    await waitFor(
      () => win.webContents.executeJavaScript(`document.querySelector('.slash-skill-menu__item')?.dataset?.slashCommand === '/codex'`),
      "Unified menu shows /codex #1 on /co",
    );
    await pressKey(win, "Tab");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        window.__HARNESS__.getText() === '/codex ' &&
        !document.querySelector('.direct-subagent-pills') &&
        !document.querySelector('.direct-subagent-menu') &&
        window.__HARNESS__.getDirectState().stage === 'command_ready'
      `),
      "Inline `/codex ` bare space does NOT pop up device menu or builder strip",
    );
    // Typing normal prompt text `/codex check tests` keeps device menu CLOSED!
    await typeText(win, "check tests");
    await sleep(60);
    assert.equal(
      await win.webContents.executeJavaScript(`!document.querySelector('.direct-subagent-menu') && window.__HARNESS__.getDirectState().stage === 'auto_resume_text'`),
      true,
      "Inline `/codex check tests` normal prompt MUST NOT open device menu",
    );
    // Clear and actively type `/codex @` -> NOW device menu opens!
    await win.webContents.executeJavaScript(`window.__HARNESS__.clearComposer(); window.__HARNESS__.focusComposer();`);
    await sleep(40);
    await typeText(win, "/codex @");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        window.__HARNESS__.getText() === '/codex @' &&
        !document.querySelector('.direct-subagent-pills') &&
        document.querySelectorAll('.direct-subagent-menu__item').length >= 3
      `),
      "Explicit `/codex @` opens Stage 2 device list in inline mode",
    );
    // Select duplicate MacBook -> MUST insert stable `@dev_own_aaa111 ` inline!
    await pressKey(win, "Tab");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        window.__HARNESS__.getText() === '/codex @dev_own_aaa111 ' &&
        window.__HARNESS__.getDirectState().stage === 'session'
      `),
      "Duplicate device inserted stable device_id inline & Stage 3 session menu open",
    );
    // Select @new -> collapses into inline Slate capsule `[data-direct-subagent-pill="true"]`!
    await pressKey(win, "Tab");
    await waitFor(
      () => win.webContents.executeJavaScript(`Boolean(document.querySelector('[data-direct-subagent-pill="true"]'))`),
      "Inline Slate capsule formed",
    );
    assert.equal(
      await win.webContents.executeJavaScript(`Boolean(document.querySelector('.direct-subagent-pills'))`),
      false,
      "Inline mode must NEVER render above-composer builder strip",
    );

    // Backspace right after capsule on empty prompt unwraps back to Stage 3 editable text!
    await pressKey(win, "Backspace");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        !document.querySelector('[data-direct-subagent-pill="true"]') &&
        window.__HARNESS__.getText() === '/codex @dev_own_aaa111 ' &&
        window.__HARNESS__.getDirectState().stage === 'session'
      `),
      "Backspace unwraps empty capsule back to Stage 3 text",
    );
    // Re-collapse into capsule via Tab on @new, type verbatim prompt with `--background` in body
    await pressKey(win, "Tab");
    await waitFor(
      () => win.webContents.executeJavaScript(`Boolean(document.querySelector('[data-direct-subagent-pill="true"]'))`),
      "Re-collapsed into capsule",
    );
    await typeText(win, "  keep --background in body");
    await pressKey(win, "Return");
    await waitFor(() => serverRequests.length === 2, "Inline foreground capsule submission received");
    assert.equal(serverRequests[1].direct_subagent.device_id, "dev_own_aaa111");
    assert.equal(serverRequests[1].direct_subagent.mode, "start");
    assert.equal(serverRequests[1].direct_subagent.background, false);
    assert.equal(serverRequests[1].direct_subagent.prompt, "  keep --background in body");

    // Inline `--background` flag completion: `/codex --b` + Tab -> `@WorkStation` + Tab -> `@new` + Tab -> Enter sends background=true!
    await typeText(win, "/codex --b");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        document.querySelector('.direct-subagent-menu__item')?.textContent?.includes('--background')
      `),
      "--background flag completion offered on --b",
    );
    await pressKey(win, "Tab");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        window.__HARNESS__.getText() === '/codex --background ' &&
        !document.querySelector('.direct-subagent-menu') &&
        window.__HARNESS__.getDirectState().stage === 'command_ready'
      `),
      "--background inserted inline without popping up device menu",
    );
    await typeText(win, "@Work");
    await waitFor(
      () => win.webContents.executeJavaScript(`Boolean(document.querySelector('.direct-subagent-menu'))`),
      "Explicit @Work after --background opens device menu",
    );
    await pressKey(win, "Tab");
    await waitFor(
      () => win.webContents.executeJavaScript(`window.__HARNESS__.getText() === '/codex --background @WorkStation '`),
      "Unique device WorkStation inserted inline",
    );
    await pressKey(win, "Tab");
    await waitFor(
      () => win.webContents.executeJavaScript(`document.querySelector('[data-direct-subagent-pill="true"]')?.dataset?.directBackground === 'true'`),
      "Background capsule formed",
    );
    await typeText(win, "async job");
    await pressKey(win, "Return");
    await waitFor(() => serverRequests.length === 3, "Inline background submission received");
    assert.equal(serverRequests[2].direct_subagent.device_id, "dev_workstation_1");
    assert.equal(serverRequests[2].direct_subagent.background, true);
    assert.equal(serverRequests[2].direct_subagent.execution_mode, "background");
    assert.equal(serverRequests[2].direct_subagent.prompt, "async job");

    // ── 5. Previous-turn auto-resume & failure recovery (`/codex <prompt>`) ──
    // 5a) Previous turn was Claude (wrong agent!) -> MUST NOT send, recover `/codex @ fix test` with caret after `@`, open device picker!
    await win.webContents.executeJavaScript(`
      window.__HARNESS__.setMessages([
        { role: 'user', content: 'start claude' },
        {
          role: 'assistant',
          content: '',
          blocks: [{
            type: 'tool',
            tool_name: 'subagent_start',
            arguments: JSON.stringify({ agent_type: 'claude', device_id: 'dev_own_aaa111', cwd: '/Users/me/RepoA' }),
            result: { ok: true, agent_type: 'claude', device_id: 'dev_own_aaa111', session_id: 'claude-prev-1', cwd: '/Users/me/RepoA' },
          }],
        },
      ]);
    `);
    await sleep(40);
    await typeText(win, "/codex fix test");
    await pressKey(win, "Return");
    const recoveredWrongAgent = await waitFor(
      () => win.webContents.executeJavaScript(`
        (() => {
          const text = window.__HARNESS__.getText();
          const st = window.__HARNESS__.getDirectState();
          return text === '/codex @ fix test' && st.stage === 'device' && st.menuOpen ? { text, st, caret: window.__HARNESS__.getCaretOffset() } : null;
        })()
      `),
      "Recovered /codex @ fix test with device menu open",
    );
    assert.equal(serverRequests.length, 3, "Wrong-agent previous turn MUST NOT send any request!");
    assert.equal(recoveredWrongAgent.caret, 8, "Caret MUST be placed right after `@`!");
    assert.match(recoveredWrongAgent.st.errorMessage, /claude/);

    // Complete device + @new right from recovered state -> prompt `fix test` stays intact and sends!
    await pressKey(win, "Tab"); // selects dev_own_aaa111 -> `/codex @dev_own_aaa111 @ fix test`
    await waitFor(
      () => win.webContents.executeJavaScript(`window.__HARNESS__.getDirectState().stage === 'session'`),
      "In-place recovery advanced to Stage 3 session menu",
    );
    await pressKey(win, "Tab"); // selects @new -> capsule + `fix test`
    await waitFor(
      () => win.webContents.executeJavaScript(`
        Boolean(document.querySelector('[data-direct-subagent-pill="true"]')) &&
        window.__HARNESS__.getPrompt() === 'fix test'
      `),
      "In-place recovery collapsed to capsule keeping original prompt intact",
    );
    await pressKey(win, "Return");
    await waitFor(() => serverRequests.length === 4, "Recovered prompt sent cleanly");
    assert.equal(serverRequests[3].direct_subagent.prompt, "fix test");

    // 5b) `--` escape recovery: `/codex -- --background keep_me` on Claude previous turn ->
    //     recovers `/codex @ -- --background keep_me` -> selecting device + `@new` sends literal `--background keep_me` as FOREGROUND!
    await typeText(win, "/codex -- --background keep_me");
    await pressKey(win, "Return");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        window.__HARNESS__.getText() === '/codex @ -- --background keep_me' &&
        window.__HARNESS__.getDirectState().stage === 'device'
      `),
      "Recovered escaped --background prompt with `-- ` preserved",
    );
    await pressKey(win, "Tab");
    await waitFor(() => win.webContents.executeJavaScript(`window.__HARNESS__.getDirectState().stage === 'session'`), "Stage 3 after escaped recovery");
    await pressKey(win, "Tab");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        Boolean(document.querySelector('[data-direct-subagent-pill="true"]')) &&
        window.__HARNESS__.getPrompt() === '--background keep_me'
      `),
      "Escaped recovery collapsed stripping synthetic `-- ` and keeping literal `--background keep_me`",
    );
    await pressKey(win, "Return");
    await waitFor(() => serverRequests.length === 5, "Escaped recovery foreground submission received");
    assert.equal(serverRequests[4].direct_subagent.background, false);
    assert.equal(serverRequests[4].direct_subagent.prompt, "--background keep_me");

    // 5c) Previous turn WAS Codex (online!) -> `/codex continue work` auto-resumes with authoritative `mode: "auto_resume"`!
    await win.webContents.executeJavaScript(`
      window.__HARNESS__.setMessages([
        { role: 'user', content: 'start codex' },
        {
          role: 'assistant',
          content: '',
          blocks: [{
            type: 'tool',
            tool_name: 'subagent_start',
            arguments: JSON.stringify({ agent_type: 'codex', device_id: 'dev_own_aaa111', cwd: '/Users/me/RepoA' }),
            result: { ok: true, agent_type: 'codex', device_id: 'dev_own_aaa111', session_id: 'codex-prev-42', cwd: '/Users/me/RepoA' },
          }],
        },
      ]);
    `);
    await sleep(40);
    await typeText(win, "/codex continue work");
    await pressKey(win, "Return");
    await waitFor(() => serverRequests.length === 6, "Previous-turn Codex auto-resume sent");
    assert.equal(serverRequests[5].direct_subagent.mode, "auto_resume");
    assert.equal(serverRequests[5].direct_subagent.auto_resumed, true);
    assert.equal(serverRequests[5].direct_subagent.device_id, undefined, "Auto-resume wire payload MUST NOT trust client device_id");
    assert.equal(serverRequests[5].direct_subagent.session_id, undefined, "Auto-resume wire payload MUST NOT trust client session_id");
    assert.equal(serverRequests[5].direct_subagent.background, false);
    assert.equal(serverRequests[5].direct_subagent.prompt, "continue work");

    // 5d) Empty live device list `[]` (revoked last device!) -> MUST catch before hitting server & recover `/codex @ after revoke`!
    emptyDevices = true;
    await typeText(win, "/codex after revoke");
    await pressKey(win, "Return");
    const recoveredEmpty = await waitFor(
      () => win.webContents.executeJavaScript(`
        (() => {
          const text = window.__HARNESS__.getText();
          const st = window.__HARNESS__.getDirectState();
          return text === '/codex @ after revoke' && st.stage === 'device' ? { text, st } : null;
        })()
      `),
      "Empty live device list [] recovered into Composer without sending",
    );
    assert.equal(serverRequests.length, 6, "Empty live device list MUST NOT send request!");
    assert.match(recoveredEmpty.st.errorMessage, /无权访问/);
    emptyDevices = false;

    // 5e) Previous turn's Codex device goes OFFLINE -> `/codex offline check` MUST NOT send, recovers `/codex @ offline check`!
    await win.webContents.executeJavaScript(`window.__HARNESS__.clearComposer(); window.__HARNESS__.focusComposer();`);
    await sleep(40);
    deviceOnline = false;
    await typeText(win, "/codex offline check");
    await pressKey(win, "Return");
    const recoveredOffline = await waitFor(
      () => win.webContents.executeJavaScript(`
        (() => {
          const text = window.__HARNESS__.getText();
          const st = window.__HARNESS__.getDirectState();
          return text === '/codex @ offline check' && st.stage === 'device' ? { text, st } : null;
        })()
      `),
      "Offline previous-turn device recovered into Composer",
    );
    assert.equal(serverRequests.length, 6, "Offline previous-turn device MUST NOT send request!");
    assert.match(recoveredOffline.st.errorMessage, /离线|不可用/);

    // ── 6. Skill completion (`/wr` + Tab) still produces `skill-pill` cleanly, and IME composing never hijacks keys ──
    await win.webContents.executeJavaScript(`window.__HARNESS__.clearComposer(); window.__HARNESS__.focusComposer();`);
    await sleep(40);
    await typeText(win, "/wr");
    await waitFor(
      () => win.webContents.executeJavaScript(`document.querySelector('.slash-skill-menu__item')?.dataset?.slashKind === 'skill'`),
      "Skill writing-coach matched on /wr",
    );
    await pressKey(win, "Tab");
    await waitFor(
      () => win.webContents.executeJavaScript(`window.__HARNESS__.getSkillSlug() === 'writing-coach'`),
      "Skill pill writing-coach inserted cleanly",
    );

    // IME composing guard: dispatching keydown with isComposing=true on `/codex @` MUST NOT select or close menu
    await win.webContents.executeJavaScript(`window.__HARNESS__.clearComposer(); window.__HARNESS__.focusComposer();`);
    await sleep(40);
    deviceOnline = true;
    await typeText(win, "/codex @");
    await waitFor(() => win.webContents.executeJavaScript(`window.__HARNESS__.getDirectState().menuOpen === true`), "Menu open before IME test");
    await win.webContents.executeJavaScript(`
      (() => {
        const el = document.querySelector('[contenteditable="true"]');
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', isComposing: true, bubbles: true, cancelable: true }));
      })()
    `);
    await sleep(50);
    assert.equal(
      await win.webContents.executeJavaScript(`window.__HARNESS__.getText() === '/codex @' && window.__HARNESS__.getDirectState().menuOpen === true`),
      true,
      "IME composing Enter/Tab MUST be ignored",
    );

    console.log("PASS: Real Electron production direct-subagent composer E2E (all scenarios including bare-space/@-trigger/NO-GO fixes verified!)");
    server.close();
    app.quit();
  }).catch((err) => {
    console.error("FAIL:", err);
    try { server.close(); } catch {}
    app.exit(1);
  });
}
