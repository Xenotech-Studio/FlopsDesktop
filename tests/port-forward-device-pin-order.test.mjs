/**
 * Regression suite for PortForwardDialogHost device ordering, local pinning, and drag-to-reorder:
 *  1. Strict 3-tier stable sorting: pinned (manual order) -> unpinned with forwards (relative order) -> rest (relative order).
 *  2. Local-only persistence via `window.localSettings` (`app.portForwardPinnedDevices`), isolated from other keys,
 *     surviving clearable layout namespaces, and syncing live across windows/instances via `onChanged`.
 *  3. Stable `device_id` identity: offline pinned devices stay preserved and return to position when back online;
 *     renaming a device never loses pin state or order.
 *  4. Filtered-state drag & keyboard reorder: slot-preserving projection never mutates hidden/offline pinned items.
 *  5. Full component interaction: instant UsageHoverTooltip on pin button (no native title), pointer drag reorder
 *     without accidental tab selection, normal click selection (<5px), and Alt+Arrow keyboard reorder.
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

function makeFakeLocalSettings(initial = {}) {
  const store = { ...initial };
  const listeners = new Set();
  const notify = (patch) => {
    for (const fn of [...listeners]) fn(patch);
  };
  return {
    store,
    facade: {
      get: (key, fallback = undefined) => (Object.prototype.hasOwnProperty.call(store, key) ? store[key] : fallback),
      set: (key, value) => {
        store[key] = value;
        notify({ [key]: value });
      },
      remove: (key) => {
        delete store[key];
        notify({ [key]: null });
      },
      onChanged: (cb) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    },
    broadcastExternal(key, value) {
      if (value === null || value === undefined) delete store[key];
      else store[key] = value;
      notify({ [key]: value });
    },
  };
}

function withDom(fn) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost:4000/?platform=darwin",
  });
  const win = dom.window;
  const doc = win.document;
  if (typeof win.PointerEvent === "undefined") {
    class FakePointerEvent extends win.MouseEvent {
      constructor(type, init = {}) {
        super(type, init);
        this.pointerId = init.pointerId ?? 1;
        this.pointerType = init.pointerType ?? "mouse";
      }
    }
    win.PointerEvent = FakePointerEvent;
  }
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    CustomEvent: globalThis.CustomEvent,
    PointerEvent: globalThis.PointerEvent,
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
  globalThis.PointerEvent = win.PointerEvent;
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
const setInputValue = (win, input, value) => {
  const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value").set;
  setter.call(input, value);
  input.dispatchEvent(new win.Event("input", { bubbles: true }));
};

const orderMod = loadModule(path.join(ROOT, "src", "lib", "portForwardDeviceOrder.js"));
const localSettingsMod = loadModule(path.join(ROOT, "src", "lib", "localSettings.js"));
const portsMod = loadModule(path.join(ROOT, "src", "components", "CocoderPorts.jsx"));
const PortForwardDialogHost = portsMod.default;
const { openPortForwardDialog } = portsMod;

const {
  sortPortForwardDevices,
  togglePinnedDevice,
  reorderVisiblePinnedDevices,
  moveVisiblePinnedDevice,
} = orderMod;
const { LS_KEYS, CLEARABLE_NAMESPACES } = localSettingsMod;

test("Local preference key lives under non-cloud app.* namespace and survives clearable layout reset", () => {
  assert.equal(LS_KEYS.portForwardPinnedDevices, "app.portForwardPinnedDevices");
  assert.equal(CLEARABLE_NAMESPACES.includes("app"), false, "pinned devices must not be wiped by layout clear");
});

test("3-tier stable sort: pinned (manual order) -> unpinned with forwards (original order) -> rest (original order)", () => {
  const devices = [
    { id: "d1", name: "Kiri4090" },
    { id: "d2", name: "Kiri采集中控" },
    { id: "d3", name: "H20s" },
    { id: "d4", name: "FlopsServer" },
    { id: "d5", name: "祝浩淳Server" },
    { id: "d6", name: "Dele服务器" },
  ];
  const counts = new Map([
    ["d3", 1],
    ["d5", 2],
  ]);

  // No pins -> forwarding devices automatically float up preserving original relative order
  const autoSorted = sortPortForwardDevices(devices, [], (id) => counts.get(id) || 0);
  assert.deepEqual(autoSorted.map((d) => d.id), ["d3", "d5", "d1", "d2", "d4", "d6"]);

  // With manual pins [d6 (0 fwd), d-offline (offline), d2 (0 fwd), d5 (2 fwd)]
  const pinnedSorted = sortPortForwardDevices(devices, ["d6", "d-offline", "d2", "d5"], (id) => counts.get(id) || 0);
  assert.deepEqual(
    pinnedSorted.map((d) => d.id),
    ["d6", "d2", "d5", "d3", "d1", "d4"],
    "pinned follow exact manual order, followed by remaining forwarding devices, then rest",
  );
});

test("Slot-preserving reorder never mutates offline or search-filtered hidden pinned items", () => {
  // Full pins: [A, B(offline), C(filtered), D]
  const full = ["A", "B", "C", "D"];
  // Only A and D are visible -> drag D before A -> B and C stay in exact slots 1 and 2
  const reordered = reorderVisiblePinnedDevices(full, ["A", "D"], "D", "A", "before");
  assert.deepEqual(reordered, ["D", "B", "C", "A"]);

  // Keyboard move A up (visible [D, A]) -> swaps back to [A, B, C, D]
  const movedUp = moveVisiblePinnedDevice(reordered, ["D", "A"], "A", -1);
  assert.deepEqual(movedUp, ["A", "B", "C", "D"]);

  // Toggling another device preserves offline B and filtered C
  const toggled = togglePinnedDevice(full, "E");
  assert.deepEqual(toggled, ["A", "B", "C", "D", "E"]);
});

test("UI: active-forward devices float up, pin persists locally, offline/rename preserved, instant tooltip & drag without accidental selection", async () => {
  await withDom(async ({ win, doc }) => {
    const ls = makeFakeLocalSettings({ "app.ttsDeviceEnabled": true });
    win.localSettings = ls.facade;

    const initialDevices = [
      { deviceId: "dev-kiri", name: "Kiri4090", online: true },
      { deviceId: "dev-ctrl", name: "Kiri采集中控", online: true },
      { deviceId: "dev-h20s", name: "H20s", online: true },
      { deviceId: "dev-flops", name: "FlopsServer", online: true },
      { deviceId: "dev-dele1", name: "Dele服务器", online: true },
      { deviceId: "dev-dele2", name: "Dele家里电脑", online: true },
    ];
    let currentDevices = initialDevices;

    win.flopsCore = {
      ports: {
        status: async () => ({ ok: true, result: { exports: [], imports: [] } }),
        remoteList: async () => ({
          ok: true,
          result: [{ device_id: "dev-h20s", export: "ex__h20s1", port: 8828 }],
        }),
        deviceStatus: async ({ device_id }) => ({
          ok: true,
          result: device_id === "dev-h20s"
            ? { exports: [{ export: "ex__h20s1", port: 8828, source_listener: "listening" }], imports: [] }
            : { exports: [], imports: [] },
        }),
        onOpenRequested: () => () => {},
      },
    };

    const getOrder = () => [...doc.querySelectorAll(".port-forward-device-item")].map((el) => el.getAttribute("data-device-id"));
    const getActiveId = () => doc.querySelector('.port-forward-device-item.is-active')?.getAttribute("data-device-id");
    const pinBtnOf = (id) => doc.querySelector(`.port-forward-device-item[data-device-id="${id}"] .port-forward-pin-btn`);
    const itemOf = (id) => doc.querySelector(`.port-forward-device-item[data-device-id="${id}"]`);

    const root = createRoot(doc.getElementById("root"));
    const renderHost = () => root.render(
      React.createElement(PortForwardDialogHost, {
        visible: true,
        devices: currentDevices,
        roots: [],
        localDeviceId: "dev-local",
      }),
    );

    try {
      await act(async () => { renderHost(); await flush(); });
      await act(async () => { openPortForwardDialog({ showAllDevices: true }); await flush(50); });

      // 1. Active-forward device H20s floats to the top automatically as soon as remoteList resolves
      assert.deepEqual(getOrder(), ["dev-h20s", "dev-kiri", "dev-ctrl", "dev-flops", "dev-dele1", "dev-dele2"]);
      const initialActive = getActiveId();
      assert.ok(initialActive, "a remote device must be selected");

      // 1b. On rows with a forward count badge, PIN sits strictly to the LEFT of the count badge (never overlapping)
      const h20sItem = itemOf("dev-h20s");
      const h20sPinTrigger = h20sItem.querySelector(".port-forward-pin-tooltip-trigger");
      const h20sCountBadge = h20sItem.querySelector(".port-forward-tab-count");
      assert.ok(h20sPinTrigger && h20sCountBadge, "H20s row must render both pin button and count badge");
      assert.ok(
        Boolean(h20sPinTrigger.compareDocumentPosition(h20sCountBadge) & win.Node.DOCUMENT_POSITION_FOLLOWING),
        "PIN button must precede the forward count badge",
      );
      assert.equal(h20sItem.querySelector('[role="tab"]').textContent.trim(), "H20s");
      assert.equal(itemOf("dev-dele1").querySelector(".port-forward-tab-count"), null);
      assert.ok(pinBtnOf("dev-dele1"), "rows without count badge still render PIN button");

      // 2. Pin button uses instant UsageHoverTooltip with no native title
      const dele1Pin = pinBtnOf("dev-dele1");
      const dele1Trigger = dele1Pin.closest(".port-forward-pin-tooltip-trigger");
      assert.equal(dele1Pin.getAttribute("title"), null);
      assert.equal(dele1Trigger.getAttribute("title"), null);
      await act(async () => {
        dele1Trigger.dispatchEvent(new win.MouseEvent("mouseover", { bubbles: true }));
      });
      const pinTip = doc.querySelector('[role="tooltip"].port-forward-stop-tooltip');
      assert.ok(pinTip && pinTip.textContent.trim() === "置顶设备");
      await act(async () => {
        dele1Trigger.dispatchEvent(new win.MouseEvent("mouseout", { bubbles: true }));
      });

      // 3. Pin Dele服务器, FlopsServer, Dele家里电脑 -> manual pin order above H20s (which stays above rest)
      await act(async () => { pinBtnOf("dev-dele1").click(); await flush(15); });
      await act(async () => { pinBtnOf("dev-flops").click(); await flush(15); });
      await act(async () => { pinBtnOf("dev-dele2").click(); await flush(15); });

      assert.deepEqual(ls.store[LS_KEYS.portForwardPinnedDevices], ["dev-dele1", "dev-flops", "dev-dele2"]);
      assert.equal(ls.store["app.ttsDeviceEnabled"], true, "other local preferences must stay untouched");
      assert.deepEqual(getOrder(), ["dev-dele1", "dev-flops", "dev-dele2", "dev-h20s", "dev-kiri", "dev-ctrl"]);
      assert.equal(getActiveId(), initialActive, "pinning must not hijack active selection");

      // 4. Pointer drag Dele家里电脑 before Dele服务器 (>5px move) -> reorders AND does NOT switch selected device!
      // Stub vertical rects for pinned items so pointer hit-testing is deterministic in JSDOM
      ["dev-dele1", "dev-flops", "dev-dele2"].forEach((id, idx) => {
        const el = itemOf(id);
        el.getBoundingClientRect = () => ({ top: 100 + idx * 36, bottom: 132 + idx * 36, height: 32, left: 10, right: 200, width: 190 });
      });

      const draggedEl = itemOf("dev-dele2");
      const draggedTabBtn = draggedEl.querySelector('[role="tab"]');
      await act(async () => {
        draggedEl.dispatchEvent(new win.PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 80, clientY: 185, pointerId: 1 }));
        win.dispatchEvent(new win.PointerEvent("pointermove", { bubbles: true, clientX: 80, clientY: 105, pointerId: 1 }));
        win.dispatchEvent(new win.PointerEvent("pointerup", { bubbles: true, clientX: 80, clientY: 105, pointerId: 1 }));
        // Browser may emit synthetic click after pointerup -> must be suppressed!
        draggedTabBtn.click();
        await flush(20);
      });

      assert.deepEqual(ls.store[LS_KEYS.portForwardPinnedDevices], ["dev-dele2", "dev-dele1", "dev-flops"]);
      assert.deepEqual(getOrder(), ["dev-dele2", "dev-dele1", "dev-flops", "dev-h20s", "dev-kiri", "dev-ctrl"]);
      assert.equal(getActiveId(), initialActive, "drag-reorder must NOT accidentally select the dragged device");

      // Normal click (<5px movement) selects the pinned device cleanly
      await act(async () => {
        const el = itemOf("dev-dele1");
        el.dispatchEvent(new win.PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 80, clientY: 145, pointerId: 2 }));
        win.dispatchEvent(new win.PointerEvent("pointerup", { bubbles: true, clientX: 81, clientY: 146, pointerId: 2 }));
        el.querySelector('[role="tab"]').click();
        await flush(20);
      });
      assert.equal(getActiveId(), "dev-dele1", "normal click on pinned device must select it");

      // 5. Search filter hides dev-flops ("Dele" matches dev-dele2 and dev-dele1):
      //    Alt+ArrowDown on dev-dele2 swaps visible [dev-dele2, dev-dele1] -> [dev-dele1, dev-dele2]
      //    while keeping hidden dev-flops at index 2 untouched!
      const searchInput = doc.querySelector(".port-forward-device-search-input");
      await act(async () => {
        setInputValue(win, searchInput, "Dele");
        await flush(20);
      });
      assert.deepEqual(getOrder(), ["dev-dele2", "dev-dele1"]);
      await act(async () => {
        itemOf("dev-dele2").querySelector('[role="tab"]').dispatchEvent(
          new win.KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true }),
        );
        await flush(20);
      });
      assert.deepEqual(ls.store[LS_KEYS.portForwardPinnedDevices], ["dev-dele1", "dev-dele2", "dev-flops"]);
      await act(async () => { setInputValue(win, searchInput, ""); await flush(20); });

      // 6. Offline device pin preservation + device rename stability:
      //    dev-dele2 goes offline and dev-flops is renamed -> pin order preserved; when dev-dele2 returns online, it restores slot #2!
      currentDevices = [
        { deviceId: "dev-kiri", name: "Kiri4090", online: true },
        { deviceId: "dev-ctrl", name: "Kiri采集中控", online: true },
        { deviceId: "dev-h20s", name: "H20s", online: true },
        { deviceId: "dev-flops", name: "FlopsServer-Renamed", online: true },
        { deviceId: "dev-dele1", name: "Dele服务器", online: true },
        { deviceId: "dev-dele2", name: "Dele家里电脑", online: false },
      ];
      await act(async () => { renderHost(); await flush(30); });
      assert.deepEqual(getOrder(), ["dev-dele1", "dev-flops", "dev-h20s", "dev-kiri", "dev-ctrl"]);
      assert.equal(itemOf("dev-flops").querySelector(".port-forward-tab-name").textContent, "FlopsServer-Renamed");
      assert.deepEqual(ls.store[LS_KEYS.portForwardPinnedDevices], ["dev-dele1", "dev-dele2", "dev-flops"]);

      // dev-dele2 comes back online -> returns right between dev-dele1 and dev-flops!
      currentDevices = currentDevices.map((d) => (d.deviceId === "dev-dele2" ? { ...d, online: true } : d));
      await act(async () => { renderHost(); await flush(30); });
      assert.deepEqual(getOrder(), ["dev-dele1", "dev-dele2", "dev-flops", "dev-h20s", "dev-kiri", "dev-ctrl"]);

      // 7. Cross-window localSettings broadcast immediately updates open dialog order
      await act(async () => {
        ls.broadcastExternal(LS_KEYS.portForwardPinnedDevices, ["dev-flops", "dev-dele1"]);
        await flush(20);
      });
      assert.deepEqual(getOrder(), ["dev-flops", "dev-dele1", "dev-h20s", "dev-kiri", "dev-ctrl", "dev-dele2"]);
    } finally {
      await act(async () => { root.unmount(); await flush(); });
    }
  });
});
