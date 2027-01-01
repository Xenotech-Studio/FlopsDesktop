import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_LOCAL_CORE_URL,
  GLOBAL_ERROR_KINDS,
  RETRYABLE_GLOBAL_ERROR_SOURCES,
  classifyLocalCoreConnectionError,
  clearGlobalErrorBySource,
  createGlobalErrorEntry,
  createIdempotentReadController,
  dismissGlobalError,
  getAuxPersistenceWarningKey,
  isGlobalErrorRetryAvailable,
  parseLocalCoreEndpoint,
  resolveGlobalErrorPresentation,
} from "../src/lib/globalErrorBannerState.js";

const require = createRequire(import.meta.url);
const babel = require("@babel/core");
const { JSDOM } = require("jsdom");
const React = require("react");
const { useCallback, useEffect, useMemo, useRef, useState } = React;
const { createRoot } = require("react-dom/client");
const { act } = React;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function loadGlobalErrorBannerComponent() {
  const filePath = path.join(repoRoot, "src", "components", "GlobalErrorBanner.jsx");
  const src = fs.readFileSync(filePath, "utf8");
  const { code } = babel.transformSync(src, {
    filename: "GlobalErrorBanner.jsx",
    cwd: repoRoot,
    presets: [
      [require("@babel/preset-env"), { modules: "commonjs" }],
      [require("@babel/preset-react"), { runtime: "automatic" }],
    ],
  });
  const mod = { exports: {} };
  const localRequire = (spec) => {
    if (spec.endsWith(".css")) return {};
    return require(spec);
  };
  new Function("require", "module", "exports", code)(localRequire, mod, mod.exports);
  return mod.exports.default;
}

function loadExecuterTabComponent() {
  const filePath = path.join(repoRoot, "src", "components", "ExecuterTab.jsx");
  const src = fs.readFileSync(filePath, "utf8");
  const { code } = babel.transformSync(src, {
    filename: "ExecuterTab.jsx",
    cwd: repoRoot,
    presets: [
      [require("@babel/preset-env"), { modules: "commonjs" }],
      [require("@babel/preset-react"), { runtime: "automatic" }],
    ],
  });
  const mod = { exports: {} };
  const localRequire = (spec) => {
    if (spec.endsWith(".css")) return {};
    if (spec === "./CodingAgentsSection") {
      return { __esModule: true, default: () => null };
    }
    if (spec === "../constants.js") {
      return {
        getExecutorCapabilityLabel: (cap) => cap,
        RUNTIME_INFO_POLL_INTERVAL_MS: 5000,
      };
    }
    return require(spec);
  };
  new Function("require", "module", "exports", code)(localRequire, mod, mod.exports);
  return mod.exports.default;
}

function withDomEnv(fn) {
  return async () => {
    const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", {
      pretendToBeVisual: true,
      url: "http://localhost:4000/",
    });
    const prevGlobals = {
      window: globalThis.window,
      document: globalThis.document,
      HTMLElement: globalThis.HTMLElement,
      HTMLButtonElement: globalThis.HTMLButtonElement,
      Node: globalThis.Node,
      MouseEvent: globalThis.MouseEvent,
      KeyboardEvent: globalThis.KeyboardEvent,
      IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
    };
    Object.assign(globalThis, {
      window: dom.window,
      document: dom.window.document,
      HTMLElement: dom.window.HTMLElement,
      HTMLButtonElement: dom.window.HTMLButtonElement,
      Node: dom.window.Node,
      MouseEvent: dom.window.MouseEvent,
      KeyboardEvent: dom.window.KeyboardEvent,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const rootEl = dom.window.document.getElementById("root");
    const root = createRoot(rootEl);
    try {
      await fn({ dom, root, rootEl });
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.window.close();
      Object.assign(globalThis, prevGlobals);
    }
  };
}

test("createGlobalErrorEntry is fail-closed: only allowlisted idempotent sources can be retryable", () => {
  assert.equal(createGlobalErrorEntry(""), null);
  assert.equal(createGlobalErrorEntry("   "), null);
  assert.equal(createGlobalErrorEntry(null), null);

  const plain = createGlobalErrorEntry("新建对话失败：500", 1);
  assert.deepEqual(plain, {
    id: 1,
    message: "新建对话失败：500",
    source: "unknown",
    retryable: false,
    retryActionId: null,
    retryLabel: "",
  });

  // Side-effecting or mismatched sources must never become retryable even if requested
  const sideEffect = createGlobalErrorEntry(
    {
      message: "删除对话失败",
      source: "delete-conversation",
      retryActionId: "delete-conversation",
    },
    2,
  );
  assert.equal(sideEffect.retryable, false);
  assert.equal(sideEffect.retryActionId, null);

  const mismatched = createGlobalErrorEntry(
    {
      message: "面板错误",
      source: "panel",
      retryActionId: RETRYABLE_GLOBAL_ERROR_SOURCES.MODEL_CONFIG,
    },
    3,
  );
  assert.equal(mismatched.retryable, false);
  assert.equal(mismatched.retryActionId, null);

  // Explicitly allowlisted idempotent read sources are retryable
  const modelErr = createGlobalErrorEntry(
    {
      message: "Error invoking remote method 'core:model:getConfig': Error: The read operation timed out",
      source: RETRYABLE_GLOBAL_ERROR_SOURCES.MODEL_CONFIG,
      retryActionId: RETRYABLE_GLOBAL_ERROR_SOURCES.MODEL_CONFIG,
    },
    4,
  );
  assert.equal(modelErr.retryable, true);
  assert.equal(modelErr.retryActionId, "model-config");
  assert.equal(modelErr.retryLabel, "重试");
  assert.equal(
    isGlobalErrorRetryAvailable(modelErr, { "model-config": () => {} }),
    true,
  );
  assert.equal(isGlobalErrorRetryAvailable(modelErr, {}), false);

  const runtimeErr = createGlobalErrorEntry(
    {
      message: "Runtime request timed out",
      source: RETRYABLE_GLOBAL_ERROR_SOURCES.RUNTIME_INFO,
      retryActionId: RETRYABLE_GLOBAL_ERROR_SOURCES.RUNTIME_INFO,
    },
    5,
  );
  assert.equal(runtimeErr.retryable, true);
  assert.equal(
    isGlobalErrorRetryAvailable(runtimeErr, { "runtime-info": () => {} }),
    true,
  );
});

