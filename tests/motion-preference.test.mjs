import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

const {
  MOTION_MODES,
  MOTION_MODE_DEFAULT,
  MOTION_CHANGED_IPC_CHANNEL,
  normalizeMotionMode,
  isReducedMotionEffectiveForMode,
  resolveEffectiveMotionForMode,
  createMotionPreferenceController,
} = require(path.join(root, "main/motionPreference.js"));

const {
  installDesktopMotionRuntime,
  isDesktopReducedMotion,
} = await import(pathToFileURL(path.join(root, "src/lib/motionPreferenceRuntime.mjs")).href);

function createMockWebContents({
  url = "http://localhost:4000/",
  failExec = false,
  hangExec = false,
} = {}) {
  const wc = new EventEmitter();
  let destroyed = false;
  const ipcMessages = [];
  const scripts = [];
  wc.debugger = {
    isAttached: () => false,
    attach: () => {
      throw new Error("motionPreference must NEVER attach webContents.debugger");
    },
    detach: () => {
      throw new Error("motionPreference must NEVER detach webContents.debugger");
    },
    sendCommand: () => {
      throw new Error("motionPreference must NEVER send CDP commands");
    },
  };
  wc.send = (channel, payload) => {
    ipcMessages.push({ channel, payload });
  };
  wc.executeJavaScript = (code) => {
    scripts.push(code);
    if (failExec) return Promise.reject(new Error("simulated executeJavaScript failure"));
    if (hangExec) return new Promise(() => {});
    return Promise.resolve({ ok: true });
  };
  wc.getURL = () => url;
  wc.isDestroyed = () => destroyed;
  wc.destroy = () => {
    destroyed = true;
    wc.emit("destroyed");
  };
  return { wc, ipcMessages, scripts };
}

test("normalizeMotionMode and effective resolution distinguish all, system, and reduce without conflation", () => {
  assert.deepEqual(MOTION_MODES, ["all", "system", "reduce"]);
  assert.equal(MOTION_MODE_DEFAULT, "all");

  assert.equal(normalizeMotionMode(undefined), "all");
  assert.equal(normalizeMotionMode(null), "all");
  assert.equal(normalizeMotionMode(""), "all");
  assert.equal(normalizeMotionMode("unknown"), "all");
  assert.equal(normalizeMotionMode(false), "all");

  assert.equal(normalizeMotionMode("all"), "all");
  assert.equal(normalizeMotionMode(" ALL "), "all");
  assert.equal(normalizeMotionMode("system"), "system");
  assert.equal(normalizeMotionMode("System"), "system");
  assert.equal(normalizeMotionMode("reduce"), "reduce");
  assert.equal(normalizeMotionMode(" REDUCE "), "reduce");

  const osNoPref = { getAnimationSettings: () => ({ prefersReducedMotion: false }) };
  const osReduce = { getAnimationSettings: () => ({ prefersReducedMotion: true }) };

  assert.equal(isReducedMotionEffectiveForMode("all", osNoPref), false);
  assert.equal(isReducedMotionEffectiveForMode("all", osReduce), false);
  assert.equal(resolveEffectiveMotionForMode("all", osReduce), "full");

  assert.equal(isReducedMotionEffectiveForMode("system", osNoPref), false);
  assert.equal(resolveEffectiveMotionForMode("system", osNoPref), "full");
  assert.equal(isReducedMotionEffectiveForMode("system", osReduce), true);
  assert.equal(resolveEffectiveMotionForMode("system", osReduce), "reduce");

  assert.equal(isReducedMotionEffectiveForMode("reduce", osNoPref), true);
  assert.equal(resolveEffectiveMotionForMode("reduce", osNoPref), "reduce");
  assert.equal(isReducedMotionEffectiveForMode("reduce", osReduce), true);
});

