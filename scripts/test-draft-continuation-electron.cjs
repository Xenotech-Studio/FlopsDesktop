#!/usr/bin/env node
/**
 * Real webpack-bundled Electron DOM integration test for Composer Tab Draft Continuation:
 *   1. Not auto-triggered on typing; caret-not-at-end preserves native Tab behavior; IME ignored.
 *   2. Caret-at-end + Tab immediately renders 3-dot loading placeholder in ReplyRecommendations.
 *   3. Rapid duplicate Tab while loading is idempotent (single RPC).
 *   4. Multi-option & single-option Tab cycling applies continuation after original text + ref-pill
 *      losslessly, then reverts to exact original input ("不续写") and wraps around without re-calling RPC.
 *   5. 1st Escape reverts continuation preview without blurring into global Tab nav; 2nd Escape blurs & arms global Tab nav.
 *   6. User typing exits candidate state & hides pills; deleting back to exact original input restores pills WITHOUT re-calling RPC.
 *   7. Clicking a continuation pill sends `original + continuation` with ref-pill & ready attachments intact.
 *   8. Conversation switch while loading discards stale response; protected revocation reverts preview to original input.
 *
 * Run: cd FlopsDesktop && node scripts/test-draft-continuation-electron.cjs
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
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-draft-cont-"));
  const probeUserData = path.join(os.tmpdir(), `flops-probe-draft-cont-${crypto.randomUUID()}`);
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
import ${JSON.stringify(path.join(root, "src/components/unified-nav-focus.css"))};
import DesktopChatComposerPill from ${JSON.stringify(path.join(root, "src/components/DesktopChatComposerPill.jsx"))};
import ReplyRecommendations from ${JSON.stringify(path.join(root, "src/components/ReplyRecommendations.jsx"))};
import { LocalDictationProvider } from ${JSON.stringify(path.join(root, "src/lib/localDictationStore.jsx"))};
import { RemoteMicProvider } from ${JSON.stringify(path.join(root, "src/lib/remoteMicStore.jsx"))};
import { mountGlobalTabFocusNavigation, getGlobalTabFocusMode } from ${JSON.stringify(path.join(root, "src/lib/globalTabFocusNav.mjs"))};
import {
  IDLE_DRAFT_CONTINUATION,
  appendContinuationToSlateDocument,
  beginDraftContinuationLoading,
  buildContinuationDraftContext,
  computeDraftSignature,
  cycleDraftContinuation,
  reconcileDraftContinuationOnUserEdit,
  resolveDraftContinuationSuccess,
  resolveEffectiveRecommendationDisplay,
  revertDraftContinuationPreview,
  shouldRevertContinuationOnRevoke,
  shouldSuppressDraftPersistForContinuation,
} from ${JSON.stringify(path.join(root, "src/lib/draftContinuationState.js"))};

window.flopsCore = {
  platform: navigator.platform.toLowerCase().includes('mac') ? 'darwin' : 'win32',
  getKeymap: async () => ({ overrides: {} }),
  setKeymap: async () => ({ ok: true }),
};

function TestHarness() {
  const composerRef = useRef(null);
  const [panelId, setPanelId] = useState("conv-1");
  const panelIdRef = useRef(panelId);
  panelIdRef.current = panelId;

  const [composerEmpty, setComposerEmpty] = useState(true);
  const [composerSig, setComposerSig] = useState(() => computeDraftSignature());
  const composerSigRef = useRef(composerSig);
  composerSigRef.current = composerSig;

  const [draftCont, setDraftCont] = useState(IDLE_DRAFT_CONTINUATION);
  const draftContRef = useRef(IDLE_DRAFT_CONTINUATION);
  draftContRef.current = draftCont;
  const seqRef = useRef(0);
  const applyingRef = useRef(false);

  const refDataByKeyRef = useRef(new Map([
    ["ref-nginx", { key: "ref-nginx", mention_text: "@nginx.conf", title: "nginx.conf", kind: "file", content_md: "PRIVATE" }],
  ]));
  const [attachments] = useState([
    { id: "att-1", name: "err.png", kind: "image", mimeType: "image/png", status: "ready", cosUrl: "https://example.invalid/err.png" },
  ]);

  const submittedRef = useRef([]);
  const rpcCallsRef = useRef([]);
  const pendingResolversRef = useRef([]);
  const nextResponseModeRef = useRef({
    options: ["日志里的 502 错误", "配置文件超时参数"],
    encrypted: false,
    protected: false,
    manual: true,
  });

  useEffect(() => {
    const unmount = mountGlobalTabFocusNavigation({ win: window, doc: document });
    return unmount;
  }, []);

  const applyDocSafe = useCallback((doc) => {
    applyingRef.current = true;
    try {
      composerRef.current?.applyContinuationDocument?.(doc);
    } finally {
      applyingRef.current = false;
    }
  }, []);

  const resetCont = useCallback(({ revertProtectedPreview = false } = {}) => {
    seqRef.current += 1;
    const cur = draftContRef.current;
    if (revertProtectedPreview && shouldRevertContinuationOnRevoke(cur)) {
      applyDocSafe(appendContinuationToSlateDocument(cur.baseDocument, ""));
    }
    draftContRef.current = IDLE_DRAFT_CONTINUATION;
    setDraftCont(IDLE_DRAFT_CONTINUATION);
  }, [applyDocSafe]);

  useEffect(() => {
    const onAuth = () => {
      const cur = draftContRef.current;
      if (cur.status === "loading" || cur.encrypted || cur.protected) {
        resetCont({ revertProtectedPreview: true });
      }
    };
    window.addEventListener("flopsReplyAuthorizationChanged", onAuth);
    return () => window.removeEventListener("flopsReplyAuthorizationChanged", onAuth);
  }, [resetCont]);

  const switchConv = useCallback((nextId) => {
    seqRef.current += 1;
    draftContRef.current = IDLE_DRAFT_CONTINUATION;
    setDraftCont(IDLE_DRAFT_CONTINUATION);
    panelIdRef.current = nextId;
    setPanelId(nextId);
    composerRef.current?.clear?.();
  }, []);

  const handleChange = useCallback((snap) => {
    const sig = computeDraftSignature({ text: snap.text, skillSlug: snap.skillSlug, refKeys: snap.refKeys });
    composerSigRef.current = sig;
    setComposerSig(sig);
    setComposerEmpty(Boolean(snap.isEmpty));
    if (!applyingRef.current && draftContRef.current.status !== "idle") {
      const rec = reconcileDraftContinuationOnUserEdit(draftContRef.current, {
        currentSignature: sig,
        isEmpty: Boolean(snap.isEmpty),
      });
      if (rec.abortInFlight) seqRef.current += 1;
      if (rec.nextState !== draftContRef.current) {
        draftContRef.current = rec.nextState;
        setDraftCont(rec.nextState);
      }
    }
  }, []);

  const requestCont = useCallback(async () => {
    const composer = composerRef.current;
    const cid = panelIdRef.current;
    const draftText = composer.getText();
    const refKeys = composer.getRefKeys();
    const skillSlug = composer.getSkillSlug();
    const baseSignature = computeDraftSignature({ text: draftText, skillSlug, refKeys });
    const baseDocument = composer.getDocumentSnapshot();
    const seq = ++seqRef.current;
    const tailKey = cid + "::m1";
    const loadingState = beginDraftContinuationLoading({
      conversationId: cid,
      tailKey,
      requestSeq: seq,
      baseSignature,
      baseText: draftText,
      baseSkillSlug: skillSlug,
      baseRefKeys: refKeys,
      baseDocument,
    });
    draftContRef.current = loadingState;
    setDraftCont(loadingState);

    const ctx = buildContinuationDraftContext({
      refKeys,
      refDataByKey: refDataByKeyRef.current,
      pendingAttachments: attachments,
    });
    const mode = { ...nextResponseModeRef.current };
    rpcCallsRef.current.push({ cid, draftText, ...ctx });

    const resp = await new Promise((resolve) => {
      if (mode.manual) {
        pendingResolversRef.current.push(() => resolve({
          options: mode.options,
          encrypted: mode.encrypted,
          protected: mode.protected,
        }));
      } else {
        resolve({ options: mode.options, encrypted: mode.encrypted, protected: mode.protected });
      }
    });
    if (seqRef.current !== seq || panelIdRef.current !== cid) return;
    const nextState = resolveDraftContinuationSuccess(draftContRef.current, {
      conversationId: cid,
      tailKey,
      requestSeq: seq,
      currentSignature: composerSigRef.current,
      options: resp.options,
      encrypted: resp.encrypted,
      isProtected: resp.protected,
    });
    draftContRef.current = nextState;
    setDraftCont(nextState);
  }, [attachments]);

  const handleSubmit = useCallback((e) => {
    e?.preventDefault?.();
    const composer = composerRef.current;
    submittedRef.current.push({
      text: composer.getText(),
      refKeys: composer.getRefKeys(),
      attachmentIds: attachments.map((a) => a.id),
    });
    seqRef.current += 1;
    draftContRef.current = IDLE_DRAFT_CONTINUATION;
    setDraftCont(IDLE_DRAFT_CONTINUATION);
    composer.clear();
  }, [attachments]);

  const handleKeyDown = useCallback((e) => {
    if (e.key === "Escape" && !e.defaultPrevented) {
      const cur = draftContRef.current;
      if (cur.status === "loading") {
        resetCont();
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      const rev = revertDraftContinuationPreview(cur);
      if (rev) {
        draftContRef.current = rev.nextState;
        setDraftCont(rev.nextState);
        applyDocSafe(rev.document);
        composerRef.current?.focus();
        e.preventDefault();
        e.stopPropagation();
        return;
      }
    }
    if (e.key === "Tab" && !e.defaultPrevented && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && !e.nativeEvent?.isComposing) {
      const composer = composerRef.current;
      if (composer && !composer.isEmpty() && composer.getText().trim().length > 0 && composer.isCaretAtEnd?.()) {
        const cur = draftContRef.current;
        const sig = composerSigRef.current;
        if (cur.status === "ready" && cur.visible && (cur.activeIndex !== null || cur.baseSignature === sig)) {
          const cycled = cycleDraftContinuation(cur);
          if (cycled) {
            draftContRef.current = cycled.nextState;
            setDraftCont(cycled.nextState);
            applyDocSafe(cycled.document);
            composer.focus();
            e.preventDefault();
            return;
          }
        }
        if (cur.status === "loading" && cur.baseSignature === sig) {
          e.preventDefault();
          return;
        }
        e.preventDefault();
        void requestCont();
      }
    }
  }, [resetCont, applyDocSafe, requestCont]);

  const effective = resolveEffectiveRecommendationDisplay({
    ordinaryOptions: null,
    ordinarySelected: null,
    ordinaryGenerating: false,
    continuationState: draftCont,
    composerIsEmpty: composerEmpty,
    composerSignature: composerSig,
    ordinaryPreviewActive: false,
    continuationEligible: true,
  });

  useEffect(() => {
    window.__TEST__ = {
      composer: composerRef,
      resolvePending: () => {
        const fn = pendingResolversRef.current.shift();
        if (fn) fn();
      },
      setNextMode: (m) => { nextResponseModeRef.current = { ...nextResponseModeRef.current, ...m }; },
      switchConv,
      insertNginxRef: () => composerRef.current?.insertRefPill?.(refDataByKeyRef.current.get("ref-nginx")),
      getState: () => ({
        text: composerRef.current?.getText?.() || "",
        refKeys: composerRef.current?.getRefKeys?.() || [],
        isCaretAtEnd: Boolean(composerRef.current?.isCaretAtEnd?.()),
        rpcCalls: rpcCallsRef.current,
        submitted: submittedRef.current,
        contStatus: draftContRef.current.status,
        contActiveIndex: draftContRef.current.activeIndex,
        suppressDraftPersist: shouldSuppressDraftPersistForContinuation(draftContRef.current),
        globalTabMode: getGlobalTabFocusMode(),
        activeInComposer: Boolean(document.activeElement?.closest?.(".composer-pill")),
        placeholderCount: document.querySelectorAll(".reply-recommendations__option--placeholder").length,
        dotCount: document.querySelectorAll(".reply-recommendations__dot").length,
        pills: Array.from(document.querySelectorAll("button.reply-recommendations__option")).map((el) => ({
          text: el.textContent,
          pressed: el.getAttribute("aria-pressed"),
        })),
        refPillDomCount: document.querySelectorAll(".ref-chip--composer").length,
      }),
    };
  }, [switchConv]);

  return (
    <LocalDictationProvider>
      <RemoteMicProvider>
        <div className="chat-main" style={{ padding: 24 }}>
          <button id="top-tab-chat" className="top-nav-pill-btn" type="button">Chat</button>
          <div className="chat-composer-wrap">
            <div className="chat-input-container">
              <ReplyRecommendations
                options={effective.options}
                selected={effective.selected}
                generating={effective.generating}
                onSelect={(opt) => {
                  const cur = draftContRef.current;
                  const nextDoc = appendContinuationToSlateDocument(cur.baseDocument, opt);
                  seqRef.current += 1;
                  draftContRef.current = IDLE_DRAFT_CONTINUATION;
                  setDraftCont(IDLE_DRAFT_CONTINUATION);
                  applyDocSafe(nextDoc);
                  composerRef.current?.focus();
                  handleSubmit();
                }}
              />
              <DesktopChatComposerPill
                composerRef={composerRef}
                onComposerChange={handleChange}
                onSubmit={handleSubmit}
                onComposerKeyDown={handleKeyDown}
                canSend={!composerEmpty}
                conversationId={panelId}
                pendingAttachments={attachments}
              />
            </div>
          </div>
          <button id="after-composer-btn" type="button">After</button>
        </div>
      </RemoteMicProvider>
    </LocalDictationProvider>
  );
}

createRoot(document.getElementById("root")).render(<TestHarness />);
`,
    "utf8",
  );

  fs.writeFileSync(
    htmlPath,
    `<!doctype html><html><head><meta charset="utf-8"><title>Draft Continuation Test</title></head><body><div id="root"></div><script src="./dist/bundle.js"></script></body></html>`,
    "utf8",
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
      console.error(err || stats.toString("errors-only"));
      process.exit(1);
    }
    const res = spawnSync(
      electronBin,
      [`--user-data-dir=${probeUserData}`, __filename, htmlPath],
      { stdio: "inherit", env: { ...process.env } },
    );
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(probeUserData, { recursive: true, force: true });
    process.exit(res.status ?? 1);
  });
  return;
}

const { app, BrowserWindow } = require("electron");
const htmlPath = process.argv[process.argv.length - 1];

app.whenReady().then(async () => {
  const errors = [];
  const win = new BrowserWindow({
    width: 960,
    height: 700,
    show: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true },
  });
  win.webContents.on("console-message", (_e, level, msg) => {
    if (level >= 3) errors.push(msg);
  });
  win.webContents.on("render-process-gone", (_e, details) => {
    errors.push(`render-process-gone: ${details.reason}`);
  });

  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const js = (code) => win.webContents.executeJavaScript(code, true);
  const getState = () => js("window.__TEST__.getState()");
  const tapKey = async (keyCode, modifiers = []) => {
    win.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
    win.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
    await wait(45);
  };
  const typeText = async (str) => {
    for (const ch of str) {
      win.webContents.sendInputEvent({ type: "char", keyCode: ch });
      await wait(12);
    }
    await wait(50);
  };

  try {
    await win.loadFile(htmlPath);
    await wait(250);

    // 1. Focus composer, insert ref-pill + text; verify NO auto-trigger
    await js("window.__TEST__.composer.current.focus(); window.__TEST__.insertNginxRef();");
    await wait(60);
    await typeText("帮我看看");
    let st = await getState();
    assert.equal(st.text, "@nginx.conf 帮我看看");
    assert.deepEqual(st.refKeys, ["ref-nginx"]);
    assert.equal(st.isCaretAtEnd, true);
    assert.equal(st.rpcCalls.length, 0, "must NOT auto-trigger while typing");
    assert.equal(st.placeholderCount, 0);
    assert.equal(st.pills.length, 0);

    // 2. Caret NOT at end -> Tab does NOT trigger continuation
    await tapKey("Left");
    st = await getState();
    assert.equal(st.isCaretAtEnd, false);
    await tapKey("Tab");
    st = await getState();
    assert.equal(st.rpcCalls.length, 0, "Tab with caret not at end must NOT request continuation");
    assert.equal(st.placeholderCount, 0);

    // 3. Move caret back to end -> Tab immediately shows 3-dot placeholder & sends 1 RPC with sanitized ref+attachment metadata
    await js("window.__TEST__.composer.current.focus()");
    await wait(40);
    await tapKey("End");
    // Ensure caret at end via ArrowRight twice in case Mac End behaves differently
    await tapKey("Right");
    await tapKey("Right");
    st = await getState();
    assert.equal(st.isCaretAtEnd, true);

    await tapKey("Tab");
    st = await getState();
    assert.equal(st.rpcCalls.length, 1, "Tab at end triggers continuation RPC");
    assert.equal(st.rpcCalls[0].draftText, "@nginx.conf 帮我看看");
    assert.deepEqual(st.rpcCalls[0].draftRefs, [{ mention: "@nginx.conf", title: "nginx.conf", kind: "file" }]);
    assert.deepEqual(st.rpcCalls[0].draftAttachments, [{ name: "err.png", kind: "image", mime_type: "image/png" }]);
    assert.equal(st.placeholderCount, 1, "3-dot loading placeholder must appear immediately");
    assert.equal(st.dotCount, 3);

    // Rapid duplicate Tab during loading is idempotent
    await tapKey("Tab");
    assert.equal((await getState()).rpcCalls.length, 1, "duplicate Tab during loading must not fire 2nd RPC");

    // 4. Resolve RPC -> 2 pills appear, original input untouched
    await js("window.__TEST__.resolvePending()");
    await wait(60);
    st = await getState();
    assert.equal(st.placeholderCount, 0);
    assert.deepEqual(st.pills, [
      { text: "日志里的 502 错误", pressed: "false" },
      { text: "配置文件超时参数", pressed: "false" },
    ]);
    assert.equal(st.text, "@nginx.conf 帮我看看");

    // 5. Tab cycling: opt0 -> opt1 -> original ("不续写") -> opt0, ref-pill preserved throughout!
    await tapKey("Tab");
    st = await getState();
    assert.equal(st.text, "@nginx.conf 帮我看看日志里的 502 错误");
    assert.equal(st.pills[0].pressed, "true");
    assert.equal(st.refPillDomCount, 1, "ref-pill must survive Tab cycling");

    await tapKey("Tab");
    st = await getState();
    assert.equal(st.text, "@nginx.conf 帮我看看配置文件超时参数");
    assert.equal(st.pills[1].pressed, "true");
    assert.equal(st.refPillDomCount, 1);

    await tapKey("Tab");
    st = await getState();
    assert.equal(st.text, "@nginx.conf 帮我看看", "Tab after last option reverts to exact original input");
    assert.equal(st.pills[0].pressed, "false");
    assert.equal(st.pills[1].pressed, "false");
    assert.equal(st.rpcCalls.length, 1, "Tab cycling must NOT re-call RPC");

    // 6. Escape while previewing reverts to original input without arming global Tab nav; 2nd Esc arms global Tab nav!
    await tapKey("Tab");
    assert.equal((await getState()).text, "@nginx.conf 帮我看看日志里的 502 错误");
    await tapKey("Escape");
    st = await getState();
    assert.equal(st.text, "@nginx.conf 帮我看看", "1st Esc reverts continuation preview");
    assert.equal(st.activeInComposer, true, "1st Esc keeps focus in composer");
    assert.equal(st.globalTabMode, "idle");
    await tapKey("Escape");
    st = await getState();
    assert.equal(st.activeInComposer, false, "2nd Esc blurs composer cleanly");
    assert.equal(st.globalTabMode, "armed", "2nd Esc arms global Tab focus nav");

    // 7. Re-focus, type extra char -> hides pills; Backspace back to original -> pills reappear WITHOUT re-calling RPC!
    await js("window.__TEST__.composer.current.focus()");
    await wait(40);
    await typeText("这");
    st = await getState();
    assert.equal(st.text, "@nginx.conf 帮我看看这");
    assert.equal(st.pills.length, 0, "user edit hides continuation pills");
    await tapKey("Backspace");
    st = await getState();
    assert.equal(st.text, "@nginx.conf 帮我看看");
    assert.equal(st.pills.length, 2, "deleting back to original input re-surfaces cached pills");
    assert.equal(st.rpcCalls.length, 1, "deleting back must NOT re-call RPC");

    // 8. Click pill -> sends original + continuation with ref-pill and attachment intact!
    await js("document.querySelectorAll('button.reply-recommendations__option')[0].click()");
    await wait(60);
    st = await getState();
    assert.equal(st.submitted.length, 1);
    assert.equal(st.submitted[0].text, "@nginx.conf 帮我看看日志里的 502 错误");
    assert.deepEqual(st.submitted[0].refKeys, ["ref-nginx"]);
    assert.deepEqual(st.submitted[0].attachmentIds, ["att-1"]);
    assert.equal(st.pills.length, 0);

    // 9. Protected continuation revocation reverts preview to original input & suppresses draft save while previewing
    await js("window.__TEST__.setNextMode({ options: ['保密续写'], encrypted: false, protected: true, manual: false }); window.__TEST__.composer.current.focus();");
    await wait(40);
    await typeText("先确认");
    await tapKey("Tab");
    await wait(80);
    await tapKey("Tab");
    st = await getState();
    assert.equal(st.text, "先确认保密续写");
    assert.equal(st.suppressDraftPersist, true, "protected continuation preview suppresses draft persistence");
    await js("window.dispatchEvent(new CustomEvent('flopsReplyAuthorizationChanged', { detail: { conversationId: 'conv-1' } }))");
    await wait(60);
    st = await getState();
    assert.equal(st.text, "先确认", "revocation reverts protected preview to original user input without erasing user text");
    assert.equal(st.pills.length, 0);
    assert.equal(st.suppressDraftPersist, false);

    // 10. Conversation switch while loading discards stale response
    await js("window.__TEST__.setNextMode({ options: ['过期会话续写'], encrypted: false, protected: false, manual: true });");
    await tapKey("Tab");
    assert.equal((await getState()).placeholderCount, 1);
    await js("window.__TEST__.switchConv('conv-2')");
    await wait(50);
    await js("window.__TEST__.resolvePending()");
    await wait(60);
    st = await getState();
    assert.equal(st.placeholderCount, 0);
    assert.equal(st.pills.length, 0, "stale response from conv-1 must never appear on conv-2");

    assert.equal(errors.length, 0, `unexpected renderer errors: ${errors.join(" | ")}`);
    console.log("PASS: real Electron draft continuation (no auto-trigger, caret-at-end gate, 3-dot loading, multi-option Tab cycle preserving ref-pill & attachments, Esc coexistence with global Tab nav, edit-hide & delete-back cache restore, click-send, protected revocation, conversation switch)");
    app.exit(0);
  } catch (err) {
    console.error("FAIL:", err);
    if (errors.length) console.error("Renderer errors:", errors);
    app.exit(1);
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
  }
});
