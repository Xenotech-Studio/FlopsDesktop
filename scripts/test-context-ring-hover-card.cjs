const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");
const babel = require("@babel/core");
const React = require("react");
const { act } = React;
const { createRoot } = require("react-dom/client");
const { JSDOM } = require("jsdom");

const base = path.resolve(__dirname, "..");

function loadComponent() {
  const cache = new Map();
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} };
    cache.set(file, module);
    const code = babel.transformSync(fs.readFileSync(file, "utf8"), {
      filename: file,
      babelrc: false,
      configFile: false,
      presets: [["@babel/preset-env", { targets: { node: "current" } }], "@babel/preset-react"],
    }).code;
    vm.runInNewContext(code, {
      module,
      exports: module.exports,
      console,
      window,
      document,
      HTMLElement,
      ResizeObserver: undefined,
      setTimeout,
      clearTimeout,
      require: (name) => name.startsWith(".") ? load(path.resolve(path.dirname(file), name)) : require(name),
    }, { filename: file });
    return module.exports;
  }
  return load(path.join(base, "src/components/ContextRingHoverCard.jsx")).default;
}

test("renders the requested simple order and keeps both real actions", async () => {
  const dom = new JSDOM('<main id="root"></main>', { url: "http://fixture.test" });
  const previous = {
    window: global.window,
    document: global.document,
    HTMLElement: global.HTMLElement,
    act: global.IS_REACT_ACT_ENVIRONMENT,
  };
  global.window = dom.window;
  global.document = dom.window.document;
  global.HTMLElement = dom.window.HTMLElement;
  global.IS_REACT_ACT_ENVIRONMENT = true;
  window.requestAnimationFrame = (callback) => setTimeout(callback, 0);
  let jumps = 0;
  let compactions = 0;
  let extremeCompactions = 0;
  try {
    const Card = loadComponent();
    const root = createRoot(document.getElementById("root"));
    await act(() => root.render(React.createElement(Card, {
      ringPercent: 20,
      hoverDetail: "上下文：100,000 tokens\n模型窗口：500,000 tokens\n占用率：20%",
      ariaLabel: "上下文用量",
      compressionSummary: "已压缩 80 条，活跃 40 条",
      compactStatus: { state: "compacted", message: "已完成上下文压缩（第 2 代）" },
      scrollable: true,
      onScrollToSummary: () => { jumps += 1; },
      canCompact: true,
      onCompactNow: () => { compactions += 1; },
      onExtremeCompact: () => { extremeCompactions += 1; },
    })));
    const trigger = document.querySelector('[aria-haspopup="dialog"]');
    await act(() => trigger.focus());
    await act(() => new Promise((resolve) => setTimeout(resolve, 5)));
    const panel = document.querySelector('[aria-label="上下文用量与压缩"]');
    assert.ok(panel);
    const text = panel.textContent.replace(/\s+/g, " ");
    assert.ok(text.indexOf("上下文：100,000 tokens") < text.indexOf("模型窗口：500,000 tokens"));
    assert.ok(text.indexOf("模型窗口：500,000 tokens") < text.indexOf("占用率：20%"));
    assert.ok(text.indexOf("占用率：20%") < text.indexOf("已压缩 80 条，活跃 40 条"));
    assert.ok(text.indexOf("已压缩 80 条，活跃 40 条") < text.indexOf("跳转到压缩位置"));
    assert.equal(text.includes("已完成上下文压缩"), false);
    assert.equal(panel.querySelector(".context-ring-compact-status"), null);
    const [jump, compact] = panel.querySelectorAll("button");
    assert.equal(jump.querySelector("span:not(.context-ring-summary-arrow)").textContent.trim(), "跳转到压缩位置");
    assert.equal(compact.textContent.trim(), "立刻压缩");
    assert.equal(jump.parentElement.classList.contains("context-ring-compact-action-row"), false);
    assert.equal(jump.parentElement.classList.contains("context-ring-compression-success-block"), true);
    assert.equal(jump.classList.contains("context-ring-summary-btn--status-position"), true);
    assert.equal(jump.querySelector(".context-ring-summary-arrow").getAttribute("aria-hidden"), "true");
    assert.ok(compact.closest(".context-ring-compact-action-row"));
    await act(() => jump.click());
    await act(() => compact.click());
    assert.equal(jumps, 1);
    assert.equal(compactions, 1);
    const menuTrigger = panel.querySelector('[aria-label="更多压缩方式"]');
    await act(() => menuTrigger.click());
    let extreme = panel.querySelector('[role="menuitem"]');
    assert.equal(extreme.textContent.trim(), "极致压缩");
    assert.equal(extreme.getAttribute("aria-disabled"), "true");
    await act(() => extreme.click());
    assert.equal(extremeCompactions, 0, "old service capability must never submit extreme mode");
    await act(() => root.render(React.createElement(Card, {
      ringPercent: 20,
      hoverDetail: "上下文：100 K tokens\n模型窗口：500 K tokens\n占用率：20%",
      ariaLabel: "上下文用量",
      compressionSummary: "已压缩 80 条，活跃 40 条",
      scrollable: true,
      onScrollToSummary: () => { jumps += 1; },
      canCompact: true,
      compactStatus: { state: "compacted" },
      onCompactNow: () => { compactions += 1; },
      canExtremeCompact: true,
      onExtremeCompact: () => { extremeCompactions += 1; },
    })));
    extreme = document.querySelector('[role="menuitem"]');
    await act(() => extreme.click());
    assert.equal(extremeCompactions, 1);
    await act(() => root.unmount());
  } finally {
    dom.window.close();
    global.window = previous.window;
    global.document = previous.document;
    global.HTMLElement = previous.HTMLElement;
    global.IS_REACT_ACT_ENVIRONMENT = previous.act;
  }
});

test("disables summary navigation when no accurate active boundary exists", async () => {
  const dom = new JSDOM('<main id="root"></main>', { url: "http://fixture.test" });
  const previous = { window: global.window, document: global.document, HTMLElement: global.HTMLElement };
  global.window = dom.window;
  global.document = dom.window.document;
  global.HTMLElement = dom.window.HTMLElement;
  global.IS_REACT_ACT_ENVIRONMENT = true;
  window.requestAnimationFrame = (callback) => setTimeout(callback, 0);
  try {
    const Card = loadComponent();
    const root = createRoot(document.getElementById("root"));
    await act(() => root.render(React.createElement(Card, {
      ringPercent: null,
      hoverDetail: "上下文：未知\n模型窗口：500,000 tokens\n占用率：未知",
      ariaLabel: "上下文未知",
      compressionSummary: "尚未压缩",
      scrollable: false,
      canCompact: false,
      disabledReason: "对话消息过少，暂无可压缩内容",
    })));
    await act(() => document.querySelector('[aria-haspopup="dialog"]').focus());
    await act(() => new Promise((resolve) => setTimeout(resolve, 5)));
    const buttons = document.querySelectorAll('[aria-label="上下文用量与压缩"] button');
    assert.equal(buttons[0].getAttribute("aria-disabled"), "true");
    assert.equal(buttons[1].getAttribute("aria-disabled"), "true");
    await act(() => root.unmount());
  } finally {
    dom.window.close();
    global.window = previous.window;
    global.document = previous.document;
    global.HTMLElement = previous.HTMLElement;
  }
});
