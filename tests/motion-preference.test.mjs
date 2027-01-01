import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

const {
  MOTION_MODES,
  MOTION_MODE_DEFAULT,
  normalizeMotionMode,
  resolveEmulatedReducedMotionValue,
  isReducedMotionEffectiveForMode,
  createMotionPreferenceController,
} = require(path.join(root, "main/motionPreference.js"));

function createMockWebContents({
  url = "http://localhost:4000/",
  alreadyAttached = false,
  hangSendCommand = false,
} = {}) {
  const wc = new EventEmitter();
  let destroyed = false;
  let attached = Boolean(alreadyAttached);
  const commands = [];
  const dbg = new EventEmitter();
  dbg.isAttached = () => attached;
  dbg.attach = (version) => {
    if (attached) throw new Error("Debugger is already attached");
    attached = true;
    commands.push({ op: "attach", version });
  };
  dbg.detach = () => {
    if (!attached) return;
    attached = false;
    commands.push({ op: "detach" });
    dbg.emit("detach", {}, "canceled_by_user");
  };
  dbg.sendCommand = (method, params) => {
    commands.push({ op: "sendCommand", method, params });
    if (hangSendCommand) {
      return new Promise(() => {});
    }
    return Promise.resolve({});
  };
  wc.debugger = dbg;
  wc.getURL = () => url;
  wc.isDestroyed = () => destroyed;
  wc.destroy = () => {
    destroyed = true;
    wc.emit("destroyed");
  };
  return { wc, commands, isAttached: () => attached };
}

test("normalizeMotionMode and mapping distinguish all, system, and reduce without conflation", () => {
  assert.deepEqual(MOTION_MODES, ["all", "system", "reduce"]);
  assert.equal(MOTION_MODE_DEFAULT, "all");

  // Default & legacy missing/invalid values -> "all"
  assert.equal(normalizeMotionMode(undefined), "all");
  assert.equal(normalizeMotionMode(null), "all");
  assert.equal(normalizeMotionMode(""), "all");
  assert.equal(normalizeMotionMode("unknown"), "all");
  assert.equal(normalizeMotionMode(false), "all");

  // Valid values (case/whitespace tolerant)
  assert.equal(normalizeMotionMode("all"), "all");
  assert.equal(normalizeMotionMode(" ALL "), "all");
  assert.equal(normalizeMotionMode("system"), "system");
  assert.equal(normalizeMotionMode("System"), "system");
  assert.equal(normalizeMotionMode("reduce"), "reduce");
  assert.equal(normalizeMotionMode(" REDUCE "), "reduce");

  // Emulated media value mapping
  assert.equal(resolveEmulatedReducedMotionValue("all"), "no-preference");
  assert.equal(resolveEmulatedReducedMotionValue("system"), "");
  assert.equal(resolveEmulatedReducedMotionValue("reduce"), "reduce");

  // Effective reduced motion under OS no-preference vs OS reduce (e.g. Windows Animation Effects off)
  const osNoPref = { getAnimationSettings: () => ({ prefersReducedMotion: false }) };
  const osReduce = { getAnimationSettings: () => ({ prefersReducedMotion: true }) };

  assert.equal(isReducedMotionEffectiveForMode("all", osNoPref), false);
  assert.equal(isReducedMotionEffectiveForMode("all", osReduce), false);
  assert.equal(isReducedMotionEffectiveForMode("system", osNoPref), false);
  assert.equal(isReducedMotionEffectiveForMode("system", osReduce), true);
  assert.equal(isReducedMotionEffectiveForMode("reduce", osNoPref), true);
  assert.equal(isReducedMotionEffectiveForMode("reduce", osReduce), true);
});

