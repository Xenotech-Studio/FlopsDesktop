"use strict";

/**
 * Real Electron 45 E2E verification for the 3-mode desktop motion preference:
 *   - Default: "all" (保留所有动画) — keeps desktop animations active even when OS prefers-reduced-motion=reduce (e.g., Windows)
 *   - "system" (跟随系统) — passes OS prefers-reduced-motion through untouched
 *   - "reduce" (减少动画) — forces reduced motion even when OS prefers-reduced-motion=no-preference
 *
 * Host OS environment strategy (no weakened assertions, never mutates OS settings):
 *   1. Always runs `host-native` first (no Chromium motion switch) and inspects the REAL host OS
 *      `prefers-reduced-motion` state (asserting `systemPreferences.getAnimationSettings().prefersReducedMotion`
 *      agrees with an untouched third-party WebContentsView's `matchMedia('(prefers-reduced-motion: reduce)')`).
 *      All assertions in `host-native` are strictly evaluated against that real host OS state.
 *   2. If the real host OS is `no-preference`, also runs `forced-reduce` (`--force-prefers-reduced-motion`)
 *      and strictly asserts `actualOs=reduce`, covering BOTH `no-preference` and `reduce` environments.
 *   3. If the real host OS is ALREADY `reduce` (e.g., Windows with system animations disabled, or macOS
 *      with Reduce Motion enabled), `host-native` genuinely verifies real-host `OS=reduce` without flags,
 *      and the script EXPLICITLY reports `OS=no-preference` as UNSIMULATABLE on this host (Chromium provides
 *      `--force-prefers-reduced-motion` for `reduce`, but no switch to force OS `no-preference` without
 *      mutating host OS settings). Pass `--require-both-os-modes` (or `FLOPS_MOTION_E2E_REQUIRE_BOTH=1`)
 *      to fail if both OS modes cannot be exercised on the current host.
 *
 * In every executed Electron environment, strictly verifies:
 *   - Legacy settings.json (no motionPreference field) defaults to "all", persists updates, survives restart
 *   - Real SettingsTab component (light & dark themes): restrained placement at bottom of general preferences below 外观,
 *     3 radio pills (保留所有动画 / 跟随系统 / 减少动画), clicking triggers real IPC core:settings:setMotionPreference
 *   - Real desktop CSS & components across BOTH main window AND auxiliary window:
 *       * Composer compaction ring (.composer-context-ring-activity, .context-ring-compact-spinner)
 *       * Startup 3 dots (.chat-startup, .chat-startup__bubble span)
 *       * Chat skeleton (.chat-skeleton-line, .chat-skeleton-browser-surface)
 *       * Flowdoc editor skeleton (.flowdoc-editor-skeleton--pulse .flowdoc-editor-skeleton__bar) [submodule CSS]
 *       * PaperEditor busy overlay (.paper-html-busy-overlay-text) accessibility visibility guard [submodule CSS]
 *       * Desktop update capsule (.desktop-update-ring__arrow--down)
 *       * Reply recommendations (.reply-recommendations__dot)
 *       * Aux workspace tab handoff slide (.aux-workspace-pane .browser-tab[data-handoff-slide="animating"]) + JS matchMedia
 *   - Third-party WebContentsView isolation (always matches actual OS mode across all 3 desktop preference modes)
 *   - Light/dark nativeTheme.themeSource coexistence
 *   - DevTools open/close resilience
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");

/**
 * Pure scenario planner used by the orchestrator (exported for unit tests).
 * Never weakens expectations: maps observed real-host OS reduced-motion state to
 * exact runnable scenarios and any unsimulatable OS mode.
 */
function planMotionE2eAfterHostRun({ hostActualOsMode, requireBothOsModes = false }) {
  const normalizedHost = hostActualOsMode === "reduce" ? "reduce" : "no-preference";
  if (normalizedHost === "no-preference") {
    return {
      hostOsMode: "no-preference",
      runForcedReduce: true,
      verifiedModes: ["no-preference", "reduce"],
      unsimulatable: [],
      shouldFailForCoverage: false,
    };
  }
  const reason =
    "Host OS currently reports prefers-reduced-motion=reduce (e.g. Windows system animations disabled / macOS Reduce Motion enabled); Chromium provides --force-prefers-reduced-motion to simulate reduce, but no CLI switch to emulate OS no-preference without mutating host OS settings.";
  return {
    hostOsMode: "reduce",
    runForcedReduce: false,
    verifiedModes: ["reduce"],
    unsimulatable: [{ osMode: "no-preference", reason }],
    shouldFailForCoverage: Boolean(requireBothOsModes),
  };
}

