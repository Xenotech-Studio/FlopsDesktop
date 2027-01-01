"use strict";

/**
 * Real Electron 45 E2E verification for the zero-debugger 3-mode desktop motion preference:
 *   - Default: "all" (保留所有动画)
 *   - "system" (跟随系统)
 *   - "reduce" (减少动画)
 *
 * Host OS environment strategy (no weakened assertions, never mutates OS settings):
 *   1. Always runs `host-native` first (no Chromium motion switch) and inspects the REAL host OS
 *      `prefers-reduced-motion` state (asserting `systemPreferences.getAnimationSettings().prefersReducedMotion`
 *      agrees with untouched third-party WebContentsView AND cross-origin third-party iframe).
 *   2. If the real host OS is `no-preference`, also runs `forced-reduce` (`--force-prefers-reduced-motion`)
 *      and strictly asserts `actualOs=reduce`.
 *   3. If the real host OS is ALREADY `reduce`, explicitly reports `OS=no-preference` as UNSIMULATABLE.
 *
 * Verifies every critical requirement & independent review finding:
 *   - Zero `webContents.debugger` occupation across all 3 modes; external `debugger.attach("1.3")`,
 *     external `Emulation.setEmulatedMedia({ media: "print", features: [prefers-color-scheme: dark] })`,
 *     and external `debugger.detach()` have ZERO conflict and ZERO side effects!
 *   - Strict third-party isolation for BOTH CoBrowser `WebContentsView` AND cross-origin `<iframe src="http://127.0.0.1:<port>/">`!
 *   - Multi-window sync: mainWindow + auxWindow + real `bridge/computer-use-cursor.html` + `bridge/computer-use-border.html`!
 *   - Category-by-category animation & accessibility coverage:
 *       * Composer compaction ring, startup 3 dots, ChatSkeleton (chat & browser), DesktopUpdateCapsule, ReplyRecommendations
 *       * Read-only submodule CSS: EditorSkeleton pulse + PaperEditor busy overlay visibility guard + ref-chip__spinner
 *       * Previously uncovered animations: Welcome stage entrance (opacity:1 visible!), ConfirmDialog modal,
 *         conv-sidebar-status-spinner, thinking-block live dot, composer-executor-pill-running-dot
 *       * `animationend`-safe rules preserved: `.browser-tab--opening` (`0.001s`) & `.shortcut-focus-cue--active` (`shortcutFocusCueReducedLight`)
 *       * Real `FloatBallOrbVisual` 60fps RAF loop pauses under `reduce` and resumes under `all`!
 *       * Desktop smooth scroll (`scrollIntoView({ behavior: "smooth" })`) downgrades to `"auto"` under `reduce`!
 *   - Fault injection: read-only `settings.json` returns `{ ok: false }`, surfaces inline `role="alert"` error in SettingsTab,
 *     reverts UI radio & live `data-motion` to persisted mode!
 *   - Rapid-switch race: out-of-order slow IPC cannot overwrite newer user selection!
 *   - Zero first-frame React flash on restart with persisted `"reduce"`!
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { spawn } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");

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
import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import ${JSON.stringify(path.join(ROOT, "src/app.css"))};
import ${JSON.stringify(path.join(ROOT, "src/theme-desktop.css"))};
import ${JSON.stringify(path.join(ROOT, "src/components/ChatSkeleton.css"))};
import ${JSON.stringify(path.join(ROOT, "src/components/DesktopUpdateCapsuleIndicator.css"))};
import ${JSON.stringify(path.join(ROOT, "src/components/ReplyRecommendations.css"))};
import ${JSON.stringify(path.join(ROOT, "src/components/shortcut-focus-cue.css"))};
import ${JSON.stringify(path.join(ROOT, "src/components/unified-nav-focus.css"))};
import ${JSON.stringify(path.join(ROOT, "src/components/ConfirmDialog.css"))};
import ${JSON.stringify(path.join(ROOT, "src/components/conversation-sidebar.css"))};
import ${JSON.stringify(path.join(ROOT, "src/components/ThinkingBlock.css"))};
import ${JSON.stringify(path.join(ROOT, "src/components/ComposerExecutorPill.css"))};
import ${JSON.stringify(path.join(ROOT, "src/components/userAuth/EditProfileModal.css"))};
import ${JSON.stringify(path.join(ROOT, "src/flops-chat-ui/chat-ui.css"))};
import ${JSON.stringify(path.join(ROOT, "src/flops-chat-ui/widgets/TopBarWidgets.css"))};
import ${JSON.stringify(path.join(ROOT, "src/flowdoc-editor-core/Editor/components/editorSkeleton.css"))};
import ${JSON.stringify(path.join(ROOT, "src/flowdoc-editor-core/PaperEditor.css"))};
import ${JSON.stringify(path.join(ROOT, "src/flowdoc-editor-core/VideoPreviewSourceHint.css"))};
import ${JSON.stringify(path.join(ROOT, "src/motion-preference.css"))};
import {
  installDesktopMotionRuntime,
  normalizeMotionMode,
  readInitialMotionMode,
} from ${JSON.stringify(path.join(ROOT, "src/lib/motionPreferenceRuntime.mjs"))};
import SettingsTab from ${JSON.stringify(path.join(ROOT, "src/components/SettingsTab.jsx"))};
import ComposerContextRing from ${JSON.stringify(path.join(ROOT, "src/components/ComposerContextRing.jsx"))};
import ChatSkeleton from ${JSON.stringify(path.join(ROOT, "src/components/ChatSkeleton.jsx"))};
import FloatBallOrbVisual from ${JSON.stringify(path.join(ROOT, "deskpet-packs/orb/FloatBallOrbVisual.jsx"))};

// Track smooth-scroll behavior BEFORE runtime wraps Element.prototype.scrollIntoView
window.__observedScrollBehaviors = [];
const __origScrollIntoView = Element.prototype.scrollIntoView;
Element.prototype.scrollIntoView = function (arg) {
  window.__observedScrollBehaviors.push(arg && typeof arg === "object" ? arg.behavior : String(arg));
  return __origScrollIntoView.apply(this, arguments);
};

// Track FloatBall RAF activity cleanly (both scheduled calls and executed frame callbacks)
window.__rafScheduled = 0;
window.__rafExecuted = 0;
const __origRaf = window.requestAnimationFrame.bind(window);
window.requestAnimationFrame = function (cb) {
  window.__rafScheduled += 1;
  return __origRaf(function (ts) {
    window.__rafExecuted += 1;
    return cb(ts);
  });
};

// Install motion runtime synchronously BEFORE initial React render
const initialModeAtBoot = readInitialMotionMode(window.testApi);
const bootRuntime = installDesktopMotionRuntime(window, initialModeAtBoot);
window.testApi.onMotionPreferenceChanged((payload) => {
  if (payload && typeof payload.motionPreference === "string") {
    bootRuntime?.applyRemoteMode(payload.motionPreference, { seq: payload.seq });
  }
});
window.__firstFrameSnapshot = {
  initialModeAtBoot,
  motionModeAttr: document.documentElement.dataset.motionMode,
  motionAttr: document.documentElement.dataset.motion,
};

// Track every data-motion DOM mutation to detect any transient flicker during rapid switching
window.__motionAttrMutations = [];
new MutationObserver(() => {
  window.__motionAttrMutations.push({
    mode: document.documentElement.dataset.motionMode,
    motion: document.documentElement.dataset.motion,
  });
}).observe(document.documentElement, { attributes: true, attributeFilter: ["data-motion", "data-motion-mode"] });

const EMPTY_RUNTIME_SNAPSHOT = {};
const RUNTIME_INFO_STORE = {
  subscribe: () => () => {},
  getSnapshot: () => EMPTY_RUNTIME_SNAPSHOT,
};

const ORB_INTERACTION = {
  isHovered: false,
  isPressed: false,
  isDragging: false,
  dirX: 0,
  dirY: 0,
  normalizedDragSpeed: 0,
};

function Harness() {
  const [appearanceMode, setAppearanceMode] = useState("light");
  const [motionMode, setMotionMode] = useState(() => readInitialMotionMode(window.testApi));
  const [motionError, setMotionError] = useState("");
  const reqSeqRef = useRef(0);

  if (!window.__firstReactRenderMotionMode) {
    window.__firstReactRenderMotionMode = motionMode;
  }

  useEffect(() => {
    window.testApi.getAppearance().then((r) => {
      if (r?.appearance) setAppearanceMode(r.appearance);
    });
  }, []);

  useEffect(() => {
    const rt = installDesktopMotionRuntime(window, motionMode);
    if (!rt) return undefined;
    return rt.subscribe(({ mode }) => {
      setMotionMode(normalizeMotionMode(mode));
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

  const onAppearanceModeChange = async (mode) => {
    setAppearanceMode(mode);
    const res = await window.testApi.setAppearance({ appearance: mode });
    if (res?.appearance) setAppearanceMode(res.appearance);
  };

  const onMotionModeChange = async (mode) => {
    const next = normalizeMotionMode(mode);
    const prev = normalizeMotionMode(motionMode);
    const seq = ++reqSeqRef.current;
    const rt = installDesktopMotionRuntime(window, next);
    const endLocal = rt ? rt.beginLocalUpdate(next) : () => {};
    setMotionError("");
    setMotionMode(next);
    try {
      const res = await window.testApi.setMotionPreference({ motionPreference: next });
      if (seq !== reqSeqRef.current) { endLocal(); return; }
      if (res && res.stale) { endLocal(); return; }
      if (res && res.ok === false) {
        const fallback = normalizeMotionMode(res.motionPreference || prev);
        setMotionMode(fallback);
        endLocal(fallback);
        setMotionError(res.error || "保存动画偏好设置失败");
        return;
      }
      if (res && typeof res.motionPreference === "string") {
        const confirmed = normalizeMotionMode(res.motionPreference);
        setMotionMode(confirmed);
        endLocal(confirmed);
        return;
      }
      endLocal();
    } catch (err) {
      if (seq !== reqSeqRef.current) { endLocal(); return; }
      const fallback = readInitialMotionMode(window.testApi);
      setMotionMode(fallback);
      endLocal(fallback);
      setMotionError(err?.message || "保存动画偏好设置失败");
    }
  };

  const iframeUrl = window.__thirdPartyIframeUrl || "";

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
        <span className="ref-chip__spinner" id="probe-ref-spinner" />
        <div className="desktop-update-ring is-downloading" id="probe-update-ring">
          <span className="desktop-update-ring__arrow desktop-update-ring__arrow--down" id="probe-update-arrow" />
        </div>
        <div className="reply-recommendations" data-entering="true" data-scroll-hidden="false" id="probe-reply-recs">
          <span className="reply-recommendations__dot" id="probe-reply-dot" />
        </div>

        {/* Welcome stage 7 entrance animations */}
        <div className="chat-empty-stage chat-empty-stage--enter" id="probe-welcome-stage">
          <h1 className="welcome-title" id="probe-welcome-title">Welcome</h1>
          <p className="welcome-subtitle" id="probe-welcome-subtitle">Subtitle</p>
          <div className="composer-empty-row" id="probe-welcome-composer-row">
            <div className="composer-pill" id="probe-welcome-pill" />
          </div>
        </div>

        {/* Previously uncovered categories: modals, sidebar spinners, thinking dot, executor pill */}
        <div className="confirm-dialog-overlay" id="probe-confirm-overlay" style={{ position: "static" }}>
          <div className="confirm-dialog-modal" id="probe-confirm-modal">Confirm</div>
        </div>
        <span className="conv-sidebar-status-spinner" id="probe-sidebar-spinner" />
        <div className="thinking-block live" id="probe-thinking-block">
          <span className="thinking-block-label" id="probe-thinking-label">Thinking</span>
        </div>
        <span className="composer-executor-pill-running-dot" id="probe-executor-dot" />
        {/* P1-2 regression probes: EditProfileModal spinner, VideoPreviewSourceHint spinner, TopBarWidgets transitions, dark active focus settle */}
        <span className="user-system-edit-profile-avatar-spinner" id="probe-avatar-spinner" />
        <span className="attachment-preview-video-placeholder-spinner" id="probe-video-spinner" />
        <div className="topbar-perf-pill" id="probe-topbar-pill">
          <div className="topbar-perf-ring"><svg className="topbar-perf-ring__svg"><circle className="topbar-perf-ring__progress" id="probe-topbar-progress" /></svg></div>
        </div>
        <div className="conversation-bar">
          <div className="conversation-tab is-active" data-global-tab-nav-settle="true" id="probe-dark-nav-settle">ActiveTab</div>
        </div>

        {/* animationend-safe rules */}
        <div className="cobrowser-bar">
          <div className="browser-tab browser-tab--opening" id="probe-tab-opening">Tab</div>
        </div>
        <div className="shortcut-focus-cue--active" id="probe-focus-cue">Focus</div>

        {/* Real FloatBallOrbVisual component */}
        <div id="probe-floatball-wrap" style={{ width: 64, height: 64 }}>
          <FloatBallOrbVisual interaction={ORB_INTERACTION} />
        </div>

        {/* Smooth scroll probe */}
        <div id="probe-scroll-target">ScrollTarget</div>

        {/* Cross-origin third-party iframe (must stay 100% isolated from desktop motion preference!) */}
        {iframeUrl ? <iframe id="probe-third-party-iframe" src={iframeUrl} width="120" height="40" /> : null}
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
        motionError={motionError}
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
          [path.join(ROOT, "src/flops-chat-ui/index.js") + "$"]: noopStub,
          [path.join(ROOT, "src/flops-chat-ui") + "$"]: noopStub,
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