test("createMotionPreferenceController manages dynamic 3-mode switching, system detach, external debugger safety, and DevTools recovery", async () => {
  const osReduce = { getAnimationSettings: () => ({ prefersReducedMotion: true }) };
  const ctrl = createMotionPreferenceController({
    initialMode: undefined,
    systemPreferences: osReduce,
    applyTimeoutMs: 200,
    devtoolsReapplyDelaysMs: [0, 10],
  });

  assert.equal(ctrl.getMode(), "all");
  assert.equal(ctrl.isReducedMotionEffective(), false);

  const mainWin = createMockWebContents({ url: "http://localhost:4000/" });
  const auxWin = createMockWebContents({ url: "http://localhost:4000/#/aux-workspace" });
  const externalAttachedWin = createMockWebContents({ url: "http://localhost:4000/", alreadyAttached: true });
  const thirdPartyWebPage = createMockWebContents({ url: "https://example.com/" });

  ctrl.registerWebContents(mainWin.wc);
  ctrl.registerWebContents(auxWin.wc);
  ctrl.registerWebContents(externalAttachedWin.wc);
  // thirdPartyWebPage is intentionally NOT registered!
  assert.equal(ctrl.getTrackedCount(), 3);

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(mainWin.isAttached(), true);
  assert.equal(auxWin.isAttached(), true);
  assert.equal(thirdPartyWebPage.commands.length, 0);

  const lastCmd = (mock) =>
    [...mock.commands].reverse().find((c) => c.op === "sendCommand");
  assert.deepEqual(lastCmd(mainWin)?.params, {
    features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
  });
  assert.deepEqual(lastCmd(auxWin)?.params, {
    features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
  });

  // Switch to "reduce"
  const rReduce = await ctrl.setMode("reduce");
  assert.equal(rReduce.motionPreference, "reduce");
  assert.equal(rReduce.effectiveReducedMotion, true);
  assert.deepEqual(lastCmd(mainWin)?.params, {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });
  assert.deepEqual(lastCmd(auxWin)?.params, {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });

  // DevTools open re-applies active mode ("reduce")
  const cmdsBeforeDevtools = mainWin.commands.length;
  mainWin.wc.emit("devtools-opened");
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(mainWin.commands.length > cmdsBeforeDevtools);
  assert.deepEqual(lastCmd(mainWin)?.params, {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });

  // Switch to "system": clears override and detaches our debugger, but does NOT detach external debugger
  const rSystem = await ctrl.setMode("system");
  assert.equal(rSystem.motionPreference, "system");
  assert.equal(rSystem.effectiveReducedMotion, true); // follows osReduce!
  assert.equal(mainWin.isAttached(), false);
  assert.equal(auxWin.isAttached(), false);
  assert.equal(externalAttachedWin.isAttached(), true);
  assert.deepEqual(lastCmd(externalAttachedWin)?.params, {
    features: [{ name: "prefers-reduced-motion", value: "" }],
  });

  // Navigation / DevTools in "system" mode must NOT re-attach
  const cmdsInSystem = mainWin.commands.length;
  mainWin.wc.emit("dom-ready");
  mainWin.wc.emit("devtools-opened");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(mainWin.commands.length, cmdsInSystem);
  assert.equal(mainWin.isAttached(), false);

  // Switch back to "all": re-attaches and forces "no-preference"
  const rAll = await ctrl.setMode("all");
  assert.equal(rAll.motionPreference, "all");
  assert.equal(rAll.effectiveReducedMotion, false);
  assert.equal(mainWin.isAttached(), true);
  assert.equal(auxWin.isAttached(), true);
  assert.deepEqual(lastCmd(mainWin)?.params, {
    features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
  });

  // Destroyed webContents is removed automatically
  auxWin.wc.destroy();
  assert.equal(ctrl.getTrackedCount(), 2);

  // Third-party webpage was never touched throughout
  assert.equal(thirdPartyWebPage.commands.length, 0);
  ctrl.destroy();
});

test("createMotionPreferenceController never stalls setMode on unnavigated or hung WebContents", async () => {
  const ctrl = createMotionPreferenceController({
    initialMode: "all",
    applyTimeoutMs: 60,
  });
  const preLoadWin = createMockWebContents({ url: "", hangSendCommand: true });
  const loadedWin = createMockWebContents({ url: "http://localhost:4000/" });
  ctrl.registerWebContents(preLoadWin.wc);
  ctrl.registerWebContents(loadedWin.wc);

  const t0 = Date.now();
  const res = await ctrl.setMode("reduce");
  const elapsed = Date.now() - t0;

  assert.equal(res.motionPreference, "reduce");
  assert.ok(elapsed < 500, `setMode should not hang on unnavigated window (took ${elapsed}ms)`);
  ctrl.destroy();
});