function buildFixtureBundle(outDir) {
  const webpack = require("webpack");
  const entryPath = path.join(outDir, "entry.jsx");
  const outFile = "bundle.js";

  const stubModule = (name, code) => {
    const p = path.join(outDir, `${name}.js`);
    fs.writeFileSync(p, code, "utf8");
    return p;
  };
  const noopStub = stubModule(
    "noop-stub",
    `import React from "react";
export default function Noop() { return null; }
export const RealtimeSettingsSection = () => null;
export const DEFAULT_MID_GEN_SEND_MODE = "enter_interject";
export const MID_GEN_SEND_MODE_ENTER_QUEUE = "enter_queue";
export const MID_GEN_SEND_MODE_ENTER_INTERJECT = "enter_interject";
export const MID_GEN_SEND_MODE_BOTH_INTERJECT = "both_interject";
export const midGenerationModifierLabel = () => "⌘+Enter";
export const useKeymap = () => ({ getBinding: () => null });
export const canonical = (x) => x;
export const isMac = () => true;
export const hasVisibleAriaModal = () => false;
export const isEscClaimActive = () => false;
export const useEscClaim = () => {};
export const computeSettingsTabBadges = () => new Map();
export const createSettingsEscapeController = () => ({
  onCaptureKeyDown: () => {},
  onBubbleKeyDown: () => {},
  onCompositionStart: () => {},
  onCompositionEnd: () => {},
  isComposing: () => false,
  getCompositionEndedAt: () => 0,
  clear: () => {},
});
export const hasOpenNativeOverlay = () => false;
export const isSettingsTabNavModifier = () => false;
export const isTextEditableElement = () => false;
export const resolveSettingsTabShortcut = () => null;
export const CLEARABLE_NAMESPACES = [];
export const applySettingsBodyLayoutToElement = () => {};
export const computeSettingsBodyLayout = () => ({});
export const backdropDismiss = () => ({});
`,
  );

  fs.writeFileSync(
    entryPath,
    `
import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import ${JSON.stringify(path.join(ROOT, "src/app.css"))};
import ${JSON.stringify(path.join(ROOT, "src/theme-desktop.css"))};
import ${JSON.stringify(path.join(ROOT, "src/components/ChatSkeleton.css"))};
import ${JSON.stringify(path.join(ROOT, "src/components/DesktopUpdateCapsuleIndicator.css"))};
import ${JSON.stringify(path.join(ROOT, "src/components/ReplyRecommendations.css"))};
import ${JSON.stringify(path.join(ROOT, "src/flowdoc-editor-core/Editor/components/editorSkeleton.css"))};
import ${JSON.stringify(path.join(ROOT, "src/flowdoc-editor-core/PaperEditor.css"))};
import SettingsTab from ${JSON.stringify(path.join(ROOT, "src/components/SettingsTab.jsx"))};
import ComposerContextRing from ${JSON.stringify(path.join(ROOT, "src/components/ComposerContextRing.jsx"))};
import ChatSkeleton from ${JSON.stringify(path.join(ROOT, "src/components/ChatSkeleton.jsx"))};

const EMPTY_RUNTIME_SNAPSHOT = {};
const RUNTIME_INFO_STORE = {
  subscribe: () => () => {},
  getSnapshot: () => EMPTY_RUNTIME_SNAPSHOT,
};

function Harness() {
  const [appearanceMode, setAppearanceMode] = useState("light");
  const [motionMode, setMotionMode] = useState("all");

  useEffect(() => {
    window.testApi.getAppearance().then((r) => {
      if (r?.appearance) setAppearanceMode(r.appearance);
    });
    window.testApi.getMotionPreference().then((r) => {
      if (r?.motionPreference) setMotionMode(r.motionPreference);
    });
  }, []);

  useEffect(() => {
    const apply = (t) => {
      document.documentElement.dataset.theme = t;
      document.documentElement.style.colorScheme = t === "dark" ? "dark" : "light";
    };
    if (appearanceMode === "system") {
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      const sync = () => apply(mq.matches ? "dark" : "light");
      sync();
      mq.addEventListener("change", sync);
      return () => mq.removeEventListener("change", sync);
    }
    apply(appearanceMode === "dark" ? "dark" : "light");
    return undefined;
  }, [appearanceMode]);

  useEffect(() => {
    document.documentElement.dataset.motionMode = motionMode;
  }, [motionMode]);

  const onAppearanceModeChange = async (mode) => {
    setAppearanceMode(mode);
    const res = await window.testApi.setAppearance({ appearance: mode });
    if (res?.appearance) setAppearanceMode(res.appearance);
  };

  const onMotionModeChange = async (mode) => {
    setMotionMode(mode);
    const res = await window.testApi.setMotionPreference({ motionPreference: mode });
    if (res?.motionPreference) setMotionMode(res.motionPreference);
  };

  return (
    <div>
      <div id="animation-probes">
        <div className="chat-composer-context-ring-pack">
          <ComposerContextRing percent={62} compacting={true} />
        </div>
        <span className="context-ring-compact-spinner" id="probe-compact-spinner" />
        <div className="chat-startup" id="probe-startup">
          <div className="chat-startup__bubble"><span id="probe-startup-dot" /><span /><span /></div>
        </div>
        <div id="probe-chat-skeleton">
          <ChatSkeleton variant="chat" />
        </div>
        <div id="probe-browser-skeleton">
          <ChatSkeleton variant="browser" />
        </div>
        <div className="flowdoc-editor-skeleton flowdoc-editor-skeleton--pulse" id="probe-editor-skeleton">
          <div className="flowdoc-editor-skeleton__lines">
            <div className="flowdoc-editor-skeleton__bar" id="probe-editor-skeleton-bar" />
          </div>
        </div>
        <div className="paper-html-busy-overlay-card">
          <span className="paper-html-busy-overlay-text" id="probe-paper-busy-text">正在加载 arXiv HTML…</span>
        </div>
        <div className="desktop-update-ring is-downloading" id="probe-update-ring">
          <span className="desktop-update-ring__arrow desktop-update-ring__arrow--down" id="probe-update-arrow" />
        </div>
        <div className="reply-recommendations" data-entering="true" data-scroll-hidden="false" id="probe-reply-recs">
          <span className="reply-recommendations__dot" id="probe-reply-dot" />
        </div>
      </div>

      <SettingsTab
        coreApi={window.testApi}
        activeSection="general"
        onSectionChange={() => {}}
        onExitSettings={() => {}}
        startupSetting={{ supported: false, enabled: false }}
        windowCloseBehavior={{ destroyWindowOnClose: false }}
        appIcon={{ appIcon: "tray-icon" }}
        appIconOptions={[]}
        appearanceMode={appearanceMode}
        onAppearanceModeChange={onAppearanceModeChange}
        motionMode={motionMode}
        onMotionModeChange={onMotionModeChange}
        runtimeInfoStore={RUNTIME_INFO_STORE}
        showTokenUsageInChat={true}
        onShowTokenUsageInChatChange={() => {}}
        usageCurrencyDisplay="usd"
        onUsageCurrencyDisplayChange={() => {}}
      />
    </div>
  );
}

createRoot(document.getElementById("root")).render(<Harness />);
`,
    "utf8",
  );

  return new Promise((resolve, reject) => {
    const compiler = webpack({
      mode: "development",
      devtool: false,
      entry: entryPath,
      output: { path: outDir, filename: outFile },
      resolve: {
        extensions: [".jsx", ".js", ".mjs", ".json"],
        modules: [path.join(ROOT, "node_modules"), "node_modules"],
        alias: {
          [path.join(ROOT, "src/components/NetworkSettings.jsx")]: noopStub,
          [path.join(ROOT, "src/components/XResearchSettings.jsx")]: noopStub,
          [path.join(ROOT, "src/components/OAuthProviderModal.jsx")]: noopStub,
          [path.join(ROOT, "src/components/ModelPicker.jsx")]: noopStub,
          [path.join(ROOT, "src/components/ModelCapabilityIcons.jsx")]: noopStub,
          [path.join(ROOT, "src/components/ModelTooltip.jsx")]: noopStub,
          [path.join(ROOT, "src/components/ShortcutSettings.jsx")]: noopStub,
          [path.join(ROOT, "src/components/ConversationTabBadge.jsx")]: noopStub,
          [path.join(ROOT, "src/components/UsageStatsPanel.jsx")]: noopStub,
          [path.join(ROOT, "src/components/SettingsSkillsHub.jsx")]: noopStub,
          [path.join(ROOT, "src/components/DictationDuckingSettings.jsx")]: noopStub,
          [path.join(ROOT, "src/components/ComputerUseSettings.jsx")]: noopStub,
          [path.join(ROOT, "src/components/TtsVoiceSettings.jsx")]: noopStub,
          [path.join(ROOT, "src/components/TrackpadTabSwipeSettings.jsx")]: noopStub,
          [path.join(ROOT, "src/components/ComposerPerfDiagSettings.jsx")]: noopStub,
          [path.join(ROOT, "src/components/ExecuterTab.jsx")]: noopStub,
          [path.join(ROOT, "src/components/DeviceManagementPanel.jsx")]: noopStub,
          [path.join(ROOT, "src/components/userAuth/EditProfileModal.jsx")]: noopStub,
          [path.join(ROOT, "src/components/userAuth/ChangePasswordModal.jsx")]: noopStub,
          [path.join(ROOT, "src/components/userAuth/AccountSecurityModal.jsx")]: noopStub,
          [path.join(ROOT, "src/flops-chat-ui/index.js")]: noopStub,
          [path.join(ROOT, "src/flops-chat-ui")]: noopStub,
          [path.join(ROOT, "src/shortcuts/store.js")]: noopStub,
          [path.join(ROOT, "src/shortcuts/core.mjs")]: noopStub,
          [path.join(ROOT, "src/lib/escClaimRegistry.js")]: noopStub,
          [path.join(ROOT, "src/lib/settingsShortcuts.mjs")]: noopStub,
          [path.join(ROOT, "src/lib/localSettings.js")]: noopStub,
          [path.join(ROOT, "src/utils/desktopViewportCenterLayout.mjs")]: noopStub,
          [path.join(ROOT, "src/utils/backdropDismiss.js")]: noopStub,
        },
      },
      resolveLoader: {
        modules: [path.join(ROOT, "node_modules"), "node_modules"],
      },
      module: {
        rules: [
          {
            test: /\.(js|jsx|mjs)$/,
            exclude: /node_modules/,
            use: {
              loader: "babel-loader",
              options: {
                presets: [["@babel/preset-env", { targets: { chrome: "130" } }], "@babel/preset-react"],
              },
            },
          },
          {
            test: /\.css$/,
            use: ["style-loader", { loader: "css-loader", options: { url: false } }],
          },
        ],
      },
    });
    compiler.run((err, stats) => {
      compiler.close(() => {});
      if (err) return reject(err);
      if (stats.hasErrors()) return reject(new Error(stats.toString("errors-only")));
      resolve(path.join(outDir, outFile));
    });
  });
}