test("clearGlobalErrorBySource and dismissGlobalError never clobber unrelated or newer errors", () => {
  const modelErr = createGlobalErrorEntry(
    {
      message: "getConfig timeout",
      source: RETRYABLE_GLOBAL_ERROR_SOURCES.MODEL_CONFIG,
      retryActionId: RETRYABLE_GLOBAL_ERROR_SOURCES.MODEL_CONFIG,
    },
    10,
  );
  const panelErr = createGlobalErrorEntry({ message: "复制引用失败", source: "panel" }, 11);

  assert.equal(clearGlobalErrorBySource(modelErr, "panel"), modelErr);
  assert.equal(clearGlobalErrorBySource(modelErr, "model-config"), null);
  assert.equal(clearGlobalErrorBySource(panelErr, "model-config"), panelErr);
  assert.equal(clearGlobalErrorBySource(panelErr, "panel"), null);

  // Scoped panel-boot clear must be fail-closed in BOTH directions:
  // unscoped clear never wipes scoped error, and scoped clear never wipes unscoped or other-scope errors.
  const bootErrA = createGlobalErrorEntry(
    { message: "boot failed A", source: "panel-boot", scope: "scope-a" },
    12,
  );
  assert.equal(bootErrA.scope, "scope-a");
  assert.equal(clearGlobalErrorBySource(bootErrA, "panel-boot"), bootErrA);
  assert.equal(clearGlobalErrorBySource(bootErrA, "panel-boot", "scope-b"), bootErrA);
  assert.equal(clearGlobalErrorBySource(bootErrA, "panel-boot", "scope-a"), null);
  assert.equal(clearGlobalErrorBySource(panelErr, "panel", "scope-a"), panelErr);
  assert.equal(clearGlobalErrorBySource(panelErr, "panel-boot", "scope-a"), panelErr);
  assert.equal(clearGlobalErrorBySource(modelErr, "panel-boot", "scope-a"), modelErr);

  assert.equal(dismissGlobalError(panelErr, 10), panelErr);
  assert.equal(dismissGlobalError(panelErr, 11), null);
  assert.equal(dismissGlobalError(panelErr), null);

  assert.equal(
    getAuxPersistenceWarningKey({ code: "corrupt_file", message: "布局配置损坏" }),
    "corrupt_file::布局配置损坏",
  );
  assert.equal(getAuxPersistenceWarningKey(null), "");
});

test("createIdempotentReadController coalesces concurrent retries and guards session switch races", async () => {
  const controller = createIdempotentReadController();
  const busyTrace = [];
  const successes = [];
  const errors = [];

  const sessionA = { user_id: "alice" };
  const sessionB = { user_id: "bob" };

  // 1. Concurrent runs within the same scope share a single in-flight fetch
  const d1 = createDeferred();
  let fetchCount = 0;
  const p1 = controller.run({
    scope: sessionA,
    fetcher: () => {
      fetchCount += 1;
      return d1.promise;
    },
    onBusyChange: (b) => busyTrace.push(b),
    onSuccess: (r) => successes.push(["A", r]),
    onError: (e) => errors.push(["A", e.message]),
  });
  const p2 = controller.run({
    scope: sessionA,
    fetcher: () => {
      fetchCount += 1;
      return Promise.resolve("duplicate-should-not-run");
    },
    onBusyChange: (b) => busyTrace.push(b),
    onSuccess: (r) => successes.push(["A-dup", r]),
    onError: (e) => errors.push(["A-dup", e.message]),
  });

  assert.equal(fetchCount, 1);
  assert.equal(p1, p2);
  assert.equal(controller.isInFlight(), true);

  // 2. Session switches from A to B while A is still in-flight
  controller.invalidate(sessionB);
  assert.equal(controller.isInFlight(), false);

  const d2 = createDeferred();
  const p3 = controller.run({
    scope: sessionB,
    fetcher: () => {
      fetchCount += 1;
      return d2.promise;
    },
    onBusyChange: (b) => busyTrace.push(b),
    onSuccess: (r) => successes.push(["B", r]),
    onError: (e) => errors.push(["B", e.message]),
  });
  assert.equal(fetchCount, 2);

  // Late failure from session A must be completely ignored
  d1.reject(new Error("old session A timed out"));
  const r1 = await p1;
  assert.equal(r1.status, "stale");
  assert.equal(errors.length, 0);
  assert.equal(controller.isInFlight(), true);

  // Session B succeeds cleanly
  d2.resolve({ selected_model: "model-b" });
  const r3 = await p3;
  assert.equal(r3.status, "ok");
  assert.deepEqual(successes, [["B", { selected_model: "model-b" }]]);
  assert.equal(controller.isInFlight(), false);
  assert.equal(busyTrace.at(-1), false);
});

