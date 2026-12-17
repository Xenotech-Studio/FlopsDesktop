import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "..");
const require = createRequire(import.meta.url);

test("1. Static wiring: standalone top RealtimeCallButton removed, Web/Desktop key status & gesture guards wired", () => {
  const desktopChatTab = fs.readFileSync(path.join(DESKTOP_ROOT, "src/components/ChatTab.jsx"), "utf8");
  const desktopPill = fs.readFileSync(path.join(DESKTOP_ROOT, "src/components/DesktopChatComposerPill.jsx"), "utf8");
  const webChat = fs.readFileSync(path.join(REPO_ROOT, "FlopsWeb/src/pages/Chat.jsx"), "utf8");
  const desktopSettings = fs.readFileSync(path.join(DESKTOP_ROOT, "src/components/SettingsTab.jsx"), "utf8");
  const webSettings = fs.readFileSync(path.join(REPO_ROOT, "FlopsWeb/src/pages/Settings.jsx"), "utf8");

  assert.equal(desktopChatTab.includes("<RealtimeCallButton"), false, "Desktop top standalone RealtimeCallButton must be removed");
  assert.equal(webChat.includes("<RealtimeCallButton"), false, "Web top standalone RealtimeCallButton must be removed");
  assert.equal(desktopChatTab.includes("<RealtimeCallPanel"), true, "Desktop must retain in-call RealtimeCallPanel");
  assert.equal(desktopChatTab.includes("<RealtimeCallFloatingBar"), true, "Desktop must retain RealtimeCallFloatingBar");
  assert.equal(webChat.includes("<RealtimeCallPanel"), true, "Web must retain in-call RealtimeCallPanel");
  assert.equal(webChat.includes("<RealtimeCallFloatingBar"), true, "Web must retain RealtimeCallFloatingBar");
  assert.equal(desktopSettings.includes("<RealtimeSettingsSection"), true, "Desktop Model Settings must render RealtimeSettingsSection");
  assert.equal(webSettings.includes("<RealtimeSettingsSection"), true, "Web Model Settings must render RealtimeSettingsSection");

  // P0-2 & P2-1 & P2-5 wiring in Web Chat.jsx & Desktop ChatTab.jsx
  assert.equal(webChat.includes("providerKeyStatus: liveProviderKeyStatus"), true, "Web Chat must pass live providerKeyStatus to useRealtimeCall & gesture");
  assert.equal(webChat.includes("k_agent_required_or_invalid"), true, "Web Chat must fail-closed when encrypted bound agent K_agent is missing");
  assert.equal(desktopChatTab.includes("onRedial={handleRealtimePanelStart}"), true, "Desktop redial must route through startCallFromGesture validation");
  // P1-3 wiring in Web Settings.jsx
  assert.equal(webSettings.includes("getFetchInit={getRealtimeSettingsFetchInit}"), true, "Web Settings must pass memoized getRealtimeSettingsFetchInit");
  // P1-4 wiring in DesktopChatComposerPill.jsx
  assert.equal(desktopPill.includes("onLongPressRelease:"), true, "Desktop mic menu must open onLongPressRelease, not onLongPressStart");
  assert.equal(desktopPill.includes("onLongPressStart:"), false, "Desktop mic pill must not probe mic devices at 200ms before drag");
  assert.equal(desktopPill.includes("canLongPress:"), true, "Desktop mic pill must disable long press while realtime call is live");
});