test("UI placement and main-process wiring keep animation preference restrained, below appearance, and isolated from third-party pages", () => {
  const settingsTabSrc = fs.readFileSync(path.join(root, "src/components/SettingsTab.jsx"), "utf8");
  const generalStart = settingsTabSrc.indexOf('{activeSection === "general" ? (');
  const desktopStart = settingsTabSrc.indexOf('{activeSection === "desktop" ? (');
  const generalBlock = settingsTabSrc.slice(generalStart, desktopStart);

  const appearanceIdx = generalBlock.indexOf('name="flops-appearance-mode"');
  const usageCurrencyIdx = generalBlock.indexOf('name="usage-currency-desktop"');
  const motionIdx = generalBlock.indexOf('name="flops-motion-mode"');

  assert.ok(appearanceIdx > 0, "appearance radios present in general section");
  assert.ok(usageCurrencyIdx > appearanceIdx, "usage currency below appearance");
  assert.ok(motionIdx > usageCurrencyIdx, "motion preference must be placed at the bottom of general section, well below appearance");

  assert.ok(generalBlock.includes("保留所有动画"));
  assert.ok(generalBlock.includes("跟随系统"));
  assert.ok(generalBlock.includes("减少动画"));
  assert.ok(generalBlock.includes('data-settings-card="motion-preference"'));

  // Verify third-party web page views in browserView.js are NOT registered with motion controller
  const browserViewSrc = fs.readFileSync(path.join(root, "main/browserView.js"), "utf8");
  const regMatches = [...browserViewSrc.matchAll(/registerMotionWebContents\?\.\(([^)]+)\)/g)].map((m) => m[1]);
  assert.equal(regMatches.length, 3, "browserView.js registers only its 3 desktop chrome/overlay surfaces");
  assert.ok(!fs.readFileSync(path.join(root, "main/cobrowserPrivateEmbedded.js"), "utf8").includes("registerMotionWebContents"));
});

test("E2E scenario planner covers both OS modes on no-preference host and explicitly reports unsimulatable no-preference on reduced-motion host", () => {
  const { planMotionE2eAfterHostRun } = require(path.join(root, "scripts/test-motion-preference-electron.cjs"));

  const onNoPrefHost = planMotionE2eAfterHostRun({ hostActualOsMode: "no-preference", requireBothOsModes: true });
  assert.equal(onNoPrefHost.hostOsMode, "no-preference");
  assert.equal(onNoPrefHost.runForcedReduce, true);
  assert.deepEqual(onNoPrefHost.verifiedModes, ["no-preference", "reduce"]);
  assert.deepEqual(onNoPrefHost.unsimulatable, []);
  assert.equal(onNoPrefHost.shouldFailForCoverage, false);

  const onReducedHost = planMotionE2eAfterHostRun({ hostActualOsMode: "reduce", requireBothOsModes: false });
  assert.equal(onReducedHost.hostOsMode, "reduce");
  assert.equal(onReducedHost.runForcedReduce, false);
  assert.deepEqual(onReducedHost.verifiedModes, ["reduce"]);
  assert.equal(onReducedHost.unsimulatable.length, 1);
  assert.equal(onReducedHost.unsimulatable[0].osMode, "no-preference");
  assert.match(onReducedHost.unsimulatable[0].reason, /force-prefers-reduced-motion/);
  assert.equal(onReducedHost.shouldFailForCoverage, false);

  const onReducedHostStrict = planMotionE2eAfterHostRun({ hostActualOsMode: "reduce", requireBothOsModes: true });
  assert.equal(onReducedHostStrict.shouldFailForCoverage, true);
  assert.equal(onReducedHostStrict.unsimulatable[0].osMode, "no-preference");
});
