import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import {
  CURRENT_SESSION_DRAFTS_HELP_TEXT,
  DEFAULT_DRAFT_AGENT_NAME,
  buildCurrentSessionDraftsHelpText,
  normalizeDraftTooltipAgentName,
} from "./currentSessionDraftsHelpText.js";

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
    if (spec === "./currentSessionDraftsHelpText.js") {
      return {
        CURRENT_SESSION_DRAFTS_HELP_TEXT,
        DEFAULT_DRAFT_AGENT_NAME,
        buildCurrentSessionDraftsHelpText,
        normalizeDraftTooltipAgentName,
      };
    }
    return require(spec);
  };
  new Function("require", "module", "exports", code)(localRequire, mod, mod.exports);
  return mod.exports;
}

test("buildCurrentSessionDraftsHelpText normalizes default/empty Agent name and reflects authorized visibility wording", () => {
  assert.equal(DEFAULT_DRAFT_AGENT_NAME, "Flops");
  assert.equal(normalizeDraftTooltipAgentName(""), "Flops");
  assert.equal(normalizeDraftTooltipAgentName("   "), "Flops");
  assert.equal(normalizeDraftTooltipAgentName("default"), "Flops");
  assert.equal(normalizeDraftTooltipAgentName("DEFAULT"), "Flops");
  assert.equal(normalizeDraftTooltipAgentName("flops"), "Flops");
  assert.equal(normalizeDraftTooltipAgentName("  论文助手  "), "论文助手");

  assert.equal(
    CURRENT_SESSION_DRAFTS_HELP_TEXT,
    "Flops在本次工作中可以自由使用的临时工作区，此处创建的文档不在您的文档目录中，别的对话默认不可见（获得草稿区可见授权后可见），对话删除时也将随对话一起删除；如需将文档转正，可拖拽将文档移动到主目录中。",
  );
  assert.equal(
    buildCurrentSessionDraftsHelpText("研究助手"),
    "研究助手在本次工作中可以自由使用的临时工作区，此处创建的文档不在您的文档目录中，别的对话默认不可见（获得草稿区可见授权后可见），对话删除时也将随对话一起删除；如需将文档转正，可拖拽将文档移动到主目录中。",
  );
});

test("CurrentSessionDraftsHelpHint updates dynamic Agent name live on hover/focus and never collapses parent folder row", async () => {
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
    const { default: CurrentSessionDraftsHelpHint } = loadHelpHintComponent();

    let toggleCount = 0;
    function Harness({ agentName }) {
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
        React.createElement(CurrentSessionDraftsHelpHint, { agentName }),
      );
    }

    await act(async () => {
      root.render(React.createElement(Harness, { agentName: "" }));
    });

    const row = rootEl.querySelector(".cowriter-flowdoc-drafts-folder-row");
    const btn = rootEl.querySelector("[data-drafts-help-trigger='true']");
    assert.ok(row && btn, "Expected folder row and help trigger button");
    assert.equal(dom.window.document.body.querySelector("[role='tooltip']"), null);

    // 1. Hover shows portal tooltip with default Flops copy
    await act(async () => {
      btn.dispatchEvent(new dom.window.MouseEvent("mouseover", { bubbles: true }));
    });
    let hoverTip = dom.window.document.body.querySelector("[role='tooltip']");
    assert.ok(hoverTip, "Tooltip should render in document.body on hover");
    assert.equal(hoverTip.parentElement, dom.window.document.body);
    assert.equal(hoverTip.textContent, CURRENT_SESSION_DRAFTS_HELP_TEXT);
    assert.equal(btn.getAttribute("aria-describedby"), hoverTip.id);

    // 2. Switching Agent name updates open tooltip live
    await act(async () => {
      root.render(React.createElement(Harness, { agentName: "科研助理" }));
    });
    hoverTip = dom.window.document.body.querySelector("[role='tooltip']");
    assert.equal(hoverTip.textContent, buildCurrentSessionDraftsHelpText("科研助理"));

    // 3. Clicking / mousedown on ? button must NOT collapse folder
    await act(async () => {
      btn.dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      btn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    assert.equal(toggleCount, 0);
    assert.equal(row.getAttribute("data-folder-open"), "true");

    // 4. Mouse leave hides tooltip
    await act(async () => {
      btn.dispatchEvent(new dom.window.MouseEvent("mouseout", { bubbles: true }));
    });
    assert.equal(dom.window.document.body.querySelector("[role='tooltip']"), null);

    // 5. Keyboard focus shows tooltip; Escape dismisses without collapsing folder
    await act(async () => {
      btn.focus();
    });
    assert.equal(
      dom.window.document.body.querySelector("[role='tooltip']")?.textContent,
      buildCurrentSessionDraftsHelpText("科研助理"),
    );
    await act(async () => {
      btn.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    assert.equal(dom.window.document.body.querySelector("[role='tooltip']"), null);
    assert.equal(toggleCount, 0);

    // 6. Clicking the folder label itself still toggles collapse normally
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

test("Desktop wires agentDisplayName from ChatConversationPanel to CurrentSessionDraftsHelpHint only on session current draft header", () => {
  const sidebarSrc = fs.readFileSync(path.join(dir, "CowriterFlowDocTreeSidebar.jsx"), "utf8");
  const panelSrc = fs.readFileSync(path.join(dir, "ChatConversationPanel.jsx"), "utf8");
  const pillSrc = fs.readFileSync(path.join(dir, "DesktopChatComposerPill.jsx"), "utf8");
  const attachSrc = fs.readFileSync(path.join(dir, "ComposerAttachWithFlowdoc.jsx"), "utf8");
  const paneSrc = fs.readFileSync(path.join(dir, "CowriterDocPane.jsx"), "utf8");

  const matches = sidebarSrc.match(/<CurrentSessionDraftsHelpHint[^>]*\/>/g) || [];
  assert.equal(matches.length, 1, "Help icon must only mount once (on chat sidebar 本对话草稿区)");
  assert.match(matches[0], /agentName=\{agentDisplayName\}/);
  assert.match(
    sidebarSrc,
    /data-draft-current="true"[\s\S]*?<CurrentSessionDraftsHelpHint\s+agentName=\{agentDisplayName\}\s*\/>[\s\S]*?data-drafts-other-groups="true"/,
  );
  assert.doesNotMatch(
    sidebarSrc,
    /className="cowriter-flowdoc-drafts-header"[\s\S]{0,600}CurrentSessionDraftsHelpHint/,
  );

  const panelPlumbing = panelSrc.match(/agentDisplayName=\{agentComposerDisplayLabel\}/g) || [];
  assert.equal(panelPlumbing.length, 4, "Expected 4 agentDisplayName plumbing sites in ChatConversationPanel.jsx");
  assert.match(pillSrc, /agentDisplayName\s*=\s*""/);
  assert.match(pillSrc, /<ComposerAttachWithFlowdoc[\s\S]*?agentDisplayName=\{agentDisplayName\}/);
  assert.match(attachSrc, /agentDisplayName\s*=\s*""/);
  assert.match(attachSrc, /<CowriterFlowDocTreeSidebar[\s\S]*?agentDisplayName=\{agentDisplayName\}/);
  assert.match(paneSrc, /agentDisplayName\s*=\s*''/);
  assert.match(paneSrc, /<CowriterFlowDocTreeSidebar[\s\S]*?agentDisplayName=\{agentDisplayName\}/);
});
