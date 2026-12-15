import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  formatCompactShortcutBadge,
  resolveElementShortcutHint,
} from "../src/lib/globalTabFocusNav.mjs";
import { actions, defaultBindingFor } from "../main/shortcuts.mjs";

function makeGetBinding(overrides = {}, mac = true) {
  return (id) => {
    if (Object.prototype.hasOwnProperty.call(overrides, id)) return overrides[id];
    const act = actions.find((a) => a.id === id);
    return act ? defaultBindingFor(act, mac) : "";
  };
}

function makeFakeElement({ tag = "BUTTON", attrs = {}, classes = [], matches = [], parent = null, children = [] } = {}) {
  const classSet = new Set(classes);
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    isConnected: true,
    disabled: false,
    parentElement: parent,
    children,
    classList: { contains: (c) => classSet.has(c) },
    getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
    hasAttribute: (k) => Object.prototype.hasOwnProperty.call(attrs, k),
    getClientRects: () => [{ width: 40, height: 24 }],
    matches: (sel) => matches.some((m) => sel.includes(m)),
    closest: (sel) => {
      if (el.matches(sel)) return el;
      return el.parentElement?.closest?.(sel) || null;
    },
    querySelectorAll: () => [],
  };
  return el;
}

test("formatCompactShortcutBadge formats macOS and Windows/Linux bindings accurately", () => {
  // macOS
  assert.equal(formatCompactShortcutBadge("F1", { mac: true }), "F1");
  assert.equal(formatCompactShortcutBadge("Nav+1", { mac: true }), "⌘1");
  assert.equal(formatCompactShortcutBadge("Mod+Backspace", { mac: true }), "⌘⌫");
  assert.equal(formatCompactShortcutBadge("Mod+E", { mac: true }), "⌘E");
  assert.equal(formatCompactShortcutBadge("Nav+Shift+1", { mac: true }), "⌘⇧1");
  assert.equal(formatCompactShortcutBadge("Nav+Shift+.", { mac: true }), "⌘⇧.");
  assert.equal(formatCompactShortcutBadge("Mod+Shift+=", { mac: true }), "⌘⇧=");
  assert.equal(formatCompactShortcutBadge("Escape", { mac: true }), "Esc");
  assert.equal(formatCompactShortcutBadge("", { mac: true }), "");

  // Windows / Linux
  assert.equal(formatCompactShortcutBadge("F1", { mac: false }), "F1");
  assert.equal(formatCompactShortcutBadge("Nav+1", { mac: false }), "Alt+1");
  assert.equal(formatCompactShortcutBadge("Mod+Backspace", { mac: false }), "Ctrl+Backspace");
  assert.equal(formatCompactShortcutBadge("Mod+E", { mac: false }), "Ctrl+E");
  assert.equal(formatCompactShortcutBadge("Nav+Shift+1", { mac: false }), "Alt+Shift+1");
  assert.equal(formatCompactShortcutBadge("Nav+Shift+ArrowDown", { mac: false }), "Alt+Shift+↓");
  assert.equal(formatCompactShortcutBadge("Escape", { mac: false }), "Esc");
});