test("createMotionPreferenceController never touches webContents.debugger, syncs via IPC+top-frame script, reports failures honestly, and resets on unregister", async () => {
  const osReduce = { getAnimationSettings: () => ({ prefersReducedMotion: true }) };
  const ctrl = createMotionPreferenceController({
    initialMode: undefined,
    systemPreferences: osReduce,
    applyTimeoutMs: 80,
  });

  assert.equal(ctrl.getMode(), "all");
  assert.equal(ctrl.isReducedMotionEffective(), false);

  const mainWin = createMockWebContents({ url: "http://localhost:4000/" });
  const auxWin = createMockWebContents({ url: "http://localhost:4000/#/aux-workspace" });
  const thirdPartyWebPage = createMockWebContents({ url: "https://example.com/" });

  ctrl.registerWebContents(mainWin.wc);
  ctrl.registerWebContents(auxWin.wc);
  assert.equal(ctrl.getTrackedCount(), 2);

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(thirdPartyWebPage.ipcMessages.length, 0);
  assert.equal(thirdPartyWebPage.scripts.length, 0);
  assert.ok(mainWin.scripts.length >= 1);
  assert.ok(auxWin.scripts.length >= 1);

  // Dynamic 3-mode switching with monotonic seq
  const rReduce = await ctrl.setMode("reduce");
  assert.equal(rReduce.ok, true);
  assert.equal(rReduce.seq, 1);
  assert.equal(rReduce.motionPreference, "reduce");
  assert.equal(rReduce.effectiveMotion, "reduce");
  assert.equal(rReduce.appliedCount, 2);
  assert.equal(rReduce.failedCount, 0);
  assert.equal(mainWin.ipcMessages.at(-1).channel, MOTION_CHANGED_IPC_CHANNEL);
  assert.deepEqual(mainWin.ipcMessages.at(-1).payload, { motionPreference: "reduce", seq: 1 });

  const rSystem = await ctrl.setMode("system");
  assert.equal(rSystem.ok, true);
  assert.equal(rSystem.seq, 2);
  assert.equal(rSystem.motionPreference, "system");
  assert.equal(rSystem.effectiveReducedMotion, true);

  // Failure reporting: failing window must NOT be silently reported as ok:true
  const badWin = createMockWebContents({ url: "http://localhost:4000/bad", failExec: true });
  ctrl.registerWebContents(badWin.wc);
  const rWithFail = await ctrl.setMode("all");
  assert.equal(rWithFail.ok, false);
  assert.equal(rWithFail.appliedCount, 2);
  assert.equal(rWithFail.failedCount, 1);
  assert.match(rWithFail.error, /simulated executeJavaScript failure/);

  // Hung window must time out cleanly without stalling setMode
  const hungWin = createMockWebContents({ url: "http://localhost:4000/hung", hangExec: true });
  ctrl.registerWebContents(hungWin.wc);
  const t0 = Date.now();
  const rWithHang = await ctrl.setMode("reduce");
  const elapsed = Date.now() - t0;
  assert.equal(rWithHang.ok, false);
  assert.equal(rWithHang.failedCount, 2);
  assert.ok(elapsed < 500, `setMode must bound timeout cleanly (took ${elapsed}ms)`);

  // Unregistering a live window resets document attributes
  const beforeReset = auxWin.scripts.length;
  ctrl.unregisterWebContents(auxWin.wc);
  assert.equal(auxWin.scripts.length, beforeReset + 1);
  assert.match(auxWin.scripts.at(-1), /__flopsResetMotionPreference/);

  // Destroyed window is automatically removed
  mainWin.wc.destroy();
  badWin.wc.destroy();
  hungWin.wc.destroy();
  assert.equal(ctrl.getTrackedCount(), 0);
  ctrl.destroy();
});

