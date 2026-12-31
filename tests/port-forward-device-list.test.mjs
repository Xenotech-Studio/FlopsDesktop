/**
 * Regression suite for PortForwardDialogHost device-list independence & live updates:
 *  1. CoBrowser-only (CoCoder never opened, `devices=[]`): opening dialog immediately fetches
 *     online remote devices via `session`, excludes local/offline devices, auto-selects, and
 *     claims browser occlusion while open.
 *  2. Standalone CoBrowser / non-chat App-level fallback host (`fallbackOnly` + `core:ports:open`):
 *     independently loads live devices via `session` and updates on refresh/focus.
 *  3. Live device online/offline transitions + stale CoCoder snapshot override + transient error preservation.
 *  4. Existing CoCoder entry (`initialDeviceIds` + `roots` + `>>` expander + zero-flash initial prop render).
 *  5. Session/account switch isolation (stale in-flight response never leaks across accounts).
 *  6. Wiring checks in `ChatConversationPanel.jsx` and `src/index.js`.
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
      dom.window.close();
    });
}

const flush = (ms = 20) => new Promise((r) => setTimeout(r, ms));

const portsMod = loadModule(path.join(ROOT, "src", "components", "CocoderPorts.jsx"));
const occlusionMod = loadModule(path.join(ROOT, "src", "lib", "browserOcclusionRegistry.js"));
const PortForwardDialogHost = portsMod.default;
const { openPortForwardDialog } = portsMod;
const { isBrowserOccluded } = occlusionMod;

function makePortsBridge(openListeners, deviceStatusCalls) {
  return {
    status: async () => ({ ok: true, result: { exports: [], imports: [] } }),
    remoteList: async () => ({ ok: true, result: [] }),
    deviceStatus: async ({ device_id }) => {
      deviceStatusCalls.push(device_id);
      return { ok: true, result: { exports: [], imports: [] } };
    },
    onOpenRequested: (cb) => {
      openListeners.add(cb);
      return () => openListeners.delete(cb);
    },
  };
}

function tabLabels(doc) {
  return [...doc.querySelectorAll('.port-forward-tabs [role="tab"]')].map((el) => el.textContent.trim());
}

function activeTabLabel(doc) {
  const el = doc.querySelector('.port-forward-tabs [role="tab"][aria-selected="true"]');
  return el ? el.textContent.trim() : "";
}

test("CoBrowser-only (CoCoder never opened): dialog fetches devices independently without CoCoder initialization", async () => {
  await withDom(async ({ win, doc }) => {
    const openListeners = new Set();
    const deviceStatusCalls = [];
    win.flopsCore = { ports: makePortsBridge(openListeners, deviceStatusCalls) };

    const session = {
      server_base_url: "https://flops.example.test",
      access_token: "tok-a",
      user_id: "user-a",
      device_id: "dev-local",
    };
    let fetchCalls = 0;
    const listDevices = async ({ session: s }) => {
      fetchCalls += 1;
      assert.equal(s.access_token, "tok-a");
      return [
        { deviceId: "dev-local", name: "MacBook (Local)", online: true },
        { deviceId: "dev-gpu", name: "GPU Server", online: true },
        { deviceId: "dev-offline", name: "Offline Box", online: false },
      ];
    };

    const root = createRoot(doc.getElementById("root"));
    try {
      await act(async () => {
        root.render(
          React.createElement(PortForwardDialogHost, {
            visible: true,
            session,
            devices: [], // CoCoder never initialized -> empty prop
            roots: [],
            localDeviceId: "dev-local",
            listDevices,
          }),
        );
        await flush();
      });

      assert.equal(fetchCalls, 0, "must not poll devices while dialog is closed");
      assert.equal(isBrowserOccluded(), false);

      await act(async () => {
        openPortForwardDialog({ showAllDevices: true });
        await flush(40);
      });

      assert.equal(fetchCalls, 1, "opening dialog must immediately fetch live devices");
      assert.deepEqual(tabLabels(doc), ["GPU Server"], "must show online remote devices and exclude local & offline");
      assert.equal(activeTabLabel(doc), "GPU Server", "first online remote device must be auto-selected");
      assert.equal(doc.querySelector(".port-forward-add")?.disabled, false, "add button must be enabled once device loads");
      assert.ok(deviceStatusCalls.includes("dev-gpu"), "must query port status for auto-selected remote device");
      assert.equal(isBrowserOccluded(), true, "must claim browser occlusion while dialog is open");

      await act(async () => {
        win.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await flush();
      });
      assert.equal(doc.querySelectorAll(".port-forward-dialog").length, 0);
      assert.equal(isBrowserOccluded(), false, "must release browser occlusion on close");
    } finally {
      await act(async () => { root.unmount(); await flush(); });
    }
  });
});

test("Standalone CoBrowser / fallback host: core:ports:open fetches live devices without any primary ChatConversationPanel", async () => {
  await withDom(async ({ win, doc }) => {
    const openListeners = new Set();
    const deviceStatusCalls = [];
    win.flopsCore = { ports: makePortsBridge(openListeners, deviceStatusCalls) };

    const session = {
      server_base_url: "https://flops.example.test",
      access_token: "tok-standalone",
      user_id: "user-s",
      device_id: "dev-mac",
    };
    const listDevices = async () => [
      { deviceId: "dev-mac", name: "My Mac", online: true },
      { deviceId: "dev-linux", name: "Dev Linux", online: true },
    ];

    const root = createRoot(doc.getElementById("root"));
    try {
      await act(async () => {
        root.render(
          React.createElement(PortForwardDialogHost, {
            visible: true,
            fallbackOnly: true,
            session,
            roots: [],
            localDeviceId: "dev-mac",
            listDevices,
          }),
        );
        await flush();
      });

      await act(async () => {
        for (const fn of [...openListeners]) fn();
        await flush(40);
      });

      assert.equal(doc.querySelectorAll(".port-forward-dialog").length, 1);
      assert.deepEqual(tabLabels(doc), ["Dev Linux"]);
      assert.equal(activeTabLabel(doc), "Dev Linux");
      assert.equal(isBrowserOccluded(), true);
    } finally {
      await act(async () => { root.unmount(); await flush(); });
    }
  });
});

test("Live online/offline updates override stale CoCoder snapshot, react to focus/refresh, and survive transient errors", async () => {
  await withDom(async ({ win, doc }) => {
    const openListeners = new Set();
    const deviceStatusCalls = [];
    win.flopsCore = { ports: makePortsBridge(openListeners, deviceStatusCalls) };

    const session = {
      server_base_url: "https://flops.example.test",
      access_token: "tok-live",
      user_id: "user-live",
      device_id: "dev-local",
    };

    const responses = [
      // Open: overrides stale CoCoder snapshot where dev-stale was online
      async () => [
        { deviceId: "dev-local", name: "Local", online: true },
        { deviceId: "dev-stale", name: "Stale Box", online: false },
        { deviceId: "dev-a", name: "Node A", online: true },
      ],
      // Window focus: Node B comes online
      async () => [
        { deviceId: "dev-local", name: "Local", online: true },
        { deviceId: "dev-a", name: "Node A", online: true },
        { deviceId: "dev-b", name: "Node B", online: true },
      ],
      // Transient network error on refresh: must keep existing tabs intact
      async () => { throw new Error("network_jitter"); },
      // Manual refresh: Node A goes offline -> auto-switch selection to Node B
      async () => [
        { deviceId: "dev-local", name: "Local", online: true },
        { deviceId: "dev-a", name: "Node A", online: false },
        { deviceId: "dev-b", name: "Node B", online: true },
      ],
      // All remote devices go offline -> empty tabs and disabled add button
      async () => [
        { deviceId: "dev-local", name: "Local", online: true },
        { deviceId: "dev-a", name: "Node A", online: false },
        { deviceId: "dev-b", name: "Node B", online: false },
      ],
    ];
    let step = 0;
    const listDevices = async () => {
      const fn = responses[Math.min(step, responses.length - 1)];
      step += 1;
      return fn();
    };

    const root = createRoot(doc.getElementById("root"));
    try {
      await act(async () => {
        root.render(
          React.createElement(PortForwardDialogHost, {
            visible: true,
            session,
            // Stale snapshot left behind after closing CoCoder
            devices: [{ deviceId: "dev-stale", name: "Stale Box", online: true }],
            roots: [],
            localDeviceId: "dev-local",
            listDevices,
          }),
        );
        await flush();
      });

      await act(async () => {
        openPortForwardDialog({ showAllDevices: true });
        await flush(40);
      });
      assert.deepEqual(tabLabels(doc), ["Node A"], "fresh fetch must replace stale CoCoder snapshot");
      assert.equal(activeTabLabel(doc), "Node A");

      // Window focus triggers refresh -> Node B comes online
      await act(async () => {
        win.dispatchEvent(new win.Event("focus"));
        await flush(40);
      });
      assert.deepEqual(tabLabels(doc), ["Node A", "Node B"]);
      assert.equal(activeTabLabel(doc), "Node A", "selection must stay on Node A when Node B joins");

      // Transient error on refresh -> keep existing online tabs
      const refreshBtn = doc.querySelector(".port-forward-dialog footer button");
      await act(async () => {
        refreshBtn.click();
        await flush(40);
      });
      assert.deepEqual(tabLabels(doc), ["Node A", "Node B"], "transient poll error must not clear loaded devices");

      // Node A goes offline -> auto-switch selection to Node B
      await act(async () => {
        refreshBtn.click();
        await flush(40);
      });
      assert.deepEqual(tabLabels(doc), ["Node B"]);
      assert.equal(activeTabLabel(doc), "Node B", "going offline must switch selection to remaining online device");

      // All remote devices go offline -> no tabs, add button disabled
      await act(async () => {
        refreshBtn.click();
        await flush(40);
      });
      assert.deepEqual(tabLabels(doc), []);
      assert.equal(doc.querySelector(".port-forward-add")?.disabled, true);
    } finally {
      await act(async () => { root.unmount(); await flush(); });
    }
  });
});

test("Existing CoCoder entry preserves root filtering, preferred initial device, and >> expander", async () => {
  await withDom(async ({ win, doc }) => {
    const openListeners = new Set();
    const deviceStatusCalls = [];
    win.flopsCore = { ports: makePortsBridge(openListeners, deviceStatusCalls) };

    const session = {
      server_base_url: "https://flops.example.test",
      access_token: "tok-cocoder",
      user_id: "user-c",
      device_id: "dev-local",
    };

    let resolveDevices;
    const listDevices = () => new Promise((resolve) => { resolveDevices = resolve; });

    const root = createRoot(doc.getElementById("root"));
    try {
      await act(async () => {
        root.render(
          React.createElement(PortForwardDialogHost, {
            visible: true,
            session,
            devices: [],
            roots: [{ deviceId: "dev-b" }],
            localDeviceId: "dev-local",
            listDevices,
          }),
        );
        await flush();
      });

      // Open from CoCoder with initialDeviceIds=['dev-b'] before live list finishes
      await act(async () => {
        openPortForwardDialog({ initialDeviceIds: ["dev-b"] });
        await flush(20);
      });
      assert.ok(doc.querySelector(".port-forward-loading")?.textContent.includes("正在读取设备列表"));

      // Resolve with dev-a first, dev-b second -> must filter to dev-b and show >> expander
      await act(async () => {
        resolveDevices([
          { deviceId: "dev-local", name: "Local", online: true },
          { deviceId: "dev-a", name: "Other Machine", online: true },
          { deviceId: "dev-b", name: "Root Machine", online: true },
        ]);
        await flush(40);
      });

      assert.deepEqual(tabLabels(doc), ["Root Machine"]);
      assert.equal(activeTabLabel(doc), "Root Machine");
      const moreBtn = doc.querySelector(".port-forward-more");
      assert.ok(moreBtn, "expander button must appear when other online devices exist");

      await act(async () => {
        moreBtn.click();
        await flush(20);
      });
      assert.deepEqual(tabLabels(doc), ["Other Machine", "Root Machine"]);
      assert.equal(activeTabLabel(doc), "Root Machine", "expanding all devices must keep current selection");
    } finally {
      await act(async () => { root.unmount(); await flush(); });
    }
  });
});

test("Session switch clears previous account devices and ignores stale in-flight responses", async () => {
  await withDom(async ({ win, doc }) => {
    const openListeners = new Set();
    const deviceStatusCalls = [];
    win.flopsCore = { ports: makePortsBridge(openListeners, deviceStatusCalls) };

    const sessionA = { server_base_url: "https://flops.example.test", access_token: "tok-A", user_id: "uA", device_id: "dev-local" };
    const sessionB = { server_base_url: "https://flops.example.test", access_token: "tok-B", user_id: "uB", device_id: "dev-local" };

    let resolveA;
    const listDevices = ({ session }) => {
      if (session.access_token === "tok-A") {
        return new Promise((resolve) => { resolveA = resolve; });
      }
      return Promise.resolve([{ deviceId: "dev-B", name: "Account B Server", online: true }]);
    };

    const root = createRoot(doc.getElementById("root"));
    try {
      await act(async () => {
        root.render(
          React.createElement(PortForwardDialogHost, {
            visible: true,
            session: sessionA,
            devices: [],
            roots: [],
            localDeviceId: "dev-local",
            listDevices,
          }),
        );
        await flush();
      });

      await act(async () => {
        openPortForwardDialog({ showAllDevices: true });
        await flush(20);
      });

      // Switch session to Account B while Account A's fetch is still pending
      await act(async () => {
        root.render(
          React.createElement(PortForwardDialogHost, {
            visible: true,
            session: sessionB,
            devices: [],
            roots: [],
            localDeviceId: "dev-local",
            listDevices,
          }),
        );
        await flush(40);
      });

      assert.deepEqual(tabLabels(doc), ["Account B Server"]);

      // Stale Account A response resolves late -> must be ignored!
      await act(async () => {
        resolveA([{ deviceId: "dev-A-leak", name: "Account A Leak", online: true }]);
        await flush(30);
      });

      assert.deepEqual(tabLabels(doc), ["Account B Server"], "late response from previous session must never overwrite current session");
    } finally {
      await act(async () => { root.unmount(); await flush(); });
    }
  });
});

test("ChatConversationPanel and App fallback host both pass session to PortForwardDialogHost", () => {
  const panelSrc = fs.readFileSync(path.join(ROOT, "src", "components", "ChatConversationPanel.jsx"), "utf8");
  const indexSrc = fs.readFileSync(path.join(ROOT, "src", "index.js"), "utf8");

  assert.match(
    panelSrc,
    /<PortForwardDialogHost\s+visible=\{isActive\}\s+session=\{session\}\s+devices=\{cocoderDevices\}\s+roots=\{cocoderRoots\}\s+localDeviceId=\{localDeviceId \|\| session\?\.device_id \|\| ""\}\s*\/>/,
    "ChatConversationPanel must pass session and localDeviceId fallback to PortForwardDialogHost",
  );
  assert.match(
    indexSrc,
    /<PortForwardDialogHost\s+visible=\{true\}\s+fallbackOnly=\{true\}\s+session=\{session\}\s+roots=\{\[\]\}/,
    "App-level fallback PortForwardDialogHost must pass session directly",
  );
  assert.doesNotMatch(indexSrc, /fallbackPortDevices/, "App-level fallback must not duplicate single-shot device state");
});