async function runParentOrchestrator() {
  const electronPath = require("electron");
  const requireBothOsModes =
    process.argv.includes("--require-both-os-modes") ||
    process.env.FLOPS_MOTION_E2E_REQUIRE_BOTH === "1";

  const sharedTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-motion-e2e-shared-"));
  try {
    const bundlePath = await buildFixtureBundle(sharedTmpDir);

    const runScenario = (scenario) => {
      const reportPath = path.join(sharedTmpDir, `report-${scenario}.json`);
      const res = spawnSync(electronPath, [__filename], {
        cwd: ROOT,
        env: {
          ...process.env,
          FLOPS_MOTION_E2E_CHILD: "1",
          FLOPS_MOTION_E2E_SCENARIO: scenario,
          FLOPS_MOTION_E2E_BUNDLE: bundlePath,
          FLOPS_MOTION_E2E_REPORT: reportPath,
        },
        encoding: "utf8",
        timeout: 45000,
      });
      if (res.stdout) process.stdout.write(res.stdout);
      if (res.stderr) process.stderr.write(res.stderr);
      assert.equal(
        res.status,
        0,
        `Electron child failed for scenario "${scenario}" (status=${res.status}, signal=${res.signal})`,
      );
      assert.ok(fs.existsSync(reportPath), `Electron child did not write report for scenario "${scenario}"`);
      return JSON.parse(fs.readFileSync(reportPath, "utf8"));
    };

    // 1. Always run against the real host OS state first (zero Chromium motion flags unless test-only simulate env is set)
    const hostReport = runScenario("host-native");
    const plan = planMotionE2eAfterHostRun({
      hostActualOsMode: hostReport.actualOsMode,
      requireBothOsModes,
    });

    const executedReports = [hostReport];

    // 2. When host OS is no-preference, also exercise OS=reduce via --force-prefers-reduced-motion
    if (plan.runForcedReduce) {
      const reduceReport = runScenario("forced-reduce");
      assert.equal(
        reduceReport.actualOsMode,
        "reduce",
        "forced-reduce child must report actualOsMode='reduce'",
      );
      executedReports.push(reduceReport);
    }

    for (const item of plan.unsimulatable) {
      console.log(`UNSIMULATABLE [OS=${item.osMode}]: ${item.reason}`);
    }

    const verifiedLabel = executedReports
      .map((r) => `${r.actualOsMode}(${r.scenario})`)
      .join(",");
    const unsimulatableLabel =
      plan.unsimulatable.length > 0
        ? plan.unsimulatable.map((u) => u.osMode).join(",")
        : "none";
    console.log(
      `SUMMARY: hostOs=${plan.hostOsMode} verified=${verifiedLabel} unsimulatable=${unsimulatableLabel}`,
    );

    if (plan.shouldFailForCoverage) {
      console.error(
        `FAIL: --require-both-os-modes was requested, but [${unsimulatableLabel}] cannot be simulated on hostOs=${plan.hostOsMode}.`,
      );
      process.exit(1);
    }

    if (plan.unsimulatable.length === 0) {
      console.log("PASS: real Electron 45 E2E verified both OS no-preference and OS reduce environments.");
    } else {
      console.log(
        `PASS (partial host coverage): real Electron 45 E2E verified ${verifiedLabel}; explicitly reported unsimulatable [${unsimulatableLabel}] on this host.`,
      );
    }
  } finally {
    try {
      fs.rmSync(sharedTmpDir, { recursive: true, force: true });
    } catch (_e) {}
  }
}

