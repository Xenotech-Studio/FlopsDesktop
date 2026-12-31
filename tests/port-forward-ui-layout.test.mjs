/**
 * Regression suite for the redesigned PortForwardDialogHost UI:
 *  1. Device search filter (appears for >= 5 devices, filters tabs cleanly, keeps active selection,
 *     handles no-match reset, clears on reopen).
 *  2. Row readability & internal ID hygiene (no visible <code> internal ID clutter, ID preserved in
 *     data-forward-id and revoke/stop tooltip; source/local/listener/actions stay wired to mocked bridge).
 *  3. Inline add-form suggestion hint and cancel button behavior.
 *  4. Compact adaptive layout, right-aligned header close, dark-mode & narrow-viewport CSS invariants.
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

const flush = (ms = 25) => new Promise((r) => setTimeout(r, ms));
const setInputValue = (win, input, value) => {
  const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value").set;
  setter.call(input, value);
  input.dispatchEvent(new win.Event("input", { bubbles: true }));
};

const portsMod = loadModule(path.join(ROOT, "src", "components", "CocoderPorts.jsx"));
const PortForwardDialogHost = portsMod.default;
const { openPortForwardDialog } = portsMod;

const MANY_DEVICES = [
  { deviceId: "dev-mac", name: "Steven-MacBook-Pro-M4-Max.local", online: true },
  { deviceId: "dev-h20s", name: "H20s", online: true },
  { deviceId: "dev-win", name: "Windows-XENO-PC", online: true },
  { deviceId: "dev-zhu", name: "祝浩淳Server", online: true },
  { deviceId: "dev-dele1", name: "Dele服务器", online: true },
  { deviceId: "dev-dele2", name: "Dele家里电脑", online: true },
];

test("Device search filters >= 5 devices without losing active selection and resets on reopen", async () => {
  await withDom(async ({ win, doc }) => {
    win.flopsCore = {
      ports: {
        status: async () => ({ ok: true, result: { exports: [], imports: [] } }),
        remoteList: async () => ({ ok: true, result: [{ device_id: "dev-h20s", export: "ex__abc123", port: 8828 }] }),
        deviceStatus: async ({ device_id }) => ({
          ok: true,
          result: device_id === "dev-h20s"
            ? { exports: [{ export: "ex__abc123", port: 8828, source_listener: "listening" }], imports: [] }
            : { exports: [], imports: [] },
        }),
        onOpenRequested: () => () => {},
      },
    };

    const root = createRoot(doc.getElementById("root"));
    try {
      await act(async () => {
        root.render(
          React.createElement(PortForwardDialogHost, {
            visible: true,
            devices: MANY_DEVICES,
            roots: [],
            localDeviceId: "dev-local",
          }),
        );
        await flush();
      });

      await act(async () => {
        openPortForwardDialog({ initialDeviceIds: ["dev-h20s"], showAllDevices: true });
        await flush(40);
      });

      const search = doc.querySelector(".port-forward-device-search-input");
      assert.ok(search, "search box should appear when >= 5 devices are displayed");
      assert.equal(doc.querySelectorAll('.port-forward-tabs [role="tab"]').length, 6);

      // Filter to "dele" (case-insensitive)
      await act(async () => {
        setInputValue(win, search, "dele");
        await flush(20);
      });
      const filteredNames = [...doc.querySelectorAll('.port-forward-tabs [role="tab"] .port-forward-tab-name')].map((el) => el.textContent);
      assert.deepEqual(filteredNames, ["Dele服务器", "Dele家里电脑"]);
      // Right pane keeps showing active H20s while user searches
      assert.equal(doc.querySelector(".port-forward-pane-device")?.textContent.trim(), "H20s");

      // Unmatched query displays reset action
      await act(async () => {
        setInputValue(win, search, "nonexistent-host");
        await flush(20);
      });
      assert.equal(doc.querySelectorAll('.port-forward-tabs [role="tab"]').length, 0);
      const resetBtn = doc.querySelector(".port-forward-device-empty button");
      assert.ok(resetBtn, "no-match reset button must be rendered");
      await act(async () => {
        resetBtn.click();
        await flush(20);
      });
      assert.equal(doc.querySelectorAll('.port-forward-tabs [role="tab"]').length, 6);

      // Type a filter, close, and reopen -> search query resets
      await act(async () => {
        setInputValue(win, search, "Dele");
        await flush(15);
      });
      await act(async () => {
        doc.querySelector(".cocoder-add-close").click();
        await flush(15);
      });
      await act(async () => {
        openPortForwardDialog({ showAllDevices: true });
        await flush(30);
      });
      assert.equal(doc.querySelector(".port-forward-device-search-input")?.value, "");
      assert.equal(doc.querySelectorAll('.port-forward-tabs [role="tab"]').length, 6);
    } finally {
      await act(async () => { root.unmount(); await flush(); });
    }
  });
});

test("Port rows hide internal ID from visible content while keeping data-forward-id, tooltip, and actions", async () => {
  await withDom(async ({ win, doc }) => {
    const calls = [];
    win.flopsCore = {
      ports: {
        status: async () => ({
          ok: true,
          result: {
            exports: [],
            imports: [{ import: "im__conn1", export: "ex__connected01", remote_device: "dev-h20s", remote_port: 8828, local_port: 8828 }],
          },
        }),
        remoteList: async () => ({ ok: true, result: [] }),
        deviceStatus: async () => ({
          ok: true,
          result: {
            exports: [
              { export: "ex__connected01", port: 8828, source_listener: "listening" },
              { export: "ex__unconnected02", port: 5173, source_listener: "not_listening" },
            ],
            imports: [],
          },
        }),
        importPort: async (payload) => { calls.push({ op: "importPort", payload }); return { ok: true }; },
        deviceStop: async (payload) => { calls.push({ op: "deviceStop", payload }); return { ok: true }; },
        onOpenRequested: () => () => {},
      },
    };

    const root = createRoot(doc.getElementById("root"));
    try {
      await act(async () => {
        root.render(
          React.createElement(PortForwardDialogHost, {
            visible: true,
            devices: [{ deviceId: "dev-h20s", name: "H20s", online: true }],
            roots: [],
            localDeviceId: "dev-local",
          }),
        );
        await flush();
      });

      await act(async () => {
        openPortForwardDialog({ showAllDevices: true });
        await flush(40);
      });

      const rows = [...doc.querySelectorAll(".port-forward-row")];
      assert.equal(rows.length, 2);

      // No visible <code> internal ID clutter
      assert.equal(doc.querySelectorAll(".port-forward-row code").length, 0);
      assert.ok(!rows[0].textContent.includes("ex__connected01"), "internal ID must not clutter visible row text");
      assert.ok(!rows[1].textContent.includes("ex__unconnected02"), "internal ID must not clutter visible row text");

      // Preserved in data attribute only; stop button uses custom instant tooltip without native title or internal ID
      assert.equal(rows[0].getAttribute("data-forward-id"), "ex__connected01");
      const stopBtn0 = rows[0].querySelector(".port-forward-icon");
      const trigger0 = stopBtn0.closest(".port-forward-stop-tooltip-trigger");
      assert.ok(trigger0, "stop button must be wrapped in UsageHoverTooltip trigger");
      assert.equal(stopBtn0.getAttribute("title"), null, "stop button must not set native title");
      assert.equal(trigger0.getAttribute("title"), null, "tooltip wrapper must not set native title");
      assert.equal(stopBtn0.getAttribute("aria-label"), "撤销远端转发");

      // Immediate custom tooltip on hover (0ms delay, no internal ID)
      assert.equal(doc.querySelector('[role="tooltip"].port-forward-stop-tooltip'), null);
      await act(async () => {
        trigger0.dispatchEvent(new win.MouseEvent("mouseover", { bubbles: true }));
      });
      const hoverTip = doc.querySelector('[role="tooltip"].port-forward-stop-tooltip');
      assert.ok(hoverTip, "hovering stop button must immediately render custom tooltip without delay");
      assert.equal(hoverTip.textContent.trim(), "撤销远端转发");
      assert.ok(!hoverTip.textContent.includes("ex__connected01"), "tooltip must not expose internal ID");

      // Immediate hide on mouse leave (0ms delay)
      await act(async () => {
        trigger0.dispatchEvent(new win.MouseEvent("mouseout", { bubbles: true }));
      });
      assert.equal(doc.querySelector('[role="tooltip"].port-forward-stop-tooltip'), null);

      // Keyboard focus opens tooltip immediately with aria-describedby and hides on blur
      await act(async () => {
        stopBtn0.dispatchEvent(new win.FocusEvent("focusin", { bubbles: true }));
      });
      const focusTip = doc.querySelector('[role="tooltip"].port-forward-stop-tooltip');
      assert.ok(focusTip, "keyboard focus on stop button must show custom tooltip");
      assert.equal(focusTip.textContent.trim(), "撤销远端转发");
      assert.ok(focusTip.id, "focus tooltip must have an id");
      assert.equal(stopBtn0.getAttribute("aria-describedby"), focusTip.id);

      await act(async () => {
        stopBtn0.dispatchEvent(new win.FocusEvent("focusout", { bubbles: true }));
      });
      assert.equal(doc.querySelector('[role="tooltip"].port-forward-stop-tooltip'), null);
      assert.equal(stopBtn0.getAttribute("aria-describedby"), null);

      // Connected row shows 127.0.0.1:8828 and disabled "已连接"
      assert.ok(rows[0].textContent.includes("127.0.0.1:8828"));
      assert.ok(rows[0].textContent.includes("正在监听"));
      const btn0 = rows[0].querySelector(".port-forward-connect-btn");
      assert.equal(btn0.textContent.trim(), "已连接");
      assert.equal(btn0.disabled, true);

      // Unconnected row shows "未连接", "未监听", and active "连接到本机"
      assert.ok(rows[1].textContent.includes("未连接"));
      assert.ok(rows[1].textContent.includes("未监听"));
      const btn1 = rows[1].querySelector(".port-forward-connect-btn");
      assert.equal(btn1.textContent.trim(), "连接到本机");
      assert.equal(btn1.disabled, false);

      await act(async () => {
        btn1.click();
        await flush(30);
      });
      assert.deepEqual(calls[0], { op: "importPort", payload: { export: "ex__unconnected02" } });

      await act(async () => {
        rows[1].querySelector(".port-forward-icon").click();
        await flush(30);
      });
      assert.deepEqual(calls[1], { op: "deviceStop", payload: { device_id: "dev-h20s", id: "ex__unconnected02" } });
    } finally {
      await act(async () => { root.unmount(); await flush(); });
    }
  });
});

test("Inline add form shows suggested port hint and cancel dismisses cleanly", async () => {
  await withDom(async ({ win, doc }) => {
    win.flopsCore = {
      ports: {
        status: async () => ({ ok: true, result: { exports: [], imports: [] } }),
        remoteList: async () => ({ ok: true, result: [] }),
        deviceStatus: async () => ({ ok: true, result: { exports: [], imports: [] } }),
        suggestLocalPort: async ({ source_port }) => ({ ok: true, result: { local_port: source_port + 1 } }),
        onOpenRequested: () => () => {},
      },
    };

    const root = createRoot(doc.getElementById("root"));
    try {
      await act(async () => {
        root.render(
          React.createElement(PortForwardDialogHost, {
            visible: true,
            devices: [{ deviceId: "dev-h20s", name: "H20s", online: true }],
            roots: [],
            localDeviceId: "dev-local",
          }),
        );
        await flush();
      });

      await act(async () => {
        openPortForwardDialog({ showAllDevices: true });
        await flush(30);
      });

      await act(async () => {
        doc.querySelector(".port-forward-add").click();
        await flush(20);
      });

      const srcInput = doc.querySelector('input[aria-label="源机端口"]');
      await act(async () => {
        setInputValue(win, srcInput, "3000");
        await flush(220);
      });

      assert.equal(doc.querySelector('input[aria-label="本机端口"]')?.getAttribute("placeholder"), "3001");
      assert.ok(doc.querySelector(".port-forward-form-hint")?.textContent.includes("3001"));

      await act(async () => {
        doc.querySelector(".port-forward-form-cancel").click();
        await flush(20);
      });
      assert.equal(doc.querySelector(".port-forward-form"), null);
      assert.ok(doc.querySelector(".port-forward-add"));
    } finally {
      await act(async () => { root.unmount(); await flush(); });
    }
  });
});

test("CSS removes bloated 520px min-height, fixes header alignment, and adapts dark/narrow themes", () => {
  const css = fs.readFileSync(path.join(ROOT, "src", "components", "CocoderPorts.css"), "utf8");
  assert.doesNotMatch(css, /min-height:\s*min\(520px/);
  assert.match(css, /\.port-forward-header\s*\{[^}]*justify-content:\s*space-between/s);
  assert.match(css, /\.port-forward-header-copy\s*\{[^}]*flex:\s*1\s+1\s+auto/s);
  assert.match(css, /html\[data-theme="dark"\]\s+\.port-forward-dialog/);
  assert.match(css, /@media\s*\(max-width:\s*560px\)/);
  assert.match(css, /var\(--color-accent,\s*#2563eb\)/);
  assert.match(css, /\.usage-hover-tooltip-panel\.port-forward-stop-tooltip\s*\{[^}]*z-index:\s*100080/s);
  assert.match(css, /\.usage-hover-tooltip-panel\.port-forward-stop-tooltip\s*\{[^}]*pointer-events:\s*none/s);
});
