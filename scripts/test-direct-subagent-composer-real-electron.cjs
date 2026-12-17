#!/usr/bin/env node
/**
 * Real production-pipeline Electron regression test for Direct Coding Agent Slash
 * Composer (`/codex`, `/cc`, `/cursor`, `/agy`) — progressive inline capsule only,
 * lightweight `.composer-auto-open-hint` top status bubble, required `@new:预期标题`,
 * and ALL 5 independent-review (`c093ed75`) NO-GO defect fixes:
 *
 * Mounts ACTUAL production components bundled via webpack in a real Electron window
 * backed by a real ephemeral HTTP server:
 *   - `src/components/DesktopChatComposerPill.jsx`
 *   - `src/components/MiniSlateComposer.jsx`
 *   - `src/flops-chat-ui/DirectSubagentComposerBar.jsx`
 *   - `src/flops-chat-ui/useDirectSubagentComposer.js`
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
  ConversationDefaultExecutorContext,
  DEFAULT_DIRECT_SUBAGENT_COMPOSER_MODE,
  DIRECT_SUBAGENT_MODE_BUILDER,
  DirectSubagentComposerBar,
  UserMessageContent,
  normalizeDirectSubagentComposerMode,
  useDirectSubagentComposer,
} from ${JSON.stringify(path.join(root, "src/flops-chat-ui/index.js"))};
import DesktopChatComposerPill from ${JSON.stringify(path.join(root, "src/components/DesktopChatComposerPill.jsx"))};

const SERVER_URL = new URLSearchParams(window.location.search).get('server') || '';

function Harness() {
  const composerRef = useRef(null);
  const attachmentInputRef = useRef(null);
  const [conversationId, setConversationId] = useState('conv-e2e-1');
  const [messages, setMessages] = useState([]);
  const [composerRawText, setComposerRawText] = useState('');
  const [composerPill, setComposerPill] = useState(null);
  const [composerPrompt, setComposerPrompt] = useState('');
  const [composerCaretOffset, setComposerCaretOffset] = useState(null);
  const [pendingAttachments, setPendingAttachments] = useState([]);
  const [submittedLog, setSubmittedLog] = useState([]);
  const [sentBubbles, setSentBubbles] = useState([]);
  const [executorDeviceNames, setExecutorDeviceNames] = useState({});

  const fetchDevices = useCallback(async () => {
    const r = await fetch(SERVER_URL + '/api/local_executor/devices');
    const d = await r.json();
    return Array.isArray(d?.devices) ? d.devices : [];
  }, []);

  const fetchCodingSessions = useCallback(async ({ deviceId, agentType, conversationId: cid }) => {
    const qs = new URLSearchParams({ agent_type: agentType, conversation_id: cid || '' });
    const r = await fetch(SERVER_URL + '/api/local_executor/' + encodeURIComponent(deviceId) + '/coding_sessions?' + qs.toString());
    return r.json();
  }, []);

  const directSubagent = useDirectSubagentComposer({
    fetchDevices,
    fetchCodingSessions,
    defaultExecutorId: 'dev_own_aaa111',
    conversationId,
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
    const r = await fetch(SERVER_URL + '/api/conversations/' + encodeURIComponent(conversationId) + '/chat_v2', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const resJson = await r.json();
    setSubmittedLog((prev) => [...prev, { payload, resJson }]);
    composerRef.current?.clear?.();
    directSubagentRef.current?.resetAll?.();
  }, [pendingAttachments.length, conversationId]);

  useEffect(() => {
    window.__HARNESS__ = {
      defaultMode: DEFAULT_DIRECT_SUBAGENT_COMPOSER_MODE,
      normalizedBuilderMode: normalizeDirectSubagentComposerMode(DIRECT_SUBAGENT_MODE_BUILDER),
      focusComposer: () => composerRef.current?.focus?.(),
      clearTextOnly: () => composerRef.current?.clear?.(),
      clearComposer: () => {
        composerRef.current?.clear?.();
        directSubagentRef.current?.resetAll?.();
      },
      setConversationId: (cid) => setConversationId(cid),
      getConversationId: () => conversationId,
      setMessages: (m) => setMessages(m),
      setAttachments: (a) => setPendingAttachments(a),
      getAttachmentsCount: () => pendingAttachments.length,
      insertRefPill: (ref) => composerRef.current?.insertRefPill?.(ref),
      getRefKeys: () => composerRef.current?.getRefKeys?.() || [],
      getText: () => composerRef.current?.getText?.() || '',
      getSkillSlug: () => composerRef.current?.getSkillSlug?.() || null,
      getPill: () => composerRef.current?.getDirectSubagentPill?.() || null,
      getPrompt: () => composerRef.current?.getDirectSubagentPrompt?.() || '',
      getCaretOffset: () => composerCaretOffset,
      getDocument: () => composerRef.current?.getDocumentSnapshot?.() || [],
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
        hintSummary: directSubagentRef.current.hintSummary,
        newTitleMode: directSubagentRef.current.newTitleMode,
      }),
      getSubmittedLog: () => submittedLog,
      setSentBubbles: (b) => setSentBubbles(Array.isArray(b) ? b : []),
      setExecutorDeviceNames: (m) => setExecutorDeviceNames(m && typeof m === 'object' ? m : {}),
    };
  }, [conversationId, pendingAttachments.length, composerCaretOffset, submittedLog]);

  return (
    <ConversationDefaultExecutorContext.Provider value={{ defaultExecutorId: '', executorDeviceNames }}>
    <div style={{ padding: 24, maxWidth: 760, margin: '40px auto' }}>
      <div data-sent-bubbles-list="true" style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 16 }}>
        {sentBubbles.map((b, idx) => (
          <div key={b.id || idx} data-sent-bubble-id={b.id || String(idx)} className="user-bubble">
            <UserMessageContent content={b.content} metadata={b.metadata} />
          </div>
        ))}
      </div>
      <div className="chat-composer-wrap" style={{ position: 'relative', marginTop: 120 }}>
        <div className="chat-composer-chrome">
          <div className="chat-input-container">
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
              conversationId={conversationId}
            />
          </div>
        </div>
      </div>
    </div>
    </ConversationDefaultExecutorContext.Provider>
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
  let customDevicesOverride = null;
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
        devices: customDevicesOverride !== null ? customDevicesOverride : (emptyDevices ? [] : [
          {
            device_id: "dev_own_aaa111",
            device_name: "MacBook",
            online: deviceOnline,
            shared: false,
            capabilities: ["executor.codex.agent", "executor.claude.agent", "executor.cursor.agent", "executor.agy.agent", "executor.subagent.title.v1"],
            workspace_root: "/Users/me/RepoA",
          },
          {
            device_id: "dev_own_bbb222",
            device_name: "MacBook",
            online: true,
            shared: false,
            capabilities: ["executor.codex.agent", "executor.agy.agent", "executor.subagent.title.v1"],
            workspace_root: "/Users/me/RepoB",
          },
          {
            device_id: "dev_workstation_1",
            device_name: "WorkStation",
            online: true,
            shared: false,
            capabilities: ["executor.codex.agent", "executor.claude.agent", "executor.cursor.agent", "executor.agy.agent", "executor.subagent.title.v1"],
            workspace_root: "/Users/me/Work",
          },
        ]),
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
      await sleep(16);
    }
  }

  async function pressKey(win, keyCode, modifiers = []) {
    win.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
    win.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
    await sleep(45);
  }

  async function waitFor(fn, label, timeoutMs = 4500) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const val = await fn();
      if (val) return val;
      await sleep(30);
    }
    let diag = "";
    try {
      diag = await winRef?.webContents?.executeJavaScript?.(`JSON.stringify({
        text: window.__HARNESS__?.getText?.(),
        prompt: window.__HARNESS__?.getPrompt?.(),
        pill: window.__HARNESS__?.getPill?.(),
        state: window.__HARNESS__?.getDirectState?.(),
        activeTag: document.activeElement?.tagName,
        activeCE: document.activeElement?.getAttribute?.('contenteditable'),
        hintHtml: document.querySelector('[data-direct-subagent-hint="true"]')?.textContent || null,
        pillAttr: document.querySelector('[data-direct-subagent-pill="true"]')?.dataset || null,
      })`) || "";
    } catch {}
    throw new Error(`Timed out waiting for: ${label} | diag=${diag}`);
  }
  let winRef = null;

  async function resetAndFocus(win) {
    await win.webContents.executeJavaScript(`window.__HARNESS__.clearComposer();`);
    await sleep(50);
    await win.webContents.executeJavaScript(`window.__HARNESS__.focusComposer();`);
    await sleep(50);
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
    winRef = win;
    win.webContents.on("console-message", (_e, level, msg) => {
      if (level >= 2) console.error("[renderer]", msg);
    });

    await win.loadURL(targetUrl);
    await waitFor(() => win.webContents.executeJavaScript(`Boolean(window.__HARNESS__)`), "Harness ready");
    await win.webContents.executeJavaScript(`window.__HARNESS__.focusComposer();`);
    await sleep(80);

    // ── 1. Builder mode retired: strictly `inline` mode, NO `.direct-subagent-pills` builder strip EVER ──
    const modeInfo = await win.webContents.executeJavaScript(`({
      defaultMode: window.__HARNESS__.defaultMode,
      normalizedBuilder: window.__HARNESS__.normalizedBuilderMode,
      activeMode: window.__HARNESS__.getDirectState().mode,
    })`);
    assert.equal(modeInfo.defaultMode, "inline");
    assert.equal(modeInfo.normalizedBuilder, "inline");
    assert.equal(modeInfo.activeMode, "inline");

    // Bare `/` immediately lists Skills + 4 direct commands; `/c` ranks `/codex` #1; Shift+Tab ignored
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

    await typeText(win, "c");
    await waitFor(
      () => win.webContents.executeJavaScript(`document.querySelector('.slash-skill-menu__item')?.dataset?.slashCommand === '/codex'`),
      "/c ranks /codex #1 immediately",
    );
    await pressKey(win, "Tab", ["shift"]);
    await sleep(60);
    assert.equal(
      await win.webContents.executeJavaScript(`Boolean(document.querySelector('.slash-skill-menu')) && window.__HARNESS__.getText() === '/c'`),
      true,
      "Shift+Tab must NOT select item from unified slash menu",
    );

    // ── 2. Progressive inline capsule + lightweight `.composer-auto-open-hint` top hint + `@new:预期标题` required title! ──
    await resetAndFocus(win);
    await typeText(win, "/agy ");
    const lvl1 = await waitFor(
      () => win.webContents.executeJavaScript(`
        (() => {
          const p = document.querySelector('[data-direct-subagent-pill="true"]');
          const hint = document.querySelector('[data-direct-subagent-hint="true"]');
          if (!p || p.dataset.directCommand !== '/agy' || p.dataset.directStage !== 'command' || !hint) return null;
          return {
            hasBuilderBar: Boolean(document.querySelector('.direct-subagent-pills')),
            hasMenu: Boolean(document.querySelector('.direct-subagent-menu')),
            hintClass: hint.className,
            hintText: hint.textContent.trim(),
            hintHasIcon: Boolean(hint.querySelector('.composer-auto-open-hint__icon svg')),
            hintButtons: hint.querySelectorAll('button,input,select').length,
            hintBgLight: getComputedStyle(hint).backgroundColor,
            wrapPointerEvents: getComputedStyle(document.querySelector('.direct-subagent-composer-wrap')).pointerEvents,
            gapPx: Math.round((document.querySelector('.composer-pill').getBoundingClientRect().top - hint.getBoundingClientRect().bottom) * 10) / 10,
          };
        })()
      `),
      "/agy + Space immediately forms Level 1 capsule + lightweight read-only top hint bubble",
    );
    assert.equal(lvl1.hasBuilderBar, false, "Builder strip MUST NEVER render");
    assert.equal(lvl1.hasMenu, false, "Bare space MUST NOT pop up device menu");
    assert.ok(lvl1.hintClass.includes("composer-auto-open-hint"), "Top hint MUST reuse composer-auto-open-hint style");
    assert.equal(lvl1.hintHasIcon, true, "Top hint MUST preserve Terminal icon");
    assert.equal(lvl1.hintButtons, 0, "Top hint MUST be purely read-only (zero builder controls)");
    assert.equal(lvl1.hintText, "输入 @ 选择 @设备 与会话", `Unexpected Level 1 hint text: ${lvl1.hintText}`);
    assert.ok(!lvl1.hintText.includes("直发") && !/^\s*·/.test(lvl1.hintText), `Level 1 hint must omit 直发 prefix and leading ·: ${lvl1.hintText}`);
    assert.match(lvl1.hintBgLight, /^rgb\(\d+,\s*\d+,\s*\d+\)$/, `Light hint background MUST be solid opaque rgb(), got: ${lvl1.hintBgLight}`);
    assert.equal(lvl1.wrapPointerEvents, "none", "Hint wrapper MUST keep pointer-events:none so gutter clicks pass through");
    assert.ok(lvl1.gapPx >= 2 && lvl1.gapPx <= 7, `Hint-to-composer gap MUST be tight (2-7px), got: ${lvl1.gapPx}px`);
    // Verify dark theme hint is ALSO solid opaque rgb() (zero translucency)
    const darkHintBg = await win.webContents.executeJavaScript(`
      (() => {
        document.documentElement.setAttribute('data-theme', 'dark');
        const bg = getComputedStyle(document.querySelector('[data-direct-subagent-hint="true"]')).backgroundColor;
        document.documentElement.removeAttribute('data-theme');
        return bg;
      })()
    `);
    assert.match(darkHintBg, /^rgb\(\d+,\s*\d+,\s*\d+\)$/, `Dark hint background MUST be solid opaque rgb(), got: ${darkHintBg}`);

    // Normal prompt containing `@alice` and `--background` stays closed!
    await typeText(win, "ask @alice to review --background");
    await sleep(70);
    assert.equal(
      await win.webContents.executeJavaScript(`
        !document.querySelector('.direct-subagent-menu') &&
        window.__HARNESS__.getDirectState().stage === 'auto_resume_text' &&
        window.__HARNESS__.getPrompt() === 'ask @alice to review --background'
      `),
      true,
    );

    // Explicit `@` -> Tab selects duplicate MacBook (dev_own_aaa111) -> Level 2 -> Tab selects `@new:预期标题` -> empty Enter blocked -> spaced title -> Enter grows Level 3!
    await resetAndFocus(win);
    await typeText(win, "/agy @");
    await waitFor(
      () => win.webContents.executeJavaScript(`document.querySelectorAll('.direct-subagent-menu__item').length >= 3`),
      "Explicit @ opens device picker",
    );
    await pressKey(win, "Tab"); // selects dev_own_aaa111 (MacBook)
    await waitFor(
      () => win.webContents.executeJavaScript(`
        (() => {
          const p = document.querySelector('[data-direct-subagent-pill="true"]');
          const firstItem = document.querySelector('.direct-subagent-menu__item')?.textContent || '';
          return p && p.dataset.directStage === 'session' && p.dataset.directDeviceId === 'dev_own_aaa111' && firstItem.includes('@new:预期标题');
        })()
      `),
      "Level 2 capsule formed and session picker shows @new:预期标题 first",
    );

    await pressKey(win, "Tab"); // selects @new:预期标题 -> enters interactive `@new:` title entry mode!
    await waitFor(
      () => win.webContents.executeJavaScript(`
        window.__HARNESS__.getPrompt() === '@new:' &&
        window.__HARNESS__.getDirectState().newTitleMode === true
      `),
      "Selecting @new:预期标题 inserts @new: and enters interactive newTitleMode",
    );

    // Pressing Enter on empty `@new:` MUST block with clear title-required error (NEVER send or create untitled task!)
    await pressKey(win, "Return");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        window.__HARNESS__.getDirectState().errorMessage.includes('标题') &&
        document.querySelector('[data-direct-subagent-pill="true"]')?.dataset?.directStage === 'session'
      `),
      "Empty @new: blocked with clear title-required error",
    );
    assert.equal(serverRequests.length, 0, "Empty @new: MUST NOT send!");

    // Typing spaced title `Fix OAuth callback` — Space MUST stay normal title text (NOT prematurely close or split!)
    await typeText(win, "Fix OAuth callback");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        window.__HARNESS__.getPrompt() === '@new:Fix OAuth callback' &&
        window.__HARNESS__.getDirectState().newTitleMode === true
      `),
      "Spaced title stays cleanly in newTitleMode",
    );
    // Enter confirms title -> grows SAME pill to Level 3 with exact title + updates lightweight top hint!
    await pressKey(win, "Return");
    const lvl3New = await waitFor(
      () => win.webContents.executeJavaScript(`
        (() => {
          const pills = document.querySelectorAll('[data-direct-subagent-pill="true"]');
          const p = pills[0];
          const hint = document.querySelector('[data-direct-subagent-hint="true"]');
          if (pills.length !== 1 || !p || p.dataset.directStage !== 'ready' || !hint) return null;
          return {
            pill: window.__HARNESS__.getPill(),
            hintText: hint.textContent.trim(),
            prompt: window.__HARNESS__.getPrompt(),
          };
        })()
      `),
      "Enter confirmed spaced title and grew SAME pill to Level 3",
    );
    assert.equal(lvl3New.pill.session_title, "Fix OAuth callback");
    assert.equal(lvl3New.pill.session_label, "@new:Fix OAuth callback");
    assert.equal(lvl3New.prompt, "");
    assert.ok(
      lvl3New.hintText.startsWith("新建「Fix OAuth callback」 @MacBook") &&
        !lvl3New.hintText.includes("直发") &&
        !/^\s*·/.test(lvl3New.hintText),
      `Unexpected Level 3 hint: ${lvl3New.hintText}`,
    );

    // Type verbatim prompt containing `@bob` and `--background` and submit!
    await typeText(win, "  check @bob --background");
    await pressKey(win, "Return");
    await waitFor(() => serverRequests.length === 1, "Level 3 titled @new submission received");
    assert.equal(serverRequests[0].direct_subagent.command, "/agy");
    assert.equal(serverRequests[0].direct_subagent.device_id, "dev_own_aaa111");
    assert.equal(serverRequests[0].direct_subagent.mode, "start");
    assert.equal(serverRequests[0].direct_subagent.title, "Fix OAuth callback");
    assert.equal(serverRequests[0].direct_subagent.background, false);
    assert.equal(serverRequests[0].direct_subagent.execution_mode, "foreground");
    assert.equal(serverRequests[0].direct_subagent.prompt, "  check @bob --background");

    // ── 3. Continuing an existing session requires NO title! ──
    await typeText(win, "/codex @WorkStation ");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        document.querySelector('[data-direct-subagent-pill="true"]')?.dataset?.directStage === 'session' &&
        document.querySelectorAll('.direct-subagent-menu__item').length >= 2
      `),
      "Char-by-char @WorkStation grew to Level 2 with existing session",
    );
    await pressKey(win, "Down"); // move to existing session `Fix auth` (sess-titled-001)
    await pressKey(win, "Tab");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        document.querySelector('[data-direct-subagent-pill="true"]')?.dataset?.directStage === 'ready' &&
        window.__HARNESS__.getPill()?.session_id === 'sess-titled-001'
      `),
      "Existing session grew directly to Level 3 without needing title",
    );
    await typeText(win, "continue auth work");
    await pressKey(win, "Return");
    await waitFor(() => serverRequests.length === 2, "Existing session continue submission received");
    assert.equal(serverRequests[1].direct_subagent.mode, "continue");
    assert.equal(serverRequests[1].direct_subagent.session_id, "sess-titled-001");
    assert.equal(serverRequests[1].direct_subagent.title, undefined);
    assert.equal(serverRequests[1].direct_subagent.prompt, "continue auth work");

    // ── 4. Char-by-char `@new:<spaced title> -- <prompt>` + `--background` flag! ──
    await typeText(win, "/codex --b");
    await waitFor(
      () => win.webContents.executeJavaScript(`document.querySelector('.direct-subagent-menu__item')?.textContent?.includes('--background')`),
      "--background completion offered",
    );
    await pressKey(win, "Tab");
    await waitFor(
      () => win.webContents.executeJavaScript(`document.querySelector('[data-direct-subagent-pill="true"]')?.dataset?.directBackground === 'true'`),
      "--background absorbed into pill",
    );
    await typeText(win, "@WorkStation @new:Deploy Check -- run deploy script");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        document.querySelector('[data-direct-subagent-pill="true"]')?.dataset?.directStage === 'ready' &&
        window.__HARNESS__.getPill()?.session_title === 'Deploy Check' &&
        window.__HARNESS__.getPrompt() === 'run deploy script'
      `),
      "Char-by-char @new:Deploy Check -- auto-grew to Level 3 preserving prompt",
    );
    await pressKey(win, "Return");
    await waitFor(() => serverRequests.length === 3, "Background titled @new submission received");
    assert.equal(serverRequests[2].direct_subagent.background, true);
    assert.equal(serverRequests[2].direct_subagent.execution_mode, "background");
    assert.equal(serverRequests[2].direct_subagent.title, "Deploy Check");
    assert.equal(serverRequests[2].direct_subagent.prompt, "run deploy script");

    // ── 5. c093ed75 NO-GO FIX #1 (P0): Caret moved BEFORE pill (`[0, 0]`) typing text or Shift+Enter MUST NOT detach pill or leak to main LLM! ──
    await typeText(win, "/agy ");
    await waitFor(() => win.webContents.executeJavaScript(`document.querySelector('[data-direct-subagent-pill="true"]')?.dataset?.directStage === 'command'`), "Level 1 pill for P0 #1");
    // Press ArrowLeft multiple times to attempt moving caret before the void pill at [0, 0]
    await pressKey(win, "Left");
    await pressKey(win, "Left");
    await pressKey(win, "Left");
    // Type 'X' and press Shift+Enter — MUST clamp after pill, NEVER insert text before pill or push pill to paragraph 1!
    await typeText(win, "X");
    await pressKey(win, "Return", ["shift"]);
    await typeText(win, "Y");
    await sleep(60);
    const p0Check = await win.webContents.executeJavaScript(`({
      pill: window.__HARNESS__.getPill(),
      prompt: window.__HARNESS__.getPrompt(),
      doc: window.__HARNESS__.getDocument(),
      stage: window.__HARNESS__.getDirectState().stage,
    })`);
    assert.ok(p0Check.pill && p0Check.pill.command === "/agy", "Pill MUST stay anchored at paragraph 0 child 1 (NEVER detached!)");
    assert.equal(p0Check.doc[0]?.children?.[0]?.text, "", "Text node before pill [0, 0] MUST remain strictly empty!");
    assert.equal(p0Check.doc[0]?.children?.[1]?.type, "direct-subagent-pill", "Pill MUST remain at [0, 1]!");
    assert.equal(p0Check.stage, "auto_resume_text", "Direct command stage MUST NOT degrade to plain LLM message!");
    assert.ok(p0Check.prompt.includes("X") && p0Check.prompt.includes("Y"), `Typed text must land after pill, got: ${JSON.stringify(p0Check.prompt)}`);

    // ── 6. c093ed75 NO-GO FIX #2 (P0/P1): Level 3 Backspace step-back with non-empty single-word, multi-word, AND literal `-- ` prompts! ──
    for (const samplePrompt of ["hello", "fix login bug", "-- keep literal"]) {
      await resetAndFocus(win);
      await typeText(win, `/codex @WorkStation @new:StepBackTest -- ${samplePrompt}`);
      await waitFor(
        () => win.webContents.executeJavaScript(`
          document.querySelector('[data-direct-subagent-pill="true"]')?.dataset?.directStage === 'ready' &&
          window.__HARNESS__.getPrompt() === ${JSON.stringify(samplePrompt)}
        `),
        `Level 3 ready with prompt ${JSON.stringify(samplePrompt)}`,
      );
      // Move caret back to offset 0 right after the Level 3 pill
      for (let i = 0; i < samplePrompt.length; i++) {
        await pressKey(win, "Left");
      }
      // Backspace #1: Level 3 -> Level 2 (restores `@new:StepBackTest` on line 0, stashes prompt verbatim on line 1!)
      await pressKey(win, "Backspace");
      await waitFor(
        () => win.webContents.executeJavaScript(`
          document.querySelector('[data-direct-subagent-pill="true"]')?.dataset?.directStage === 'session' &&
          window.__HARNESS__.getPrompt().startsWith('@new:StepBackTest\\n')
        `),
        `Backspace #1 preserved ${JSON.stringify(samplePrompt)} on line 1`,
      );
      // Clear `@new:StepBackTest` back to offset 0 after Level 2 pill, then Backspace #2 -> Level 1 merges prompt verbatim with ZERO stray space and NEVER eats literal `-- `!
      const titleLineLen = "@new:StepBackTest".length;
      for (let i = 0; i < titleLineLen; i++) {
        await pressKey(win, "Backspace");
      }
      await pressKey(win, "Backspace"); // shrink Level 2 -> Level 1 merging line 1 verbatim!
      const afterL1 = await waitFor(
        () => win.webContents.executeJavaScript(`
          (() => {
            const p = document.querySelector('[data-direct-subagent-pill="true"]');
            return p && p.dataset.directStage === 'command' ? window.__HARNESS__.getPrompt() : null;
          })()
        `),
        `Backspace #2 merged Level 2 -> Level 1 for ${JSON.stringify(samplePrompt)}`,
      );
      assert.equal(afterL1, samplePrompt, `Level 3->2->1 Backspace MUST preserve ${JSON.stringify(samplePrompt)} verbatim with zero stray space or eaten -- !`);
    }

    // ── 7. c093ed75 NO-GO FIX #4 (P1): Switching `conversationId` resets transient session/error state cleanly! ──
    await resetAndFocus(win);
    await typeText(win, "/agy @WorkStation @new:");
    await pressKey(win, "Return"); // triggers title-required error
    await waitFor(() => win.webContents.executeJavaScript(`Boolean(window.__HARNESS__.getDirectState().errorMessage)`), "Error set before conversation switch");
    await win.webContents.executeJavaScript(`window.__HARNESS__.setConversationId('conv-e2e-2');`);
    await waitFor(
      () => win.webContents.executeJavaScript(`
        window.__HARNESS__.getConversationId() === 'conv-e2e-2' &&
        window.__HARNESS__.getDirectState().errorMessage === ''
      `),
      "Switching conversationId cleared stale direct-subagent error state",
    );

    // ── 8. c093ed75 NO-GO FIX #5 (P1): Auto-resume failure recovery preserves `ref-pill` nodes in place! ──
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
    await resetAndFocus(win);
    await typeText(win, "/codex review ");
    await waitFor(() => win.webContents.executeJavaScript(`document.querySelector('[data-direct-subagent-pill="true"]')?.dataset?.directStage === 'command'`), "Level 1 pill before inserting ref-pill");
    await win.webContents.executeJavaScript(`
      window.__HARNESS__.insertRefPill({ key: 'ref-file-1', title: 'server.py', mention_text: '@server.py', kind: 'file' });
      window.__HARNESS__.focusComposer();
    `);
    await waitFor(
      () => win.webContents.executeJavaScript(`window.__HARNESS__.getRefKeys().includes('ref-file-1')`),
      "ref-pill inserted after Level 1 pill",
    );
    await pressKey(win, "Return"); // triggers wrong-agent auto-resume recovery!
    const recWithRef = await waitFor(
      () => win.webContents.executeJavaScript(`
        (() => {
          const st = window.__HARNESS__.getDirectState();
          const refs = window.__HARNESS__.getRefKeys();
          return st.stage === 'device' && st.menuOpen && window.__HARNESS__.getPrompt().startsWith('@ ')
            ? { refs, prompt: window.__HARNESS__.getPrompt(), caret: window.__HARNESS__.getCaretOffset() }
            : null;
        })()
      `),
      "Auto-resume recovery kept device menu open and inserted @",
    );
    assert.ok(recWithRef.refs.includes("ref-file-1"), "Auto-resume failure recovery MUST preserve ref-pill nodes intact!");
    assert.equal(recWithRef.caret, 1, "Caret placed right after `@`!");

    // Complete recovery: Tab selects device -> Tab selects @new:预期标题 -> type title -> Enter confirms -> ref-pill STILL survives!
    await pressKey(win, "Tab"); // selects dev_own_aaa111 -> Level 2
    await waitFor(() => win.webContents.executeJavaScript(`window.__HARNESS__.getDirectState().stage === 'session'`), "Recovery grew to Level 2");
    await pressKey(win, "Tab"); // selects @new:预期标题 -> splits stashed ref-pill onto line 1!
    await waitFor(() => win.webContents.executeJavaScript(`window.__HARNESS__.getDirectState().newTitleMode === true`), "Recovery entered newTitleMode");
    await typeText(win, "Review Ref");
    await pressKey(win, "Return"); // confirms title & merges line 1 (with ref-pill!) back!
    const afterRecRef = await waitFor(
      () => win.webContents.executeJavaScript(`
        (() => {
          const p = document.querySelector('[data-direct-subagent-pill="true"]');
          return p && p.dataset.directStage === 'ready'
            ? { refs: window.__HARNESS__.getRefKeys(), pill: window.__HARNESS__.getPill(), prompt: window.__HARNESS__.getPrompt() }
            : null;
        })()
      `),
      "Confirming @new:Review Ref grew Level 3 preserving ref-pill!",
    );
    assert.ok(afterRecRef.refs.includes("ref-file-1"), "ref-pill MUST survive full recovery -> @device -> @new:title -> Level 3!");
    assert.equal(afterRecRef.pill.session_title, "Review Ref");
    assert.ok(afterRecRef.prompt.includes("review"), `Prompt lost during recovery: ${JSON.stringify(afterRecRef.prompt)}`);

    // ── 9. Previous-turn auto-resume (online, empty live devices `[]`, offline) + `--` escape recovery ──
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
    await resetAndFocus(win);
    await typeText(win, "/codex continue work");
    await pressKey(win, "Return");
    await waitFor(() => serverRequests.length === 4, "Previous-turn Codex auto-resume sent");
    assert.equal(serverRequests[3].direct_subagent.mode, "auto_resume");
    assert.equal(serverRequests[3].direct_subagent.auto_resumed, true);
    assert.equal(serverRequests[3].direct_subagent.device_id, undefined);
    assert.equal(serverRequests[3].direct_subagent.session_id, undefined);
    assert.equal(serverRequests[3].direct_subagent.prompt, "continue work");

    // Empty live device list [] catches before sending!
    emptyDevices = true;
    await typeText(win, "/codex after revoke");
    await pressKey(win, "Return");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        window.__HARNESS__.getPrompt() === '@ after revoke' &&
        window.__HARNESS__.getDirectState().errorMessage.includes('无权访问')
      `),
      "Empty device list [] blocked and recovered",
    );
    assert.equal(serverRequests.length, 4);
    emptyDevices = false;

    // Offline previous device catches before sending!
    await resetAndFocus(win);
    deviceOnline = false;
    await typeText(win, "/codex offline check");
    await pressKey(win, "Return");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        window.__HARNESS__.getPrompt() === '@ offline check' &&
        /离线|不可用/.test(window.__HARNESS__.getDirectState().errorMessage)
      `),
      "Offline previous device blocked and recovered",
    );
    assert.equal(serverRequests.length, 4);
    deviceOnline = true;

    // ── 9b. Same-agent `subagent_done` completion notification: top hint 「将继续「排查回调」 @MacBook」 (latest live device name!) + auto-resume + strict refusals ──
    await win.webContents.executeJavaScript(`
      window.__HARNESS__.setMessages([
        { role: 'user', content: 'start agy' },
        { role: 'assistant', content: 'started agy' },
        {
          role: 'task_event',
          arrival: 'trigger',
          content: '【子 agent 完成 · Antigravity CLI】',
          task_event: {
            kind: 'subagent_done',
            subagent_kind: 'agy',
            session_id: 'agy-done-88',
            device_id: 'dev_own_aaa111',
            device_name: 'StaleOldName',
            title: '排查回调',
            status: 'done',
            agent_ok: true,
          },
        },
        { role: 'assistant', content: 'AGY 已完成排查回调。' },
      ]);
    `);
    await resetAndFocus(win);
    await typeText(win, "/agy ");
    const doneHint = await waitFor(
      () => win.webContents.executeJavaScript(`
        (() => {
          const hint = document.querySelector('[data-direct-subagent-hint="true"]');
          const txt = hint?.textContent?.trim() || '';
          return txt.includes('将继续「排查回调」') && txt.includes('@MacBook') ? txt : null;
        })()
      `),
      "subagent_done top hint shows 将继续「排查回调」 @MacBook (latest live name, NOT StaleOldName)",
    );
    assert.ok(!doneHint.includes("StaleOldName"), `Top hint must prefer latest live device name, got: ${doneHint}`);
    assert.ok(
      doneHint.startsWith("将继续「排查回调」 @MacBook") &&
        !doneHint.includes("直发") &&
        !doneHint.includes("Antigravity CLI") &&
        !/^\s*·/.test(doneHint),
      `Auto-resume hint must omit 直发 [Agent] · prefix and start directly with 将继续: ${doneHint}`,
    );
    await typeText(win, "  followup after done");
    await pressKey(win, "Return");
    await waitFor(() => serverRequests.length === 5, "Auto-resume from subagent_done sent");
    assert.equal(serverRequests[4].direct_subagent.command, "/agy");
    assert.equal(serverRequests[4].direct_subagent.mode, "auto_resume");
    assert.equal(serverRequests[4].direct_subagent.auto_resumed, true);
    assert.equal(serverRequests[4].direct_subagent.prompt, "  followup after done");

    // Legacy subagent_done missing device_id -> MUST NOT guess, shows fallback hint & recovers on Enter!
    await win.webContents.executeJavaScript(`
      window.__HARNESS__.setMessages([
        {
          role: 'task_event',
          arrival: 'trigger',
          content: 'done',
          task_event: { kind: 'subagent_done', subagent_kind: 'agy', session_id: 'agy-legacy-1', status: 'done', agent_ok: true },
        },
        { role: 'assistant', content: 'done' },
      ]);
    `);
    await resetAndFocus(win);
    await typeText(win, "/agy ");
    await waitFor(
      () => win.webContents.executeJavaScript(`
        (document.querySelector('[data-direct-subagent-hint="true"]')?.textContent || '').includes('输入 @ 选择 @设备 与会话')
      `),
      "Legacy subagent_done missing device_id falls back cleanly without guessing",
    );
    await typeText(win, "legacy try");
    await pressKey(win, "Return");
    await waitFor(
      () => win.webContents.executeJavaScript(`window.__HARNESS__.getPrompt() === '@ legacy try' && window.__HARNESS__.getDirectState().stage === 'device'`),
      "Legacy subagent_done missing device_id blocked and recovered without hitting server",
    );
    assert.equal(serverRequests.length, 5);

    // ── 9c. c093ed75 F1 / F2 / F6: hint-vs-send parity (missing capability, online:undefined) & mid-turn injection ambiguity ──
    try {
      // F1: online device missing `executor.agy.agent` (only has `executor.codex.agent`)
      customDevicesOverride = [
        {
          device_id: "dev_codex_only",
          device_name: "CodexOnlyMac",
          online: true,
          shared: false,
          workspace_root: "/Users/me/CodexOnly",
          capabilities: ["executor.codex.agent", "executor.subagent.title.v1"],
        },
      ];
      await win.webContents.executeJavaScript(`
        window.__HARNESS__.setMessages([
          {
            role: 'task_event',
            arrival: 'trigger',
            content: 'done',
            task_event: { kind: 'subagent_done', subagent_kind: 'agy', session_id: 'agy-f1-1', device_id: 'dev_codex_only', title: '修 OAuth', status: 'done', agent_ok: true },
          },
          { role: 'assistant', content: 'done' },
        ]);
      `);
      await resetAndFocus(win);
      await typeText(win, "/agy ");
      const f1Hint = await waitFor(
        () => win.webContents.executeJavaScript(`
          (() => {
            const txt = document.querySelector('[data-direct-subagent-hint="true"]')?.textContent?.trim() || '';
            return txt.includes('未安装 Antigravity CLI') && !txt.includes('将继续') ? txt : null;
          })()
        `),
        "F1: online device without executor.agy.agent MUST show 未安装 Antigravity CLI (NOT 将继续)",
      );
      assert.ok(
        f1Hint.startsWith("上一轮「修 OAuth」 @CodexOnlyMac（未安装 Antigravity CLI，输入 @ 切换）") &&
          !f1Hint.includes("直发") &&
          !/^\s*·/.test(f1Hint),
        f1Hint,
      );
      await typeText(win, "f1 prompt");
      await pressKey(win, "Return");
      await waitFor(
        () => win.webContents.executeJavaScript(`window.__HARNESS__.getPrompt() === '@ f1 prompt' && window.__HARNESS__.getDirectState().stage === 'device'`),
        "F1: send blocked and recovered cleanly without hitting server",
      );
      assert.equal(serverRequests.length, 5);

      // F2: device with non-boolean `online: undefined` -> MUST show 离线 (NOT 将继续)
      customDevicesOverride = [
        {
          device_id: "dev_undef_online",
          device_name: "UndefMac",
          shared: false,
          workspace_root: "/Users/me/Undef",
          capabilities: ["executor.agy.agent", "executor.subagent.title.v1"],
        },
      ];
      await win.webContents.executeJavaScript(`
        window.__HARNESS__.setMessages([
          {
            role: 'task_event',
            arrival: 'trigger',
            content: 'done',
            task_event: { kind: 'subagent_done', subagent_kind: 'agy', session_id: 'agy-f2-1', device_id: 'dev_undef_online', title: '未知在线态', status: 'done', agent_ok: true },
          },
          { role: 'assistant', content: 'done' },
        ]);
      `);
      await resetAndFocus(win);
      await typeText(win, "/agy ");
      await waitFor(
        () => win.webContents.executeJavaScript(`
          (() => {
            const txt = document.querySelector('[data-direct-subagent-hint="true"]')?.textContent?.trim() || '';
            return txt.includes('离线') && !txt.includes('将继续') ? txt : null;
          })()
        `),
        "F2: device with online:undefined MUST show 离线 (NOT 将继续)",
      );

      // F6: mid-turn folded injection subagent_done -> ambiguous refusal, NEVER claims 将继续!
      customDevicesOverride = null;
      await win.webContents.executeJavaScript(`
        window.__HARNESS__.setMessages([
          {
            role: 'task_event',
            arrival: 'trigger',
            content: 'first done',
            task_event: { kind: 'subagent_done', subagent_kind: 'agy', session_id: 'agy-first-1', device_id: 'dev_own_aaa111', title: '任务一', status: 'done', agent_ok: true },
          },
          {
            role: 'assistant',
            content: 'both done',
            blocks: [
              { type: 'text', text: 'first' },
              {
                type: 'task_event',
                arrival: 'injection',
                task_event: { kind: 'subagent_done', subagent_kind: 'agy', session_id: 'agy-second-2', device_id: 'dev_own_aaa111', title: '任务二', status: 'done', agent_ok: true },
              },
            ],
          },
        ]);
      `);
      await resetAndFocus(win);
      await typeText(win, "/agy ");
      await waitFor(
        () => win.webContents.executeJavaScript(`
          (() => {
            const txt = document.querySelector('[data-direct-subagent-hint="true"]')?.textContent?.trim() || '';
            return txt.includes('输入 @ 选择 @设备 与会话') && !txt.includes('将继续') ? txt : null;
          })()
        `),
        "F6: mid-turn injection second AGY subagent_done refuses 将继续 and falls back cleanly",
      );
      await typeText(win, "f6 multi");
      await pressKey(win, "Return");
      await waitFor(
        () => win.webContents.executeJavaScript(`window.__HARNESS__.getPrompt() === '@ f6 multi' && window.__HARNESS__.getDirectState().stage === 'device'`),
        "F6: ambiguous send blocked and recovered without hitting server",
      );
      assert.equal(serverRequests.length, 5);
    } finally {
      customDevicesOverride = null;
    }

    // ── 10. Skill completion (`/wr` + Tab) & IME composing guard ──
    await resetAndFocus(win);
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

    await resetAndFocus(win);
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

    // ── 11. Sent & reloaded user message bubble renders ONE unified capsule (screenshot exact case, continue+bg, ordinary text) ──
    await win.webContents.executeJavaScript(`
      window.__HARNESS__.setExecutorDeviceNames({ dev_steven_mbp: 'Steven的主MacBookPro', dev_own_aaa111: 'MacBook' });
      window.__HARNESS__.setSentBubbles([
        {
          id: 'sent-new',
          content: '/codex @Steven的主MacBookPro @new:测试说你好\\n你好啊',
          metadata: {
            direct_subagent_kind: 'direct_subagent_slash',
            direct_subagent: {
              version: 1,
              command: '/codex',
              agent_type: 'codex',
              device_id: 'dev_steven_mbp',
              device_name_snapshot: 'Steven的主MacBookPro',
              mode: 'start',
              title: '测试说你好',
              background: false,
              prompt: '你好啊',
            },
          },
        },
        {
          id: 'sent-continue-bg',
          content: '/agy --background @MacBook @排查回调\\n继续修完',
          metadata: {
            direct_subagent_kind: 'direct_subagent_slash',
            direct_subagent: {
              version: 1,
              command: '/agy',
              agent_type: 'agy',
              device_id: 'dev_own_aaa111',
              device_name_snapshot: 'StaleName',
              mode: 'continue',
              session_id: 'agy-sess-1',
              session_title_snapshot: '排查回调',
              background: true,
              prompt: '继续修完',
            },
          },
        },
        {
          id: 'sent-ordinary',
          content: '帮我 @alice 看下普通消息',
          metadata: {},
        },
      ]);
    `);
    const sentCheck = await waitFor(
      () => win.webContents.executeJavaScript(`
        (() => {
          const bNew = document.querySelector('[data-sent-bubble-id="sent-new"]');
          const bCont = document.querySelector('[data-sent-bubble-id="sent-continue-bg"]');
          const bOrd = document.querySelector('[data-sent-bubble-id="sent-ordinary"]');
          if (!bNew || !bCont || !bOrd) return null;
          return {
            newPillCount: bNew.querySelectorAll('.direct-subagent-user-msg__pill').length,
            newSentPillCount: bNew.querySelectorAll('[data-direct-subagent-sent-pill="true"]').length,
            newPillText: bNew.querySelector('[data-direct-subagent-sent-pill="true"]')?.textContent?.trim() || '',
            newPromptText: bNew.querySelector('.direct-subagent-user-msg__prompt')?.textContent || '',
            contPillCount: bCont.querySelectorAll('.direct-subagent-user-msg__pill').length,
            contPillText: bCont.querySelector('[data-direct-subagent-sent-pill="true"]')?.textContent?.trim() || '',
            contPromptText: bCont.querySelector('.direct-subagent-user-msg__prompt')?.textContent || '',
            ordPillCount: bOrd.querySelectorAll('[data-direct-subagent-sent-pill="true"]').length,
            ordText: bOrd.textContent?.trim() || '',
          };
        })()
      `),
      "Sent & reloaded user bubbles rendered in real Electron DOM",
    );
    assert.equal(sentCheck.newPillCount, 1, `Screenshot case MUST render 1 unified pill (NOT 3), got: ${JSON.stringify(sentCheck)}`);
    assert.equal(sentCheck.newSentPillCount, 1);
    assert.ok(
      sentCheck.newPillText.includes("/codex") &&
        sentCheck.newPillText.includes("@Steven的主MacBookPro") &&
        sentCheck.newPillText.includes("@new:测试说你好"),
      `Unexpected unified sent pill text: ${sentCheck.newPillText}`,
    );
    assert.equal(sentCheck.newPromptText, "你好啊");
    assert.equal(sentCheck.contPillCount, 1, `Continue+bg MUST render 1 unified pill, got: ${JSON.stringify(sentCheck)}`);
    assert.ok(
      sentCheck.contPillText.includes("/agy") &&
        sentCheck.contPillText.includes("@MacBook") &&
        !sentCheck.contPillText.includes("StaleName") &&
        sentCheck.contPillText.includes("@排查回调") &&
        sentCheck.contPillText.includes("--background"),
      `Unexpected continue+bg pill text: ${sentCheck.contPillText}`,
    );
    assert.equal(sentCheck.contPromptText, "继续修完");
    assert.equal(sentCheck.ordPillCount, 0);
    assert.equal(sentCheck.ordText, "帮我 @alice 看下普通消息");

    console.log("PASS: Real Electron production direct-subagent E2E (inline-only, lightweight hint, @new:title, unified sent capsule, and ALL c093ed75 NO-GO fixes verified!)");
    server.close();
    app.quit();
  }).catch((err) => {
    console.error("FAIL:", err);
    try { server.close(); } catch {}
    app.exit(1);
  });
}