test("motionPreferenceRuntime wraps ONLY prefers-reduced-motion matchMedia without unbounded leaks, honors {once,signal,handleEvent} & PRM grammar, and downgrades smooth scrolling ONLY when reduced", () => {
  let nativeReduced = false;
  let nativePrint = false;
  const nativeListeners = new Set();
  const scrollCalls = [];

  class FakeElement {}
  FakeElement.prototype.scrollIntoView = function (opts) {
    scrollCalls.push({ kind: "scrollIntoView", opts });
  };
  FakeElement.prototype.scrollTo = function (opts) {
    scrollCalls.push({ kind: "elScrollTo", opts });
  };
  FakeElement.prototype.scroll = function (opts) {
    scrollCalls.push({ kind: "elScroll", opts });
  };

  class FakeMediaQueryList {}

  const fakeWin = {
    document: { documentElement: { dataset: {} } },
    Element: FakeElement,
    MediaQueryList: FakeMediaQueryList,
    matchMedia(query) {
      if (query === "(prefers-reduced-motion: reduce)") {
        return {
          media: query,
          get matches() {
            return nativeReduced;
          },
          addEventListener(type, fn) {
            if (type === "change") nativeListeners.add(fn);
          },
        };
      }
      if (query === "screen" || query === "all") {
        return { media: query, matches: true, __native: true };
      }
      if (query === "print") {
        return { media: query, get matches() { return nativePrint; }, __native: true };
      }
      return { media: query, matches: query === "(prefers-color-scheme: dark)", __native: true };
    },
    scrollTo(opts) {
      scrollCalls.push({ kind: "winScrollTo", opts });
    },
    scrollBy(opts) {
      scrollCalls.push({ kind: "winScrollBy", opts });
    },
    scroll(opts) {
      scrollCalls.push({ kind: "winScroll", opts });
    },
  };

  const rt = installDesktopMotionRuntime(fakeWin, "all");
  assert.equal(fakeWin.document.documentElement.dataset.motionMode, "all");
  assert.equal(fakeWin.document.documentElement.dataset.motion, "full");
  assert.equal(isDesktopReducedMotion(fakeWin), false);

  // P1-1a: 2,000 high-frequency .matches reads must retain ZERO active notifiers (no unbounded leak!)
  for (let i = 0; i < 2000; i += 1) {
    assert.equal(fakeWin.matchMedia("(prefers-reduced-motion: reduce)").matches, false);
  }
  assert.equal(rt.getActiveMatchMediaListenerCount(), 0);

  // Non-motion media queries delegate verbatim to native matchMedia
  const darkMq = fakeWin.matchMedia("(prefers-color-scheme: dark)");
  assert.equal(darkMq.__native, true);
  assert.equal(darkMq.matches, true);

  // P1-1b: Prototype & extended PRM grammar
  const reduceMq = fakeWin.matchMedia("(prefers-reduced-motion: reduce)");
  const noPrefMq = fakeWin.matchMedia("(prefers-reduced-motion: no-preference)");
  const boolMq = fakeWin.matchMedia("(prefers-reduced-motion)");
  const screenMq = fakeWin.matchMedia("screen and (prefers-reduced-motion: reduce)");
  const notMq = fakeWin.matchMedia("not (prefers-reduced-motion: reduce)");
  const printMq = fakeWin.matchMedia("print and (prefers-reduced-motion: reduce)");

  assert.equal(reduceMq instanceof FakeMediaQueryList, true);
  assert.equal(boolMq.matches, false);
  assert.equal(screenMq.matches, false);
  assert.equal(notMq.matches, true);
  assert.equal(printMq.matches, false);

  // P1-1c: { once: true }, { signal }, { handleEvent }, onchange cleanup
  const changes = [];
  const onceEvents = [];
  const signalEvents = [];
  const objEvents = [];
  const onChangeEvents = [];
  const ac = new AbortController();
  const preAborted = new AbortController();
  preAborted.abort();

  const onRegular = (ev) => changes.push(ev.matches);
  const handleObj = { handleEvent(ev) { objEvents.push(ev.matches); } };
  reduceMq.addEventListener("change", onRegular);
  reduceMq.addEventListener("change", (ev) => onceEvents.push(ev.matches), { once: true });
  reduceMq.addEventListener("change", (ev) => signalEvents.push(ev.matches), { signal: ac.signal });
  reduceMq.addEventListener("change", () => assert.fail("pre-aborted signal must never fire"), { signal: preAborted.signal });
  reduceMq.addEventListener("change", handleObj);
  reduceMq.onchange = (ev) => onChangeEvents.push(ev.matches);
  assert.equal(rt.getActiveMatchMediaListenerCount(), 1);

  // Smooth scroll stays "smooth" under full motion
  const el = new FakeElement();
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  el.scroll({ top: 15, behavior: "smooth" });
  fakeWin.scrollTo({ top: 100, behavior: "smooth" });
  fakeWin.scroll({ top: 25, behavior: "smooth" });
  assert.deepEqual(scrollCalls[0], { kind: "scrollIntoView", opts: { behavior: "smooth", block: "center" } });
  assert.deepEqual(scrollCalls[1], { kind: "elScroll", opts: { top: 15, behavior: "smooth" } });
  assert.deepEqual(scrollCalls[2], { kind: "winScrollTo", opts: { top: 100, behavior: "smooth" } });
  assert.deepEqual(scrollCalls[3], { kind: "winScroll", opts: { top: 25, behavior: "smooth" } });

  // Transition 1: all -> reduce
  rt.applyMode("reduce");
  assert.equal(reduceMq.matches, true);
  assert.equal(noPrefMq.matches, false);
  assert.equal(boolMq.matches, true);
  assert.equal(screenMq.matches, true);
  assert.equal(notMq.matches, false);
  assert.equal(printMq.matches, false);
  nativePrint = true;
  assert.equal(printMq.matches, true);

  assert.deepEqual(changes, [true]);
  assert.deepEqual(onceEvents, [true]);
  assert.deepEqual(signalEvents, [true]);
  assert.deepEqual(objEvents, [true]);
  assert.deepEqual(onChangeEvents, [true]);

  // Abort signal before Transition 2
  ac.abort();

  // Smooth scroll downgrades to "auto" under reduce (including .scroll aliases!)
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  el.scrollTo({ top: 50, behavior: "smooth" });
  el.scroll({ top: 60, behavior: "smooth" });
  fakeWin.scrollBy({ top: 20, behavior: "smooth" });
  fakeWin.scroll({ top: 70, behavior: "smooth" });
  assert.deepEqual(scrollCalls[4], { kind: "scrollIntoView", opts: { behavior: "auto", block: "center" } });
  assert.deepEqual(scrollCalls[5], { kind: "elScrollTo", opts: { top: 50, behavior: "auto" } });
  assert.deepEqual(scrollCalls[6], { kind: "elScroll", opts: { top: 60, behavior: "auto" } });
  assert.deepEqual(scrollCalls[7], { kind: "winScrollBy", opts: { top: 20, behavior: "auto" } });
  assert.deepEqual(scrollCalls[8], { kind: "winScroll", opts: { top: 70, behavior: "auto" } });

  // Transition 2: reduce -> system (OS=no-preference -> full)
  rt.applyMode("system");
  assert.deepEqual(changes, [true, false]);
  assert.deepEqual(onceEvents, [true], "{ once: true } must fire only once");
  assert.deepEqual(signalEvents, [true], "aborted { signal } listener must not fire again");
  assert.deepEqual(objEvents, [true, false]);
  assert.deepEqual(onChangeEvents, [true, false]);

  // Simulate OS flipping to reduce while in "system"
  nativeReduced = true;
  for (const fn of nativeListeners) fn({ matches: true });
  assert.equal(fakeWin.document.documentElement.dataset.motion, "reduce");
  assert.deepEqual(changes, [true, false, true]);

  // Remove remaining listeners + onchange -> activeNotifiers drops back to 0!
  reduceMq.removeEventListener("change", onRegular);
  reduceMq.removeEventListener("change", handleObj);
  reduceMq.onchange = null;
  assert.equal(rt.getActiveMatchMediaListenerCount(), 0);

  // P2-2: Local in-flight gate suppresses stale remote broadcasts without transient flicker
  const end1 = rt.beginLocalUpdate("reduce");
  const end2 = rt.beginLocalUpdate("all");
  const ignoredLocal = rt.applyRemoteMode("reduce", { seq: 1 });
  assert.equal(ignoredLocal.ignored, "local-in-flight");
  assert.equal(fakeWin.document.documentElement.dataset.motion, "full");
  end1();
  end2("all");
  // Stale seq check after local finishes
  rt.applyRemoteMode("all", { seq: 5 });
  const ignoredSeq = rt.applyRemoteMode("reduce", { seq: 3 });
  assert.equal(ignoredSeq.ignored, "stale-seq");
  assert.equal(fakeWin.document.documentElement.dataset.motion, "full");
});

