import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import {
  RETRYABLE_GLOBAL_ERROR_SOURCES,
  clearGlobalErrorBySource,
  createGlobalErrorEntry,
  createIdempotentReadController,
  dismissGlobalError,
  getAuxPersistenceWarningKey,
  isGlobalErrorRetryAvailable,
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
  assert.match(indexSrc, /<GlobalErrorBanner[\s\S]*data-aux-persistence-warning/);
  assert.match(indexSrc, /onPanelError=\{handlePanelError\}/);
  assert.match(indexSrc, /loginError=\{globalError\?\.message \|\| ""\}/);
  assert.match(indexSrc, /RETRYABLE_GLOBAL_ERROR_SOURCES\.MODEL_CONFIG/);
  assert.match(indexSrc, /RETRYABLE_GLOBAL_ERROR_SOURCES\.RUNTIME_INFO/);
});