function startThirdPartyServer() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><style>
        .site-anim { animation: spin 1s linear infinite; }
        @keyframes spin { from { opacity: 1; } to { opacity: 0.5; } }
        @media (prefers-reduced-motion: reduce) { .site-anim { animation: none; } }
      </style></head><body>
        <div class="site-anim" id="site-anim">3rd</div>
        <script>
          window.addEventListener("message", (ev) => {
            if (ev.data === "probe-motion") {
              ev.source.postMessage({
                type: "third-party-iframe-motion",
                prefersReduce: matchMedia("(prefers-reduced-motion: reduce)").matches,
                anim: getComputedStyle(document.querySelector("#site-anim")).animationName,
              }, "*");
            }
          });
        </script>
      </body></html>`);
    });
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      resolve({
        server: srv,
        url: `http://127.0.0.1:${addr.port}/third-party`,
      });
    });
  });
}

async function runParentOrchestrator() {
  const electronPath = require("electron");
  const requireBothOsModes =
    process.argv.includes("--require-both-os-modes") ||
    process.env.FLOPS_MOTION_E2E_REQUIRE_BOTH === "1";

  const sharedTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-motion-e2e-shared-"));
  const { server, url: thirdPartyUrl } = await startThirdPartyServer();
  try {
    const bundlePath = await buildFixtureBundle(sharedTmpDir);

    const runScenario = (scenario) =>
      new Promise((resolve, reject) => {
        const reportPath = path.join(sharedTmpDir, `report-${scenario}.json`);
        const childTmpDir = path.join(sharedTmpDir, `child-${scenario}`);
        fs.mkdirSync(childTmpDir, { recursive: true });
        const child = spawn(electronPath, [__filename], {
          cwd: ROOT,
          env: {
            ...process.env,
            FLOPS_MOTION_E2E_CHILD: "1",
            FLOPS_MOTION_E2E_SCENARIO: scenario,
            FLOPS_MOTION_E2E_BUNDLE: bundlePath,
            FLOPS_MOTION_E2E_REPORT: reportPath,
            FLOPS_MOTION_E2E_CHILD_TMP: childTmpDir,
            FLOPS_MOTION_E2E_THIRD_PARTY_URL: thirdPartyUrl,
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          try { child.kill("SIGKILL"); } catch (_e) {}
        }, 45000);
        child.stdout.on("data", (chunk) => process.stdout.write(chunk));
        child.stderr.on("data", (chunk) => process.stderr.write(chunk));
        child.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.once("close", (code, signal) => {
          clearTimeout(timer);
          try {
            assert.equal(timedOut, false, `Electron child timed out for scenario "${scenario}"`);
            assert.equal(
              code,
              0,
              `Electron child failed for scenario "${scenario}" (status=${code}, signal=${signal})`,
            );
            assert.ok(fs.existsSync(reportPath), `Electron child did not write report for scenario "${scenario}"`);
            resolve(JSON.parse(fs.readFileSync(reportPath, "utf8")));
          } catch (err) {
            reject(err);
          }
        });
      });

    const hostReport = await runScenario("host-native");
    const plan = planMotionE2eAfterHostRun({
      hostActualOsMode: hostReport.actualOsMode,
      requireBothOsModes,
    });

    const executedReports = [hostReport];
    if (plan.runForcedReduce) {
      const reduceReport = await runScenario("forced-reduce");
      assert.equal(reduceReport.actualOsMode, "reduce");
      executedReports.push(reduceReport);
    }

    for (const item of plan.unsimulatable) {
      console.log(`UNSIMULATABLE [OS=${item.osMode}]: ${item.reason}`);
    }

    const verifiedLabel = executedReports.map((r) => `${r.actualOsMode}(${r.scenario})`).join(",");
    const unsimulatableLabel =
      plan.unsimulatable.length > 0 ? plan.unsimulatable.map((u) => u.osMode).join(",") : "none";
    console.log(`SUMMARY: hostOs=${plan.hostOsMode} verified=${verifiedLabel} unsimulatable=${unsimulatableLabel}`);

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
    try { server.close(); } catch (_e) {}
    try { fs.rmSync(sharedTmpDir, { recursive: true, force: true }); } catch (_e) {}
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

  const tmpDir = process.env.FLOPS_MOTION_E2E_CHILD_TMP
    ? process.env.FLOPS_MOTION_E2E_CHILD_TMP
    : fs.mkdtempSync(path.join(os.tmpdir(), `flops-motion-e2e-${SCENARIO}-`));
  fs.mkdirSync(tmpDir, { recursive: true });
  const userDataDir = path.join(tmpDir, "userData");
  fs.mkdirSync(userDataDir, { recursive: true });
  app.setPath("userData", userDataDir);
  if (process.platform === "darwin" && app.dock) {
    try { app.dock.hide(); } catch (_e) {}
  }

  const settingsFile = path.join(userDataDir, "settings.json");
  // Seed legacy settings.json WITHOUT motionPreference to verify old-user upgrade default ("all")
  fs.writeFileSync(
    settingsFile,
    JSON.stringify({ appearance: "light", destroyWindowOnClose: false }, null, 2),
    "utf8",
  );

  const settings = require(path.join(ROOT, "main/settings.js"));
  const { createMotionPreferenceController } = require(path.join(ROOT, "main/motionPreference.js"));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  await app.whenReady();

  const bundlePath = process.env.FLOPS_MOTION_E2E_BUNDLE || (await buildFixtureBundle(tmpDir));
  const thirdPartyUrl = process.env.FLOPS_MOTION_E2E_THIRD_PARTY_URL || "";

  // 1. Legacy settings.json defaults to "all"
  const initialSettings = settings.readWindowCloseSetting();
  assert.equal(initialSettings.motionPreference, "all", "Legacy settings.json must default to 'all'");
  assert.equal(initialSettings.appearance, "light");

  // 2. Inspect actual OS animation preference
  const animSettings = systemPreferences.getAnimationSettings?.();
  assert.equal(typeof animSettings?.prefersReducedMotion, "boolean");
  const actualOsReduced = Boolean(animSettings.prefersReducedMotion);
  const actualOsMode = actualOsReduced ? "reduce" : "no-preference";
  if (SCENARIO === "forced-reduce" || SIMULATE_HOST_REDUCE) {
    assert.equal(actualOsReduced, true);
  }

  const motionCtrl = createMotionPreferenceController({
    initialMode: initialSettings.motionPreference,
    systemPreferences,
  });

  // Wire identical IPC semantics as main/ipcHandlers.js (sync getter + strict write + readback + serialized queue)
  let artificialFirstDelayMs = 0;
  let motionWriteSeq = 0;
  let motionWriteQueue = Promise.resolve();

  ipcMain.on("core:settings:getMotionPreferenceSync", (event) => {
    event.returnValue = {
      motionPreference: settings.normalizeMotionMode(settings.readWindowCloseSetting().motionPreference),
    };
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
    const reqSeq = ++motionWriteSeq;
    const delayThis = artificialFirstDelayMs;
    artificialFirstDelayMs = 0;
    const task = motionWriteQueue.then(async () => {
      if (delayThis > 0) await wait(delayThis);
      if (reqSeq !== motionWriteSeq) {
        return {
          ok: true,
          stale: true,
          seq: reqSeq,
          motionPreference: settings.normalizeMotionMode(settings.readWindowCloseSetting().motionPreference),
        };
      }
      const previous = settings.normalizeMotionMode(settings.readWindowCloseSetting().motionPreference);
      try {
        settings.writeWindowCloseSettingStrict({ motionPreference: next });
        const persisted = settings.normalizeMotionMode(settings.readWindowCloseSetting().motionPreference);
        if (persisted !== next) throw new Error("readback mismatch");
      } catch (err) {
        return {
          ok: false,
          seq: reqSeq,
          motionPreference: previous,
          error: `无法保存动画偏好设置：${err.message}`,
        };
      }
      const applyRes = await motionCtrl.setMode(next);
      if (!applyRes.ok) {
        return {
          ok: false,
          seq: reqSeq,
          persisted: true,
          motionPreference: next,
          failedCount: applyRes.failedCount,
          error: applyRes.error || "apply failed",
        };
      }
      return { ok: true, seq: reqSeq, motionPreference: next };
    });
    motionWriteQueue = task.catch(() => {});
    return task;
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
  getMotionPreferenceSync: () => ipcRenderer.sendSync("core:settings:getMotionPreferenceSync"),
  getMotionPreference: () => ipcRenderer.invoke("core:settings:getMotionPreference"),
  setMotionPreference: (p) => ipcRenderer.invoke("core:settings:setMotionPreference", p),
  onMotionPreferenceChanged: (cb) => {
    const fn = (_e, data) => cb(data);
    ipcRenderer.on("core:settings:motionPreferenceChanged", fn);
    return () => ipcRenderer.removeListener("core:settings:motionPreferenceChanged", fn);
  },
});
`,
    "utf8",
  );

  const mainHtml = path.join(tmpDir, "main.html");
  fs.writeFileSync(
    mainHtml,
    `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script>window.__thirdPartyIframeUrl = ${JSON.stringify(thirdPartyUrl)};</script><script src="${pathToFileURL(bundlePath).href}"></script></body></html>`,
    "utf8",
  );

  // Main desktop window: matches production backgroundThrottling: false, plus invisible non-focusing
  // showInactive() (opacity: 0, focusable: false, skipTaskbar: true) so Windows DWM ticks RAF cleanly
  // without ever stealing focus or appearing visibly on screen.
  const mainWin = new BrowserWindow({
    show: false,
    opacity: 0,
    focusable: false,
    skipTaskbar: true,
    width: 1000,
    height: 760,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  try { mainWin.setIgnoreMouseEvents(true); } catch (_e) {}
  motionCtrl.registerWebContents(mainWin.webContents);

  // Auxiliary desktop window (loading real AuxWorkspaceWindowRoot.css + bridge/aux-workspace-window.css)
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
    webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  motionCtrl.registerWebContents(auxWin.webContents);

  // Real Computer Use cursor overlay window (previously missed in Finding #4!)
  const cursorWin = new BrowserWindow({
    show: false,
    width: 400,
    height: 300,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
  });
  motionCtrl.registerWebContents(cursorWin.webContents);

  // Real Computer Use border overlay window
  const borderWin = new BrowserWindow({
    show: false,
    width: 400,
    height: 300,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
  });
  motionCtrl.registerWebContents(borderWin.webContents);

  // Third-party webpage WebContentsView (NEVER registered!)
  const thirdPartyView = new WebContentsView({
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  mainWin.contentView.addChildView(thirdPartyView);
  thirdPartyView.setBounds({ x: 0, y: 0, width: 100, height: 100 });

  await Promise.all([
    mainWin.loadFile(mainHtml),
    auxWin.loadFile(auxHtml),
    cursorWin.loadFile(path.join(ROOT, "bridge/computer-use-cursor.html")),
    borderWin.loadFile(path.join(ROOT, "bridge/computer-use-border.html")),
    thirdPartyView.webContents.loadURL(thirdPartyUrl),
  ]);
  try { mainWin.showInactive(); } catch (_e) {}
  await wait(160);

  // Seed cursorWin operating frame & activate borderWin to verify real CSS animation rules
  await Promise.all([
    cursorWin.webContents.executeJavaScript(`(() => {
      const f = document.createElement("div");
      f.id = "probe-cu-frame";
      f.className = "session-window-frame phase-operating";
      document.body.appendChild(f);
    })()`),
    borderWin.webContents.executeJavaScript(`(() => {
      document.documentElement.dataset.active = "1";
    })()`),
  ]);

  // Assert ZERO debugger occupation on ALL desktop windows!
  assert.equal(mainWin.webContents.debugger.isAttached(), false, "mainWindow debugger must NOT be occupied");
  assert.equal(auxWin.webContents.debugger.isAttached(), false, "auxWindow debugger must NOT be occupied");
  assert.equal(cursorWin.webContents.debugger.isAttached(), false, "cursorWindow debugger must NOT be occupied");
  assert.equal(borderWin.webContents.debugger.isAttached(), false, "borderWindow debugger must NOT be occupied");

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
      motionIndex: cards.indexOf(motionCard),
      appearanceIndex: titles.indexOf("外观"),
      totalCards: cards.length,
      badge: motionCard?.querySelector(".settings-scope-badge")?.textContent?.trim() || "",
      radios,
    };
  })()`);

  assert.equal(uiMeta.motionIndex, uiMeta.totalCards - 1);
  assert.ok(uiMeta.motionIndex > uiMeta.appearanceIndex + 2);
  assert.equal(uiMeta.badge, "仅本机");
  assert.deepEqual(uiMeta.radios, [
    { checked: true, label: "保留所有动画" },
    { checked: false, label: "跟随系统" },
    { checked: false, label: "减少动画" },
  ]);

  const readProbeState = async () => {
    const main = await mainWin.webContents.executeJavaScript(`(async () => {
      const animName = (sel) => getComputedStyle(document.querySelector(sel)).animationName;
      const busyStyle = getComputedStyle(document.querySelector("#probe-paper-busy-text"));
      const skelLineStyle = getComputedStyle(document.querySelector("#probe-chat-skeleton .chat-skeleton-line"));
      const skelBrowserStyle = getComputedStyle(document.querySelector("#probe-browser-skeleton .chat-skeleton-browser-surface"));
      const startupDotStyle = getComputedStyle(document.querySelector("#probe-startup-dot"));
      const ringEl = document.querySelector(".composer-context-ring-activity");
      const welcomeTitleStyle = getComputedStyle(document.querySelector("#probe-welcome-title"));
      const thinkingDotStyle = getComputedStyle(document.querySelector("#probe-thinking-label"), "::after");
      const tabOpeningStyle = getComputedStyle(document.querySelector("#probe-tab-opening"));

      // Probe smooth scroll behavior interception
      window.__observedScrollBehaviors = [];
      document.querySelector("#probe-scroll-target").scrollIntoView({ behavior: "smooth", block: "center" });
      const lastScrollBehavior = window.__observedScrollBehaviors.at(-1);

      // Probe cross-origin third-party iframe via postMessage
      const iframeMotion = await new Promise((resolve) => {
        const iframe = document.querySelector("#probe-third-party-iframe");
        if (!iframe || !iframe.contentWindow) return resolve(null);
        const timer = setTimeout(() => resolve({ timedOut: true }), 1500);
        const onMsg = (ev) => {
          if (ev.data && ev.data.type === "third-party-iframe-motion") {
            clearTimeout(timer);
            window.removeEventListener("message", onMsg);
            resolve(ev.data);
          }
        };
        window.addEventListener("message", onMsg);
        iframe.contentWindow.postMessage("probe-motion", "*");
      });

      return {
        motionModeAttr: document.documentElement.dataset.motionMode,
        motionAttr: document.documentElement.dataset.motion,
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
        refSpinnerAnim: animName("#probe-ref-spinner"),
        updateArrowAnim: animName("#probe-update-arrow"),
        replyDotAnim: animName("#probe-reply-dot"),
        welcomeTitleAnim: welcomeTitleStyle.animationName,
        welcomeTitleOpacity: welcomeTitleStyle.opacity,
        confirmModalAnim: animName("#probe-confirm-modal"),
        sidebarSpinnerAnim: animName("#probe-sidebar-spinner"),
        thinkingDotAnim: thinkingDotStyle.animationName,
        executorDotAnim: animName("#probe-executor-dot"),
        avatarSpinnerAnim: animName("#probe-avatar-spinner"),
        videoSpinnerAnim: animName("#probe-video-spinner"),
        topbarPillTransition: getComputedStyle(document.querySelector("#probe-topbar-pill")).transitionProperty,
        topbarProgressTransition: getComputedStyle(document.querySelector("#probe-topbar-progress")).transitionProperty,
        darkNavSettleAnim: animName("#probe-dark-nav-settle"),
        tabOpeningDuration: tabOpeningStyle.animationDuration,
        focusCueAnim: animName("#probe-focus-cue"),
        floatBallReducedAttr: document.querySelector("#probe-floatball-wrap .float-orb-stack")?.dataset?.reducedMotion,
        lastScrollBehavior,
        iframeMotion,
        motionErrorText: document.querySelector('[data-settings-card="motion-preference"] .settings-error')?.textContent?.trim() || "",
      };
    })()`);

    const aux = await auxWin.webContents.executeJavaScript(`(() => ({
      motionModeAttr: document.documentElement.dataset.motionMode,
      motionAttr: document.documentElement.dataset.motion,
      prefersReduce: matchMedia("(prefers-reduced-motion: reduce)").matches,
      reactTabTransition: getComputedStyle(document.querySelector("#aux-react-tab")).transitionProperty,
      bridgeTabTransition: getComputedStyle(document.querySelector("#aux-bridge-tab")).transitionProperty,
    }))()`);

    const cursor = await cursorWin.webContents.executeJavaScript(`(() => ({
      motionAttr: document.documentElement.dataset.motion,
      frameAnim: getComputedStyle(document.querySelector("#probe-cu-frame")).animationName,
      cursorTransition: getComputedStyle(document.querySelector("#ai-cursor")).transitionProperty,
    }))()`);

    const border = await borderWin.webContents.executeJavaScript(`(() => ({
      motionAttr: document.documentElement.dataset.motion,
      edgeAnim: getComputedStyle(document.querySelector(".edge-glow")).animationName,
    }))()`);

    const thirdPartyViewState = await thirdPartyView.webContents.executeJavaScript(`(() => ({
      prefersReduce: matchMedia("(prefers-reduced-motion: reduce)").matches,
      anim: getComputedStyle(document.querySelector("#site-anim")).animationName,
    }))()`);

    return { main, aux, cursor, border, thirdPartyViewState };
  };

  const clickMotionLabel = async (labelText, settleMs = 120) => {
    const clicked = await mainWin.webContents.executeJavaScript(`(() => {
      const inputs = Array.from(document.querySelectorAll('input[name="flops-motion-mode"]'));
      const target = inputs.find((el) => el.closest("label")?.textContent?.trim() === ${JSON.stringify(labelText)});
      if (!target) return false;
      target.click();
      return true;
    })()`);
    assert.equal(clicked, true, `Failed to click motion radio "${labelText}"`);
    if (settleMs > 0) await wait(settleMs);
  };

  const clickAppearanceLabel = async (labelText) => {
    const clicked = await mainWin.webContents.executeJavaScript(`(() => {
      const inputs = Array.from(document.querySelectorAll('input[name="flops-appearance-mode"]'));
      const target = inputs.find((el) => el.closest("label")?.textContent?.trim() === ${JSON.stringify(labelText)});
      if (!target) return false;
      target.click();
      return true;
    })()`);
    assert.equal(clicked, true);
    await wait(100);
  };

  const assertDesktopMotionState = (snap, { expectReduced, expectedMode }) => {
    const expectedMotionAttr = expectReduced ? "reduce" : "full";
    assert.equal(snap.main.motionModeAttr, expectedMode);
    assert.equal(snap.main.motionAttr, expectedMotionAttr);
    assert.equal(snap.main.prefersReduce, expectReduced);
    assert.equal(snap.aux.motionModeAttr, expectedMode);
    assert.equal(snap.aux.motionAttr, expectedMotionAttr);
    assert.equal(snap.aux.prefersReduce, expectReduced);
    assert.equal(snap.cursor.motionAttr, expectedMotionAttr);
    assert.equal(snap.border.motionAttr, expectedMotionAttr);
    assert.equal(motionCtrl.isReducedMotionEffective(), expectReduced);

    // BOTH third-party WebContentsView AND cross-origin third-party iframe MUST ALWAYS match actual OS state!
    assert.equal(snap.thirdPartyViewState.prefersReduce, actualOsReduced, "3rd-party WebContentsView leaked!");
    assert.equal(snap.thirdPartyViewState.anim, actualOsReduced ? "none" : "spin");
    assert.ok(snap.main.iframeMotion && !snap.main.iframeMotion.timedOut, "cross-origin iframe did not respond");
    assert.equal(
      snap.main.iframeMotion.prefersReduce,
      actualOsReduced,
      `cross-origin third-party iframe prefersReduce leaked under desktop mode=${expectedMode}!`,
    );
    assert.equal(snap.main.iframeMotion.anim, actualOsReduced ? "none" : "spin");

    // Smooth scroll interception
    assert.equal(snap.main.lastScrollBehavior, expectReduced ? "auto" : "smooth");
    // FloatBallOrbVisual reduced state
    assert.equal(snap.main.floatBallReducedAttr, expectReduced ? "1" : "0");

    if (expectReduced) {
      assert.equal(snap.main.composerRingAnim, "none");
      assert.notEqual(snap.main.composerRingStroke, "none");
      assert.equal(snap.main.compactSpinnerAnim, "none");
      assert.equal(snap.main.startupWrapAnim, "none");
      assert.equal(snap.main.startupDotAnim, "none");
      assert.notEqual(snap.main.startupDotBg, "rgba(0, 0, 0, 0)");
      assert.equal(snap.main.chatSkeletonAnim, "none");
      assert.equal(snap.main.chatSkeletonBgImage, "none");
      assert.notEqual(snap.main.chatSkeletonBgColor, "rgba(0, 0, 0, 0)");
      assert.notEqual(snap.main.browserSkeletonBgColor, "rgba(0, 0, 0, 0)");
      assert.equal(snap.main.editorSkeletonAnim, "none");
      assert.equal(snap.main.paperBusyAnim, "none");
      assert.notEqual(snap.main.paperBusyTextFill, "rgba(0, 0, 0, 0)");
      assert.equal(snap.main.paperBusyOpacity, "1");
      assert.equal(snap.main.refSpinnerAnim, "none");
      assert.equal(snap.main.updateArrowAnim, "none");
      assert.equal(snap.main.replyDotAnim, "none");
      // Newly covered categories: welcome stage (visible!), modals, spinners, dots, cursor/border
      assert.equal(snap.main.welcomeTitleAnim, "none");
      assert.equal(snap.main.welcomeTitleOpacity, "1", "welcome title must stay visible when entrance animation is disabled");
      assert.equal(snap.main.confirmModalAnim, "none");
      assert.equal(snap.main.sidebarSpinnerAnim, "none");
      assert.equal(snap.main.thinkingDotAnim, "none");
      assert.equal(snap.main.executorDotAnim, "none");
      // P1-2 verified fixes
      assert.equal(snap.main.avatarSpinnerAnim, "none", "EditProfileModal avatar spinner must stop under reduce");
      assert.equal(snap.main.videoSpinnerAnim, "none", "VideoPreviewSourceHint spinner must stop under reduce");
      assert.equal(snap.main.topbarPillTransition, "none");
      assert.equal(snap.main.topbarProgressTransition, "none");
      assert.equal(snap.main.darkNavSettleAnim, "none", "dark active nav focus settle must stop under reduce");
      // animationend-safe rules preserved!
      assert.equal(snap.main.tabOpeningDuration, "0.001s", "browser-tab--opening must keep 1ms for animationend");
      assert.equal(
        snap.main.focusCueAnim,
        snap.main.themeAttr === "dark" ? "shortcutFocusCueReducedDark" : "shortcutFocusCueReducedLight",
        "shortcut-focus-cue must keep theme-aware reduced cue",
      );
      // Aux & Computer Use windows
      assert.equal(snap.aux.reactTabTransition, "none");
      assert.equal(snap.aux.bridgeTabTransition, "none");
      assert.equal(snap.cursor.frameAnim, "none");
      assert.equal(snap.cursor.cursorTransition, "none");
      assert.equal(snap.border.edgeAnim, "none");
    } else {
      assert.equal(snap.main.composerRingAnim, "context-ring-compact-spin");
      assert.equal(snap.main.compactSpinnerAnim, "context-ring-compact-spin");
      assert.equal(snap.main.startupWrapAnim, "chat-startup-enter");
      assert.equal(snap.main.startupDotAnim, "chat-startup-dot");
      assert.equal(snap.main.chatSkeletonAnim, "chat-skeleton-shimmer");
      assert.equal(snap.main.editorSkeletonAnim, "flowdoc-editor-skeleton-pulse");
      assert.equal(snap.main.paperBusyAnim, "paper-html-busy-wave-breathe");
      assert.equal(snap.main.refSpinnerAnim, "ref-chip-spin");
      assert.equal(snap.main.updateArrowAnim, "desktopUpdateArrowDown");
      assert.equal(snap.main.replyDotAnim, "reply-recommendations-dot-wave");
      assert.equal(snap.main.welcomeTitleAnim, "welcomeTitleIn");
      assert.equal(snap.main.confirmModalAnim, "slideUp");
      assert.equal(snap.main.sidebarSpinnerAnim, "conv-sidebar-status-spin");
      assert.equal(snap.main.thinkingDotAnim, "thinking-block-pulse");
      assert.equal(snap.main.executorDotAnim, "composer-executor-pulse");
      // P1-2 verified fixes under full motion (including OS=reduce + desktop=all!)
      assert.equal(snap.main.avatarSpinnerAnim, "user-system-edit-profile-spin");
      assert.equal(snap.main.videoSpinnerAnim, "vpsh-spin");
      assert.notEqual(snap.main.topbarPillTransition, "none", "TopBarWidgets pill transition must restore under OS=reduce + all");
      assert.notEqual(snap.main.topbarProgressTransition, "none", "TopBarWidgets progress transition must restore under OS=reduce + all");
      assert.equal(
        snap.main.darkNavSettleAnim,
        snap.main.themeAttr === "dark" ? "navFocusRingSettleActiveDark" : "navFocusRingSettleActiveDarkLight",
      );
      assert.equal(snap.aux.reactTabTransition, "transform");
      assert.equal(snap.aux.bridgeTabTransition, "transform");
      assert.equal(snap.cursor.frameAnim, "frame-operating-pulse");
      assert.equal(snap.border.edgeAnim, "edge-breathe");
    }
  };

  const waitForRafAdvance = async (minFrames = 2, timeoutMs = 1500) => {
    const start = await mainWin.webContents.executeJavaScript("({ s: window.__rafScheduled, e: window.__rafExecuted })");
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await wait(25);
      const cur = await mainWin.webContents.executeJavaScript("({ s: window.__rafScheduled, e: window.__rafExecuted })");
      if (cur.e - start.e >= minFrames && cur.s - start.s >= minFrames) {
        return { deltaScheduled: cur.s - start.s, deltaExecuted: cur.e - start.e };
      }
    }
    const end = await mainWin.webContents.executeJavaScript("({ s: window.__rafScheduled, e: window.__rafExecuted })");
    assert.fail(
      `FloatBallOrbVisual RAF loop did not advance >= ${minFrames} frames within ${timeoutMs}ms (scheduled +${end.s - start.s}, executed +${end.e - start.e})`,
    );
  };

  // State 1: Initial default "all"
  assertDesktopMotionState(await readProbeState(), { expectReduced: false, expectedMode: "all" });

  // P1-1 Real Chromium matchMedia verification: zero unbounded leak + instanceof MediaQueryList + {once,signal,handleEvent} + PRM grammar
  const mmProof = await mainWin.webContents.executeJavaScript(`(() => {
    const beforeReads = window.__flopsMotion.getActiveMatchMediaListenerCount();
    for (let i = 0; i < 1000; i += 1) {
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    }
    const afterReads = window.__flopsMotion.getActiveMatchMediaListenerCount();
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const isInstance = mq instanceof MediaQueryList;
    const boolInitial = window.matchMedia("(prefers-reduced-motion)").matches;
    const screenInitial = window.matchMedia("screen and (prefers-reduced-motion: reduce)").matches;

    window.__mmVerify = { once: 0, sig: 0, obj: 0, ac: new AbortController(), mq };
    mq.addEventListener("change", () => { window.__mmVerify.once += 1; }, { once: true });
    mq.addEventListener("change", () => { window.__mmVerify.sig += 1; }, { signal: window.__mmVerify.ac.signal });
    mq.addEventListener("change", { handleEvent() { window.__mmVerify.obj += 1; } });
    window.__mmVerify.ac.abort();
    return { beforeReads, afterReads, isInstance, boolInitial, screenInitial };
  })()`);
  assert.equal(mmProof.afterReads, mmProof.beforeReads, "1000 matchMedia reads must not leak any listeners");
  assert.equal(mmProof.isInstance, true, "managed MQL must preserve instanceof MediaQueryList");
  assert.equal(mmProof.boolInitial, false);
  assert.equal(mmProof.screenInitial, false);

  // Verify FloatBallOrbVisual 60fps RAF loop ticks actively under "all"
  await waitForRafAdvance(2, 1500);

  // State 2: Switch to "跟随系统" (system)
  await clickMotionLabel("跟随系统");
  assert.equal(settings.readWindowCloseSetting().motionPreference, "system");
  assertDesktopMotionState(await readProbeState(), { expectReduced: actualOsReduced, expectedMode: "system" });

  // State 3: Switch to "减少动画" (reduce)
  await clickMotionLabel("减少动画");
  assert.equal(settings.readWindowCloseSetting().motionPreference, "reduce");
  assertDesktopMotionState(await readProbeState(), { expectReduced: true, expectedMode: "reduce" });

  // Verify FloatBallOrbVisual 60fps RAF loop STOPS completely under "reduce"!
  await wait(50);
  const rafBeforeReduce = await mainWin.webContents.executeJavaScript("({ s: window.__rafScheduled, e: window.__rafExecuted })");
  await wait(140);
  const rafAfterReduce = await mainWin.webContents.executeJavaScript("({ s: window.__rafScheduled, e: window.__rafExecuted })");
  assert.equal(rafAfterReduce.s, rafBeforeReduce.s, "FloatBallOrbVisual must not schedule new RAF frames under 'reduce'");
  assert.equal(rafAfterReduce.e, rafBeforeReduce.e, "FloatBallOrbVisual must not execute RAF frames under 'reduce'");

  // Verify P1-1 real Chromium { once, signal, handleEvent } & extended PRM grammar after reduce
  const mmAfterReduce = await mainWin.webContents.executeJavaScript(`({
    once: window.__mmVerify.once,
    sig: window.__mmVerify.sig,
    obj: window.__mmVerify.obj,
    boolMatches: window.matchMedia("(prefers-reduced-motion)").matches,
    screenMatches: window.matchMedia("screen and (prefers-reduced-motion: reduce)").matches,
  })`);
  assert.equal(mmAfterReduce.once, 1, "{ once: true } must fire once");
  assert.equal(mmAfterReduce.sig, 0, "aborted { signal } must fire 0 times");
  assert.ok(mmAfterReduce.obj >= 1, "{ handleEvent } listener must fire");
  assert.equal(mmAfterReduce.boolMatches, true, "(prefers-reduced-motion) must match under reduce");
  assert.equal(mmAfterReduce.screenMatches, true, "screen and (prefers-reduced-motion: reduce) must match under reduce");

  // Finding #2 Proof: External debugger attach + Emulation.setEmulatedMedia (print + dark) + detach
  // MUST work with ZERO error and ZERO mutual clobbering across motion switches!
  mainWin.webContents.debugger.attach("1.3");
  await mainWin.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", {
    media: "print",
    features: [{ name: "prefers-color-scheme", value: "dark" }],
  });
  await clickMotionLabel("保留所有动画");
  const extCheck1 = await mainWin.webContents.executeJavaScript(`({
    isPrint: matchMedia("print").matches,
    isDark: matchMedia("(prefers-color-scheme: dark)").matches,
    motionAttr: document.documentElement.dataset.motion,
  })`);
  assert.equal(extCheck1.isPrint, true, "External CDP media='print' must NOT be clobbered by motion switch");
  assert.equal(extCheck1.isDark, true, "External CDP prefers-color-scheme='dark' must NOT be clobbered");
  assert.equal(extCheck1.motionAttr, "full");
  mainWin.webContents.debugger.detach();
  await wait(60);
  // After external debugger detach, desktop motion preference MUST remain intact, FloatBall RAF MUST resume,
  // and { once: true } listener must STILL have fired only once across multiple transitions!
  assertDesktopMotionState(await readProbeState(), { expectReduced: false, expectedMode: "all" });
  const mmAfterResume = await mainWin.webContents.executeJavaScript("({ once: window.__mmVerify.once, sig: window.__mmVerify.sig, obj: window.__mmVerify.obj })");
  assert.equal(mmAfterResume.once, 1, "{ once: true } must remain 1 across multiple mode toggles");
  assert.equal(mmAfterResume.sig, 0, "aborted { signal } must remain 0 across multiple mode toggles");
  assert.ok(mmAfterResume.obj >= 2, "{ handleEvent } must fire on both reduce and all transitions");
  await waitForRafAdvance(2, 1500);

  // Light/Dark nativeTheme coexistence
  await clickAppearanceLabel("深色");
  await clickMotionLabel("减少动画");
  const snapDark = await readProbeState();
  assert.equal(snapDark.main.themeAttr, "dark");
  assert.equal(snapDark.main.prefersDark, true);
  assert.equal(snapDark.main.focusCueAnim, "shortcutFocusCueReducedDark");
  assertDesktopMotionState(snapDark, { expectReduced: true, expectedMode: "reduce" });
  await clickAppearanceLabel("浅色");

  // Finding #5.1 Cross-Platform Fault Injection (Windows FILE_ATTRIBUTE_READONLY + POSIX 0o444, with root EISDIR fallback):
  // Persist non-default "system" first so rollback proves real recovery to previous persisted mode (not just default "all").
  await clickMotionLabel("跟随系统");
  assert.equal(settings.readWindowCloseSetting().motionPreference, "system");
  let faultKind = "readonly";
  let savedSettingsRaw = fs.readFileSync(settingsFile, "utf8");
  fs.chmodSync(settingsFile, 0o444);
  // Confirm OS actually enforces read-only write refusal (Windows FILE_ATTRIBUTE_READONLY -> EPERM; non-root POSIX -> EACCES).
  // Only under root POSIX where 0o444 stays writable, replace settings.json with a directory to force EISDIR.
  let readonlyBlocksWrite = false;
  try {
    const fd = fs.openSync(settingsFile, "r+");
    fs.closeSync(fd);
  } catch (_e) {
    readonlyBlocksWrite = true;
  }
  if (!readonlyBlocksWrite) {
    faultKind = "eisdir";
    fs.chmodSync(settingsFile, 0o644);
    fs.rmSync(settingsFile, { force: true });
    fs.mkdirSync(settingsFile);
  }
  try {
    await clickMotionLabel("减少动画");
    const snapErr = await readProbeState();
    assert.ok(snapErr.main.motionErrorText.length > 0, `Fault injection (${faultKind}) must display inline error alert`);
    const expectedRollbackMode = faultKind === "readonly" ? "system" : "all";
    const expectedRollbackReduced = expectedRollbackMode === "system" ? actualOsReduced : false;
    assert.equal(
      snapErr.main.motionModeAttr,
      expectedRollbackMode,
      `Failed write (${faultKind}) must revert UI/runtime back to persisted '${expectedRollbackMode}'`,
    );
    assert.equal(snapErr.main.motionAttr, expectedRollbackReduced ? "reduce" : "full");
    assert.equal(settings.readWindowCloseSetting().motionPreference, expectedRollbackMode);
  } finally {
    if (faultKind === "readonly") {
      fs.chmodSync(settingsFile, 0o644);
    } else {
      fs.rmSync(settingsFile, { recursive: true, force: true });
      fs.writeFileSync(settingsFile, savedSettingsRaw, "utf8");
    }
  }
  // Verify writes succeed again cleanly after clearing fault injection, and no leftover temp files remain
  await clickMotionLabel("保留所有动画");
  assert.equal(settings.readWindowCloseSetting().motionPreference, "all");
  const leftoverTmps = fs.readdirSync(userDataDir).filter((f) => f.includes(".tmp."));
  assert.deepEqual(leftoverTmps, [], "Atomic settings write must leave no temp files behind");

  // P2-1 Corrupt settings.json guard: MUST refuse overwrite and preserve original corrupt bytes intact!
  const cleanBeforeCorrupt = fs.readFileSync(settingsFile, "utf8");
  const corruptPayload = "{ \"appearance\": \"dark\", corrupt";
  fs.writeFileSync(settingsFile, corruptPayload, "utf8");
  try {
    await clickMotionLabel("减少动画");
    const snapCorrupt = await readProbeState();
    assert.ok(snapCorrupt.main.motionErrorText.length > 0, "Corrupt settings.json must display inline error alert");
    assert.equal(
      fs.readFileSync(settingsFile, "utf8"),
      corruptPayload,
      "Corrupt settings.json must NEVER be silently wiped or overwritten",
    );
  } finally {
    fs.writeFileSync(settingsFile, cleanBeforeCorrupt, "utf8");
  }

  // Finding #5.2 + P2-2 Rapid-Switch Race & ZERO transient flicker:
  // Slow first request ("reduce") + immediate second request ("all") MUST converge to "all"
  // AND must NEVER transiently flicker data-motion back to "reduce" after clicking "all"!
  artificialFirstDelayMs = 220;
  await clickMotionLabel("减少动画", 20);
  await mainWin.webContents.executeJavaScript("window.__motionAttrMutations = [];");
  await clickMotionLabel("保留所有动画", 360);
  const mutationsAfterAll = await mainWin.webContents.executeJavaScript("window.__motionAttrMutations.slice()");
  const flickeredBackToReduce = mutationsAfterAll.some((m, idx) => idx > 0 && m.motion === "reduce");
  assert.equal(
    flickeredBackToReduce,
    false,
    `Rapid switch reduce->all must not transiently flicker back to reduce: ${JSON.stringify(mutationsAfterAll)}`,
  );
  const snapAfterRace = await readProbeState();
  assert.equal(snapAfterRace.main.motionModeAttr, "all", "Rapid switch reduce->all must converge to 'all'");
  assert.equal(snapAfterRace.main.motionAttr, "full");
  assert.equal(snapAfterRace.aux.motionModeAttr, "all");
  assert.equal(settings.readWindowCloseSetting().motionPreference, "all");

  // Finding #6.2 Zero First-Frame Flash & Restart Persistence:
  // Persist "reduce", boot fresh window + fresh controller, verify frame-0 initial React state === "reduce"!
  await clickMotionLabel("减少动画");
  assert.equal(settings.readWindowCloseSetting().motionPreference, "reduce");
  motionCtrl.destroy();
  const restartedSettings = settings.readWindowCloseSetting();
  assert.equal(restartedSettings.motionPreference, "reduce");
  const restartedCtrl = createMotionPreferenceController({
    initialMode: restartedSettings.motionPreference,
    systemPreferences,
  });
  const restartWin = new BrowserWindow({
    show: false,
    width: 900,
    height: 700,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  restartedCtrl.registerWebContents(restartWin.webContents);
  await restartWin.loadFile(mainHtml);
  await wait(120);
  const restartSnap = await restartWin.webContents.executeJavaScript(`(() => ({
    firstFrame: window.__firstFrameSnapshot,
    firstReactRender: window.__firstReactRenderMotionMode,
    prefersReduce: matchMedia("(prefers-reduced-motion: reduce)").matches,
    motionModeAttr: document.documentElement.dataset.motionMode,
    motionAttr: document.documentElement.dataset.motion,
    checkedLabel: Array.from(document.querySelectorAll('input[name="flops-motion-mode"]'))
      .find((el) => el.checked)?.closest("label")?.textContent?.trim() || "",
    ringAnim: getComputedStyle(document.querySelector(".composer-context-ring-activity")).animationName,
    debuggerAttached: false,
  }))()`);
  assert.equal(restartSnap.firstFrame.initialModeAtBoot, "reduce", "Frame-0 boot mode must be 'reduce' without flash");
  assert.equal(restartSnap.firstFrame.motionAttr, "reduce", "Frame-0 data-motion must be 'reduce' without flash");
  assert.equal(restartSnap.firstReactRender, "reduce", "Initial React render must start at 'reduce' without 'all' flash");
  assert.equal(restartSnap.prefersReduce, true);
  assert.equal(restartSnap.checkedLabel, "减少动画");
  assert.equal(restartSnap.ringAnim, "none");
  assert.equal(restartWin.webContents.debugger.isAttached(), false);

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

  if (!process.env.FLOPS_MOTION_E2E_CHILD_TMP) {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_e) {}
  }
  console.log(
    `PASS [scenario=${SCENARIO}, actualOs=${actualOsMode}]: zero-debugger, 3rd-party View+iframe isolated, main+aux+cursor+border synced, all categories+RAF+scroll verified, fault+race+frame0 passed.`,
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