test("Static wiring audit: zero debugger usage, all desktop shell windows registered, third-party pages excluded, restrained UI placement", () => {
  // 1. main/motionPreference.js code must NOT use webContents.debugger or Emulation.setEmulatedMedia
  const mpSrc = fs.readFileSync(path.join(root, "main/motionPreference.js"), "utf8");
  const mpCodeOnly = mpSrc.replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, "");
  assert.doesNotMatch(mpCodeOnly, /debugger\.attach|debugger\.sendCommand|Emulation\.setEmulatedMedia/);

  // 2. SettingsTab placement: below 外观 and 用量金额显示 at bottom of general section, with error alert
  const settingsTabSrc = fs.readFileSync(path.join(root, "src/components/SettingsTab.jsx"), "utf8");
  const generalStart = settingsTabSrc.indexOf('{activeSection === "general" ? (');
  const desktopStart = settingsTabSrc.indexOf('{activeSection === "desktop" ? (');
  const generalBlock = settingsTabSrc.slice(generalStart, desktopStart);

  const appearanceIdx = generalBlock.indexOf('name="flops-appearance-mode"');
  const usageCurrencyIdx = generalBlock.indexOf('name="usage-currency-desktop"');
  const motionIdx = generalBlock.indexOf('name="flops-motion-mode"');
  assert.ok(appearanceIdx > 0 && usageCurrencyIdx > appearanceIdx && motionIdx > usageCurrencyIdx);
  assert.ok(generalBlock.includes("保留所有动画"));
  assert.ok(generalBlock.includes("跟随系统"));
  assert.ok(generalBlock.includes("减少动画"));
  assert.ok(generalBlock.includes('data-settings-card="motion-preference"'));
  assert.ok(generalBlock.includes("motionError"));

  // 3. All desktop shell window modules register with registerMotionWebContents
  for (const rel of [
    "main.js",
    "main/auxWorkspaceManager.js",
    "main/auxDragPreview.js",
    "main/floatBall.js",
    "main/browserView.js",
    "main/computerUse.js",
    "main/computerUseHud.js",
    "main/computerUsePointers.js",
    "main/macosComputerUsePermissions.js",
    "main/passwords/passwordManager.js",
    "main/webauthn/webauthnPrompt.js",
  ]) {
    const content = fs.readFileSync(path.join(root, rel), "utf8");
    assert.match(content, /registerMotionWebContents/, `${rel} must wire registerMotionWebContents`);
  }

  // 4. Third-party private browser views must NEVER register
  assert.ok(
    !fs.readFileSync(path.join(root, "main/cobrowserPrivateEmbedded.js"), "utf8").includes("registerMotionWebContents"),
  );

  // 5. P2-2: src/index.js registers onMotionPreferenceChanged at most ONCE (no duplicate listener!)
  const indexSrc = fs.readFileSync(path.join(root, "src/index.js"), "utf8");
  const listenerRegistrations = indexSrc.match(/onMotionPreferenceChanged\s*\(/g) || [];
  assert.equal(listenerRegistrations.length, 1, "src/index.js must register only a single onMotionPreferenceChanged listener");

  // 6. P3-1: cobrowserChromeEntry imports motion-preference.css
  const chromeEntrySrc = fs.readFileSync(path.join(root, "src/cobrowserChromeEntry.jsx"), "utf8");
  assert.match(chromeEntrySrc, /motion-preference\.css/);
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