test("2. Real Electron E2E: Model Settings pre-config, mic short-click dictation preserved, drag-to-lock enters continuous call (mock transport), switch conv floating bar, hangup & redial", async () => {
  const webpack = require("webpack");
  const baseCfgRaw = require(path.join(DESKTOP_ROOT, "config/webpack.config.js"));
  const baseCfg = Array.isArray(baseCfgRaw) ? baseCfgRaw[0] : baseCfgRaw;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-rt-gesture-e2e-"));
  const entryPath = path.join(tmpDir, "entry.jsx");
  const htmlPath = path.join(tmpDir, "index.html");
  const mainPath = path.join(tmpDir, "main.cjs");
  const userDataDir = path.join(tmpDir, "user-data");

  try {
    fs.writeFileSync(
      entryPath,
      `
import React, { useState, useRef, useMemo } from "react";
import { createRoot } from "react-dom/client";
import {
  RealtimeSettingsSection,
  RealtimeCallPanel,
  RealtimeCallFloatingBar,
  SlideToLock,
  useRealtimeCall,
  computeSlideTrackMax,
  createMicHoldDragController,
} from ${JSON.stringify(path.join(DESKTOP_ROOT, "src/flops-chat-ui/index.js"))};
import ${JSON.stringify(path.join(DESKTOP_ROOT, "src/app.css"))};
import ${JSON.stringify(path.join(DESKTOP_ROOT, "src/theme-desktop.css"))};
import ${JSON.stringify(path.join(DESKTOP_ROOT, "src/flops-chat-ui/realtime/realtimeCall.css"))};
import ${JSON.stringify(path.join(DESKTOP_ROOT, "src/flops-chat-ui/realtime/SlideToLock.css"))};
import ${JSON.stringify(path.join(DESKTOP_ROOT, "src/components/realtime-desktop-mic.css"))};

// Fake (non-paid, local mock) session client strictly for UI/lifecycle verification
function createMockRealtimeClient(opts) {
  let state = {
    status: "idle",
    conversationId: opts.conversationId,
    conversationTitle: opts.conversationTitle,
    encrypted: Boolean(opts.encrypted),
    provider: "openai",
    model: "gpt-realtime-mini",
    voice: "coral",
    muted: false,
    userSpeaking: false,
    assistantSpeaking: false,
    micLevel: 0.2,
    speakerLevel: 0,
    audioPlaybackBlocked: false,
    transcriptItems: [],
    activeTools: [],
    error: null,
    lastSummary: null,
    startedAt: null,
  };
  const emit = (patch) => {
    state = { ...state, ...patch };
    opts.onStateChange?.(state);
  };
  return {
    get state() { return state; },
    async start(startOpts) {
      window.__rtMockCalls.push({ conversationId: opts.conversationId, encrypted: opts.encrypted, ...startOpts });
      emit({
        status: "active",
        provider: startOpts.provider,
        model: startOpts.model,
        voice: startOpts.voice,
        startedAt: Date.now(),
        transcriptItems: [{ key: "m1", role: "assistant", text: "Mock realtime connected", final: true }],
      });
    },
    toggleMute() {
      emit({ muted: !state.muted });
    },
    async endCall() {
      const summary = { provider: state.provider, model: state.model, writeBackCount: 1 };
      emit({ status: "ended", lastSummary: summary });
      opts.onCallEnded?.(opts.conversationId, summary);
    },
    destroy() {
      emit({ status: "ended" });
    },
  };
}

function Harness() {
  window.__rtMockCalls = window.__rtMockCalls || [];
  window.__dictationClicks = window.__dictationClicks || 0;
  window.__openedSettingsCount = window.__openedSettingsCount || 0;

  const [view, setView] = useState("chat"); // "chat" | "settings"
  const [convId, setConvId] = useState("conv-enc-1");
  const convMap = useMemo(() => ({
    "conv-enc-1": { id: "conv-enc-1", title: "加密对话 A", encrypted: true },
    "conv-plain-2": { id: "conv-plain-2", title: "普通对话 B", encrypted: false },
  }), []);
  const modelConfig = useMemo(() => ({
    provider_key_status: { openai: { configured: true, hint: "••••9999" } },
  }), []);

  // Stub fetch for /api/models/realtime_config -> 404 (tests local fallback + BYOK status)
  if (!window.__fetchPatched) {
    window.__fetchPatched = true;
    const origFetch = window.fetch;
    window.fetch = async (url, init) => {
      if (String(url).includes("/api/models/realtime_config")) {
        return new Response("{}", { status: 404, headers: { "Content-Type": "application/json" } });
      }
      return origFetch(url, init);
    };
  }

  const realtime = useRealtimeCall({
    authenticated: true,
    userId: "e2e-user-1",
    serverBaseUrl: "http://127.0.0.1:19999",
    viewingConversationId: convId,
    viewingConversation: convMap[convId],
    providerKeyStatus: modelConfig.provider_key_status,
    onNavigateToConversation: (cid) => { setConvId(cid); setView("chat"); },
    createSessionClient: createMockRealtimeClient,
  });

  const [slideUi, setSlideUi] = useState({ slideActive: false, slideX: 0, sliding: false, slideLocked: false, slideAtLock: false, max: 0 });
  const trackRef = useRef(null);
  const depsRef = useRef(null);
  depsRef.current = {
    liveHere: realtime.isBoundToViewingConversation,
    trigger: () => realtime.startCallFromGesture({
      conversationId: convId,
      conversation: convMap[convId],
      providerKeyStatus: modelConfig.provider_key_status,
    }),
  };
  const gestureRef = useRef(null);
  if (!gestureRef.current) {
    gestureRef.current = createMicHoldDragController({
      longPressMs: 60,
      lockFlashMs: 40,
      springBackMs: 40,
      canSlideToLock: () => !depsRef.current.liveHere,
      computeMax: () => computeSlideTrackMax(trackRef.current?.clientWidth || 100),
      onStateChange: setSlideUi,
      onLockTriggered: () => depsRef.current.trigger(),
    });
  }

  return (
    <div id="e2e-app">
      <button type="button" data-testid="nav-settings" onClick={() => setView("settings")}>Settings</button>
      <button type="button" data-testid="nav-chat" onClick={() => setView("chat")}>Chat</button>
      <button type="button" data-testid="switch-conv-b" onClick={() => setConvId("conv-plain-2")}>Switch B</button>

      {view === "settings" ? (
        <RealtimeSettingsSection
          userId="e2e-user-1"
          serverBaseUrl="http://127.0.0.1:19999"
          modelConfig={modelConfig}
          onOpenProviderKeyModal={() => { window.__openedSettingsCount += 1; }}
        />
      ) : (
        <div>
          <RealtimeCallFloatingBar
            isCallLive={realtime.isCallLive}
            isViewingBoundConversation={realtime.isViewingBoundConversation}
            boundConversationId={realtime.boundConversationId}
            boundConversationTitle={realtime.boundConversationTitle}
            callState={realtime.callState}
            elapsedSeconds={realtime.elapsedSeconds}
            onReturnToCall={realtime.returnToBoundConversation}
            onToggleMute={realtime.toggleMute}
            onEndCall={realtime.endCall}
          />
          <RealtimeCallPanel
            conversationId={convId}
            conversationTitle={convMap[convId]?.title || ""}
            encrypted={Boolean(convMap[convId]?.encrypted)}
            panelOpen={realtime.panelOpen}
            selectedProvider={realtime.selectedProvider}
            selectedModel={realtime.selectedModel}
            selectedVoice={realtime.selectedVoice}
            callState={realtime.callState}
            isCallLive={realtime.isCallLive}
            isViewingBoundConversation={realtime.isViewingBoundConversation}
            elapsedSeconds={realtime.elapsedSeconds}
            onStartCall={realtime.startCall}
            onEndCall={realtime.endCall}
            onToggleMute={realtime.toggleMute}
            onClearError={realtime.clearError}
            onClosePanel={() => realtime.setPanelOpen(false)}
            onOpenProviderSettings={() => { window.__openedSettingsCount += 1; setView("settings"); }}
          />
          <div style={{ position: "relative", width: 240, height: 48, marginTop: 20 }}>
            <button
              type="button"
              data-testid="composer-mic-button"
              className={\`composer-mic-button\${realtime.isBoundToViewingConversation ? (realtime.callState?.muted ? " is-realtime-live is-realtime-muted" : " is-realtime-live") : ""}\`}
              onPointerDown={(e) => gestureRef.current.handlePointerDown(e)}
              onPointerMove={(e) => gestureRef.current.handlePointerMove(e)}
              onPointerUp={(e) => gestureRef.current.handlePointerUp(e)}
              onPointerCancel={(e) => gestureRef.current.handlePointerCancel(e)}
              onClick={() => {
                if (gestureRef.current.consumeSuppressClick()) return;
                if (realtime.isBoundToViewingConversation) realtime.toggleMute();
                else window.__dictationClicks += 1;
              }}
            >Mic</button>
            {slideUi.slideActive ? (
              <div style={{ width: 100 }}>
                <SlideToLock
                  ref={trackRef}
                  thumbX={slideUi.slideX}
                  max={slideUi.max || 62}
                  dragging={slideUi.sliding}
                  locked={slideUi.slideLocked || slideUi.slideAtLock}
                  mode="realtime"
                />
              </div>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")).render(<Harness />);
`,
    );

    fs.writeFileSync(
      htmlPath,
      '<!doctype html><html><head><meta charset="utf-8" /></head><body><div id="root"></div><script src="./bundle.js"></script></body></html>',
    );

    await new Promise((resolve, reject) => {
      const compiler = webpack({
        ...baseCfg,
        mode: "development",
        entry: entryPath,
        output: { path: tmpDir, filename: "bundle.js" },
        plugins: [],
      });
      compiler.run((err, stats) => {
        compiler.close(() => {
          if (err) return reject(err);
          if (stats.hasErrors()) return reject(new Error(stats.toString("errors-only")));
          resolve();
        });
      });
    });

    fs.writeFileSync(
      mainPath,
      `
const { app, BrowserWindow } = require("electron");
app.setPath("userData", ${JSON.stringify(userDataDir)});
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1000, height: 760, webPreferences: { contextIsolation: true } });
  const errors = [];
  win.webContents.on("console-message", (_e, level, msg) => {
    if (level >= 3) errors.push(msg);
  });
  await win.loadFile(${JSON.stringify(htmlPath)});
  await new Promise((r) => setTimeout(r, 400));

  const res = await win.webContents.executeJavaScript(\`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const q = (id) => document.querySelector('[data-testid="' + id + '"]');
    localStorage.clear();

    // A. Short click on mic -> triggers original dictation, NOT realtime call
    const mic = q("composer-mic-button");
    mic.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, pointerType: "mouse", button: 0, buttons: 1, clientX: 200 }));
    await wait(15);
    mic.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1, pointerType: "mouse", button: 0, clientX: 200 }));
    mic.click();
    await wait(20);
    const dictationAfterShortClick = window.__dictationClicks;

    // B. Drag-to-lock BEFORE configuring realtime settings -> fails closed with settings entry, NEVER starts dictation or call
    mic.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 2, pointerType: "mouse", button: 0, buttons: 1, clientX: 200 }));
    await wait(80);
    mic.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 2, clientX: 110 }));
    mic.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 2, clientX: 110 }));
    await wait(80);
    const missingConfigErrorText = q("realtime-error-banner")?.innerText || "";
    const openSettingsBtn = q("realtime-open-settings-btn");
    const hasSettingsEntry = Boolean(openSettingsBtn);
    const mockCallsBeforeConfig = window.__rtMockCalls.length;

    // C. Click direct settings button -> opens Model Settings -> select model & voice & Save
    openSettingsBtn.click();
    await wait(80);
    const disclosureText = q("realtime-settings-disclosure")?.innerText || "";
    const modelSel = q("realtime-settings-model-select");
    modelSel.value = "gpt-realtime-mini";
    modelSel.dispatchEvent(new Event("change", { bubbles: true }));
    const voiceSel = q("realtime-settings-voice-select");
    voiceSel.value = "coral";
    voiceSel.dispatchEvent(new Event("change", { bubbles: true }));
    q("realtime-settings-save-btn").click();
    await wait(100);
    const settingsStatusText = q("realtime-settings-status-pill")?.innerText || "";

    // C2. Verify neutral monochrome foreground/background tokens & contrast in BOTH light and dark themes
    //     on Settings (including solid CTA button contrast BEFORE saving and status pill/selected card AFTER saving!)
    document.documentElement.setAttribute("data-theme", "light");
    await wait(220);
    const lightSettingsPillColor = getComputedStyle(q("realtime-settings-status-pill")).color;
    const lightSelectedCardBorder = getComputedStyle(document.querySelector(".rt-call-provider-card.is-selected")).borderTopColor;
    document.documentElement.setAttribute("data-theme", "dark");
    await wait(220);
    const darkSettingsPillColor = getComputedStyle(q("realtime-settings-status-pill")).color;
    const darkSelectedCardBorder = getComputedStyle(document.querySelector(".rt-call-provider-card.is-selected")).borderTopColor;
    document.documentElement.setAttribute("data-theme", "light");

    // Also probe locked SlideToLock thumb contrast in light & dark modes
    const stlProbe = document.createElement("div");
    stlProbe.className = "slide-to-lock is-realtime is-locked";
    stlProbe.innerHTML = '<div class="slide-to-lock__thumb">X</div>';
    document.body.appendChild(stlProbe);
    const stlThumb = stlProbe.querySelector(".slide-to-lock__thumb");
    document.documentElement.setAttribute("data-theme", "light");
    const lightLockedThumbBg = getComputedStyle(stlThumb).backgroundColor;
    const lightLockedThumbFg = getComputedStyle(stlThumb).color;
    document.documentElement.setAttribute("data-theme", "dark");
    const darkLockedThumbBg = getComputedStyle(stlThumb).backgroundColor;
    const darkLockedThumbFg = getComputedStyle(stlThumb).color;
    document.documentElement.setAttribute("data-theme", "light");
    stlProbe.remove();

    // Return to Chat
    q("nav-chat").click();
    await wait(80);

    // D. Partial drag (< 82%) & pointercancel -> must NOT start call
    const mic2 = q("composer-mic-button");
    mic2.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 3, pointerType: "touch", button: 0, clientX: 200 }));
    await wait(80);
    mic2.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 3, clientX: 180 }));
    mic2.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 3, clientX: 180 }));
    await wait(80);
    const mockCallsAfterPartialDrag = window.__rtMockCalls.length;

    // E. Full drag-to-lock (touch) -> directly enters continuous realtime call bound to encrypted conv-enc-1!
    mic2.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 4, pointerType: "touch", button: 0, clientX: 200 }));
    await wait(80);
    mic2.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 4, clientX: 100 }));
    mic2.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 4, clientX: 100 }));
    await wait(120);
    const liveStatus = q("realtime-call-panel")?.getAttribute("data-call-status");
    const hasEncBadge = Boolean(q("realtime-encrypted-badge"));
    const firstCallMeta = window.__rtMockCalls[0] || null;

    // E2. Verify neutral monochrome tokens in BOTH light and dark themes on live dot, mic button & hangup danger red
    document.documentElement.setAttribute("data-theme", "light");
    await wait(180);
    const lightLiveDotBg = getComputedStyle(document.querySelector(".rt-call-dot.is-active")).backgroundColor;
    const lightLiveMicColor = getComputedStyle(mic2).color;
    const hangupBtnBg = getComputedStyle(q("realtime-hangup-btn")).backgroundColor;
    document.documentElement.setAttribute("data-theme", "dark");
    await wait(180);
    const darkLiveDotBg = getComputedStyle(document.querySelector(".rt-call-dot.is-active")).backgroundColor;
    const darkLiveMicColor = getComputedStyle(mic2).color;
    document.documentElement.setAttribute("data-theme", "light");
    await wait(180);

    // F. Toggle mute via mic button during live call (does NOT fire dictation!)
    mic2.click();
    await wait(50);
    const muteBtnText = q("realtime-mute-btn")?.innerText || "";
    const dictationAfterLiveMicClick = window.__dictationClicks;

    // G. Switch to conv-plain-2 -> FloatingBar appears bound to conv-enc-1; check solid primary CTA contrast in BOTH themes!
    q("switch-conv-b").click();
    await wait(80);
    const floatingBound = q("realtime-floating-bar")?.getAttribute("data-bound-conversation");
    document.documentElement.setAttribute("data-theme", "light");
    const lightFloatingPrimaryBg = getComputedStyle(q("realtime-return-btn")).backgroundColor;
    const lightFloatingPrimaryFg = getComputedStyle(q("realtime-return-btn")).color;
    document.documentElement.setAttribute("data-theme", "dark");
    const darkFloatingPrimaryBg = getComputedStyle(q("realtime-return-btn")).backgroundColor;
    const darkFloatingPrimaryFg = getComputedStyle(q("realtime-return-btn")).color;
    document.documentElement.setAttribute("data-theme", "light");

    // H. Return to bound conversation and Hang up -> recovers normal chat -> redial works!
    q("realtime-return-btn").click();
    await wait(80);
    q("realtime-hangup-btn").click();
    await wait(100);
    const summaryText = q("realtime-call-summary")?.innerText || "";

    // I. Redial via mic drag-to-lock again
    const mic3 = q("composer-mic-button");
    mic3.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 5, pointerType: "mouse", button: 0, buttons: 1, clientX: 200 }));
    await wait(80);
    mic3.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 5, clientX: 100 }));
    mic3.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 5, clientX: 100 }));
    await wait(100);
    const totalCallsAfterRedial = window.__rtMockCalls.length;
    q("realtime-hangup-btn")?.click();
    await wait(50);

    return {
      dictationAfterShortClick,
      missingConfigErrorText,
      hasSettingsEntry,
      mockCallsBeforeConfig,
      disclosureText,
      settingsStatusText,
      lightSettingsPillColor,
      lightSelectedCardBorder,
      darkSettingsPillColor,
      darkSelectedCardBorder,
      lightLockedThumbBg,
      lightLockedThumbFg,
      darkLockedThumbBg,
      darkLockedThumbFg,
      mockCallsAfterPartialDrag,
      liveStatus,
      hasEncBadge,
      firstCallMeta,
      lightLiveDotBg,
      lightLiveMicColor,
      hangupBtnBg,
      darkLiveDotBg,
      darkLiveMicColor,
      muteBtnText,
      dictationAfterLiveMicClick,
      floatingBound,
      lightFloatingPrimaryBg,
      lightFloatingPrimaryFg,
      darkFloatingPrimaryBg,
      darkFloatingPrimaryFg,
      summaryText,
      totalCallsAfterRedial,
    };
  })()\`);

  console.log("E2E_JSON=" + JSON.stringify({ res, errors }));
  win.close();
  app.quit();
});
`,
    );

    const electronBin = path.join(DESKTOP_ROOT, "node_modules/.bin/electron");
    const out = await new Promise((resolve, reject) => {
      const child = spawn(electronBin, [mainPath, `--user-data-dir=${userDataDir}`], {
        cwd: DESKTOP_ROOT,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c) => { stdout += c.toString(); });
      child.stderr.on("data", (c) => { stderr += c.toString(); });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) reject(new Error(`Electron exited ${code}:\n${stdout}\n${stderr}`));
        else resolve(stdout);
      });
    });

    const line = out.split("\n").find((l) => l.startsWith("E2E_JSON="));
    assert.ok(line, `Missing E2E_JSON in output:\n${out}`);
    const { res, errors } = JSON.parse(line.slice("E2E_JSON=".length));

    assert.deepEqual(errors, [], `Console errors: ${errors.join("; ")}`);
    assert.equal(res.dictationAfterShortClick, 1, "Short click must preserve normal dictation");
    assert.equal(res.mockCallsBeforeConfig, 0, "Must not start realtime call before config");
    assert.equal(res.hasSettingsEntry, true, "Missing config must offer direct Model Settings entry");
    assert.match(res.missingConfigErrorText, /设置 → 模型/);
    assert.match(res.disclosureText, /费用与模型可用性说明/);
    assert.match(res.settingsStatusText, /已就绪/);
    assert.equal(res.mockCallsAfterPartialDrag, 0, "Partial drag (< 82%) must not start call");
    assert.equal(res.liveStatus, "active", "Full drag-to-lock must enter active continuous call");
    assert.equal(res.hasEncBadge, true, "Encrypted conversation must display E2EE badge");
    assert.equal(res.firstCallMeta?.conversationId, "conv-enc-1");
    assert.equal(res.firstCallMeta?.provider, "openai");
    assert.equal(res.firstCallMeta?.model, "gpt-realtime-mini");
    assert.equal(res.firstCallMeta?.voice, "coral");
    assert.match(res.muteBtnText, /取消静音/);
    assert.equal(res.dictationAfterLiveMicClick, 1, "Clicking mic during live call must toggle mute, never start dictation");
    assert.equal(res.floatingBound, "conv-enc-1", "Switching conversations must keep call bound to conv-enc-1 via FloatingBar");
    assert.match(res.summaryText, /恢复普通对话/);
    assert.equal(res.totalCallsAfterRedial, 2, "Hanging up must restore normal state and allow redialing");

    // Helper: parse rgb(r, g, b), assert neutral monochrome (R=G=B), and compute WCAG contrast ratio
    const parseRgb = (str) => {
      const m = String(str || "").match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      assert.ok(m, `Expected rgb() color, got: ${str}`);
      return [Number(m[1]), Number(m[2]), Number(m[3])];
    };
    const isNeutral = (rgb) => Math.max(...rgb) - Math.min(...rgb) <= 6;
    const relLum = ([r, g, b]) => {
      const ch = [r, g, b].map((v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
    };
    const contrast = (a, b) => {
      const l1 = relLum(a);
      const l2 = relLum(b);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };

    // Theme verification: neutral foreground/background in BOTH light & dark (ZERO blue/green!),
    // dark fill + white text in light mode, light fill + dark text in dark mode (NEVER white-on-light!),
    // and semantic danger red preserved on hangup button.
    for (const [label, col] of [
      ["lightSettingsPillColor", res.lightSettingsPillColor],
      ["lightSelectedCardBorder", res.lightSelectedCardBorder],
      ["lightLiveDotBg", res.lightLiveDotBg],
      ["lightLiveMicColor", res.lightLiveMicColor],
      ["lightFloatingPrimaryBg", res.lightFloatingPrimaryBg],
      ["lightLockedThumbBg", res.lightLockedThumbBg],
    ]) {
      const rgb = parseRgb(col);
      assert.equal(isNeutral(rgb), true, `${label} must be neutral monochrome, got ${col}`);
      assert.ok(rgb[0] <= 40, `${label} in light mode must be dark neutral, got ${col}`);
    }
    for (const [label, col] of [
      ["darkSettingsPillColor", res.darkSettingsPillColor],
      ["darkSelectedCardBorder", res.darkSelectedCardBorder],
      ["darkLiveDotBg", res.darkLiveDotBg],
      ["darkLiveMicColor", res.darkLiveMicColor],
      ["darkFloatingPrimaryBg", res.darkFloatingPrimaryBg],
      ["darkLockedThumbBg", res.darkLockedThumbBg],
    ]) {
      const rgb = parseRgb(col);
      assert.equal(isNeutral(rgb), true, `${label} must be neutral monochrome, got ${col}`);
      assert.ok(rgb[0] >= 210, `${label} in dark mode must be light/white neutral, got ${col}`);
    }

    // Strict contrast check on solid buttons & locked SlideToLock thumb (NO white-on-light in dark mode!)
    const lightBtnContrast = contrast(parseRgb(res.lightFloatingPrimaryBg), parseRgb(res.lightFloatingPrimaryFg));
    const darkBtnContrast = contrast(parseRgb(res.darkFloatingPrimaryBg), parseRgb(res.darkFloatingPrimaryFg));
    const lightThumbContrast = contrast(parseRgb(res.lightLockedThumbBg), parseRgb(res.lightLockedThumbFg));
    const darkThumbContrast = contrast(parseRgb(res.darkLockedThumbBg), parseRgb(res.darkLockedThumbFg));
    assert.ok(lightBtnContrast >= 10, `Light solid button contrast too low: ${lightBtnContrast}`);
    assert.ok(darkBtnContrast >= 10, `Dark solid button contrast too low (must be dark text on light fill!): ${darkBtnContrast}`);
    assert.ok(parseRgb(res.darkFloatingPrimaryFg)[0] <= 45, `Dark solid button fg must be dark, got ${res.darkFloatingPrimaryFg}`);
    assert.ok(lightThumbContrast >= 10, `Light locked thumb contrast too low: ${lightThumbContrast}`);
    assert.ok(darkThumbContrast >= 10, `Dark locked thumb contrast too low: ${darkThumbContrast}`);
    assert.ok(parseRgb(res.darkLockedThumbFg)[0] <= 45, `Dark locked thumb fg must be dark, got ${res.darkLockedThumbFg}`);

    // Semantic danger red on hangup button preserved
    assert.equal(res.hangupBtnBg, "rgb(239, 68, 68)", "Hangup button must preserve semantic danger red");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("3. Adversarial Electron E2E: P0/P1/P2 audit regressions (account isolation, Web BYOK refresh, 404 storm, redial guard, logout cleanup, empty userId)", async () => {
  const webpack = require("webpack");
  const baseCfgRaw = require(path.join(DESKTOP_ROOT, "config/webpack.config.js"));
  const baseCfg = Array.isArray(baseCfgRaw) ? baseCfgRaw[0] : baseCfgRaw;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-rt-adversarial-e2e-"));
  const entryPath = path.join(tmpDir, "entry.jsx");
  const htmlPath = path.join(tmpDir, "index.html");
  const mainPath = path.join(tmpDir, "main.cjs");
  const userDataDir = path.join(tmpDir, "user-data");

  try {
    fs.writeFileSync(
      entryPath,
      `
import React, { useState, useCallback } from "react";
import { createRoot } from "react-dom/client";
import {
  RealtimeSettingsSection,
  RealtimeCallPanel,
  useRealtimeCall,
  buildRealtimePrefsStorageKey,
} from ${JSON.stringify(path.join(DESKTOP_ROOT, "src/flops-chat-ui/index.js"))};

window.__auditFetchCalls = [];
window.__auditStartCalls = [];

function createMockClient(opts) {
  let state = {
    status: "idle",
    conversationId: opts.conversationId,
    conversationTitle: opts.conversationTitle,
    encrypted: Boolean(opts.encrypted),
    provider: "openai",
    model: "gpt-realtime",
    voice: "alloy",
    muted: false,
    error: null,
    lastSummary: null,
    transcriptItems: [],
    activeTools: [],
  };
  return {
    async start(p) {
      window.__auditStartCalls.push(p);
      state = { ...state, status: "active", provider: p.provider, model: p.model, voice: p.voice };
      opts.onStateChange({ ...state });
    },
    async endCall() {
      state = { ...state, status: "ended", lastSummary: { provider: state.provider, model: state.model, writeBackCount: 1 } };
      opts.onStateChange({ ...state });
      return state.lastSummary;
    },
    destroy() {},
  };
}

function AdversarialHarness() {
  const [scenario, setScenario] = useState("p0_1");
  const [tick, setTick] = useState(0);

  // P0-1 state: switch user-A -> user-B while modelConfig still holds user-A's object for 1 render
  const [userId, setUserId] = useState("user-A");
  const [auth, setAuth] = useState(true);
  const [modelConfig, setModelConfig] = useState({
    provider_key_status: {
      dashscope: { configured: true, hint: "••••AAAA" },
      openai: { configured: false, hint: "" },
    },
    realtime_config: {
      preference_saved: true,
      provider: "qwen_omni",
      model: "qwen3-omni-flash-realtime",
      voice: "Cherry",
      providers: {
        qwen_omni: { configured: true, hint: "••••AAAA" },
        openai: { configured: false, hint: "" },
      },
    },
  });

  // P0-2 state: Web Chat mounted with initial configured=false, then Settings modal configures OpenAI key
  const [webKeyStatus, setWebKeyStatus] = useState({ openai: { configured: false, hint: "" } });
  const rtWeb = useRealtimeCall({
    authenticated: auth,
    userId: scenario === "p0_2" ? "web-user-1" : userId,
    viewingConversationId: "conv-1",
    viewingConversation: { id: "conv-1", title: "测试会话", encrypted: false },
    apiBase: "/api",
    providerKeyStatus: scenario === "p0_2" ? webKeyStatus : null,
    createClient: createMockClient,
  });

  window.__harness = {
    setScenario,
    rerender: () => setTick((n) => n + 1),
    switchUserKeepingStaleConfig: (nextUid) => setUserId(nextUid),
    clearModelConfig: () => setModelConfig(null),
    setLegacyUserBConfig: () => setModelConfig({ provider_key_status: { dashscope: { configured: false, hint: "" }, openai: { configured: false, hint: "" } } }),
    setWebKeyConfigured: (val) => setWebKeyStatus({ openai: { configured: val, hint: val ? "••••9999" : "" } }),
    logout: () => { setAuth(false); setUserId(""); },
    getRtWeb: () => rtWeb,
    buildKey: (uid) => buildRealtimePrefsStorageKey({ userId: uid, serverBaseUrl: "" }),
  };

  return (
    <div data-tick={tick}>
      {scenario === "p0_1" && (
        <RealtimeSettingsSection
          userId={userId}
          serverBaseUrl=""
          apiBase="/api"
          getFetchInit={(b = {}) => ({ ...b })}
          modelConfig={modelConfig}
        />
      )}
      {scenario === "p1_3_404" && (
        <RealtimeSettingsSection
          userId="user-404"
          serverBaseUrl=""
          apiBase="/api-404"
          getFetchInit={(b = {}) => ({ ...b })}
          modelConfig={{ provider_key_status: { openai: { configured: true, hint: "••••1111" } } }}
        />
      )}
      {scenario === "p2_3_empty_uid" && (
        <RealtimeSettingsSection
          userId=""
          serverBaseUrl=""
          apiBase="/api-404"
          getFetchInit={(b = {}) => ({ ...b })}
          modelConfig={{ provider_key_status: { openai: { configured: true, hint: "••••1111" } } }}
        />
      )}
      {scenario === "p0_2" && (
        <div>
          <RealtimeSettingsSection
            userId="web-user-1"
            serverBaseUrl=""
            apiBase="/api-web"
            modelConfig={{ provider_key_status: webKeyStatus }}
          />
          <RealtimeCallPanel
            conversationId="conv-1"
            conversationTitle="测试会话"
            panelOpen={rtWeb.panelOpen}
            selectedProvider={rtWeb.selectedProvider}
            selectedModel={rtWeb.selectedModel}
            selectedVoice={rtWeb.selectedVoice}
            callState={rtWeb.callState}
            isCallLive={rtWeb.isCallLive}
            isViewingBoundConversation={rtWeb.isViewingBoundConversation}
            onStartCall={(opts = {}) => rtWeb.startCallFromGesture({ ...opts, providerKeyStatus: webKeyStatus })}
            onRedial={(opts = {}) => rtWeb.startCallFromGesture({ ...opts, providerKeyStatus: webKeyStatus })}
            onEndCall={rtWeb.endCall}
            onClosePanel={() => rtWeb.setPanelOpen(false)}
          />
        </div>
      )}
    </div>
  );
}

const origFetch = window.fetch.bind(window);
window.fetch = async (url, init) => {
  const u = String(url);
  window.__auditFetchCalls.push({ url: u, method: init?.method || "GET" });
  if (u.includes("/api-404/models/realtime_config")) {
    return { status: 404, ok: false, json: async () => ({ detail: "Not Found" }) };
  }
  if (u.includes("/api-web/models/realtime_config")) {
    if (init?.method === "POST") {
      const body = JSON.parse(init.body || "{}");
      return {
        status: 200,
        ok: true,
        json: async () => ({
          realtime_config: {
            preference_saved: Boolean(body.provider),
            provider: body.provider || "",
            model: body.model || "",
            voice: body.voice || "",
            providers: { openai: { configured: true, hint: "••••9999" } },
          },
        }),
      };
    }
    return {
      status: 200,
      ok: true,
      json: async () => ({
        preference_saved: false,
        provider: "",
        model: "",
        voice: "",
        providers: { openai: { configured: false, hint: "" } },
      }),
    };
  }
  if (u.includes("/api/models/realtime_config")) {
    return { status: 404, ok: false, json: async () => ({}) };
  }
  return origFetch(url, init);
};

createRoot(document.getElementById("root")).render(<AdversarialHarness />);
`,
    );

    fs.writeFileSync(
      htmlPath,
      '<!doctype html><html><head><meta charset="utf-8" /></head><body><div id="root"></div><script src="./bundle.js"></script></body></html>',
    );

    await new Promise((resolve, reject) => {
      const compiler = webpack({
        ...baseCfg,
        mode: "development",
        entry: entryPath,
        output: { path: tmpDir, filename: "bundle.js" },
        plugins: [],
      });
      compiler.run((err, stats) => {
        compiler.close(() => {
          if (err) return reject(err);
          if (stats.hasErrors()) return reject(new Error(stats.toString("errors-only")));
          resolve();
        });
      });
    });

    fs.writeFileSync(
      mainPath,
      `
const { app, BrowserWindow } = require("electron");
app.setPath("userData", ${JSON.stringify(userDataDir)});
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1000, height: 760, webPreferences: { contextIsolation: true } });
  const errors = [];
  win.webContents.on("console-message", (_e, level, msg) => {
    if (level >= 3) errors.push(msg);
  });
  await win.loadFile(${JSON.stringify(htmlPath)});
  await new Promise((r) => setTimeout(r, 350));

  const res = await win.webContents.executeJavaScript(\`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const q = (id) => document.querySelector('[data-testid="' + id + '"]');
    localStorage.clear();

    // P0-1: Wait for user-A mount, then switch to user-B while stale user-A modelConfig is still passed!
    await wait(60);
    const keyA = window.__harness.buildKey("user-A");
    const keyB = window.__harness.buildKey("user-B");
    window.__harness.switchUserKeepingStaleConfig("user-B");
    await wait(80);
    const userBStorageAfterStaleSwitch = localStorage.getItem(keyB);
    const userBTextDuringStale = document.body.innerText;
    const userBDraftModelDuringStale = q("realtime-settings-model-select")?.value || "";
    window.__harness.setLegacyUserBConfig();
    await wait(80);
    const userBTextAfterLegacy = document.body.innerText;

    // P1-3: Legacy 404 backend + inline getFetchInit + 3 parent rerenders -> ONLY 1 fetch & draft preserved
    window.__auditFetchCalls.length = 0;
    window.__harness.setScenario("p1_3_404");
    await wait(80);
    const modelSel404 = q("realtime-settings-model-select");
    modelSel404.value = "gpt-realtime-mini";
    modelSel404.dispatchEvent(new Event("change", { bubbles: true }));
    const initial404Calls = window.__auditFetchCalls.filter((c) => c.url.includes("/api-404/")).length;
    window.__harness.rerender();
    await wait(40);
    window.__harness.rerender();
    await wait(40);
    window.__harness.rerender();
    await wait(60);
    const afterRerender404Calls = window.__auditFetchCalls.filter((c) => c.url.includes("/api-404/")).length;
    const draftPreservedAfter404Rerender = q("realtime-settings-model-select")?.value || "";

    // P2-3: Empty userId on 404 backend must NOT fake-save
    window.__harness.setScenario("p2_3_empty_uid");
    await wait(60);
    q("realtime-settings-save-btn").click();
    await wait(80);
    const emptyUidErrorText = q("realtime-settings-error")?.innerText || "";
    const emptyUidNoticeText = q("realtime-settings-notice")?.innerText || "";

    // P0-2 + P2-1 + P2-2: Web modal saves BYOK key -> gesture immediately succeeds -> redial guard -> logout clears in-memory pref
    window.__harness.setScenario("p0_2");
    await wait(80);
    // Simulate user adding OpenAI key in Settings modal, then saving realtime config
    window.__harness.setWebKeyConfigured(true);
    await wait(40);
    q("realtime-settings-save-btn").click();
    await wait(80);
    const webGestureRes = window.__harness.getRtWeb().startCallFromGesture({
      conversationId: "conv-1",
      providerKeyStatus: { openai: { configured: true, hint: "••••9999" } },
    });
    await wait(80);
    // Hang up, then CLEAR realtime config, then click "再次拨打" -> MUST fail with realtime_config_required!
    await window.__harness.getRtWeb().endCall();
    await wait(60);
    q("realtime-settings-clear-btn").click();
    await wait(80);
    const callsBeforeRedial = window.__auditStartCalls.length;
    q("realtime-redial-btn").click();
    await wait(60);
    const callsAfterClearedRedial = window.__auditStartCalls.length;
    const redialErrCode = window.__harness.getRtWeb().callState?.error?.code || "";

    // Re-save config, then logout -> in-memory preferenceSaved MUST become false!
    q("realtime-settings-save-btn").click();
    await wait(80);
    const prefBeforeLogout = window.__harness.getRtWeb().preferenceSaved;
    window.__harness.logout();
    await wait(80);
    const prefAfterLogout = window.__harness.getRtWeb().preferenceSaved;

    return {
      userBStorageAfterStaleSwitch,
      leakedHintDuringStale: userBTextDuringStale.includes("••••AAAA"),
      leakedHintAfterLegacy: userBTextAfterLegacy.includes("••••AAAA"),
      userBDraftModelDuringStale,
      initial404Calls,
      afterRerender404Calls,
      draftPreservedAfter404Rerender,
      emptyUidErrorText,
      emptyUidNoticeText,
      webGestureRes,
      callsBeforeRedial,
      callsAfterClearedRedial,
      redialErrCode,
      prefBeforeLogout,
      prefAfterLogout,
    };
  })()\`);

  console.log("ADV_JSON=" + JSON.stringify({ res, errors }));
  win.close();
  app.quit();
});
`,
    );

    const electronBin = path.join(DESKTOP_ROOT, "node_modules/.bin/electron");
    const out = await new Promise((resolve, reject) => {
      const child = spawn(electronBin, [mainPath, `--user-data-dir=${userDataDir}`], {
        cwd: DESKTOP_ROOT,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c) => { stdout += c.toString(); });
      child.stderr.on("data", (c) => { stderr += c.toString(); });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) reject(new Error(`Electron exited ${code}:\n${stdout}\n${stderr}`));
        else resolve(stdout);
      });
    });

    const line = out.split("\n").find((l) => l.startsWith("ADV_JSON="));
    assert.ok(line, `Missing ADV_JSON in output:\n${out}`);
    const { res, errors } = JSON.parse(line.slice("ADV_JSON=".length));

    assert.deepEqual(errors, [], `Console errors: ${errors.join("; ")}`);
    // P0-1 assertions
    assert.equal(res.userBStorageAfterStaleSwitch, null, "P0-1: user-B localStorage must NOT be poisoned by stale user-A config");
    assert.equal(res.leakedHintDuringStale, false, "P0-1: user-A key hint (••••AAAA) must NOT leak to user-B during stale render");
    assert.equal(res.leakedHintAfterLegacy, false, "P0-1: user-A key hint (••••AAAA) must NOT leak to user-B on legacy backend");
    assert.equal(res.userBDraftModelDuringStale, "gpt-realtime", "P0-1: user-B draft model must reset to default OpenAI");
    // P1-3 assertions
    assert.equal(res.initial404Calls, 1, "P1-3: initial 404 fetch should run once");
    assert.equal(res.afterRerender404Calls, 1, "P1-3: parent re-renders with inline getFetchInit must NOT trigger 404 fetch storm");
    assert.equal(res.draftPreservedAfter404Rerender, "gpt-realtime-mini", "P1-3: user draft must not be overwritten on parent re-renders");
    // P2-3 assertions
    assert.match(res.emptyUidErrorText, /未识别登录账号/, "P2-3: empty userId on 404 fallback must show error");
    assert.equal(res.emptyUidNoticeText, "", "P2-3: empty userId on 404 fallback must NOT show fake save notice");
    // P0-2 assertions
    assert.equal(res.webGestureRes.started, true, "P0-2: Web gesture immediately after configuring BYOK key must succeed");
    // P2-1 assertions
    assert.equal(res.callsAfterClearedRedial, res.callsBeforeRedial, "P2-1: Redial after clearing config must NOT start call");
    assert.equal(res.redialErrCode, "realtime_config_required", "P2-1: Redial after clearing config must surface realtime_config_required");
    // P2-2 assertions
    assert.equal(res.prefBeforeLogout, true);
    assert.equal(res.prefAfterLogout, false, "P2-2: Logout must clear in-memory preferenceSaved");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