test(
  "GlobalErrorBanner real component interaction: model-config retry, in-flight dedupe, dismiss-without-cancel, session switch, and unknown dismiss-only",
  withDomEnv(async ({ dom, root, rootEl }) => {
    const GlobalErrorBanner = loadGlobalErrorBannerComponent();
    const TIMEOUT_MSG =
      "Error invoking remote method 'core:model:getConfig': Error: The read operation timed out";

    const pendingCalls = [];
    let harnessApi = null;

    function TestApp({ initialSession }) {
      const [session, setSession] = useState(initialSession);
      const [globalError, setGlobalError] = useState(null);
      const [models, setModels] = useState({});
      const [retrying, setRetrying] = useState(false);
      const [auxWarning, setAuxWarning] = useState(null);
      const [dismissedAuxKey, setDismissedAuxKey] = useState("");
      const seqRef = useRef(0);
      const sessionRef = useRef(session);
      sessionRef.current = session;
      const [controller] = useState(createIdempotentReadController);

      const setError = useCallback((next) => {
        if (!next) {
          setGlobalError(null);
          return;
        }
        setGlobalError(createGlobalErrorEntry(next, ++seqRef.current));
      }, []);

      const clearSource = useCallback((source) => {
        setGlobalError((prev) => clearGlobalErrorBySource(prev, source));
      }, []);

      const loadModelConfig = useCallback(
        (targetSession = sessionRef.current) => {
          if (!targetSession) return Promise.resolve({ status: "skipped" });
          return controller.run({
            scope: targetSession,
            fetcher: () => {
              const d = createDeferred();
              pendingCalls.push({ session: targetSession, deferred: d });
              return d.promise;
            },
            onBusyChange: setRetrying,
            onSuccess: (res) => {
              setModels(res.available_models || {});
              clearSource(RETRYABLE_GLOBAL_ERROR_SOURCES.MODEL_CONFIG);
            },
            onError: (e) => {
              setError({
                message: e?.message || String(e),
                source: RETRYABLE_GLOBAL_ERROR_SOURCES.MODEL_CONFIG,
                retryActionId: RETRYABLE_GLOBAL_ERROR_SOURCES.MODEL_CONFIG,
              });
            },
          });
        },
        [controller, clearSource, setError],
      );

      useEffect(() => {
        clearSource(RETRYABLE_GLOBAL_ERROR_SOURCES.MODEL_CONFIG);
        if (!session) {
          controller.invalidate(null);
          setModels({});
          return undefined;
        }
        controller.invalidate(session);
        void loadModelConfig(session);
        return () => controller.invalidate(null);
      }, [session, controller, loadModelConfig, clearSource]);

      const auxKey = getAuxPersistenceWarningKey(auxWarning);
      useEffect(() => {
        if (!auxKey) setDismissedAuxKey("");
      }, [auxKey]);

      const retryHandlers = useMemo(
        () => ({
          [RETRYABLE_GLOBAL_ERROR_SOURCES.MODEL_CONFIG]: () => {
            void loadModelConfig();
          },
        }),
        [loadModelConfig],
      );
      const canRetry = isGlobalErrorRetryAvailable(globalError, retryHandlers);

      harnessApi = {
        setSession,
        setError,
        setAuxWarning,
        clearPanelError: () => clearSource("panel"),
        getModels: () => models,
      };

      return React.createElement(
        "div",
        { className: "app-content" },
        session && globalError
          ? React.createElement(GlobalErrorBanner, {
              message: globalError.message,
              canRetry,
              retrying:
                globalError.retryActionId === RETRYABLE_GLOBAL_ERROR_SOURCES.MODEL_CONFIG
                  ? retrying
                  : false,
              retryLabel: globalError.retryLabel || "重试",
              onRetry: canRetry ? retryHandlers[globalError.retryActionId] : null,
              onDismiss: () => setGlobalError((prev) => dismissGlobalError(prev, globalError.id)),
              dismissLabel: "关闭错误提示",
              dataAttributes: { "data-global-error-source": globalError.source },
            })
          : null,
        session && auxKey && dismissedAuxKey !== auxKey
          ? React.createElement(GlobalErrorBanner, {
              message: auxWarning.message,
              canRetry: false,
              onDismiss: () => setDismissedAuxKey(auxKey),
              dismissLabel: "关闭持久化告警",
              dataAttributes: { "data-aux-persistence-warning": auxWarning.code || "error" },
            })
          : null,
      );
    }

    const session1 = { user_id: "u1" };
    await act(async () => {
      root.render(React.createElement(TestApp, { initialSession: session1 }));
    });
    assert.equal(pendingCalls.length, 1);

    // 1. Initial getModelConfig times out -> banner shows full message + Retry + Close
    await act(async () => {
      pendingCalls[0].deferred.reject(new Error(TIMEOUT_MSG));
      await Promise.resolve();
    });

    const alertEl = rootEl.querySelector('[role="alert"]');
    assert.ok(alertEl, "Expected role=alert banner after getConfig timeout");
    assert.equal(alertEl.getAttribute("data-global-error-source"), "model-config");
    assert.ok(alertEl.textContent.includes(TIMEOUT_MSG));

    // Unrelated panel clear must NOT wipe model-config error
    await act(async () => {
      harnessApi.clearPanelError();
    });
    assert.ok(rootEl.querySelector('[role="alert"]'), "Panel clear must not erase model-config error");

    const retryBtn = rootEl.querySelector(".app-global-error-banner__btn--retry");
    const closeBtn = rootEl.querySelector(".app-global-error-banner__btn--close");
    assert.ok(retryBtn, "Expected Retry button for model-config error");
    assert.ok(closeBtn, "Expected Close button for model-config error");
    assert.equal(retryBtn.disabled, false);

    // 2. Click Retry -> enters retrying state; rapid second click must not duplicate request
    await act(async () => {
      retryBtn.click();
    });
    assert.equal(pendingCalls.length, 2);
    assert.equal(retryBtn.disabled, true);
    assert.equal(retryBtn.getAttribute("aria-busy"), "true");
    assert.ok(retryBtn.textContent.includes("重试中"));

    await act(async () => {
      retryBtn.click();
    });
    assert.equal(pendingCalls.length, 2, "Second click while in-flight must not duplicate fetch");

    // 3. Dismiss while in-flight hides banner WITHOUT cancelling in-flight request
    await act(async () => {
      closeBtn.click();
    });
    assert.equal(rootEl.querySelector('[role="alert"]'), null);

    // In-flight retry resolves -> model config still populates cleanly
    await act(async () => {
      pendingCalls[1].deferred.resolve({ available_models: { "Claude Sonnet": "claude-sonnet" } });
      await Promise.resolve();
    });
    assert.deepEqual(harnessApi.getModels(), { "Claude Sonnet": "claude-sonnet" });
    assert.equal(rootEl.querySelector('[role="alert"]'), null);

    // 4. Retry succeeds while banner stays open -> banner auto-clears
    await act(async () => {
      harnessApi.setError({
        message: TIMEOUT_MSG,
        source: RETRYABLE_GLOBAL_ERROR_SOURCES.MODEL_CONFIG,
        retryActionId: RETRYABLE_GLOBAL_ERROR_SOURCES.MODEL_CONFIG,
      });
    });
    const retryBtn2 = rootEl.querySelector(".app-global-error-banner__btn--retry");
    await act(async () => {
      retryBtn2.click();
    });
    assert.equal(pendingCalls.length, 3);
    await act(async () => {
      pendingCalls[2].deferred.resolve({ available_models: { "GPT-5": "gpt-5" } });
      await Promise.resolve();
    });
    assert.deepEqual(harnessApi.getModels(), { "GPT-5": "gpt-5" });
    assert.equal(rootEl.querySelector('[role="alert"]'), null);

    // 5. Unknown / side-effect error is strictly dismiss-only (NO retry button) and keyboard focusable
    await act(async () => {
      harnessApi.setError("续聊失败：HTTP 502");
    });
    assert.equal(rootEl.querySelector(".app-global-error-banner__btn--retry"), null);
    const unknownCloseBtn = rootEl.querySelector(".app-global-error-banner__btn--close");
    assert.ok(unknownCloseBtn);
    assert.equal(unknownCloseBtn.tagName, "BUTTON");
    assert.equal(unknownCloseBtn.getAttribute("type"), "button");
    unknownCloseBtn.focus();
    assert.equal(dom.window.document.activeElement, unknownCloseBtn);
    await act(async () => {
      unknownCloseBtn.click();
    });
    assert.equal(rootEl.querySelector('[role="alert"]'), null);

    // 6. Aux persistence warning preserves data attribute & role=alert, dismisses, and reappears on new warning
    await act(async () => {
      harnessApi.setAuxWarning({ code: "corrupt_state", message: "窗口布局文件损坏，已回退默认布局" });
    });
    const auxBanner = rootEl.querySelector('[data-aux-persistence-warning="corrupt_state"]');
    assert.ok(auxBanner);
    assert.equal(auxBanner.getAttribute("role"), "alert");
    assert.equal(auxBanner.querySelector(".app-global-error-banner__btn--retry"), null);
    await act(async () => {
      auxBanner.querySelector(".app-global-error-banner__btn--close").click();
    });
    assert.equal(rootEl.querySelector('[data-aux-persistence-warning="corrupt_state"]'), null);
    // Clearing and re-emitting brings it back
    await act(async () => {
      harnessApi.setAuxWarning(null);
    });
    await act(async () => {
      harnessApi.setAuxWarning({ code: "corrupt_state", message: "窗口布局文件损坏，已回退默认布局" });
    });
    assert.ok(rootEl.querySelector('[data-aux-persistence-warning="corrupt_state"]'));

    // 7. Session switch invalidates stale in-flight failure from previous session
    const session2 = { user_id: "u2" };
    await act(async () => {
      harnessApi.setSession(session2);
    });
    assert.equal(pendingCalls.length, 4);
    assert.equal(pendingCalls[3].session, session2);

    const session3 = { user_id: "u3" };
    await act(async () => {
      harnessApi.setSession(session3);
    });
    assert.equal(pendingCalls.length, 5);
    await act(async () => {
      pendingCalls[3].deferred.reject(new Error("stale session2 error"));
      await Promise.resolve();
    });
    assert.equal(rootEl.querySelector('[data-global-error-source="model-config"]'), null);
    await act(async () => {
      pendingCalls[4].deferred.resolve({ available_models: { "Model U3": "u3-model" } });
      await Promise.resolve();
    });
    assert.deepEqual(harnessApi.getModels(), { "Model U3": "u3-model" });
  }),
);

