/**
 * Regression suite for reliable device forward counts on dialog open:
 *  1. Pre-warmed snapshot bug (exact user bug): CocoderPortIndicator already populated module
 *     `snapshot` with `remoteKnown=true` while PortForwardDialogHost was closed; opening dialog
 *     must IMMEDIATELY sync snapshot so unselected H20s shows its `[1]` badge and floats to top
 *     without ever switching to H20s.
 *  2. Override bridge without `remoteList` in-flight must NOT starve dialog's `remoteList` fetch.
 *  3. `remoteList` failure fallback: bounded concurrency (<= 2) `deviceStatus` probing populates
 *     unselected fast devices (badge + auto-sort) immediately even while slow devices are pending;
 *     failing/offline devices render honest unknown indicator (`?`, never faked as 0) and never
 *     block the list; closing dialog cancels remaining queued probes.
 *  4. Live state refresh: newly added or revoked forwards on unselected/selected devices update
 *     badges and sorting accurately on refresh without losing selection.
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

function loadFreshPortsModule() {
  const localCache = new Map();
  const load = (absPath) => {
    if (localCache.has(absPath)) return localCache.get(absPath).exports;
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
    localCache.set(absPath, mod);
    const dir = path.dirname(absPath);
    const localRequire = (spec) => {
      if (spec.endsWith(".css")) return {};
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
        return load(hit);
      }
      return require(spec);
    };
    vm.runInThisContext(`(function(exports, require, module, __filename, __dirname) {\n${transformed}\n})`, {
      filename: absPath,
    })(mod.exports, localRequire, mod, absPath, dir);
    return mod.exports;
  };
  return load(path.join(ROOT, "src", "components", "CocoderPorts.jsx"));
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

const flush = (ms = 25) => new Promise((r) => setTimeout(r, ms));

const DEVICES = [
  { deviceId: "dev-kiri", name: "Kiri4090", online: true },
  { deviceId: "dev-ctrl", name: "Kiri采集中控", online: true },
  { deviceId: "dev-h20s", name: "H20s", online: true },
  { deviceId: "dev-flops", name: "FlopsServer", online: true },
];

test("Pre-warmed indicator snapshot: opening dialog immediately shows unselected H20s count and floats it up", async () => {
  await withDom(async ({ win, doc }) => {
    const portsMod = loadFreshPortsModule();
    const PortForwardDialogHost = portsMod.default;
    const { CocoderPortIndicator, openPortForwardDialog } = portsMod;

    const deviceStatusCalls = [];
    win.flopsCore = {
      ports: {
        status: async () => ({
          ok: true,
          result: {
            exports: [],
            imports: [{ import: "im_1", export: "ex_h20s", remote_device: "dev-h20s", remote_port: 8828, local_port: 8828 }],
          },
        }),
        remoteList: async () => ({
          ok: true,
          result: [{ export: "ex_h20s", device_id: "dev-h20s", port: 8828, name: "Desktop", own: false }],
        }),
        deviceStatus: async ({ device_id }) => {
          deviceStatusCalls.push(device_id);
          return { ok: true, result: { exports: [], imports: [] } };
        },
        onOpenRequested: () => () => {},
      },
    };

    const root = createRoot(doc.getElementById("root"));
    try {
      // Mount BOTH toolbar indicator (enabled=true) and closed dialog host (open=false)
      await act(async () => {
        root.render(
          React.createElement(
            React.Fragment,
            null,
            React.createElement(CocoderPortIndicator, { visible: true }),
            React.createElement(PortForwardDialogHost, {
              visible: true,
              devices: DEVICES,
              roots: [],
              localDeviceId: "dev-local",
            }),
          ),
        );
        await flush(50);
      });

      // Indicator has already populated module snapshot with H20s's forward while dialog was closed!
      assert.equal(doc.querySelector(".port-forward-indicator__badge")?.textContent, "1");

      // Open dialog selecting Kiri4090 (so H20s is NOT selected!)
      await act(async () => {
        openPortForwardDialog({ initialDeviceIds: ["dev-kiri"], showAllDevices: true });
        await flush(40);
      });

      // Even though Kiri4090 is selected and deviceStatus was NEVER called for H20s,
      // H20s must IMMEDIATELY display its `[1]` badge and float to position #1!
      const items = [...doc.querySelectorAll(".port-forward-device-item")];
      assert.deepEqual(
        items.map((el) => el.getAttribute("data-device-id")),
        ["dev-h20s", "dev-kiri", "dev-ctrl", "dev-flops"],
      );
      const h20sItem = doc.querySelector('.port-forward-device-item[data-device-id="dev-h20s"]');
      assert.equal(h20sItem.querySelector(".port-forward-tab-count b")?.textContent, "1");
      assert.equal(doc.querySelector('.port-forward-device-item.is-active')?.getAttribute("data-device-id"), "dev-kiri");
      assert.deepEqual(deviceStatusCalls, ["dev-kiri"], "healthy remoteList must NOT fan out deviceStatus to unselected devices");
    } finally {
      await act(async () => { root.unmount(); await flush(); });
    }
  });
});

test("Status-only bridgeOverride flight does not starve dialog remoteList fetch", async () => {
  await withDom(async ({ win, doc }) => {
    const portsMod = loadFreshPortsModule();
    const PortForwardDialogHost = portsMod.default;
    const { CocoderPortIndicator, openPortForwardDialog } = portsMod;

    let resolveOverrideStatus;
    const auxOverrideBridge = {
      status: () => new Promise((resolve) => { resolveOverrideStatus = resolve; }),
      // Deliberately no remoteList
    };

    let remoteListCalls = 0;
    win.flopsCore = {
      ports: {
        status: async () => ({ ok: true, result: { exports: [], imports: [] } }),
        remoteList: async () => {
          remoteListCalls += 1;
          return { ok: true, result: [{ export: "ex_h20s", device_id: "dev-h20s", port: 8828 }] };
        },
        deviceStatus: async () => ({ ok: true, result: { exports: [], imports: [] } }),
        onOpenRequested: () => () => {},
      },
    };

    const root = createRoot(doc.getElementById("root"));
    try {
      await act(async () => {
        root.render(
          React.createElement(
            React.Fragment,
            null,
            React.createElement(CocoderPortIndicator, { visible: true, portsBridge: auxOverrideBridge }),
            React.createElement(PortForwardDialogHost, {
              visible: true,
              devices: DEVICES,
              roots: [],
              localDeviceId: "dev-local",
            }),
          ),
        );
        await flush(20);
      });

      // Open dialog while auxOverrideBridge.status() is STILL in-flight
      await act(async () => {
        openPortForwardDialog({ initialDeviceIds: ["dev-kiri"], showAllDevices: true });
        await flush(20);
      });

      // Resolve auxOverrideBridge flight -> dialog's remoteList must still run and populate H20s!
      await act(async () => {
        resolveOverrideStatus({ ok: true, result: { exports: [], imports: [] } });
        await flush(60);
      });

      assert.ok(remoteListCalls >= 1, "dialog must invoke remoteList even if a status-only override was in flight");
      const h20sBadge = doc.querySelector('.port-forward-device-item[data-device-id="dev-h20s"] .port-forward-tab-count b');
      assert.equal(h20sBadge?.textContent, "1");
    } finally {
      await act(async () => { root.unmount(); await flush(); });
    }
  });
});

test("Fallback when remoteList fails: concurrency <= 2, slow device never blocks fast device, failed device shows honest unknown (? not 0), and close cancels queue", async () => {
  await withDom(async ({ win, doc }) => {
    const portsMod = loadFreshPortsModule();
    const PortForwardDialogHost = portsMod.default;
    const { openPortForwardDialog } = portsMod;

    const manyDevices = [
      { deviceId: "dev-kiri", name: "Kiri4090", online: true },
      { deviceId: "dev-slow", name: "SlowNode", online: true },
      { deviceId: "dev-h20s", name: "H20s", online: true },
      { deviceId: "dev-err", name: "OfflineErrNode", online: true },
      { deviceId: "dev-tail", name: "TailNode", online: true },
    ];

    let inFlightFallback = 0;
    let maxInFlightFallback = 0;
    const probedOrder = [];
    let resolveSlow;

    win.flopsCore = {
      ports: {
        status: async () => ({ ok: true, result: { exports: [], imports: [] } }),
        remoteList: async () => ({ ok: false, error: "relay_unavailable", message: "中继暂不可用" }),
        deviceStatus: async ({ device_id }) => {
          if (device_id === "dev-kiri") {
            return { ok: true, result: { exports: [], imports: [] } };
          }
          probedOrder.push(device_id);
          inFlightFallback += 1;
          maxInFlightFallback = Math.max(maxInFlightFallback, inFlightFallback);
          try {
            if (device_id === "dev-slow") {
              return await new Promise((resolve) => { resolveSlow = resolve; });
            }
            if (device_id === "dev-h20s") {
              await flush(10);
              return { ok: true, result: { exports: [{ export: "ex_1", port: 8828 }, { export: "ex_2", port: 3000 }], imports: [] } };
            }
            if (device_id === "dev-err") {
              await flush(15);
              return { ok: false, error: "device_not_found" };
            }
            await flush(15);
            return { ok: true, result: { exports: [], imports: [] } };
          } finally {
            inFlightFallback -= 1;
          }
        },
        onOpenRequested: () => () => {},
      },
    };

    const root = createRoot(doc.getElementById("root"));
    try {
      await act(async () => {
        root.render(
          React.createElement(PortForwardDialogHost, {
            visible: true,
            devices: manyDevices,
            roots: [],
            localDeviceId: "dev-local",
          }),
        );
        await flush();
      });

      await act(async () => {
        openPortForwardDialog({ initialDeviceIds: ["dev-kiri"], showAllDevices: true });
      });
      await act(async () => {
        await flush(100);
      });

      // Concurrency never exceeded 2!
      assert.ok(maxInFlightFallback <= 2, `expected fallback concurrency <= 2, got ${maxInFlightFallback}`);

      // Even while dev-slow is STILL hanging, fast dev-h20s already resolved, shows badge [2], and floated to #1!
      const orderWhileSlowPending = [...doc.querySelectorAll(".port-forward-device-item")].map((el) => el.getAttribute("data-device-id"));
      assert.equal(orderWhileSlowPending[0], "dev-h20s", "fast unselected device with forwards must float up without waiting for slow device");
      assert.equal(
        doc.querySelector('.port-forward-device-item[data-device-id="dev-h20s"] .port-forward-tab-count b')?.textContent,
        "2",
      );

      // Failed device (dev-err) must display honest unknown indicator `?` instead of pretending 0
      const errItem = doc.querySelector('.port-forward-device-item[data-device-id="dev-err"]');
      assert.equal(errItem.querySelector(".port-forward-tab-count"), null);
      assert.equal(errItem.querySelector(".port-forward-tab-unknown")?.textContent, "?");
      assert.equal(errItem.querySelector('[role="tab"]').textContent.trim(), "OfflineErrNode", "unknown badge must not pollute [role=tab] label");

      // Slow device still loading must NOT show premature `?`
      const slowItem = doc.querySelector('.port-forward-device-item[data-device-id="dev-slow"]');
      assert.equal(slowItem.querySelector(".port-forward-tab-unknown"), null);

      // Close dialog while dev-slow is pending -> late resolution must be safely ignored
      await act(async () => {
        doc.querySelector(".cocoder-add-close").click();
        await flush(20);
      });
      await act(async () => {
        resolveSlow({ ok: true, result: { exports: [{ export: "ex_late", port: 9000 }], imports: [] } });
        await flush(20);
      });
      assert.equal(doc.querySelectorAll(".port-forward-dialog").length, 0);
    } finally {
      await act(async () => { root.unmount(); await flush(); });
    }
  });
});

test("Refresh updates counts and sorting dynamically when forwards appear or disappear on unselected devices", async () => {
  await withDom(async ({ win, doc }) => {
    const portsMod = loadFreshPortsModule();
    const PortForwardDialogHost = portsMod.default;
    const { openPortForwardDialog } = portsMod;

    let remoteExports = [];
    win.flopsCore = {
      ports: {
        status: async () => ({ ok: true, result: { exports: [], imports: [] } }),
        remoteList: async () => ({ ok: true, result: remoteExports }),
        deviceStatus: async () => ({ ok: true, result: { exports: [], imports: [] } }),
        onOpenRequested: () => () => {},
      },
    };

    const root = createRoot(doc.getElementById("root"));
    try {
      await act(async () => {
        root.render(
          React.createElement(PortForwardDialogHost, {
            visible: true,
            devices: DEVICES,
            roots: [],
            localDeviceId: "dev-local",
          }),
        );
        await flush();
      });

      await act(async () => {
        openPortForwardDialog({ initialDeviceIds: ["dev-kiri"], showAllDevices: true });
        await flush(40);
      });

      const order = () => [...doc.querySelectorAll(".port-forward-device-item")].map((el) => el.getAttribute("data-device-id"));
      assert.deepEqual(order(), ["dev-kiri", "dev-ctrl", "dev-h20s", "dev-flops"]);

      // Unselected FlopsServer gains a forward -> Refresh updates badge and promotes FlopsServer to #1
      remoteExports = [{ export: "ex_f1", device_id: "dev-flops", port: 5173 }];
      await act(async () => {
        doc.querySelector(".port-forward-refresh-btn").click();
        await flush(40);
      });
      assert.deepEqual(order(), ["dev-flops", "dev-kiri", "dev-ctrl", "dev-h20s"]);
      assert.equal(doc.querySelector('.port-forward-device-item[data-device-id="dev-flops"] .port-forward-tab-count b')?.textContent, "1");
      assert.equal(doc.querySelector(".port-forward-device-item.is-active")?.getAttribute("data-device-id"), "dev-kiri");

      // Forward removed -> Refresh clears badge and restores original relative order
      remoteExports = [];
      await act(async () => {
        doc.querySelector(".port-forward-refresh-btn").click();
        await flush(40);
      });
      assert.deepEqual(order(), ["dev-kiri", "dev-ctrl", "dev-h20s", "dev-flops"]);
      assert.equal(doc.querySelector('.port-forward-device-item[data-device-id="dev-flops"] .port-forward-tab-count'), null);
    } finally {
      await act(async () => { root.unmount(); await flush(); });
    }
  });
});
