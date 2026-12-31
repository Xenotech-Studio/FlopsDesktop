/**
 * B1 + Non-blocking #3 regression suite:
 *  - Verifies AuxWorkspaceWindowRoot & CocoderPorts ONLY degrade to "old main process"
 *    on explicit `No handler registered for 'aux:...'` rejections.
 *  - Verifies genuine IPC throws and `{ ok: false }` results are logged (`console.error`),
 *    surfaced honestly (NEVER misreported as old main process), and produce ZERO unhandledrejections.
 *  - Verifies App-level fallback PortForwardDialogHost opens when no primary ChatConversationPanel
 *    host is active (e.g. main window on non-chat page), and yields cleanly when a primary host IS active.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");

const babel = require("@babel/core");
const React = require("react");
const { act } = React;

{
  const bootDom = new JSDOM("<!doctype html><html><body></body></html>");
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.window = bootDom.window;
  globalThis.document = bootDom.window.document;
  require("react-dom/client");
  globalThis.window = prevWin;
  globalThis.document = prevDoc;
  bootDom.window.close();
}
const { createRoot } = require("react-dom/client");

const moduleCache = new Map();
function loadModule(absPath, overrides = {}) {
  const cacheKey = `${absPath}::${Object.keys(overrides).sort().join(",")}`;
  if (moduleCache.has(cacheKey)) return moduleCache.get(cacheKey).exports;
  const source = fs.readFileSync(absPath, "utf8");
  const transformed = babel.transformSync(source, {
    filename: absPath,
    configFile: false,
    babelrc: false,
    presets: [
      ["@babel/preset-env", { targets: { node: "current" }, modules: "commonjs" }],
      ["@babel/preset-react", { runtime: "classic" }],
    ],
  }).code;
  const mod = { exports: {} };
  moduleCache.set(cacheKey, mod);
  const dir = path.dirname(absPath);
  const localRequire = (spec) => {
    if (spec.endsWith(".css")) return {};
    if (spec in overrides) return overrides[spec];
    if (spec.startsWith(".")) {
      const candidates = [
        path.resolve(dir, spec),
        path.resolve(dir, `${spec}.jsx`),
        path.resolve(dir, `${spec}.js`),
        path.resolve(dir, `${spec}.mjs`),
        path.resolve(dir, `${spec}.cjs`),
      ];
      const hit = candidates.find((p) => fs.existsSync(p) && fs.statSync(p).isFile());
      if (!hit) throw new Error(`Cannot resolve ${spec} from ${absPath}`);
      const rel = path.relative(ROOT, hit).replace(/\\/g, "/");
      if (rel in overrides) return overrides[rel];
      return loadModule(hit, overrides);
    }
    return require(spec);
  };
  vm.runInThisContext(`(function(exports, require, module, __filename, __dirname) {\n${transformed}\n})`, {
    filename: absPath,
  })(mod.exports, localRequire, mod, absPath, dir);
  return mod.exports;
}

function withDom(fn) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost:4000/?platform=darwin",
  });
  const win = dom.window;
  const doc = win.document;
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    CustomEvent: globalThis.CustomEvent,
    ResizeObserver: globalThis.ResizeObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    getComputedStyle: globalThis.getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  class FakeRO { observe() {} unobserve() {} disconnect() {} }
  win.ResizeObserver = FakeRO;
  win.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0);
  win.cancelAnimationFrame = (id) => clearTimeout(id);
  globalThis.window = win;
  globalThis.document = doc;
  globalThis.HTMLElement = win.HTMLElement;
  globalThis.Element = win.Element;
  globalThis.Node = win.Node;
  globalThis.CustomEvent = win.CustomEvent;
  globalThis.ResizeObserver = FakeRO;
  globalThis.requestAnimationFrame = win.requestAnimationFrame;
  globalThis.cancelAnimationFrame = win.cancelAnimationFrame;
  globalThis.getComputedStyle = win.getComputedStyle.bind(win);
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return Promise.resolve()
    .then(() => fn({ dom, win, doc }))
    .finally(() => {
      Object.assign(globalThis, prev);
      win.close();
    });
}

const flush = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 5));
};

function makeAuxState() {
  return {
    auxWindowId: "aux-b1",
    displayMode: "active",
    showConversationBar: true,
    displayedConversationId: "conv-1",
    displayedConversationTitle: "Conv 1",
    matchesMainConversation: true,
    activeItemKey: "cobrowser:w1",
    zoom: 1,
    conversations: [
      { conversationId: "conv-1", title: "Conv 1", itemCount: 1, active: true },
      { conversationId: "conv-2", title: "Conv 2", itemCount: 1, active: false },
    ],
    items: [
      {
        kind: "cobrowser",
        itemId: "w1",
        itemKey: "cobrowser:w1",
        ownerConversationId: "conv-1",
        title: "Example Page",
        url: "https://example.com/",
        meta: { canGoBack: false, canGoForward: false, loading: false },
      },
    ],
  };
}

test("auxIpcError classifies ONLY explicit missing IPC handler errors as old main process", () => {
  const { isMissingIpcHandlerError, describeAuxIpcError } = loadModule(
    path.join(ROOT, "src", "lib", "auxIpcError.mjs"),
  );
  assert.equal(
    isMissingIpcHandlerError(new Error("Error invoking remote method 'aux:close-item': Error: No handler registered for 'aux:close-item'"), "aux:"),
    true,
  );
  assert.equal(
    isMissingIpcHandlerError(new Error("Error invoking remote method 'aux:close-item': Error: disk_io_failed"), "aux:"),
    false,
  );
  assert.equal(
    isMissingIpcHandlerError(new TypeError("An object could not be cloned"), "aux:"),
    false,
  );
  assert.equal(
    isMissingIpcHandlerError(new Error("No handler registered for 'other:chan'"), "aux:"),
    false,
  );

  const oldInfo = describeAuxIpcError(
    new Error("Error invoking remote method 'aux:open-management-tab': Error: No handler registered for 'aux:open-management-tab'"),
    { fallbackMessage: "打开密码管理失败", oldMainMessage: "旧主进程提示" },
  );
  assert.equal(oldInfo.isOldMain, true);
  assert.equal(oldInfo.message, "旧主进程提示");

  const realInfo = describeAuxIpcError(
    new Error("Error invoking remote method 'aux:open-management-tab': Error: ECONNREFUSED"),
    { fallbackMessage: "打开密码管理失败", oldMainMessage: "旧主进程提示" },
  );
  assert.equal(realInfo.isOldMain, false);
  assert.equal(realInfo.message, "打开密码管理失败：ECONNREFUSED");
});

test("B1: AuxWorkspaceWindowRoot distinguishes missing handler, { ok: false }, and real thrown errors without unhandledrejection", async () => {
  const AuxWorkspaceWindowRoot = loadModule(
    path.join(ROOT, "src", "components", "AuxWorkspaceWindowRoot.jsx"),
  ).default;

  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);

  const loggedErrors = [];
  const origConsoleError = console.error;
  console.error = (...args) => {
    loggedErrors.push(args.map((a) => String(a?.message ?? a)).join(" "));
  };

  try {
    await withDom(async ({ win, doc }) => {
      let stateCb = null;
      let closeItemImpl = async () => ({ ok: true });
      let closeConvImpl = async () => ({ ok: true });
      let openMgmtImpl = async () => ({ ok: true });
      let openPortImpl = async () => ({ ok: true });
      let toggleChromeImpl = async () => ({ ok: true, visible: true });
      let dismissChromeImpl = async () => ({ ok: true });
      let setBoundsImpl = async () => ({ ok: true });
      let portsStatusImpl = async () => ({
        ok: true,
        result: { exports: [{ id: "e1", port: 3000 }], imports: [] },
      });

      win.flopsAuxWindow = {
        platform: "darwin",
        ready: async () => ({ ok: true, state: makeAuxState() }),
        onState: (cb) => { stateCb = cb; return () => {}; },
        onBookmarksChanged: () => () => {},
        onProxyState: () => () => {},
        onZoom: () => () => {},
        onChromeVisibility: () => () => {},
        onPtrDragFeedback: () => () => {},
        onPtrDragCancelled: () => () => {},
        onHandoffPlay: () => () => {},
        onThemeChanged: () => () => {},
        listBookmarks: async () => ({ ok: true, bookmarks: [] }),
        getProxyState: async () => ({ ok: true, state: { mode: "direct", buttonEnabled: false } }),
        getZoom: async () => ({ ok: true, zoom: 1 }),
        setViewportBounds: (b) => setBoundsImpl(b),
        updateDropSurfaces: async () => ({ ok: true }),
        closeItem: (k) => closeItemImpl(k),
        closeConversation: (c) => closeConvImpl(c),
        openManagementTab: (p) => openMgmtImpl(p),
        getPortsStatus: () => portsStatusImpl(),
        openPortForward: () => openPortImpl(),
        toggleChrome: (p) => toggleChromeImpl(p),
        dismissChrome: () => dismissChromeImpl(),
        newTab: async () => ({ ok: true }),
      };

      const root = createRoot(doc.getElementById("root"));
      try {
        await act(async () => {
          root.render(React.createElement(AuxWorkspaceWindowRoot));
          await flush();
        });
        await act(async () => {
          stateCb?.(makeAuxState());
          await flush();
        });

        const readNotice = () => doc.getElementById("nav-notice")?.textContent || "";

        // 1) Real thrown error on closeItem -> MUST NOT say "主进程版本较旧", MUST log console.error
        loggedErrors.length = 0;
        closeItemImpl = async () => {
          throw new Error("Error invoking remote method 'aux:close-item': Error: server_crash_500");
        };
        await act(async () => {
          doc.querySelector('[aria-label="关闭标签页"]').click();
          await flush();
        });
        assert.match(readNotice(), /关闭标签页失败：server_crash_500/);
        assert.doesNotMatch(readNotice(), /主进程版本较旧/);
        assert.ok(loggedErrors.some((l) => l.includes("closeItem") && l.includes("server_crash_500")));

        // 2) `{ ok: false }` return on closeItem -> MUST show real userMessage/error, NEVER old-main
        loggedErrors.length = 0;
        closeItemImpl = async () => ({ ok: false, error: "db_locked", userMessage: "服务端拒绝关闭（db_locked）" });
        await act(async () => {
          doc.querySelector('[aria-label="关闭标签页"]').click();
          await flush();
        });
        assert.equal(readNotice(), "服务端拒绝关闭（db_locked）");
        assert.doesNotMatch(readNotice(), /主进程版本较旧/);
        assert.ok(loggedErrors.some((l) => l.includes("closeItem failed")));

        // 3) Explicit missing IPC handler on closeItem -> degrades cleanly to old-main notice, zero console.error
        loggedErrors.length = 0;
        closeItemImpl = async () => {
          throw new Error("Error invoking remote method 'aux:close-item': Error: No handler registered for 'aux:close-item'");
        };
        await act(async () => {
          doc.querySelector('[aria-label="关闭标签页"]').click();
          await flush();
        });
        assert.match(readNotice(), /当前运行的主进程版本较旧/);
        assert.equal(loggedErrors.length, 0, "missing IPC handler compat notice should not log real-error spam");

        // 4) Real thrown error on openManagementTab (passwords) -> real error, logged, NOT old-main
        loggedErrors.length = 0;
        openMgmtImpl = async () => {
          throw new Error("Error invoking remote method 'aux:open-management-tab': Error: vault_locked");
        };
        await act(async () => {
          doc.querySelector('[aria-label="密码与通行密钥管理"]').click();
          await flush();
        });
        assert.match(readNotice(), /打开密码管理失败：vault_locked/);
        assert.doesNotMatch(readNotice(), /主进程版本较旧/);
        assert.ok(loggedErrors.some((l) => l.includes("openManagementTab")));

        // 5) `{ ok: false, userMessage }` on openManagementTab -> shows explicit feedback
        openMgmtImpl = async () => ({
          ok: false,
          error: "main_blocked",
          userMessage: "主窗口当前有未完成的操作，无法安全切换打开管理页。",
        });
        await act(async () => {
          doc.querySelector('[aria-label="密码与通行密钥管理"]').click();
          await flush();
        });
        assert.equal(readNotice(), "主窗口当前有未完成的操作，无法安全切换打开管理页。");

        // 6) Real thrown error on openPortForward -> real error, logged, NOT old-main
        loggedErrors.length = 0;
        openPortImpl = async () => {
          throw new Error("Error invoking remote method 'aux:open-port-forward': Error: ipc_broken");
        };
        await act(async () => {
          doc.querySelector(".port-forward-indicator").click();
          await flush();
        });
        assert.match(readNotice(), /打开端口转发失败：ipc_broken/);
        assert.doesNotMatch(readNotice(), /主进程版本较旧/);
        assert.ok(loggedErrors.some((l) => l.includes("openPortForward")));

        // 7) Real thrown error on closeConversation -> real error, logged, NOT old-main
        loggedErrors.length = 0;
        closeConvImpl = async () => {
          throw new Error("Error invoking remote method 'aux:close-conversation': Error: conv_close_boom");
        };
        await act(async () => {
          doc.querySelector('[data-close-conversation-id="conv-1"]').click();
          await flush();
        });
        assert.match(readNotice(), /关闭该对话标签失败：conv_close_boom/);
        assert.doesNotMatch(readNotice(), /主进程版本较旧/);
        assert.ok(loggedErrors.some((l) => l.includes("closeConversation")));

        // 8) Real thrown error on toggleChrome & setViewportBounds -> logged, no unhandledrejection
        loggedErrors.length = 0;
        toggleChromeImpl = async () => {
          throw new Error("chrome_view_crashed");
        };
        await act(async () => {
          doc.querySelector('[aria-label="更多"]').click();
          await flush();
        });
        assert.match(readNotice(), /打开菜单失败：chrome_view_crashed/);
        assert.ok(loggedErrors.some((l) => l.includes("toggleChrome")));

        // 9) CocoderPorts: real status error logs console.error and recovers on next focus (NOT permanently blacklisted)
        loggedErrors.length = 0;
        portsStatusImpl = async () => {
          throw new Error("core_socket_timeout");
        };
        await act(async () => {
          win.dispatchEvent(new win.Event("focus"));
          await flush();
        });
        assert.ok(loggedErrors.some((l) => l.includes("[CocoderPorts] status refresh failed")));
        portsStatusImpl = async () => ({
          ok: true,
          result: { exports: [{ id: "e1", port: 3000 }, { id: "e2", port: 8080 }], imports: [] },
        });
        await act(async () => {
          win.dispatchEvent(new win.Event("focus"));
          await flush();
        });
        assert.equal(doc.querySelector(".port-forward-indicator__badge")?.textContent, "2");

        assert.equal(unhandled.length, 0, "MUST produce zero unhandledRejection events");
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
    });
  } finally {
    console.error = origConsoleError;
    process.removeListener("unhandledRejection", onUnhandled);
  }
});

test("Non-blocking #3: fallback PortForwardDialogHost handles core:ports:open on non-chat pages and yields to active primary host", async () => {
  const { default: PortForwardDialogHost } = loadModule(
    path.join(ROOT, "src", "components", "CocoderPorts.jsx"),
  );

  await withDom(async ({ win, doc }) => {
    const openListeners = new Set();
    let beforeOpenCalls = 0;
    win.flopsCore = {
      ports: {
        status: async () => ({ ok: true, result: { exports: [{ id: "ex-1", port: 5173 }], imports: [] } }),
        remoteList: async () => ({ ok: true, result: [] }),
        onOpenRequested: (cb) => {
          openListeners.add(cb);
          return () => openListeners.delete(cb);
        },
      },
    };

    const root = createRoot(doc.getElementById("root"));
    try {
      // Scenario A: No primary host active (e.g. main window on Settings/Docs/Logged-out) -> fallback opens!
      await act(async () => {
        root.render(
          React.createElement(PortForwardDialogHost, {
            visible: true,
            fallbackOnly: true,
            devices: [{ device_id: "dev-local", name: "Local", online: true }],
            roots: [],
            localDeviceId: "dev-local",
            onBeforeOpen: () => { beforeOpenCalls += 1; },
          }),
        );
        await flush();
      });

      await act(async () => {
        for (const fn of [...openListeners]) fn();
        await flush();
      });

      assert.equal(doc.querySelectorAll(".port-forward-dialog").length, 1, "fallback dialog must open on non-chat page");
      assert.ok(beforeOpenCalls >= 1, "fallback host must refresh devices before opening");

      // Scenario B: Primary host IS active alongside fallback -> only 1 dialog opens (no duplicate!)
      await act(async () => {
        root.render(
          React.createElement(
            React.Fragment,
            null,
            React.createElement(PortForwardDialogHost, {
              visible: true,
              devices: [{ device_id: "dev-local", name: "Local", online: true }],
              roots: [],
              localDeviceId: "dev-local",
            }),
            React.createElement(PortForwardDialogHost, {
              visible: true,
              fallbackOnly: true,
              devices: [{ device_id: "dev-local", name: "Local", online: true }],
              roots: [],
              localDeviceId: "dev-local",
            }),
          ),
        );
        await flush();
      });

      // Close existing dialog via Escape, then trigger core:ports:open again
      await act(async () => {
        win.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await flush();
      });
      assert.equal(doc.querySelectorAll(".port-forward-dialog").length, 0);

      await act(async () => {
        for (const fn of [...openListeners]) fn();
        await flush();
      });
      assert.equal(
        doc.querySelectorAll(".port-forward-dialog").length,
        1,
        "when primary ChatConversationPanel host is active, fallback must yield so only 1 dialog opens",
      );
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});
