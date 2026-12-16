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
        hasCompletePill: directSubagentRef.current.hasCompletePill,
        pillStage: directSubagentRef.current.pillStage,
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
            capabilities: ["executor.codex.agent", "executor.agy.agent"],
            workspace_root: "/Users/me/RepoB",
          },
          {
            device_id: "dev_workstation_1",
            device_name: "WorkStation",
            online: true,
            shared: false,
            capabilities: ["executor.codex.agent", "executor.claude.agent", "executor.cursor.agent", "executor.agy.agent"],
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

    // ── 4. Progressive Inline Capsule: `/agy` + Space immediately forms Level 1 capsule -> normal prompt with `@alice` stays closed -> explicit `@` grows the SAME capsule -> 3-step Backspace -> char-by-char & `--background`! ──
    // 4a) Typing `/agy` (no space yet) stays plain text in Stage 1; pressing Space IMMEDIATELY turns it into Level 1 `[/agy]` capsule!
    await typeText(win, "/agy");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        window.__HARNESS__.getText() === '/agy' &&
        !document.querySelector('[data-direct-subagent-pill="true"]') &&
        document.querySelector('.slash-skill-menu__item')?.dataset?.slashCommand === '/agy'
      `),
      "/agy before Space stays plain text with unified slash menu open",
    );
    await typeText(win, " ");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        (() => {
          const pillEl = document.querySelector('[data-direct-subagent-pill="true"]');
          return pillEl &&
            pillEl.dataset.directCommand === '/agy' &&
            pillEl.dataset.directStage === 'command' &&
            pillEl.dataset.directComplete === 'false' &&
            !document.querySelector('.direct-subagent-pills') &&
            !document.querySelector('.direct-subagent-menu') &&
            window.__HARNESS__.getDirectState().stage === 'command_ready';
        })()
      `),
      "/agy + Space IMMEDIATELY forms Level 1 inline capsule without builder bar or device menu",
    );

    // Continuing to type normal prompt containing `@alice` MUST NOT open device menu!
    await typeText(win, "ask @alice to review --background");
    await sleep(80);
    assert.equal(
      await win.webContents.executeJavaScript(`
        !document.querySelector('.direct-subagent-menu') &&
        window.__HARNESS__.getDirectState().stage === 'auto_resume_text' &&
        window.__HARNESS__.getPrompt() === 'ask @alice to review --background' &&
        window.__HARNESS__.getPill()?.background === false
      `),
      true,
      "Normal prompt with embedded @alice and --background MUST keep device menu CLOSED and preserve prompt verbatim",
    );

    // Verify all 4 commands (`/codex`, `/cc`, `/cursor`, `/agy`) collapse immediately on Space!
    for (const cmd of ["/cc", "/cursor", "/codex"]) {
      await win.webContents.executeJavaScript(`window.__HARNESS__.clearComposer(); window.__HARNESS__.focusComposer();`);
      await sleep(30);
      await typeText(win, `${cmd} `);
      await waitFor(
        () => win.webContents.executeJavaScript(`
          (() => {
            const p = document.querySelector('[data-direct-subagent-pill="true"]');
            return p && p.dataset.directCommand === ${JSON.stringify(cmd)} && p.dataset.directStage === 'command' && !document.querySelector('.direct-subagent-menu');
          })()
        `),
        `${cmd} + Space immediately forms Level 1 inline capsule`,
      );
    }

    // Picking `/codex` from unified `/` menu via Tab ALSO immediately forms Level 1 capsule without popping up device menu!
    await win.webContents.executeJavaScript(`window.__HARNESS__.clearComposer(); window.__HARNESS__.focusComposer();`);
    await sleep(30);
    await typeText(win, "/co");
    await waitFor(
      () => win.webContents.executeJavaScript(`document.querySelector('.slash-skill-menu__item')?.dataset?.slashCommand === '/codex'`),
      "Unified menu shows /codex #1 on /co",
    );
    await pressKey(win, "Tab");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        (() => {
          const p = document.querySelector('[data-direct-subagent-pill="true"]');
          return p &&
            p.dataset.directCommand === '/codex' &&
            p.dataset.directStage === 'command' &&
            !document.querySelector('.direct-subagent-pills') &&
            !document.querySelector('.direct-subagent-menu') &&
            window.__HARNESS__.getDirectState().stage === 'command_ready';
        })()
      `),
      "Tab selecting /codex in inline mode immediately forms Level 1 capsule without device menu",
    );

    // 4b) Immediately typing `@` after Level 1 `[/codex]` opens device menu and GROWS the SAME capsule (Level 1 -> Level 2 -> Level 3)!
    await typeText(win, "@");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        document.querySelectorAll('[data-direct-subagent-pill="true"]').length === 1 &&
        document.querySelector('[data-direct-subagent-pill="true"]').dataset.directStage === 'command' &&
        !document.querySelector('.direct-subagent-pills') &&
        document.querySelectorAll('.direct-subagent-menu__item').length >= 3
      `),
      "Typing `@` right after Level 1 capsule opens Stage 2 device list",
    );
    // Select duplicate MacBook -> grows the SAME capsule to Level 2 (`dev_own_aaa111`) & opens Stage 3 session menu!
    await pressKey(win, "Tab");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        (() => {
          const pills = document.querySelectorAll('[data-direct-subagent-pill="true"]');
          const p = pills[0];
          return pills.length === 1 &&
            p.dataset.directCommand === '/codex' &&
            p.dataset.directDeviceId === 'dev_own_aaa111' &&
            p.dataset.directStage === 'session' &&
            p.dataset.directComplete === 'false' &&
            window.__HARNESS__.getDirectState().stage === 'session' &&
            window.__HARNESS__.getDirectState().menuOpen === true;
        })()
      `),
      "Tab grows SAME capsule to Level 2 (device) & opens Stage 3 session menu",
    );
    // Select @new -> grows the SAME capsule to Level 3 (complete) & closes menu!
    await pressKey(win, "Tab");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        (() => {
          const pills = document.querySelectorAll('[data-direct-subagent-pill="true"]');
          const p = pills[0];
          return pills.length === 1 &&
            p.dataset.directCommand === '/codex' &&
            p.dataset.directDeviceId === 'dev_own_aaa111' &&
            p.dataset.directStage === 'ready' &&
            p.dataset.directComplete === 'true' &&
            !document.querySelector('.direct-subagent-menu');
        })()
      `),
      "Tab grows SAME capsule to Level 3 (complete)",
    );
    assert.equal(
      await win.webContents.executeJavaScript(`Boolean(document.querySelector('.direct-subagent-pills'))`),
      false,
      "Inline mode must NEVER render above-composer builder strip",
    );

    // 4c) Progressive 3-step Backspace right after capsule: Level 3 -> Level 2 -> Level 1 -> editable `/codex`!
    await pressKey(win, "Backspace");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        document.querySelector('[data-direct-subagent-pill="true"]')?.dataset?.directStage === 'session' &&
        window.__HARNESS__.getDirectState().stage === 'session' &&
        window.__HARNESS__.getDirectState().menuOpen === true
      `),
      "Backspace #1 shrinks Level 3 capsule back to Level 2 (session picker re-opens)",
    );
    await pressKey(win, "Backspace");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        document.querySelector('[data-direct-subagent-pill="true"]')?.dataset?.directStage === 'command' &&
        window.__HARNESS__.getDirectState().stage === 'command_ready' &&
        !document.querySelector('.direct-subagent-menu')
      `),
      "Backspace #2 shrinks Level 2 capsule back to Level 1",
    );
    await pressKey(win, "Backspace");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        !document.querySelector('[data-direct-subagent-pill="true"]') &&
        window.__HARNESS__.getText() === '/codex'
      `),
      "Backspace #3 unwraps Level 1 capsule back to editable /codex text",
    );

    // 4d) Char-by-char progressive growth without Tab: `/agy ` -> `@WorkStation ` -> `@new ` -> verbatim prompt!
    await win.webContents.executeJavaScript(`window.__HARNESS__.clearComposer(); window.__HARNESS__.focusComposer();`);
    await sleep(30);
    await typeText(win, "/agy ");
    await waitFor(
      () => win.webContents.executeJavaScript(`document.querySelector('[data-direct-subagent-pill="true"]')?.dataset?.directStage === 'command'`),
      "Char-by-char Level 1 /agy pill formed",
    );
    await typeText(win, "@WorkStation ");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        (() => {
          const p = document.querySelector('[data-direct-subagent-pill="true"]');
          return p && p.dataset.directStage === 'session' && p.dataset.directDeviceId === 'dev_workstation_1';
        })()
      `),
      "Char-by-char @WorkStation + Space grew SAME pill to Level 2",
    );
    await typeText(win, "@new ");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        (() => {
          const p = document.querySelector('[data-direct-subagent-pill="true"]');
          return p && p.dataset.directStage === 'ready' && p.dataset.directComplete === 'true';
        })()
      `),
      "Char-by-char @new + Space grew SAME pill to Level 3",
    );
    await typeText(win, "  keep --background @bob in body");
    await pressKey(win, "Return");
    await waitFor(() => serverRequests.length === 2, "Inline foreground progressive capsule submission received");
    assert.equal(serverRequests[1].direct_subagent.command, "/agy");
    assert.equal(serverRequests[1].direct_subagent.device_id, "dev_workstation_1");
    assert.equal(serverRequests[1].direct_subagent.mode, "start");
    assert.equal(serverRequests[1].direct_subagent.background, false);
    assert.equal(serverRequests[1].direct_subagent.prompt, "  keep --background @bob in body");

    // 4e) Inline `--background` flag growth on the SAME capsule!
    await typeText(win, "/codex --b");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        document.querySelector('[data-direct-subagent-pill="true"]')?.dataset?.directStage === 'command' &&
        document.querySelector('.direct-subagent-menu__item')?.textContent?.includes('--background')
      `),
      "--background flag completion offered on --b after Level 1 capsule",
    );
    await pressKey(win, "Tab");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        (() => {
          const p = document.querySelector('[data-direct-subagent-pill="true"]');
          return p &&
            p.dataset.directStage === 'command' &&
            p.dataset.directBackground === 'true' &&
            !document.querySelector('.direct-subagent-menu') &&
            window.__HARNESS__.getDirectState().stage === 'command_ready';
        })()
      `),
      "--background absorbed into SAME capsule without popping up device menu",
    );
    await typeText(win, "@Work");
    await waitFor(
      () => win.webContents.executeJavaScript(`Boolean(document.querySelector('.direct-subagent-menu'))`),
      "Explicit @Work after --background capsule opens device menu",
    );
    await pressKey(win, "Tab");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        (() => {
          const p = document.querySelector('[data-direct-subagent-pill="true"]');
          return p && p.dataset.directStage === 'session' && p.dataset.directDeviceId === 'dev_workstation_1' && p.dataset.directBackground === 'true';
        })()
      `),
      "WorkStation grew SAME background capsule to Level 2",
    );
    await pressKey(win, "Tab");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        (() => {
          const p = document.querySelector('[data-direct-subagent-pill="true"]');
          return p && p.dataset.directStage === 'ready' && p.dataset.directBackground === 'true';
        })()
      `),
      "Background capsule grew to Level 3",
    );
    await typeText(win, "async job");
    await pressKey(win, "Return");
    await waitFor(() => serverRequests.length === 3, "Inline background submission received");
    assert.equal(serverRequests[2].direct_subagent.device_id, "dev_workstation_1");
    assert.equal(serverRequests[2].direct_subagent.background, true);
    assert.equal(serverRequests[2].direct_subagent.execution_mode, "background");
    assert.equal(serverRequests[2].direct_subagent.prompt, "async job");

    // ── 5. Previous-turn auto-resume & failure recovery with progressive inline capsule! ──
    // 5a) Previous turn was Claude (wrong agent!) -> MUST NOT send, recover Level 1 `[/codex]` + `@ fix test` with caret after `@`, open device picker!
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
    await waitFor(
      () => win.webContents.executeJavaScript(`
        document.querySelector('[data-direct-subagent-pill="true"]')?.dataset?.directStage === 'command' &&
        window.__HARNESS__.getPrompt() === 'fix test' &&
        !document.querySelector('.direct-subagent-menu')
      `),
      "Level 1 capsule + normal prompt ready for auto-resume",
    );
    await pressKey(win, "Return");
    const recoveredWrongAgent = await waitFor(
      () => win.webContents.executeJavaScript(`
        (() => {
          const pill = document.querySelector('[data-direct-subagent-pill="true"]');
          const prompt = window.__HARNESS__.getPrompt();
          const st = window.__HARNESS__.getDirectState();
          return pill && pill.dataset.directStage === 'command' && prompt === '@ fix test' && st.stage === 'device' && st.menuOpen
            ? { prompt, st, caret: window.__HARNESS__.getCaretOffset() }
            : null;
        })()
      `),
      "Recovered Level 1 capsule + '@ fix test' with device menu open",
    );
    assert.equal(serverRequests.length, 3, "Wrong-agent previous turn MUST NOT send any request!");
    assert.equal(recoveredWrongAgent.caret, 1, "Caret MUST be placed right after `@` (offset 1 after pill)!");
    assert.match(recoveredWrongAgent.st.errorMessage, /claude/);

    // Complete device + @new right from recovered state -> grows SAME capsule keeping `fix test` verbatim!
    await pressKey(win, "Tab"); // selects dev_own_aaa111 -> Level 2 pill + `@ fix test`
    await waitFor(
      () => win.webContents.executeJavaScript(`
        document.querySelector('[data-direct-subagent-pill="true"]')?.dataset?.directStage === 'session' &&
        window.__HARNESS__.getDirectState().stage === 'session'
      `),
      "In-place recovery grew SAME capsule to Level 2 with session menu open",
    );
    await pressKey(win, "Tab"); // selects @new -> Level 3 capsule + `fix test`
    await waitFor(
      () => win.webContents.executeJavaScript(`
        document.querySelector('[data-direct-subagent-pill="true"]')?.dataset?.directStage === 'ready' &&
        window.__HARNESS__.getPrompt() === 'fix test'
      `),
      "In-place recovery grew SAME capsule to Level 3 keeping original prompt intact",
    );
    await pressKey(win, "Return");
    await waitFor(() => serverRequests.length === 4, "Recovered prompt sent cleanly");
    assert.equal(serverRequests[3].direct_subagent.prompt, "fix test");

    // 5b) `--` escape recovery: `/codex -- --background keep_me` on Claude previous turn ->
    //     recovers Level 1 `[/codex]` + `@ -- --background keep_me` -> Tab -> Tab sends literal `--background keep_me` as FOREGROUND!
    await typeText(win, "/codex -- --background keep_me");
    await pressKey(win, "Return");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        document.querySelector('[data-direct-subagent-pill="true"]')?.dataset?.directStage === 'command' &&
        window.__HARNESS__.getPrompt() === '@ -- --background keep_me' &&
        window.__HARNESS__.getDirectState().stage === 'device'
      `),
      "Recovered escaped --background prompt with `-- ` preserved after Level 1 capsule",
    );
    await pressKey(win, "Tab");
    await waitFor(() => win.webContents.executeJavaScript(`window.__HARNESS__.getDirectState().stage === 'session'`), "Stage 3 after escaped recovery");
    await pressKey(win, "Tab");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        document.querySelector('[data-direct-subagent-pill="true"]')?.dataset?.directStage === 'ready' &&
        window.__HARNESS__.getPrompt() === '--background keep_me'
      `),
      "Escaped recovery grew capsule stripping synthetic `-- ` and keeping literal `--background keep_me`",
    );
    await pressKey(win, "Return");
    await waitFor(() => serverRequests.length === 5, "Escaped recovery foreground submission received");
    assert.equal(serverRequests[4].direct_subagent.background, false);
    assert.equal(serverRequests[4].direct_subagent.prompt, "--background keep_me");

    // 5c) Previous turn WAS Codex (online!) -> `/codex continue work` (Level 1 capsule) auto-resumes with authoritative `mode: "auto_resume"`!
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

    // 5d) Empty live device list `[]` (revoked last device!) -> MUST catch before hitting server & recover `[/codex] @ after revoke`!
    emptyDevices = true;
    await typeText(win, "/codex after revoke");
    await pressKey(win, "Return");
    const recoveredEmpty = await waitFor(
      () => win.webContents.executeJavaScript(`
        (() => {
          const pill = document.querySelector('[data-direct-subagent-pill="true"]');
          const prompt = window.__HARNESS__.getPrompt();
          const st = window.__HARNESS__.getDirectState();
          return pill && pill.dataset.directStage === 'command' && prompt === '@ after revoke' && st.stage === 'device' ? { prompt, st } : null;
        })()
      `),
      "Empty live device list [] recovered into Composer with Level 1 capsule without sending",
    );
    assert.equal(serverRequests.length, 6, "Empty live device list MUST NOT send request!");
    assert.match(recoveredEmpty.st.errorMessage, /无权访问/);
    emptyDevices = false;

    // 5e) Previous turn's Codex device goes OFFLINE -> `/codex offline check` MUST NOT send, recovers `[/codex] @ offline check`!
    await win.webContents.executeJavaScript(`window.__HARNESS__.clearComposer(); window.__HARNESS__.focusComposer();`);
    await sleep(40);
    deviceOnline = false;
    await typeText(win, "/codex offline check");
    await pressKey(win, "Return");
    const recoveredOffline = await waitFor(
      () => win.webContents.executeJavaScript(`
        (() => {
          const pill = document.querySelector('[data-direct-subagent-pill="true"]');
          const prompt = window.__HARNESS__.getPrompt();
          const st = window.__HARNESS__.getDirectState();
          return pill && pill.dataset.directStage === 'command' && prompt === '@ offline check' && st.stage === 'device' ? { prompt, st } : null;
        })()
      `),
      "Offline previous-turn device recovered into Composer with Level 1 capsule",
    );
    assert.equal(serverRequests.length, 6, "Offline previous-turn device MUST NOT send request!");
    assert.match(recoveredOffline.st.errorMessage, /离线|不可用/);

    // 5f) Mode switch `inline` (Level 1 capsule + prompt) -> `builder` -> `inline` preserves selection & prompt verbatim!
    await win.webContents.executeJavaScript(`window.__HARNESS__.clearComposer(); window.__HARNESS__.focusComposer();`);
    await sleep(40);
    deviceOnline = true;
    await typeText(win, "/agy keep this prompt");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        document.querySelector('[data-direct-subagent-pill="true"]')?.dataset?.directCommand === '/agy' &&
        window.__HARNESS__.getPrompt() === 'keep this prompt'
      `),
      "Level 1 /agy capsule + prompt ready before mode toggle",
    );
    await win.webContents.executeJavaScript(`document.querySelector('input[name="direct-mode-test"][value="builder"]').click();`);
    await waitFor(
      () => win.webContents.executeJavaScript(`
        window.__HARNESS__.getMode() === 'builder' &&
        Boolean(document.querySelector('.direct-subagent-pills')) &&
        !document.querySelector('[data-direct-subagent-pill="true"]') &&
        window.__HARNESS__.getText() === 'keep this prompt'
      `),
      "Switching inline Level 1 -> builder hydrates builder strip and preserves prompt",
    );
    await win.webContents.executeJavaScript(`document.querySelector('input[name="direct-mode-test"][value="inline"]').click();`);
    await waitFor(
      () => win.webContents.executeJavaScript(`
        window.__HARNESS__.getMode() === 'inline' &&
        !document.querySelector('.direct-subagent-pills') &&
        document.querySelector('[data-direct-subagent-pill="true"]')?.dataset?.directCommand === '/agy' &&
        window.__HARNESS__.getPrompt() === 'keep this prompt'
      `),
      "Switching builder -> inline restores Level 1 capsule and preserves prompt",
    );

    // 5g) Attachments guard with Level 1 capsule: MUST block send without losing capsule, prompt, or pending attachment!
    await win.webContents.executeJavaScript(`
      window.__HARNESS__.setAttachments([{ id: 'att-keep', status: 'ready', cosUrl: 'https://x/img.png' }]);
      window.__HARNESS__.focusComposer();
    `);
    await sleep(30);
    await pressKey(win, "Return");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        window.__HARNESS__.getDirectState().errorMessage.includes('附件') &&
        document.querySelector('[data-direct-subagent-pill="true"]')?.dataset?.directCommand === '/agy' &&
        window.__HARNESS__.getPrompt() === 'keep this prompt' &&
        window.__HARNESS__.getAttachmentsCount() === 1
      `),
      "Attachment guard blocks Level 1 capsule send without losing capsule, prompt, or attachment",
    );
    assert.equal(serverRequests.length, 6, "Attachment-blocked direct command MUST NOT hit server");
    await win.webContents.executeJavaScript(`window.__HARNESS__.setAttachments([]);`);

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

    // IME composing guard: dispatching keydown with isComposing=true on `[/codex] @` MUST NOT select or close menu
    await win.webContents.executeJavaScript(`window.__HARNESS__.clearComposer(); window.__HARNESS__.focusComposer();`);
    await sleep(40);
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
      await win.webContents.executeJavaScript(`
        document.querySelector('[data-direct-subagent-pill="true"]')?.dataset?.directStage === 'command' &&
        window.__HARNESS__.getPrompt() === '@' &&
        window.__HARNESS__.getDirectState().menuOpen === true
      `),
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