async function runElectronChild() {
  const {
    app,
    BrowserWindow,
    WebContentsView,
    ipcMain,
    nativeTheme,
    systemPreferences,
  } = require("electron");

  const SCENARIO = process.env.FLOPS_MOTION_E2E_SCENARIO === "forced-reduce"
    ? "forced-reduce"
    : "host-native";
  const SIMULATE_HOST_REDUCE =
    SCENARIO === "host-native" && process.env.FLOPS_MOTION_E2E_SIMULATE_HOST_REDUCE === "1";

  if (SCENARIO === "forced-reduce" || SIMULATE_HOST_REDUCE) {
    app.commandLine.appendSwitch("force-prefers-reduced-motion");
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `flops-motion-e2e-${SCENARIO}-`));
  const userDataDir = path.join(tmpDir, "userData");
  fs.mkdirSync(userDataDir, { recursive: true });
  app.setPath("userData", userDataDir);

  // Seed legacy settings.json WITHOUT motionPreference to verify old-user upgrade default ("all")
  fs.writeFileSync(
    path.join(userDataDir, "settings.json"),
    JSON.stringify({ appearance: "light", destroyWindowOnClose: false }, null, 2),
    "utf8",
  );

  const settings = require(path.join(ROOT, "main/settings.js"));
  const { createMotionPreferenceController } = require(path.join(ROOT, "main/motionPreference.js"));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  await app.whenReady();

  const bundlePath = process.env.FLOPS_MOTION_E2E_BUNDLE || (await buildFixtureBundle(tmpDir));

  // 1. Verify legacy settings.json defaults to "all"
  const initialSettings = settings.readWindowCloseSetting();
  assert.equal(
    initialSettings.motionPreference,
    "all",
    "Legacy settings.json without motionPreference must default to 'all'",
  );
  assert.equal(initialSettings.appearance, "light");

  // 2. Inspect actual OS animation preference (strictly require reduce when forced-reduce!)
  const animSettings = systemPreferences.getAnimationSettings?.();
  assert.equal(
    typeof animSettings?.prefersReducedMotion,
    "boolean",
    "systemPreferences.getAnimationSettings().prefersReducedMotion must be a boolean",
  );
  const actualOsReduced = Boolean(animSettings.prefersReducedMotion);
  const actualOsMode = actualOsReduced ? "reduce" : "no-preference";
  if (SCENARIO === "forced-reduce" || SIMULATE_HOST_REDUCE) {
    assert.equal(
      actualOsReduced,
      true,
      `Scenario "${SCENARIO}" with --force-prefers-reduced-motion must report prefersReducedMotion=true`,
    );
  }

  const motionCtrl = createMotionPreferenceController({
    initialMode: initialSettings.motionPreference,
    systemPreferences,
  });

  ipcMain.handle("core:settings:getAppearance", () => ({
    appearance: settings.normalizeAppearanceMode(settings.readWindowCloseSetting().appearance),
  }));
  ipcMain.handle("core:settings:setAppearance", (_e, payload) => {
    const next = settings.normalizeAppearanceMode(payload?.appearance);
    settings.writeWindowCloseSetting({ appearance: next });
    nativeTheme.themeSource = next;
    return { appearance: next };
  });
  ipcMain.handle("core:settings:getMotionPreference", () => ({
    motionPreference: settings.normalizeMotionMode(settings.readWindowCloseSetting().motionPreference),
  }));
  ipcMain.handle("core:settings:setMotionPreference", async (_e, payload) => {
    const next = settings.normalizeMotionMode(payload?.motionPreference);
    settings.writeWindowCloseSetting({ motionPreference: next });
    await motionCtrl.setMode(next);
    return { motionPreference: next };
  });

  nativeTheme.themeSource = initialSettings.appearance;

  const preloadPath = path.join(tmpDir, "preload.cjs");
  fs.writeFileSync(
    preloadPath,
    `
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("testApi", {
  platform: process.platform,
  getAppearance: () => ipcRenderer.invoke("core:settings:getAppearance"),
  setAppearance: (p) => ipcRenderer.invoke("core:settings:setAppearance", p),
  getMotionPreference: () => ipcRenderer.invoke("core:settings:getMotionPreference"),
  setMotionPreference: (p) => ipcRenderer.invoke("core:settings:setMotionPreference", p),
});
`,
    "utf8",
  );

  const mainHtml = path.join(tmpDir, "main.html");
  fs.writeFileSync(
    mainHtml,
    `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script src="${pathToFileURL(bundlePath).href}"></script></body></html>`,
    "utf8",
  );

  // Main desktop window (registered!)
  const mainWin = new BrowserWindow({
    show: false,
    width: 1000,
    height: 760,
    webPreferences: { preload: preloadPath, contextIsolation: true, nodeIntegration: false },
  });
  mainWin.webContents.on("console-message", (event) => {
    const level = typeof event?.level === "number" ? event.level : 0;
    const msg = event?.message || "";
    if (level >= 2 && !msg.includes("Insecure Content-Security-Policy")) {
      console.error(`[mainWin console] ${msg}`);
    }
  });
  motionCtrl.registerWebContents(mainWin.webContents);

  // Auxiliary desktop window (registered!, loading real AuxWorkspaceWindowRoot.css + bridge/aux-workspace-window.css!)
  const auxCss1 = fs.readFileSync(path.join(ROOT, "src/components/AuxWorkspaceWindowRoot.css"), "utf8");
  const auxCss2 = fs.readFileSync(path.join(ROOT, "bridge/aux-workspace-window.css"), "utf8");
  const auxHtml = path.join(tmpDir, "aux.html");
  fs.writeFileSync(
    auxHtml,
    `<!doctype html><html><head><meta charset="utf-8"><style>${auxCss1}\n${auxCss2}</style></head><body>
      <div class="aux-workspace-pane"><div class="browser-tab" id="aux-react-tab" data-handoff-slide="animating">Tab</div></div>
      <div class="aux-inner-tab" id="aux-bridge-tab" data-handoff-slide="animating">Inner</div>
    </body></html>`,
    "utf8",
  );
  const auxWin = new BrowserWindow({
    show: false,
    width: 720,
    height: 500,
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  motionCtrl.registerWebContents(auxWin.webContents);

  // Third-party webpage WebContentsView (NEVER registered!)
  const thirdPartyView = new WebContentsView({
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  mainWin.contentView.addChildView(thirdPartyView);
  thirdPartyView.setBounds({ x: 0, y: 0, width: 100, height: 100 });
  const thirdPartyUrl =
    "data:text/html;charset=utf-8," +
    encodeURIComponent(`<!doctype html><html><head><style>
      .site-anim { animation: spin 1s linear infinite; }
      @keyframes spin { from { opacity: 1; } to { opacity: 0.5; } }
      @media (prefers-reduced-motion: reduce) { .site-anim { animation: none; } }
    </style></head><body><div class="site-anim" id="site-anim">3rd</div></body></html>`);

  await Promise.all([
    mainWin.loadFile(mainHtml),
    auxWin.loadFile(auxHtml),
    thirdPartyView.webContents.loadURL(thirdPartyUrl),
  ]);
  await wait(120);

  // Verify SettingsTab UI placement, labels, restrained bottom position
  const uiMeta = await mainWin.webContents.executeJavaScript(`(() => {
    const cards = Array.from(document.querySelectorAll('[data-prefs-group="web-shared"] > .settings-card'));
    const titles = cards.map((c) => c.querySelector(".settings-card-title")?.textContent?.trim() || "");
    const motionCard = document.querySelector('[data-settings-card="motion-preference"]');
    const radios = Array.from(document.querySelectorAll('input[name="flops-motion-mode"]')).map((el) => ({
      checked: el.checked,
      label: el.closest("label")?.textContent?.trim() || "",
    }));
    return {
      titles,
      motionIndex: cards.indexOf(motionCard),
      appearanceIndex: titles.indexOf("外观"),
      totalCards: cards.length,
      badge: motionCard?.querySelector(".settings-scope-badge")?.textContent?.trim() || "",
      radios,
    };
  })()`);

  assert.equal(uiMeta.motionIndex, uiMeta.totalCards - 1, "Motion preference card must be the last card in general preferences");
  assert.ok(uiMeta.motionIndex > uiMeta.appearanceIndex + 2, "Motion preference card must sit well below 外观");
  assert.equal(uiMeta.badge, "仅本机");
  assert.deepEqual(
    uiMeta.radios,
    [
      { checked: true, label: "保留所有动画" },
      { checked: false, label: "跟随系统" },
      { checked: false, label: "减少动画" },
    ],
    "Default checked option must be 保留所有动画",
  );

  const readProbeState = async () => {
    const main = await mainWin.webContents.executeJavaScript(`(() => {
      const animName = (sel) => getComputedStyle(document.querySelector(sel)).animationName;
      const busyStyle = getComputedStyle(document.querySelector("#probe-paper-busy-text"));
      const skelLineStyle = getComputedStyle(document.querySelector("#probe-chat-skeleton .chat-skeleton-line"));
      const skelBrowserStyle = getComputedStyle(document.querySelector("#probe-browser-skeleton .chat-skeleton-browser-surface"));
      const startupDotStyle = getComputedStyle(document.querySelector("#probe-startup-dot"));
      const ringEl = document.querySelector(".composer-context-ring-activity");
      return {
        motionModeAttr: document.documentElement.dataset.motionMode,
        themeAttr: document.documentElement.dataset.theme,
        prefersReduce: matchMedia("(prefers-reduced-motion: reduce)").matches,
        prefersDark: matchMedia("(prefers-color-scheme: dark)").matches,
        composerRingAnim: getComputedStyle(ringEl).animationName,
        composerRingStroke: getComputedStyle(ringEl).stroke,
        compactSpinnerAnim: animName("#probe-compact-spinner"),
        startupWrapAnim: animName("#probe-startup"),
        startupDotAnim: animName("#probe-startup-dot"),
        startupDotBg: startupDotStyle.backgroundColor,
        chatSkeletonAnim: skelLineStyle.animationName,
        chatSkeletonBgImage: skelLineStyle.backgroundImage,
        chatSkeletonBgColor: skelLineStyle.backgroundColor,
        browserSkeletonBgColor: skelBrowserStyle.backgroundColor,
        editorSkeletonAnim: animName("#probe-editor-skeleton-bar"),
        paperBusyAnim: busyStyle.animationName,
        paperBusyTextFill: busyStyle.webkitTextFillColor,
        paperBusyOpacity: busyStyle.opacity,
        updateArrowAnim: animName("#probe-update-arrow"),
        replyDotAnim: animName("#probe-reply-dot"),
      };
    })()`);

    const aux = await auxWin.webContents.executeJavaScript(`(() => ({
      prefersReduce: matchMedia("(prefers-reduced-motion: reduce)").matches,
      reactTabTransition: getComputedStyle(document.querySelector("#aux-react-tab")).transitionProperty,
      bridgeTabTransition: getComputedStyle(document.querySelector("#aux-bridge-tab")).transitionProperty,
    }))()`);

    const thirdParty = await thirdPartyView.webContents.executeJavaScript(`(() => ({
      prefersReduce: matchMedia("(prefers-reduced-motion: reduce)").matches,
      anim: getComputedStyle(document.querySelector("#site-anim")).animationName,
    }))()`);

    return { main, aux, thirdParty };
  };

  const clickMotionLabel = async (labelText) => {
    const clicked = await mainWin.webContents.executeJavaScript(`(() => {
      const inputs = Array.from(document.querySelectorAll('input[name="flops-motion-mode"]'));
      const target = inputs.find((el) => el.closest("label")?.textContent?.trim() === ${JSON.stringify(labelText)});
      if (!target) return false;
      target.click();
      return true;
    })()`);
    assert.equal(clicked, true, `Failed to click motion radio "${labelText}"`);
    await wait(120);
  };

  const clickAppearanceLabel = async (labelText) => {
    const clicked = await mainWin.webContents.executeJavaScript(`(() => {
      const inputs = Array.from(document.querySelectorAll('input[name="flops-appearance-mode"]'));
      const target = inputs.find((el) => el.closest("label")?.textContent?.trim() === ${JSON.stringify(labelText)});
      if (!target) return false;
      target.click();
      return true;
    })()`);
    assert.equal(clicked, true, `Failed to click appearance radio "${labelText}"`);
    await wait(100);
  };

  const assertDesktopMotionState = (snap, { expectReduced, expectedMode }) => {
    assert.equal(snap.main.motionModeAttr, expectedMode);
    assert.equal(
      snap.main.prefersReduce,
      expectReduced,
      `main prefersReduce mismatch for mode=${expectedMode} scenario=${SCENARIO} actualOs=${actualOsMode}`,
    );
    assert.equal(
      snap.aux.prefersReduce,
      expectReduced,
      `aux prefersReduce mismatch for mode=${expectedMode} scenario=${SCENARIO} actualOs=${actualOsMode}`,
    );
    assert.equal(
      motionCtrl.isReducedMotionEffective(),
      expectReduced,
      `main-process effective reduced motion mismatch for mode=${expectedMode} scenario=${SCENARIO} actualOs=${actualOsMode}`,
    );

    // Third-party webpage MUST ALWAYS match actual OS state (and agree with systemPreferences), regardless of desktop preference!
    assert.equal(
      snap.thirdParty.prefersReduce,
      actualOsReduced,
      `third-party webpage prefersReduce must match actualOs=${actualOsMode} (${actualOsReduced}) under mode=${expectedMode}`,
    );
    assert.equal(snap.thirdParty.anim, actualOsReduced ? "none" : "spin");

    if (expectReduced) {
      assert.equal(snap.main.composerRingAnim, "none");
      assert.notEqual(snap.main.composerRingStroke, "none", "compacting ring must stay visible under reduce");
      assert.equal(snap.main.compactSpinnerAnim, "none");
      assert.equal(snap.main.startupWrapAnim, "none");
      assert.equal(snap.main.startupDotAnim, "none");
      assert.notEqual(snap.main.startupDotBg, "rgba(0, 0, 0, 0)", "startup dots must stay visible under reduce");
      assert.equal(snap.main.chatSkeletonAnim, "none");
      assert.equal(snap.main.chatSkeletonBgImage, "none");
      assert.notEqual(snap.main.chatSkeletonBgColor, "rgba(0, 0, 0, 0)", "chat skeleton must remain visible");
      assert.notEqual(snap.main.browserSkeletonBgColor, "rgba(0, 0, 0, 0)", "browser skeleton must remain visible");
      assert.equal(snap.main.editorSkeletonAnim, "none");
      assert.equal(snap.main.paperBusyAnim, "none");
      assert.notEqual(
        snap.main.paperBusyTextFill,
        "rgba(0, 0, 0, 0)",
        "PaperEditor busy text accessibility safeguard must keep text visible (not transparent) under reduce",
      );
      assert.equal(snap.main.paperBusyOpacity, "1");
      assert.equal(snap.main.updateArrowAnim, "none");
      assert.equal(snap.main.replyDotAnim, "none");
      assert.equal(snap.aux.reactTabTransition, "none");
      assert.equal(snap.aux.bridgeTabTransition, "none");
    } else {
      assert.equal(snap.main.composerRingAnim, "context-ring-compact-spin");
      assert.equal(snap.main.compactSpinnerAnim, "context-ring-compact-spin");
      assert.equal(snap.main.startupWrapAnim, "chat-startup-enter");
      assert.equal(snap.main.startupDotAnim, "chat-startup-dot");
      assert.equal(snap.main.chatSkeletonAnim, "chat-skeleton-shimmer");
      assert.equal(snap.main.editorSkeletonAnim, "flowdoc-editor-skeleton-pulse");
      assert.equal(snap.main.paperBusyAnim, "paper-html-busy-wave-breathe");
      assert.equal(snap.main.updateArrowAnim, "desktopUpdateArrowDown");
      assert.equal(snap.main.replyDotAnim, "reply-recommendations-dot-wave");
      assert.equal(snap.aux.reactTabTransition, "transform");
      assert.equal(snap.aux.bridgeTabTransition, "transform");
    }
  };

  // State 1: Initial default "all" (even when actualOsMode === "reduce"!)
  assertDesktopMotionState(await readProbeState(), { expectReduced: false, expectedMode: "all" });

  // State 2: Switch to "跟随系统" (system)
  await clickMotionLabel("跟随系统");
  assert.equal(settings.readWindowCloseSetting().motionPreference, "system");
  assertDesktopMotionState(await readProbeState(), {
    expectReduced: actualOsReduced,
    expectedMode: "system",
  });

  // State 3: Switch to "减少动画" (reduce) — MUST reduce even when actualOsMode === "no-preference"!
  await clickMotionLabel("减少动画");
  assert.equal(settings.readWindowCloseSetting().motionPreference, "reduce");
  assertDesktopMotionState(await readProbeState(), { expectReduced: true, expectedMode: "reduce" });

  // Theme coexistence: switch to dark theme while in "reduce", then back to light while in "all"
  await clickAppearanceLabel("深色");
  let snapDark = await readProbeState();
  assert.equal(snapDark.main.themeAttr, "dark");
  assert.equal(snapDark.main.prefersDark, true);
  assertDesktopMotionState(snapDark, { expectReduced: true, expectedMode: "reduce" });

  // Switch back to "保留所有动画" while in dark theme
  await clickMotionLabel("保留所有动画");
  assert.equal(settings.readWindowCloseSetting().motionPreference, "all");
  snapDark = await readProbeState();
  assert.equal(snapDark.main.themeAttr, "dark");
  assert.equal(snapDark.main.prefersDark, true);
  assertDesktopMotionState(snapDark, { expectReduced: false, expectedMode: "all" });

  // Switch back to light theme and confirm motion stays "all"
  await clickAppearanceLabel("浅色");
  const snapLight = await readProbeState();
  assert.equal(snapLight.main.themeAttr, "light");
  assert.equal(snapLight.main.prefersDark, false);
  assertDesktopMotionState(snapLight, { expectReduced: false, expectedMode: "all" });

  // DevTools open & close resilience under "all" (especially important under actualOsMode === "reduce")
  mainWin.webContents.openDevTools({ mode: "detach" });
  await wait(550);
  assertDesktopMotionState(await readProbeState(), { expectReduced: false, expectedMode: "all" });
  mainWin.webContents.closeDevTools();
  await wait(150);
  assertDesktopMotionState(await readProbeState(), { expectReduced: false, expectedMode: "all" });

  // Simulate restart persistence: save "reduce", construct fresh controller + fresh BrowserWindow
  await clickMotionLabel("减少动画");
  assert.equal(settings.readWindowCloseSetting().motionPreference, "reduce");
  motionCtrl.destroy();
  const restartedSettings = settings.readWindowCloseSetting();
  assert.equal(restartedSettings.motionPreference, "reduce", "Restarted settings read must preserve 'reduce'");
  const restartedCtrl = createMotionPreferenceController({
    initialMode: restartedSettings.motionPreference,
    systemPreferences,
  });
  const restartWin = new BrowserWindow({
    show: false,
    width: 900,
    height: 700,
    webPreferences: { preload: preloadPath, contextIsolation: true, nodeIntegration: false },
  });
  restartedCtrl.registerWebContents(restartWin.webContents);
  await restartWin.loadFile(mainHtml);
  await wait(120);
  const restartSnap = await restartWin.webContents.executeJavaScript(`(() => ({
    prefersReduce: matchMedia("(prefers-reduced-motion: reduce)").matches,
    motionModeAttr: document.documentElement.dataset.motionMode,
    checkedLabel: Array.from(document.querySelectorAll('input[name="flops-motion-mode"]'))
      .find((el) => el.checked)?.closest("label")?.textContent?.trim() || "",
    ringAnim: getComputedStyle(document.querySelector(".composer-context-ring-activity")).animationName,
  }))()`);
  assert.equal(restartSnap.prefersReduce, true);
  assert.equal(restartSnap.motionModeAttr, "reduce");
  assert.equal(restartSnap.checkedLabel, "减少动画");
  assert.equal(restartSnap.ringAnim, "none");

  restartedCtrl.destroy();

  const report = {
    scenario: SCENARIO,
    actualOsMode,
    actualOsReduced,
    platform: process.platform,
  };
  if (process.env.FLOPS_MOTION_E2E_REPORT) {
    fs.writeFileSync(process.env.FLOPS_MOTION_E2E_REPORT, JSON.stringify(report, null, 2), "utf8");
  }

  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch (_e) {}
  console.log(
    `PASS [scenario=${SCENARIO}, actualOs=${actualOsMode}]: default/all, system, reduce, main+aux windows, 3rd-party isolation, light/dark coexistence, DevTools, restart persistence.`,
  );
  app.exit(0);
}

module.exports = {
  planMotionE2eAfterHostRun,
};

if (process.env.FLOPS_MOTION_E2E_CHILD === "1" && process.versions.electron) {
  runElectronChild().catch((err) => {
    console.error(err);
    process.exit(1);
  });
} else if (require.main === module) {
  runParentOrchestrator().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