test("resolveElementShortcutHint resolves only real registered shortcuts, respects live rebinds/unbinds, and returns null for unbound controls", () => {
  const macGet = makeGetBinding({}, true);
  const winGet = makeGetBinding({}, false);

  // Top bar main tabs -> workspace.tab.select.1..3
  const topTab1 = makeFakeElement({ matches: [".app-top-bar__center .main-mode-bar .tabs > button.tab-button"] });
  const topTab2 = makeFakeElement({ matches: [".app-top-bar__center .main-mode-bar .tabs > button.tab-button"] });
  const topTabsWrap = {
    querySelectorAll: () => [topTab1, topTab2],
  };
  topTab1.parentElement = topTabsWrap;
  topTab2.parentElement = topTabsWrap;

  assert.equal(resolveElementShortcutHint(topTab1, { getBinding: macGet, mac: true }), "F1");
  assert.equal(resolveElementShortcutHint(topTab2, { getBinding: macGet, mac: true }), "F2");

  // Rebound and disabled bindings reflect live immediately
  const reboundGet = makeGetBinding({ "workspace.tab.select.1": "Mod+Shift+C", "workspace.tab.select.2": "" }, true);
  assert.equal(resolveElementShortcutHint(topTab1, { getBinding: reboundGet, mac: true }), "⌘⇧C");
  assert.equal(resolveElementShortcutHint(topTab2, { getBinding: reboundGet, mac: true }), null);

  // Sidebar open button -> Esc; New conversation button -> null (no shortcut!)
  const sidebarBtn = makeFakeElement({
    attrs: { "aria-label": "全部对话" },
    matches: ['.conversation-bar-actions--left > button[aria-label="全部对话"]'],
  });
  const newConvBtn = makeFakeElement({
    attrs: { "aria-label": "新建对话" },
    matches: [".conversation-bar-actions--left > button.conversation-icon-btn"],
  });
  assert.equal(resolveElementShortcutHint(sidebarBtn, { getBinding: macGet, mac: true }), "Esc");
  assert.equal(resolveElementShortcutHint(newConvBtn, { getBinding: macGet, mac: true }), null);

  // Conversation tabs -> chat.tab.select.1..9 (10th tab returns null)
  const convTabs = Array.from({ length: 10 }, (_, idx) =>
    makeFakeElement({
      attrs: { "data-tab-id": `c-${idx + 1}` },
      matches: [".conversation-tabs > .conversation-tab"],
    }),
  );
  const convTabsParent = { querySelectorAll: () => convTabs };
  convTabs.forEach((t) => { t.parentElement = convTabsParent; });
  assert.equal(resolveElementShortcutHint(convTabs[0], { getBinding: macGet, mac: true }), "⌘1");
  assert.equal(resolveElementShortcutHint(convTabs[0], { getBinding: winGet, mac: false }), "Alt+1");
  assert.equal(resolveElementShortcutHint(convTabs[8], { getBinding: macGet, mac: true }), "⌘9");
  assert.equal(resolveElementShortcutHint(convTabs[9], { getBinding: macGet, mac: true }), null);

  // Three-dot menu -> Mod+Backspace; Mute button -> null
  const moreBtn = makeFakeElement({ matches: [".conv-header-menu-trigger"] });
  const muteBtn = makeFakeElement({ matches: [".voice-toggle-btn"] });
  assert.equal(resolveElementShortcutHint(moreBtn, { getBinding: macGet, mac: true }), "⌘⌫");
  assert.equal(resolveElementShortcutHint(moreBtn, { getBinding: winGet, mac: false }), "Ctrl+Backspace");
  assert.equal(resolveElementShortcutHint(muteBtn, { getBinding: macGet, mac: true }), null);

  // Collaborative editor mode switcher -> previous/next mode adjacent to active
  const mode0 = makeFakeElement({
    attrs: { "data-workspace-mode": "coplanner", "aria-selected": "false" },
    matches: ["button.sidebar-mode-switcher__seg[data-workspace-mode]"],
  });
  const mode1 = makeFakeElement({
    attrs: { "data-workspace-mode": "cowriter", "aria-selected": "true" },
    classes: ["sidebar-mode-switcher__seg--active"],
    matches: ["button.sidebar-mode-switcher__seg[data-workspace-mode]"],
  });
  const mode2 = makeFakeElement({
    attrs: { "data-workspace-mode": "cocoder", "aria-selected": "false" },
    matches: ["button.sidebar-mode-switcher__seg[data-workspace-mode]"],
  });
  const switcher = makeFakeElement({ tag: "DIV", matches: [".sidebar-mode-switcher"] });
  switcher.querySelectorAll = () => [mode0, mode1, mode2];
  mode0.parentElement = switcher;
  mode1.parentElement = switcher;
  mode2.parentElement = switcher;
  assert.equal(resolveElementShortcutHint(mode0, { getBinding: macGet, mac: true }), "⌘⇧,");
  assert.equal(resolveElementShortcutHint(mode1, { getBinding: macGet, mac: true }), null);
  assert.equal(resolveElementShortcutHint(mode2, { getBinding: macGet, mac: true }), "⌘⇧.");
  assert.equal(resolveElementShortcutHint(mode0, { getBinding: winGet, mac: false }), "Alt+Shift+↑");
  assert.equal(resolveElementShortcutHint(mode2, { getBinding: winGet, mac: false }), "Alt+Shift+↓");

  // Device trigger (both real production `.composer-executor-pill-wrap > .usage-hover-tooltip-trigger` and button fallback) -> Mod+E; Model/Context/Usage -> null
  const deviceTrigger = makeFakeElement({
    tag: "SPAN",
    attrs: { role: "button", tabindex: "0" },
    matches: [".composer-executor-pill-wrap > .usage-hover-tooltip-trigger"],
  });
  const deviceBtn = makeFakeElement({ matches: ["button.composer-executor-pill"] });
  const modelBtn = makeFakeElement({ matches: ["button.model-trigger"] });
  assert.equal(resolveElementShortcutHint(deviceTrigger, { getBinding: macGet, mac: true }), "⌘E");
  assert.equal(resolveElementShortcutHint(deviceTrigger, { getBinding: winGet, mac: false }), "Ctrl+E");
  assert.equal(resolveElementShortcutHint(deviceBtn, { getBinding: macGet, mac: true }), "⌘E");
  assert.equal(resolveElementShortcutHint(deviceBtn, { getBinding: winGet, mac: false }), "Ctrl+E");
  assert.equal(resolveElementShortcutHint(modelBtn, { getBinding: macGet, mac: true }), null);
});

test("unified-nav-focus.css separates hover (soft tint only, no border/ring) from keyboard focus (soft tint + 1.5px inset ring) with forced-colors support", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const css = fs.readFileSync(path.join(here, "../src/components/unified-nav-focus.css"), "utf8");
  assert.match(css, /--nav-ctl-hover-bg:/);
  assert.equal(/--nav-ctl-hover-ring/.test(css), false, "hover must NOT define or apply any border/inset-ring token");
  assert.match(css, /--nav-ctl-focus-ring:\s*inset 0 0 0 1\.5px rgba\(23, 23, 23, 0\.28\)/);
  assert.match(css, /html\[data-theme="dark"\]/);
  assert.match(css, /--nav-ctl-focus-ring:\s*inset 0 0 0 1\.5px rgba\(255, 255, 255, 0\.3\)/);
  assert.match(css, /@media \(forced-colors: active\)/);
  assert.match(css, /outline:\s*2px solid Highlight/);
  assert.match(css, /@keyframes navFocusRingSettleLight/);
  assert.match(css, /@keyframes navFocusRingSettleDark/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /\.composer-executor-pill-wrap > \.usage-hover-tooltip-trigger/);
  // Verify NO :hover rule declares box-shadow, outline, or border
  const hoverSection = css
    .slice(
      css.indexOf("/* ==================== 1. Unified Mouse Hover"),
      css.indexOf("/* ==================== 2. Unified Keyboard Focus"),
    )
    .replace(/\/\*[\s\S]*?\*\//g, "");
  assert.equal(/(?:box-shadow|outline|border)\s*:/i.test(hoverSection), false, "hover rules must NOT declare box-shadow, outline, or border");
  // Must NOT contain a blind global `*:focus` or `button:focus` rule
  assert.equal(/^\s*\*\s*:focus/m.test(css), false, "must not use blind global * focus selector");
});
