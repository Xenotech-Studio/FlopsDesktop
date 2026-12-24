import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const babel = require("@babel/core");
const { JSDOM } = require("jsdom");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { act } = require("react");

const dir = path.dirname(fileURLToPath(import.meta.url));

function loadHelpHintComponent() {
  const src = fs.readFileSync(path.join(dir, "CurrentSessionDraftsHelpHint.jsx"), "utf8");
  const { code } = babel.transformSync(src, {
    filename: "CurrentSessionDraftsHelpHint.jsx",
    cwd: path.resolve(dir, "../.."),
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
  return mod.exports;
}

test("CurrentSessionDraftsHelpHint shows non-clipped portal tooltip on hover/focus and never collapses parent folder row", async () => {
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", {
    pretendToBeVisual: true,
    url: "http://localhost:4000/",
  });
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    MouseEvent: globalThis.MouseEvent,
    KeyboardEvent: globalThis.KeyboardEvent,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const rootEl = dom.window.document.getElementById("root");
  const root = createRoot(rootEl);

  try {
    const {
      default: CurrentSessionDraftsHelpHint,
      CURRENT_SESSION_DRAFTS_HELP_TEXT,
    } = loadHelpHintComponent();

    assert.equal(
      CURRENT_SESSION_DRAFTS_HELP_TEXT,
      "用于存放本对话研究过程中的临时资料，正式文档仍放在正式目录。",
    );
    assert.doesNotMatch(CURRENT_SESSION_DRAFTS_HELP_TEXT, /加密|自动清理|自动删除/);

    let toggleCount = 0;
    function Harness() {
      const [open, setOpen] = React.useState(true);
      return React.createElement(
        "div",
        {
          className: "cowriter-flowdoc-tree-row cowriter-flowdoc-drafts-folder-row",
          "data-folder-open": String(open),
          onClick: (e) => {
            if (e.target.closest(".cowriter-flowdoc-tree-chevron, .cowriter-flowdoc-drafts-help-btn")) return;
            toggleCount += 1;
            setOpen((v) => !v);
          },
        },
        React.createElement("span", { className: "cowriter-flowdoc-tree-label" }, "本对话草稿区"),
        React.createElement(CurrentSessionDraftsHelpHint),
      );
    }

    await act(async () => {
      root.render(React.createElement(Harness));
    });

    const row = rootEl.querySelector(".cowriter-flowdoc-drafts-folder-row");
    const btn = rootEl.querySelector("[data-drafts-help-trigger='true']");
    assert.ok(row && btn, "Expected folder row and help trigger button");
    assert.equal(dom.window.document.body.querySelector("[role='tooltip']"), null);

    // 1. Hover shows portal tooltip in document.body (outside sidebar overflow) and binds aria-describedby
    await act(async () => {
      btn.dispatchEvent(new dom.window.MouseEvent("mouseover", { bubbles: true }));
    });
    const hoverTip = dom.window.document.body.querySelector("[role='tooltip']");
    assert.ok(hoverTip, "Tooltip should render in document.body on hover");
    assert.equal(hoverTip.parentElement, dom.window.document.body);
    assert.equal(hoverTip.textContent, CURRENT_SESSION_DRAFTS_HELP_TEXT);
    assert.equal(btn.getAttribute("aria-describedby"), hoverTip.id);

    // 2. Clicking / pointerdown on ? button must NOT collapse folder
    await act(async () => {
      btn.dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      btn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    assert.equal(toggleCount, 0);
    assert.equal(row.getAttribute("data-folder-open"), "true");

    // 3. Mouse leave hides tooltip
    await act(async () => {
      btn.dispatchEvent(new dom.window.MouseEvent("mouseout", { bubbles: true }));
    });
    assert.equal(dom.window.document.body.querySelector("[role='tooltip']"), null);

    // 4. Keyboard focus shows tooltip; Escape dismisses without collapsing folder
    await act(async () => {
      btn.focus();
    });
    assert.ok(dom.window.document.body.querySelector("[role='tooltip']"), "Tooltip should render on keyboard focus");
    await act(async () => {
      btn.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    assert.equal(dom.window.document.body.querySelector("[role='tooltip']"), null);
    assert.equal(toggleCount, 0);

    // 5. Clicking the folder label itself still toggles collapse normally
    const label = rootEl.querySelector(".cowriter-flowdoc-tree-label");
    await act(async () => {
      label.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    assert.equal(toggleCount, 1);
    assert.equal(row.getAttribute("data-folder-open"), "false");
  } finally {
    await act(async () => {
      root.unmount();
    });
    dom.window.close();
    for (const [k, v] of Object.entries(prevGlobals)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  }
});

test("CowriterFlowDocTreeSidebar mounts CurrentSessionDraftsHelpHint only on session current draft header and not Docs mode", () => {
  const sidebarSrc = fs.readFileSync(path.join(dir, "CowriterFlowDocTreeSidebar.jsx"), "utf8");
  const matches = sidebarSrc.match(/<CurrentSessionDraftsHelpHint\s*\/>/g) || [];
  assert.equal(matches.length, 1, "Help icon must only mount once (on chat sidebar 本对话草稿区)");
  assert.match(
    sidebarSrc,
    /data-draft-current="true"[\s\S]*?<CurrentSessionDraftsHelpHint\s*\/>[\s\S]*?data-drafts-other-groups="true"/,
  );
  // Docs mode header stays untouched
  assert.doesNotMatch(
    sidebarSrc,
    /className="cowriter-flowdoc-drafts-header"[\s\S]{0,600}CurrentSessionDraftsHelpHint/,
  );
});
