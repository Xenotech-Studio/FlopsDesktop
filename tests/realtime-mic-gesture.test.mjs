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

test("1. Static wiring: standalone top RealtimeCallButton removed on Desktop & Web while in-call Panel & FloatingBar remain", () => {
  const desktopChatTab = fs.readFileSync(path.join(DESKTOP_ROOT, "src/components/ChatTab.jsx"), "utf8");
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

    // C2. Verify canonical product blue accent in BOTH light and dark themes on Settings
    document.documentElement.setAttribute("data-theme", "light");
    await wait(220);
    const lightSettingsPillColor = getComputedStyle(q("realtime-settings-status-pill")).color;
    const lightSelectedCardBorder = getComputedStyle(document.querySelector(".rt-call-provider-card.is-selected")).borderTopColor;
    document.documentElement.setAttribute("data-theme", "dark");
    await wait(220);
    const darkSettingsPillColor = getComputedStyle(q("realtime-settings-status-pill")).color;
    const darkSelectedCardBorder = getComputedStyle(document.querySelector(".rt-call-provider-card.is-selected")).borderTopColor;
    document.documentElement.setAttribute("data-theme", "light");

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

    // E2. Verify canonical product blue accent in BOTH light and dark themes on live dot & mic button
    document.documentElement.setAttribute("data-theme", "light");
    const lightLiveDotBg = getComputedStyle(document.querySelector(".rt-call-dot.is-active")).backgroundColor;
    const lightLiveMicColor = getComputedStyle(mic2).color;
    document.documentElement.setAttribute("data-theme", "dark");
    const darkLiveDotBg = getComputedStyle(document.querySelector(".rt-call-dot.is-active")).backgroundColor;
    const darkLiveMicColor = getComputedStyle(mic2).color;
    document.documentElement.setAttribute("data-theme", "light");

    // F. Toggle mute via mic button during live call (does NOT fire dictation!)
    mic2.click();
    await wait(50);
    const muteBtnText = q("realtime-mute-btn")?.innerText || "";
    const dictationAfterLiveMicClick = window.__dictationClicks;

    // G. Switch to conv-plain-2 -> FloatingBar appears bound to conv-enc-1
    q("switch-conv-b").click();
    await wait(80);
    const floatingBound = q("realtime-floating-bar")?.getAttribute("data-bound-conversation");
    const floatingPrimaryBg = getComputedStyle(q("realtime-return-btn")).backgroundColor;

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
      mockCallsAfterPartialDrag,
      liveStatus,
      hasEncBadge,
      firstCallMeta,
      lightLiveDotBg,
      lightLiveMicColor,
      darkLiveDotBg,
      darkLiveMicColor,
      muteBtnText,
      dictationAfterLiveMicClick,
      floatingBound,
      floatingPrimaryBg,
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

    // Theme accent verification: canonical Flops blue (#2563eb light / #60a5fa dark), ZERO green!
    assert.equal(res.lightSettingsPillColor, "rgb(37, 99, 235)", "Light settings ready pill must use #2563eb");
    assert.equal(res.lightSelectedCardBorder, "rgb(37, 99, 235)", "Light selected provider border must use #2563eb");
    assert.equal(res.darkSettingsPillColor, "rgb(96, 165, 250)", "Dark settings ready pill must use #60a5fa");
    assert.equal(res.darkSelectedCardBorder, "rgb(96, 165, 250)", "Dark selected provider border must use #60a5fa");
    assert.equal(res.lightLiveDotBg, "rgb(37, 99, 235)", "Light live call dot must use #2563eb");
    assert.equal(res.lightLiveMicColor, "rgb(37, 99, 235)", "Light live mic button must use #2563eb");
    assert.equal(res.darkLiveDotBg, "rgb(96, 165, 250)", "Dark live call dot must use #60a5fa");
    assert.equal(res.darkLiveMicColor, "rgb(96, 165, 250)", "Dark live mic button must use #60a5fa");
    assert.equal(res.floatingPrimaryBg, "rgb(37, 99, 235)", "Floating bar primary CTA must use #2563eb");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