test("CSS rules align global error banner with conversation bar, protect drag region, narrow width, settings margin, and dark theme", () => {
  const appCss = fs.readFileSync(path.join(repoRoot, "src", "app.css"), "utf8");
  const darkCss = fs.readFileSync(path.join(repoRoot, "src", "theme-desktop.css"), "utf8");

  assert.match(appCss, /\.app-content\s*>\s*\.error-message\.app-global-error-banner/);
  assert.match(appCss, /margin-inline-start:\s*var\(--cowriter-conversation-bar-inline-start,\s*16px\)/);
  assert.match(appCss, /margin-inline-end:\s*calc\(var\(--cowriter-conversation-bar-scroll-pad,\s*12px\)\s*\+\s*9px\)/);
  assert.match(appCss, /\.app-content\s*>\s*\.app-global-error-banner\s*~\s*\.settings-page\s*\{\s*margin-top:\s*0;/);
  assert.match(appCss, /-webkit-app-region:\s*no-drag;/);
  assert.match(appCss, /\.app-global-error-banner__btn:focus-visible/);
  assert.match(appCss, /@media\s*\(max-width:\s*520px\)/);
  assert.match(darkCss, /html\[data-theme="dark"\]\s*\.app-global-error-banner__btn/);
});

test("createIdempotentReadController handles synchronous throws cleanly without wedging busy state", async () => {
  const controller = createIdempotentReadController();
  const busyTrace = [];
  const errors = [];

  const res = await controller.run({
    scope: "core-1",
    fetcher: () => {
      throw new Error("sync IPC bridge failure");
    },
    onBusyChange: (b) => busyTrace.push(b),
    onError: (e) => errors.push(e.message),
  });

  assert.equal(res.status, "error");
  assert.deepEqual(errors, ["sync IPC bridge failure"]);
  assert.equal(controller.isInFlight(), false);
  assert.deepEqual(busyTrace, [true, false]);
});

test("src/index.js wires GlobalErrorBanner, source-scoped clearing, safe retry allowlist, and preserves LoginForm & aux warning contracts", () => {
  const indexSrc = fs.readFileSync(path.join(repoRoot, "src", "index.js"), "utf8");
  assert.doesNotMatch(indexSrc, /<p className="error-message">\{error\}<\/p>/);
  assert.match(indexSrc, /<GlobalErrorBanner[\s\S]*data-global-error-source/);
  assert.match(indexSrc, /<GlobalErrorBanner[\s\S]*data-global-error-kind/);
  assert.match(indexSrc, /<GlobalErrorBanner[\s\S]*data-aux-persistence-warning/);
  assert.match(indexSrc, /resolveGlobalErrorPresentation\(/);
  assert.match(indexSrc, /GLOBAL_ERROR_KINDS\.LOCAL_CORE_UNREACHABLE/);
  assert.match(indexSrc, /onAction=\{globalErrorCanNavigateCoreStatus \? handleGoToExecutorInSettings : null\}/);
  assert.match(indexSrc, /onPanelError=\{handlePanelError\}/);
  assert.match(indexSrc, /loginError=\{globalError\?\.message \|\| ""\}/);
  assert.match(indexSrc, /RETRYABLE_GLOBAL_ERROR_SOURCES\.MODEL_CONFIG/);
  assert.match(indexSrc, /RETRYABLE_GLOBAL_ERROR_SOURCES\.RUNTIME_INFO/);
});

test("parseLocalCoreEndpoint and classifyLocalCoreConnectionError precisely match local Core refusal without misclassifying other network failures", { timeout: 10000 }, () => {
  assert.deepEqual(parseLocalCoreEndpoint(), { host: "127.0.0.1", port: "18300" });
  assert.deepEqual(parseLocalCoreEndpoint(DEFAULT_LOCAL_CORE_URL), { host: "127.0.0.1", port: "18300" });
  assert.deepEqual(parseLocalCoreEndpoint("http://localhost:19300"), { host: "localhost", port: "19300" });
  assert.deepEqual(parseLocalCoreEndpoint("http://[::1]:18300"), { host: "[::1]", port: "18300" });
  // Non-loopback or malformed URLs must fail closed
  assert.equal(parseLocalCoreEndpoint("https://flops.xenotech.studio"), null);
  assert.equal(parseLocalCoreEndpoint("http://10.0.0.1:18300"), null);
  assert.equal(parseLocalCoreEndpoint("ftp://127.0.0.1:18300"), null);
  assert.equal(parseLocalCoreEndpoint("not-a-url"), null);

  // Positive cases: exact screenshot error & real local Core variants
  const screenshotErr =
    "Error invoking remote method 'core:chat:getConversation': Error: connect ECONNREFUSED 127.0.0.1:18300";
  assert.deepEqual(classifyLocalCoreConnectionError(screenshotErr), {
    kind: GLOBAL_ERROR_KINDS.LOCAL_CORE_UNREACHABLE,
    ipcMethod: "core:chat:getConversation",
    errno: "ECONNREFUSED",
    host: "127.0.0.1",
    port: "18300",
    endpoint: "127.0.0.1:18300",
  });

  const prefixedBranchErr =
    "续聊失败：Error invoking remote method 'core:chat:continueConversation': Error: connect ECONNREFUSED 127.0.0.1:18300";
  assert.equal(classifyLocalCoreConnectionError(prefixedBranchErr)?.ipcMethod, "core:chat:continueConversation");

  const ipv6Err =
    "Error invoking remote method 'core:model:getConfig': AggregateError [ECONNREFUSED]: connect ECONNREFUSED ::1:18300";
  assert.deepEqual(classifyLocalCoreConnectionError(ipv6Err), {
    kind: GLOBAL_ERROR_KINDS.LOCAL_CORE_UNREACHABLE,
    ipcMethod: "core:model:getConfig",
    errno: "ECONNREFUSED",
    host: "::1",
    port: "18300",
    endpoint: "::1:18300",
  });

  assert.equal(
    classifyLocalCoreConnectionError(
      "Error invoking remote method 'core:chat:getConversation': Error: connect ECONNREFUSED [::1]:18300",
    )?.endpoint,
    "[::1]:18300",
  );
  assert.equal(
    classifyLocalCoreConnectionError(
      "Error invoking remote method 'core:chat:getConversation': Error: connect WSAECONNREFUSED localhost:18300",
    )?.errno,
    "WSAECONNREFUSED",
  );
  assert.equal(
    classifyLocalCoreConnectionError("Error: connect ECONNREFUSED 127.0.0.1:18300")?.endpoint,
    "127.0.0.1:18300",
  );
  assert.equal(
    classifyLocalCoreConnectionError("connect ECONNREFUSED 127.0.0.1:18300")?.endpoint,
    "127.0.0.1:18300",
  );

  // Custom configured FLOPS_RUNTIME_URL port must match only that port
  assert.equal(
    classifyLocalCoreConnectionError(
      "Error invoking remote method 'core:chat:getConversation': Error: connect ECONNREFUSED 127.0.0.1:18399",
      { runtimeBaseUrl: "http://127.0.0.1:18399" },
    )?.port,
    "18399",
  );
  assert.equal(
    classifyLocalCoreConnectionError(screenshotErr, { runtimeBaseUrl: "http://127.0.0.1:18399" }),
    null,
  );

  // Negative cases: other network errors, proxy ports, remote hosts, timeouts, non-core IPC must NEVER match
  const nonLocalCoreErrors = [
    "",
    "   ",
    "Error invoking remote method 'core:chat:getConversation': Error: connect ECONNREFUSED 127.0.0.1:7890",
    "Error invoking remote method 'core:chat:getConversation': Error: connect ECONNREFUSED 127.0.0.1:183001",
    "Error invoking remote method 'core:chat:getConversation': Error: connect ECONNREFUSED 10.0.0.1:18300",
    "Error invoking remote method 'core:chat:getConversation': Error: connect ECONNREFUSED 192.168.1.5:18300",
    "Error invoking remote method 'core:chat:getConversation': Error: connect ECONNREFUSED 127.0.0.2:18300",
    "Error invoking remote method 'core:chat:getConversation': Error: connect ECONNREFUSED flops.xenotech.studio:18300",
    "Error invoking remote method 'browser:navigate': Error: connect ECONNREFUSED 127.0.0.1:18300",
    "Error invoking remote method 'core:chat:getConversation': Error: Upstream server error: connect ECONNREFUSED 127.0.0.1:18300",
    "Error invoking remote method 'core:chat:getConversation': Error: [Errno 61] Connection refused",
    "Error invoking remote method 'core:chat:getConversation': Error: HTTPConnectionPool(host='127.0.0.1', port=7890): Max retries exceeded",
    "Error invoking remote method 'core:model:getConfig': Error: The read operation timed out",
    "Runtime request timed out after 180000ms: http://127.0.0.1:18300/core/chat/conversations/1",
    "Error invoking remote method 'core:chat:getConversation': Error: getaddrinfo ENOTFOUND flops.xenotech.studio",
    "Error invoking remote method 'core:chat:getConversation': Error: connect ETIMEDOUT 1.2.3.4:443",
    "Error invoking remote method 'core:chat:getConversation': Error: read ECONNRESET",
    "Error invoking remote method 'core:chat:getConversation': Error: socket hang up",
    "Error invoking remote method 'core:chat:getConversation': Error: Runtime request failed: 502",
    "远程服务报错：connect ECONNREFUSED 127.0.0.1:18300",
    "TypeError: Failed to fetch",
    "续聊失败：HTTP 502",
    "CERT_HAS_EXPIRED",
  ];
  for (const msg of nonLocalCoreErrors) {
    assert.equal(
      classifyLocalCoreConnectionError(msg),
      null,
      `Must NOT classify as local Core failure: ${msg}`,
    );
    const presentation = resolveGlobalErrorPresentation(createGlobalErrorEntry(msg, 1));
    if (msg.trim()) {
      assert.equal(presentation.kind, GLOBAL_ERROR_KINDS.DEFAULT);
      assert.equal(presentation.displayMessage, msg.trim());
      assert.equal(presentation.rawDetail, "");
      assert.equal(presentation.canShowAction, false);
    }
  }
});

test(
  "Real component interaction: local Core ECONNREFUSED shows friendly guidance, preserves raw detail, navigates to real ExecuterTab without auto-restart, and keeps normal errors intact",
  { timeout: 10000 },
  withDomEnv(async ({ dom, root, rootEl }) => {
    const GlobalErrorBanner = loadGlobalErrorBannerComponent();
    const ExecuterTab = loadExecuterTabComponent();
    const SCREENSHOT_ERR =
      "Error invoking remote method 'core:chat:getConversation': Error: connect ECONNREFUSED 127.0.0.1:18300";
    const PROXY_ERR =
      "Error invoking remote method 'core:chat:getConversation': Error: connect ECONNREFUSED 127.0.0.1:7890";

    const runtimeActionCalls = [];
    let harnessApi = null;

    function TestCoreNavigationApp() {
      const [session, setSession] = useState({ user_id: "steven", device_id: "dev-mac-1" });
      const [activeTab, setActiveTab] = useState("chat");
      const [activeSettingsSection, setActiveSettingsSection] = useState("general");
      const [standaloneBrowserOpen, setStandaloneBrowserOpen] = useState(false);
      const [runtimeUp, setRuntimeUp] = useState(false);
      const [runtimeInfo, setRuntimeInfo] = useState({
        ok: false,
        runtime_up: false,
        details_state: "offline",
        device: { device_id: "dev-mac-1", device_name: "Steven MacBook" },
      });
      const [globalError, setGlobalError] = useState(null);
      const seqRef = useRef(0);

      const handlePanelError = useCallback((message) => {
        if (!message) {
          setGlobalError((prev) => clearGlobalErrorBySource(prev, "panel"));
          return;
        }
        setGlobalError(createGlobalErrorEntry({ message, source: "panel" }, ++seqRef.current));
      }, []);

      const setError = useCallback((next) => {
        if (!next) {
          setGlobalError(null);
          return;
        }
        setGlobalError(createGlobalErrorEntry(next, ++seqRef.current));
      }, []);

      const handleGoToExecutorInSettings = useCallback(() => {
        setStandaloneBrowserOpen(false);
        setActiveTab("settings");
        setActiveSettingsSection("executor");
      }, []);

      const onCoreStatusSettingsPage = Boolean(
        session && activeTab === "settings" && activeSettingsSection === "executor" && !standaloneBrowserOpen,
      );
      const presentation = useMemo(
        () =>
          resolveGlobalErrorPresentation(globalError, {
            runtimeBaseUrl: DEFAULT_LOCAL_CORE_URL,
            onCoreStatusPage: onCoreStatusSettingsPage,
          }),
        [globalError, onCoreStatusSettingsPage],
      );
      const canNavigateCoreStatus = Boolean(
        session &&
          presentation?.kind === GLOBAL_ERROR_KINDS.LOCAL_CORE_UNREACHABLE &&
          presentation.canShowAction,
      );
      const retryHandlers = useMemo(
        () => ({
          [RETRYABLE_GLOBAL_ERROR_SOURCES.MODEL_CONFIG]: () => {
            runtimeActionCalls.push("retry-model-config");
          },
        }),
        [],
      );
      const canRetry = isGlobalErrorRetryAvailable(globalError, retryHandlers);

      harnessApi = {
        handlePanelError,
        setError,
        setSession,
        setActiveTab,
        setActiveSettingsSection,
        setStandaloneBrowserOpen,
        setRuntimeUp,
        setRuntimeInfo,
        getRoute: () => ({ activeTab, activeSettingsSection, standaloneBrowserOpen }),
      };

      return React.createElement(
        "div",
        { className: "app-content" },
        session && globalError
          ? React.createElement(GlobalErrorBanner, {
              message: presentation?.displayMessage || globalError.message,
              rawDetail: presentation?.rawDetail || "",
              detailsLabel: presentation?.detailsLabel || "技术详情",
              actionLabel: canNavigateCoreStatus ? presentation.actionLabel : "",
              actionTitle: canNavigateCoreStatus ? presentation.actionTitle : "",
              onAction: canNavigateCoreStatus ? handleGoToExecutorInSettings : null,
              canRetry,
              retrying: false,
              retryLabel: globalError.retryLabel || "重试",
              onRetry: canRetry ? retryHandlers[globalError.retryActionId] : null,
              onDismiss: () => setGlobalError((prev) => dismissGlobalError(prev, globalError.id)),
              dismissLabel: "关闭错误提示",
              dataAttributes: {
                "data-global-error-source": globalError.source,
                ...(presentation?.kind && presentation.kind !== GLOBAL_ERROR_KINDS.DEFAULT
                  ? { "data-global-error-kind": presentation.kind }
                  : null),
              },
            })
          : null,
        session && activeTab === "settings" && activeSettingsSection === "executor" && !standaloneBrowserOpen
          ? React.createElement(
              "section",
              { className: "settings-section settings-section--executor", "data-settings-section": "executor" },
              React.createElement(ExecuterTab, {
                coreApi: { platform: "darwin" },
                session,
                runtimeInfo,
                runtimeUp,
                executorConfigLoading: false,
                executorConfigSaveLoading: false,
                executorWorkspaceRoot: "",
                onExecutorWorkspaceChange: () => {},
                onExecutorWorkspaceBlur: () => {},
                executorAllowOutside: false,
                onExecutorAllowOutsideToggle: () => {},
                executorConfigSaveError: "",
                workspacePlaceholder: "/Users/steven",
                onRuntimeStart: () => {
                  runtimeActionCalls.push("start");
                },
                onRuntimeRestart: () => {
                  runtimeActionCalls.push("restart");
                },
                onRuntimeStop: () => {
                  runtimeActionCalls.push("stop");
                },
                onRefreshRuntimeInfo: () => {
                  runtimeActionCalls.push("refresh");
                },
                runtimeCtlLoading: false,
                runtimeInfoRefreshing: false,
                runtimeControlError: "",
              }),
            )
          : null,
      );
    }

    await act(async () => {
      root.render(React.createElement(TestCoreNavigationApp));
    });

    // 1. Trigger exact user screenshot error from ChatConversationPanel -> handlePanelError
    await act(async () => {
      harnessApi.handlePanelError(SCREENSHOT_ERR);
    });

    const alertEl = rootEl.querySelector('[role="alert"]');
    assert.ok(alertEl, "Expected role=alert GlobalErrorBanner");
    assert.equal(alertEl.getAttribute("aria-atomic"), "true");
    assert.equal(alertEl.getAttribute("data-global-error-source"), "panel");
    assert.equal(alertEl.getAttribute("data-global-error-kind"), "local-core-unreachable");

    const textEl = alertEl.querySelector(".app-global-error-banner__text");
    assert.ok(textEl.textContent.includes("无法连接本机 Flops Core 内核"));
    assert.ok(textEl.textContent.includes("127.0.0.1:18300"));
    assert.ok(textEl.textContent.includes("设置 → Executor"));

    // Preserves verbatim diagnosable raw error inside native <details>
    const detailsEl = alertEl.querySelector("details.app-global-error-banner__details");
    const summaryEl = alertEl.querySelector("summary.app-global-error-banner__details-summary");
    const rawCodeEl = alertEl.querySelector("code.app-global-error-banner__raw");
    assert.ok(detailsEl && summaryEl && rawCodeEl, "Expected collapsible raw diagnostic detail");
    assert.equal(summaryEl.textContent.trim(), "技术详情");
    assert.equal(rawCodeEl.textContent, SCREENSHOT_ERR);

    // Fail-closed: panel error has NO Retry button, only navigation action + Close
    assert.equal(alertEl.querySelector(".app-global-error-banner__btn--retry"), null);
    const navBtn = alertEl.querySelector(".app-global-error-banner__btn--action");
    const closeBtn = alertEl.querySelector(".app-global-error-banner__btn--close");
    assert.ok(navBtn, "Expected core status navigation button");
    assert.ok(closeBtn, "Expected dismiss button");
    assert.equal(navBtn.tagName, "BUTTON");
    assert.equal(navBtn.getAttribute("type"), "button");
    assert.equal(navBtn.textContent.trim(), "查看内核状态");

    // Keyboard focus accessibility
    navBtn.focus();
    assert.equal(dom.window.document.activeElement, navBtn);
    assert.equal(closeBtn.getAttribute("aria-label"), "关闭错误提示");

    // 2. Click navigation button -> lands on existing Settings -> Executor page (ExecuterTab), ZERO auto-restart
    await act(async () => {
      navBtn.click();
    });
    assert.deepEqual(harnessApi.getRoute(), {
      activeTab: "settings",
      activeSettingsSection: "executor",
      standaloneBrowserOpen: false,
    });
    assert.deepEqual(runtimeActionCalls, [], "Navigating to Core status page must NEVER auto-start/restart Core");

    // Real ExecuterTab is now rendered with its existing Core status card & toolbar actions
    const coreCard = rootEl.querySelector('section[aria-label="Core 运行状态"]');
    const coreToolbar = rootEl.querySelector('[role="toolbar"][aria-label="Core 操作"]');
    assert.ok(coreCard, "Expected real ExecuterTab Core status card");
    assert.ok(coreToolbar, "Expected real ExecuterTab Core toolbar");
    const startBtn = coreToolbar.querySelector('button[aria-label="启动 Core"]');
    const restartBtn = coreToolbar.querySelector('button[aria-label="重启 Core"]');
    const stopBtn = coreToolbar.querySelector('button[aria-label="停止 Core"]');
    assert.ok(startBtn && restartBtn && stopBtn);
    assert.equal(startBtn.disabled, false, "When Core is offline, existing Start Core button is enabled");

    // Redundant navigation button hides once already on Executor page, while raw details stay inspectable
    assert.equal(rootEl.querySelector(".app-global-error-banner__btn--action"), null);
    assert.ok(rootEl.querySelector(".app-global-error-banner__text").textContent.includes("请在下方查看当前状态"));
    assert.equal(rootEl.querySelector("code.app-global-error-banner__raw").textContent, SCREENSHOT_ERR);

    // User can explicitly invoke existing Start Core / Restart Core actions on ExecuterTab
    await act(async () => {
      startBtn.click();
    });
    assert.deepEqual(runtimeActionCalls, ["start"]);

    // When Core state is unknown or online, existing Restart Core button is enabled and works
    await act(async () => {
      harnessApi.setRuntimeUp(true);
      harnessApi.setRuntimeInfo({
        ok: true,
        runtime_up: true,
        details_state: "current",
        device: { device_id: "dev-mac-1", device_name: "Steven MacBook" },
      });
    });
    const restartBtnOnline = rootEl.querySelector('button[aria-label="重启 Core"]');
    assert.equal(restartBtnOnline.disabled, false);
    await act(async () => {
      restartBtnOnline.click();
    });
    assert.deepEqual(runtimeActionCalls, ["start", "restart"]);

    // 3. Allowlisted model-config local Core error on Chat tab shows BOTH navigation button and Retry button
    await act(async () => {
      harnessApi.setActiveTab("chat");
      harnessApi.setError({
        message: "Error invoking remote method 'core:model:getConfig': Error: connect ECONNREFUSED 127.0.0.1:18300",
        source: RETRYABLE_GLOBAL_ERROR_SOURCES.MODEL_CONFIG,
        retryActionId: RETRYABLE_GLOBAL_ERROR_SOURCES.MODEL_CONFIG,
      });
    });
    assert.ok(rootEl.querySelector(".app-global-error-banner__btn--action"));
    assert.ok(rootEl.querySelector(".app-global-error-banner__btn--retry"));

    // 4. Normal other network error (proxy port 7890) keeps exact original semantics without Core nav button
    await act(async () => {
      harnessApi.handlePanelError(PROXY_ERR);
    });
    const normalAlert = rootEl.querySelector('[role="alert"]');
    assert.equal(normalAlert.getAttribute("data-global-error-kind"), null);
    assert.equal(normalAlert.querySelector(".app-global-error-banner__text").textContent, PROXY_ERR);
    assert.equal(normalAlert.querySelector(".app-global-error-banner__details"), null);
    assert.equal(normalAlert.querySelector(".app-global-error-banner__btn--action"), null);

    // 5. Permission guard: logged-out state hides banner and Executor settings
    await act(async () => {
      harnessApi.handlePanelError(SCREENSHOT_ERR);
      harnessApi.setSession(null);
    });
    assert.equal(rootEl.querySelector('[role="alert"]'), null);
    assert.equal(rootEl.querySelector('section[aria-label="Core 运行状态"]'), null);
  }),
);

test(
  "Narrow window & accessibility rules cover Core action button, collapsible technical details, focus rings, no-drag, and dark theme",
  { timeout: 10000 },
  withDomEnv(async ({ dom, root, rootEl }) => {
    const GlobalErrorBanner = loadGlobalErrorBannerComponent();
    const appCss = fs.readFileSync(path.join(repoRoot, "src", "app.css"), "utf8");
    const darkCss = fs.readFileSync(path.join(repoRoot, "src", "theme-desktop.css"), "utf8");

    // Verify narrow-window, wrapping, focus-visible, no-drag, selectable raw detail, and dark theme CSS contracts
    assert.match(appCss, /\.app-global-error-banner__actions\s*\{[\s\S]*flex-wrap:\s*wrap;/);
    assert.match(appCss, /\.app-global-error-banner__btn\s*\{[\s\S]*max-width:\s*100%;/);
    assert.match(appCss, /\.app-global-error-banner__btn--action\s*\{/);
    assert.match(appCss, /\.app-global-error-banner__details-summary\s*\{[\s\S]*-webkit-app-region:\s*no-drag;/);
    assert.match(appCss, /\.app-global-error-banner__details-summary:focus-visible\s*\{/);
    assert.match(appCss, /\.app-global-error-banner__raw\s*\{[\s\S]*user-select:\s*text;[\s\S]*overflow-wrap:\s*anywhere;/);
    assert.match(appCss, /\.app-global-error-banner__body:has\(\.app-global-error-banner__details\[open\]\)/);
    assert.match(darkCss, /html\[data-theme="dark"\]\s*\.app-global-error-banner__btn--action/);
    assert.match(darkCss, /html\[data-theme="dark"\]\s*\.app-global-error-banner__raw/);

    // Simulate narrow window viewport (360px) with action + retry + close + collapsible details
    Object.defineProperty(dom.window, "innerWidth", { value: 360, configurable: true });
    let actionClicks = 0;
    let dismissClicks = 0;
    const rawErr =
      "Error invoking remote method 'core:chat:getConversation': Error: connect ECONNREFUSED 127.0.0.1:18300";
    const presentation = resolveGlobalErrorPresentation(
      createGlobalErrorEntry({ message: rawErr, source: "panel" }, 1),
      { runtimeBaseUrl: DEFAULT_LOCAL_CORE_URL, onCoreStatusPage: false },
    );

    await act(async () => {
      root.render(
        React.createElement(GlobalErrorBanner, {
          message: presentation.displayMessage,
          rawDetail: presentation.rawDetail,
          detailsLabel: presentation.detailsLabel,
          actionLabel: presentation.actionLabel,
          actionTitle: presentation.actionTitle,
          onAction: () => {
            actionClicks += 1;
          },
          canRetry: true,
          onRetry: () => {},
          onDismiss: () => {
            dismissClicks += 1;
          },
          dismissLabel: "关闭错误提示",
          dataAttributes: {
            "data-global-error-source": "panel",
            "data-global-error-kind": presentation.kind,
          },
        }),
      );
    });

    const banner = rootEl.querySelector('[role="alert"]');
    assert.ok(banner);
    assert.equal(banner.getAttribute("aria-atomic"), "true");
    const details = banner.querySelector("details");
    const summary = banner.querySelector("summary");
    const actionBtn = banner.querySelector(".app-global-error-banner__btn--action");
    const retryBtn = banner.querySelector(".app-global-error-banner__btn--retry");
    const closeBtn = banner.querySelector(".app-global-error-banner__btn--close");
    assert.ok(details && summary && actionBtn && retryBtn && closeBtn);

    // Every interactive control in the narrow banner is focusable and reachable
    for (const control of [summary, actionBtn, retryBtn, closeBtn]) {
      control.focus();
      assert.equal(dom.window.document.activeElement, control);
    }

    // Native <details> toggles open cleanly without dismissing or firing navigation
    assert.equal(details.open, false);
    await act(async () => {
      summary.click();
    });
    assert.equal(details.open, true);
    assert.equal(actionClicks, 0);
    assert.equal(dismissClicks, 0);

    await act(async () => {
      actionBtn.click();
    });
    assert.equal(actionClicks, 1);

    await act(async () => {
      closeBtn.click();
    });
    assert.equal(dismissClicks, 1);
  }),
);

test(
  "handlePanelError whitespace guard in src/index.js never wipes unrelated GlobalErrorBanner alerts",
  withDomEnv(async ({ root, rootEl }) => {
    const indexSrc = fs.readFileSync(path.join(repoRoot, "src", "index.js"), "utf8");
    const handleMatch = indexSrc.match(/const handlePanelError = useCallback\(([\s\S]*?)\n  \}, \[\]\);/);
    assert.ok(handleMatch, "Expected handlePanelError in src/index.js");
    assert.match(handleMatch[1], /typeof input === "string" && !input\.trim\(\)/, "Whitespace-only string must only clear panel source");
    assert.match(handleMatch[1], /if \(!entry\) return;/, "Empty/whitespace object payload must not call setGlobalError(null)");

    const GlobalErrorBanner = loadGlobalErrorBannerComponent();
    let api = null;

    function WhitespaceGuardHost() {
      const [globalError, setGlobalError] = useState(null);
      const seqRef = useRef(0);

      // Mirror exact handlePanelError implementation from src/index.js
      const handlePanelError = useCallback((input) => {
        if (!input || (typeof input === "string" && !input.trim())) {
          setGlobalError((prev) => clearGlobalErrorBySource(prev, "panel"));
          return;
        }
        if (typeof input === "object" && !Array.isArray(input)) {
          const source = input.source === "panel-boot" ? "panel-boot" : "panel";
          const scope = typeof input.scope === "string" && input.scope.trim() ? input.scope.trim() : null;
          if (input.clear === true) {
            setGlobalError((prev) => clearGlobalErrorBySource(prev, source, scope));
            return;
          }
          const entry = createGlobalErrorEntry(
            {
              message: input.message,
              source,
              ...(scope ? { scope } : null),
            },
            ++seqRef.current,
          );
          if (!entry) return;
          setGlobalError(entry);
          return;
        }
        const entry = createGlobalErrorEntry({ message: input, source: "panel" }, ++seqRef.current);
        if (!entry) return;
        setGlobalError(entry);
      }, []);

      api = {
        setModelConfigError: () =>
          setGlobalError(
            createGlobalErrorEntry(
              {
                message: "模型配置获取失败",
                source: RETRYABLE_GLOBAL_ERROR_SOURCES.MODEL_CONFIG,
                retryActionId: RETRYABLE_GLOBAL_ERROR_SOURCES.MODEL_CONFIG,
              },
              ++seqRef.current,
            ),
          ),
        handlePanelError,
      };

      return globalError
        ? React.createElement(GlobalErrorBanner, {
            message: globalError.message,
            onDismiss: () => setGlobalError((prev) => dismissGlobalError(prev, globalError.id)),
            dataAttributes: { "data-global-error-source": globalError.source },
          })
        : null;
    }

    await act(async () => {
      root.render(React.createElement(WhitespaceGuardHost));
    });
    await act(async () => {
      api.setModelConfigError();
    });
    assert.ok(rootEl.querySelector('[data-global-error-source="model-config"]'));

    // Whitespace-only strings and empty-message objects must NOT wipe unrelated model-config alert!
    for (const payload of [
      "   ",
      "\n\t",
      { message: "   ", source: "panel" },
      { message: "", source: "panel-boot", scope: "conv-1" },
    ]) {
      await act(async () => {
        api.handlePanelError(payload);
      });
      assert.ok(
        rootEl.querySelector('[data-global-error-source="model-config"]'),
        `Unrelated model-config alert must survive handlePanelError(${JSON.stringify(payload)})`,
      );
    }

    // Conversely, a panel-sourced error IS cleared by whitespace string without touching other sources
    await act(async () => {
      api.handlePanelError("普通面板报错");
    });
    assert.ok(rootEl.querySelector('[data-global-error-source="panel"]'));
    await act(async () => {
      api.handlePanelError("   ");
    });
    assert.equal(rootEl.querySelector('[role="alert"]'), null);
  }),
);
