/**
 * Native-Tab-first roving-tabindex navigation, contextual shortcut hint badges,
 * and keyboard focus-arrival settle cues for the Desktop Chat shell.
 *
 * Architecture:
 * - Native browser Tab leads between regions in natural DOM order:
 *     1. Top bar center pill (incl. subscription usage ring) — roving entry = 1st item, L/R arrows
 *     2. Top-right widgets (if any) — roving entry = 1st item, L/R arrows (preserves Alt+Arrow reorder)
 *     3. Sidebar open button
 *     4. New conversation button
 *     5. Conversation tabs — roving entry = 1st tab, L/R arrows
 *     6. Conversation top-right mute button
 *     7. Conversation top-right three-dot menu button
 *     8. Collaborative editor mode switcher — roving entry = index 0 (NOT active), L/R arrows
 *     9. Collaborative editor top tabs — roving entry = 1st tab, L/R arrows
 *    10. Conversation top background agent / status capsules — roving entry = 1st item, L/R arrows
 *    11. Message area — roving entry = 1st enabled button of last turn end toolbar;
 *        L/R within toolbar row, U/D across previous agent turns / tool cards / thinking blocks
 *    12. Composer bottom-left controls (Model, Thinking/Speed, Agent) — native sequential Tab
 *    13. Composer bottom-right controls (Device, Context, Usage) — native sequential Tab
 * - Only ONE native Tab stop (`tabindex="0"`) per roving group; siblings carry `tabindex="-1"`,
 *   so native browser Tab naturally moves 1 stop per region without leaking inside top tabs or
 *   conversation tabs.
 * - Minimal controlled Tab bridging runs ONLY when native DOM order cannot reach the next/prev
 *   stop directly (loop wrap last <-> first, Esc-blur body entry across Windows caption buttons,
 *   or skipping unscoped composer/editor bodies without mutating their internal `tabIndex`).
 * - Independent modals, sidebar, editors (CodeMirror/FlowDoc/CoBrowser), ContextRingHoverCard
 *   internal options, Settings, Login, and Composer input keep their native Tab & accessibility
 *   completely untouched.
 */

import { isMac as defaultIsMac } from "../shortcuts/core.mjs";
import { acquireEscClaim as defaultAcquireEscClaim } from "./escClaimRegistry.js";

const COMPOSER_INPUT_SELECTOR =
  '.composer-pill [data-slate-editor="true"], .composer-pill textarea.composer-field, .composer-pill [contenteditable="true"]';

const ISOLATED_CONTEXT_SELECTOR = [
  COMPOSER_INPUT_SELECTOR,
  ".conv-sidebar",
  ".cm-editor",
  ".xterm",
  ".flowdoc-editor",
  ".ProseMirror",
  ".user-bubble-edit-compose-shell",
  '[aria-modal="true"]',
  "dialog:modal",
  ".cobrowser-jsdialog",
  ".conv-header-menu-dropdown",
  ".conv-header-menu-submenu",
  ".model-menu",
  ".slash-skill-menu",
  ".direct-subagent-menu",
  ".project-nav-menu",
  ".conversation-tab-context-menu",
  ".context-ring-hover-panel",
  ".executor-pill-tooltip-panel",
  ".usage-hover-tooltip-panel",
  ".topbar-widget-popover",
].join(", ");

const WORKSPACE_TAB_SELECTOR =
  "[data-coplanner-tab], [data-cowriter-doc-tab], [data-cocoder-tab], [data-cobrowser-tab]";

const DEVICE_TRIGGER_SELECTOR =
  ".composer-executor-pill-wrap > .usage-hover-tooltip-trigger, button.composer-executor-pill";

const NATIVE_TABBABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "summary",
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

const BADGE_LAYER_ATTR = "data-global-tab-shortcut-badge-layer";
const BADGE_ATTR = "data-global-tab-shortcut-badge";
const FOCUS_NAV_ACTIVE_ATTR = "data-global-tab-nav-focus";
const FOCUS_NAV_SETTLE_ATTR = "data-global-tab-nav-settle";
const ROVING_MANAGED_ATTR = "data-roving-tab-managed";
const FOCUS_SETTLE_FALLBACK_MS = 400;
const OBSERVER_ROVING_SYNC_DEBOUNCE_MS = 150;
const OBSERVER_ROVING_SYNC_MAX_WAIT_MS = 400;
const STYLE_VISIBILITY_PROP_RE = /\b(?:display|visibility)\s*:/i;

const ROVING_CONTROL_SELECTOR = [
  "button",
  "summary",
  "[role='button']",
  "[role='tab']",
  ".tool-card",
  ".thinking-block-toggle",
  ".markdown-content-toolbar-end",
  ".tool-card-safety-actions",
  ".conversation-tab",
  ".subscription-usage-ring",
  ".desktop-update-ring",
  "[data-coplanner-tab]",
  "[data-cowriter-doc-tab]",
  "[data-cocoder-tab]",
  "[data-cobrowser-tab]",
  `[${ROVING_MANAGED_ATTR}]`,
].join(", ");

const ROVING_STRUCTURAL_SELECTOR = [
  ".app-top-bar",
  ".app-top-bar__center",
  ".app-top-bar__end",
  ".topbar-widgets--top-right",
  ".main-mode-bar",
  ".chat-tab-layout",
  ".chat-tab-body",
  ".chat-panels-stack",
  ".conversation-bar",
  ".conversation-tabs",
  ".chat-panel-layer",
  ".chat-body",
  ".chat-body-main",
  ".chat-area-scroll",
  ".cowriter-doc-pane-shell",
  ".sidebar-mode-switcher",
  ".conversation-status-capsules",
  ".chat-composer-model-agent-row",
  ".chat-composer-trailing-widgets",
  ".conv-sidebar",
  '[aria-modal="true"]',
  "dialog",
  ".cobrowser-jsdialog",
  ROVING_CONTROL_SELECTOR,
].join(", ");

// Pure streaming/editor leaf text content where roving stops never appear.
// Deliberately excludes `.tool-card-body` because `.tool-card-safety-actions`
// (PendingDecisionCard / CursorAgentCard) mounts inside `.tool-card-body`.
const NON_ROVING_LEAF_CONTENT_SELECTOR = [
  ".markdown-content",
  ".tool-card-output",
  ".tool-card-pre",
  ".xterm",
  ".cm-editor",
  ".flowdoc-editor",
  ".ProseMirror",
  '[contenteditable="true"]',
].join(", ");

function elementContainsRovingControl(el) {
  if (!el || el.nodeType !== 1) return false;
  if (el.matches?.(ROVING_CONTROL_SELECTOR)) return true;
  if (el.childElementCount > 0 && typeof el.querySelector === "function") {
    return el.querySelector(ROVING_CONTROL_SELECTOR) !== null;
  }
  return false;
}

function isRovingMutationRelevant(rec) {
  const target = rec?.target;
  if (!target || target.nodeType !== 1) return false;
  if (target.closest?.(`[${BADGE_LAYER_ATTR}]`)) return false;
  // Skip mutations *inside* an inactive keep-alive chat layer, while still
  // observing attribute changes on the `.chat-panel-layer` element itself
  // (e.g. removing `.is-active` so managed roving indices are restored).
  if (target.parentElement?.closest?.(".chat-panel-layer:not(.is-active)")) return false;

  if (rec.type === "attributes") {
    const name = rec.attributeName;
    if (
      name === "tabindex" ||
      name === ROVING_MANAGED_ATTR ||
      name === FOCUS_NAV_ACTIVE_ATTR ||
      name === FOCUS_NAV_SETTLE_ATTR
    ) {
      return false;
    }
    const insideLeafContent = Boolean(target.closest?.(NON_ROVING_LEAF_CONTENT_SELECTOR));
    if (name === "style") {
      if (insideLeafContent && !target.matches?.(ROVING_CONTROL_SELECTOR)) return false;
      const nextStyle = target.getAttribute?.("style") || "";
      const prevStyle = rec.oldValue || "";
      // Ignore pure opacity/transform/width/position style churn; catch any display/visibility toggle
      // (including kept-alive `.cowriter-doc-pane-shell` / `.chat-tab-layout` / `.chat-panels-stack`).
      if (!STYLE_VISIBILITY_PROP_RE.test(nextStyle) && !STYLE_VISIBILITY_PROP_RE.test(prevStyle)) {
        return false;
      }
      if (target.matches?.(ROVING_STRUCTURAL_SELECTOR)) return true;
      return elementContainsRovingControl(target);
    }
    if (name === "class") {
      if (insideLeafContent && !target.matches?.(ROVING_CONTROL_SELECTOR)) return false;
      if (target.matches?.(ROVING_STRUCTURAL_SELECTOR)) return true;
      return elementContainsRovingControl(target);
    }
    // hidden / disabled / inert / aria-hidden / aria-disabled / data-scroll-hidden
    if (insideLeafContent && !target.matches?.(ROVING_CONTROL_SELECTOR)) {
      return false;
    }
    if (target.closest?.(".tool-card-body") && !elementContainsRovingControl(target)) {
      return false;
    }
    return true;
  }

  if (rec.type === "childList") {
    const insideLeafContent = Boolean(target.closest?.(NON_ROVING_LEAF_CONTENT_SELECTOR));
    const insideToolCardBody = !insideLeafContent && Boolean(target.closest?.(".tool-card-body"));
    const checkNodes = (list) => {
      if (!list || list.length === 0) return false;
      for (const n of list) {
        if (!n || n.nodeType !== 1) continue;
        if (insideLeafContent) {
          if (n.matches?.(ROVING_CONTROL_SELECTOR)) return true;
          continue;
        }
        if (insideToolCardBody) {
          if (elementContainsRovingControl(n)) return true;
          continue;
        }
        return true;
      }
      return false;
    };
    return checkNodes(rec.addedNodes) || checkNodes(rec.removedNodes);
  }

  return false;
}

let activeController = null;

function isElementVisibleAndEnabled(el) {
  if (!el || el.nodeType !== 1) return false;
  if (el.isConnected === false) return false;
  if (el.disabled === true || el.getAttribute?.("aria-disabled") === "true") return false;
  if (el.hasAttribute?.("hidden")) return false;
  if (typeof el.closest === "function") {
    if (el.closest('[inert], [aria-hidden="true"], [hidden]')) return false;
  }
  let isContentsBox = false;
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    try {
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") return false;
      if (style.display === "contents") isContentsBox = true;
    } catch {
      /* ignore */
    }
  }
  if (!isContentsBox && typeof el.getClientRects === "function") {
    const rects = el.getClientRects();
    if (!rects || rects.length === 0) return false;
    const r = rects[0];
    if (r && r.width <= 0 && r.height <= 0) return false;
  }
  return true;
}

/**
 * Check whether an element can serve as a roving/focusable navigation item.
 * Elements we temporarily set `tabindex="-1"` on via roving management remain eligible!
 */
function isRovingCandidateElement(el) {
  if (!isElementVisibleAndEnabled(el)) return false;
  const tag = String(el.tagName || "").toUpperCase();
  const managed = el.hasAttribute?.(ROVING_MANAGED_ATTR);
  const tabIndexAttr = el.getAttribute?.("tabindex");
  if (!managed && tabIndexAttr === "-1") return false;
  if (tag === "BUTTON" || tag === "SUMMARY" || tag === "A" || tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") {
    if (tag === "A" && !el.hasAttribute?.("href") && tabIndexAttr == null) return false;
    return true;
  }
  if (managed) return true;
  if (tabIndexAttr != null && Number(tabIndexAttr) >= 0) return true;
  return typeof el.tabIndex === "number" && el.tabIndex >= 0;
}

function isNativelyTabbableNow(el) {
  if (!isElementVisibleAndEnabled(el)) return false;
  const tabIndexAttr = el.getAttribute?.("tabindex");
  if (tabIndexAttr === "-1") return false;
  const tag = String(el.tagName || "").toUpperCase();
  if (tag === "BUTTON" || tag === "SUMMARY" || tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") {
    return true;
  }
  if (tag === "A" && el.hasAttribute?.("href")) return true;
  if (el.isContentEditable === true) return true;
  if (tabIndexAttr != null && Number(tabIndexAttr) >= 0) return true;
  return typeof el.tabIndex === "number" && el.tabIndex >= 0;
}

function isEditableTextElement(el) {
  if (!el || el.nodeType !== 1) return false;
  if (el.isContentEditable === true) return true;
  const tag = String(el.tagName || "").toUpperCase();
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") {
    const type = String(el.type || "text").toLowerCase();
    return !["button", "submit", "reset", "checkbox", "radio", "range", "color", "file", "image", "hidden"].includes(type);
  }
  return Boolean(el.closest?.('[contenteditable]:not([contenteditable="false"])'));
}

function uniqueRovingCandidates(elements) {
  const seen = new Set();
  const out = [];
  for (const el of elements) {
    if (!el || seen.has(el)) continue;
    if (!isRovingCandidateElement(el)) continue;
    seen.add(el);
    out.push(el);
  }
  return out;
}

function resolveActiveChatPanelRoot(doc) {
  if (!doc || typeof doc.querySelector !== "function") return null;
  const activeLayer = doc.querySelector(".chat-panel-layer.is-active");
  if (activeLayer && isElementVisibleAndEnabled(activeLayer)) return activeLayer;
  const chatBody = doc.querySelector(".chat-body");
  if (chatBody && isElementVisibleAndEnabled(chatBody)) return chatBody;
  return doc;
}

function hasVisibleChatWorkspace(doc) {
  if (!doc || typeof doc.querySelector !== "function") return false;
  const convBar = doc.querySelector('.conversation-bar:not([inert]):not([aria-hidden="true"])');
  if (convBar && isElementVisibleAndEnabled(convBar)) return true;
  const activePanel = doc.querySelector(".chat-panel-layer.is-active");
  if (activePanel && isElementVisibleAndEnabled(activePanel)) return true;
  return false;
}

function resolveWorkspaceTabTarget(tabEl) {
  if (!tabEl) return null;
  if (isRovingCandidateElement(tabEl)) return tabEl;
  const mainBtn = tabEl.querySelector?.(
    '.cowriter-doc-tab-segment-main, button:not(.cowriter-doc-tab-segment-dismiss):not([aria-label*="关闭"])',
  );
  if (mainBtn && isRovingCandidateElement(mainBtn)) return mainBtn;
  return null;
}

function collectMessageAreaEntries(panelRoot) {
  if (!panelRoot || typeof panelRoot.querySelector !== "function") return [];
  const scrollRoot = panelRoot.querySelector(".chat-area-scroll");
  if (!scrollRoot || !isElementVisibleAndEnabled(scrollRoot)) return [];

  const rawNodes = scrollRoot.querySelectorAll(
    `.tool-card[tabindex="0"], .tool-card[${ROVING_MANAGED_ATTR}], button.thinking-block-toggle, details.assistant-thinking-block > summary, .markdown-content-toolbar-end, .tool-card-safety-actions`,
  );
  const entries = [];
  const seen = new Set();

  for (const node of rawNodes) {
    if (!node || seen.has(node)) continue;
    if (node.closest?.(".user-bubble-wrap")) continue;

    if (
      node.matches?.(".markdown-content-toolbar-end") ||
      node.matches?.(".tool-card-safety-actions")
    ) {
      const buttons = uniqueRovingCandidates(node.querySelectorAll("button"));
      if (buttons.length === 0) continue;
      seen.add(node);
      entries.push({
        kind: node.matches(".markdown-content-toolbar-end") ? "end-toolbar" : "action-row",
        container: node,
        items: buttons,
        entry: buttons[0],
      });
      continue;
    }

    if (!isRovingCandidateElement(node)) continue;
    seen.add(node);
    entries.push({
      kind: node.matches?.(".tool-card") ? "tool-card" : "thinking",
      container: node,
      items: [node],
      entry: node,
    });
  }

  return entries;
}

/**
 * Dynamically collect the ordered list of currently visible, enabled global Tab stops.
 * Each stop has:
 *   { id, kind: 'horizontal' | 'single' | 'message-area', items: Element[], entry: Element, extraSuppress?: Element[], verticalEntries? }
 */
export function collectGlobalTabStops(doc = typeof document !== "undefined" ? document : null) {
  if (!doc || typeof doc.querySelector !== "function") return [];
  const stops = [];

  // 1. Top bar center pill (Chat, Settings, SubscriptionUsageRing, DesktopUpdateCapsuleIndicator OR Project/Docs pill controls)
  const topBarCenter = doc.querySelector(".app-top-bar__center");
  if (topBarCenter && isElementVisibleAndEnabled(topBarCenter)) {
    const pillItems = uniqueRovingCandidates(
      topBarCenter.querySelectorAll(
        ".main-mode-bar .tabs button.tab-button, .main-mode-bar .tabs .subscription-usage-ring, .main-mode-bar .tabs .desktop-update-ring, .tabs--project button.project-nav-chip-trigger, .tabs--project button.project-nav-chip-close, .tabs--project .project-nav-tabs button.tab-button, .tabs--project button.project-nav-chat-toggle",
      ),
    );
    if (pillItems.length > 0) {
      stops.push({
        id: "top-pill",
        kind: "horizontal",
        items: pillItems,
        entry: pillItems[0],
      });
    }
  }

  // 2. Top-right widgets (if present)
  const topBarEnd = doc.querySelector(".app-top-bar__end");
  if (topBarEnd && isElementVisibleAndEnabled(topBarEnd)) {
    const widgetItems = uniqueRovingCandidates(
      topBarEnd.querySelectorAll(
        `.topbar-widgets--top-right .topbar-widget-item > button, .topbar-widgets--top-right button, .topbar-widgets--top-right [tabindex]:not([tabindex="-1"]), .topbar-widgets--top-right [${ROVING_MANAGED_ATTR}]`,
      ),
    );
    if (widgetItems.length > 0) {
      stops.push({
        id: "top-widgets",
        kind: "horizontal",
        items: widgetItems,
        entry: widgetItems[0],
      });
    }
  }

  // 3-7. Conversation bar (only when visible & not inert)
  const convBar = doc.querySelector('.conversation-bar:not([inert]):not([aria-hidden="true"])');
  if (convBar && isElementVisibleAndEnabled(convBar)) {
    const leftActions = convBar.querySelector(".conversation-bar-actions--left");
    if (leftActions && isElementVisibleAndEnabled(leftActions)) {
      const leftButtons = uniqueRovingCandidates(leftActions.querySelectorAll("button.conversation-icon-btn, button"));
      const sidebarBtn =
        leftButtons.find((b) => b.getAttribute?.("aria-label") === "全部对话") || leftButtons[0] || null;
      const newConvBtn =
        leftButtons.find((b) => b.getAttribute?.("aria-label") === "新建对话") ||
        (leftButtons[1] && leftButtons[1] !== sidebarBtn ? leftButtons[1] : null);

      if (sidebarBtn) {
        stops.push({ id: "sidebar-toggle", kind: "single", items: [sidebarBtn], entry: sidebarBtn });
      }
      if (newConvBtn) {
        stops.push({ id: "new-conversation", kind: "single", items: [newConvBtn], entry: newConvBtn });
      }
    }

    // 5. Conversation tabs (1st visible conversation tab; horizontal arrows move across tabs)
    const convTabs = uniqueRovingCandidates(convBar.querySelectorAll(".conversation-tabs > .conversation-tab"));
    if (convTabs.length > 0) {
      const tabCloseButtons = Array.from(
        convBar.querySelectorAll(".conversation-tabs .conversation-tab-close-hit, .conversation-tabs .conversation-tab-creating-close"),
      );
      stops.push({
        id: "conversation-tabs",
        kind: "horizontal",
        items: convTabs,
        entry: convTabs[0],
        extraSuppress: tabCloseButtons,
      });
    }

    // 6. Mute button & 7. Three-dot menu button
    const rightActions = convBar.querySelector(".conversation-bar-actions:not(.conversation-bar-actions--left)");
    if (rightActions && isElementVisibleAndEnabled(rightActions)) {
      const muteBtn = rightActions.querySelector(".voice-toggle-btn");
      if (muteBtn && isRovingCandidateElement(muteBtn)) {
        stops.push({ id: "mute-toggle", kind: "single", items: [muteBtn], entry: muteBtn });
      }
      const moreBtn = rightActions.querySelector(".conv-header-menu-trigger");
      if (moreBtn && isRovingCandidateElement(moreBtn)) {
        stops.push({ id: "header-menu", kind: "single", items: [moreBtn], entry: moreBtn });
      }
    }
  }

  // Active conversation panel controls (#8 - #13)
  const panelRoot = resolveActiveChatPanelRoot(doc);
  if (panelRoot && isElementVisibleAndEnabled(panelRoot)) {
    // 8. Collaborative editor mode switcher (ALWAYS index 0 = first mode button, NOT active item!)
    const modeSwitcherButtons = uniqueRovingCandidates(
      panelRoot.querySelectorAll(".sidebar-mode-switcher button.sidebar-mode-switcher__seg"),
    );
    if (modeSwitcherButtons.length > 0) {
      stops.push({
        id: "workspace-mode-switcher",
        kind: "horizontal",
        items: modeSwitcherButtons,
        entry: modeSwitcherButtons[0],
      });
    } else {
      const menuModeTriggers = uniqueRovingCandidates(
        panelRoot.querySelectorAll(
          ".cowriter-doc-catalog-in-track .left-pane-mode-menu__trigger, .cowriter-doc-catalog-in-track .cowriter-doc-catalog-inline-btn",
        ),
      );
      if (menuModeTriggers.length > 0) {
        stops.push({
          id: "workspace-mode-switcher",
          kind: "horizontal",
          items: menuModeTriggers,
          entry: menuModeTriggers[0],
        });
      }
    }

    // 9. Collaborative editor top tabs (1st visible tab; horizontal arrows move across tabs)
    const rawWsTabs = panelRoot.querySelectorAll(WORKSPACE_TAB_SELECTOR);
    const wsTabTargets = [];
    const wsDismissButtons = [];
    const seenWs = new Set();
    for (const tabEl of rawWsTabs) {
      if (!isElementVisibleAndEnabled(tabEl)) continue;
      const target = resolveWorkspaceTabTarget(tabEl);
      if (target && !seenWs.has(target)) {
        seenWs.add(target);
        wsTabTargets.push(target);
      }
      const dismissBtn = tabEl.querySelector?.('.cowriter-doc-tab-segment-dismiss, button[aria-label*="关闭"]');
      if (dismissBtn && dismissBtn !== target) wsDismissButtons.push(dismissBtn);
    }
    if (wsTabTargets.length > 0) {
      stops.push({
        id: "workspace-tabs",
        kind: "horizontal",
        items: wsTabTargets,
        entry: wsTabTargets[0],
        extraSuppress: wsDismissButtons,
      });
    }

    // 10. Conversation top background agent / status capsules (if any, 1st item)
    const capsulesWrap = panelRoot.querySelector(
      '.conversation-status-capsules:not([data-scroll-hidden="true"])',
    );
    if (capsulesWrap && isElementVisibleAndEnabled(capsulesWrap)) {
      const capsuleItems = uniqueRovingCandidates(
        capsulesWrap.querySelectorAll(
          "button.conversation-status-capsule, .conversation-status-capsule__restore, .conversation-status-capsule__mode-btn",
        ),
      );
      if (capsuleItems.length > 0) {
        stops.push({
          id: "background-agents",
          kind: "horizontal",
          items: capsuleItems,
          entry: capsuleItems[0],
        });
      }
    }

    // 11. Message area (entry = 1st button of last end toolbar; L/R within toolbar row; U/D across items)
    const messageEntries = collectMessageAreaEntries(panelRoot);
    if (messageEntries.length > 0) {
      const lastEndToolbar = [...messageEntries]
        .reverse()
        .find((entry) => entry.kind === "end-toolbar");
      const entryNode = lastEndToolbar ? lastEndToolbar.entry : messageEntries[messageEntries.length - 1].entry;
      const allMessageItems = [];
      for (const entry of messageEntries) {
        for (const item of entry.items) allMessageItems.push(item);
      }
      stops.push({
        id: "message-area",
        kind: "message-area",
        items: allMessageItems,
        entry: entryNode,
        verticalEntries: messageEntries,
      });
    }

    // 12. Composer bottom-left controls (Model, Thinking/Speed, Agent) — native sequential Tab stops.
    // Query directly under `.chat-composer-model-agent-row` (excluding trailing widgets) so BOTH
    // normal chat (`.composer-model-agent-inline` with `display: contents`) AND welcome empty chat
    // (`.chat-empty-model-agent-row`) work identically.
    const composerRow = panelRoot.querySelector(".chat-composer-model-agent-row");
    if (composerRow && isElementVisibleAndEnabled(composerRow)) {
      const trailing = composerRow.querySelector(".chat-composer-trailing-widgets");
      const leftControls = uniqueRovingCandidates(
        composerRow.querySelectorAll("button.model-trigger, button.speed-fallback-hint__dismiss"),
      ).filter((ctrl) => !trailing || !trailing.contains(ctrl));
      leftControls.forEach((ctrl, idx) => {
        stops.push({ id: `composer-left-${idx}`, kind: "single", items: [ctrl], entry: ctrl });
      });

      // 13. Composer bottom-right controls (Device, Context, Usage) — native sequential Tab stops
      if (trailing && isElementVisibleAndEnabled(trailing)) {
        const rightControls = uniqueRovingCandidates(
          trailing.querySelectorAll(
            `${DEVICE_TRIGGER_SELECTOR}, .chat-composer-context-ring-tooltip, .chat-composer-usage-icon-tooltip`,
          ),
        );
        rightControls.forEach((ctrl, idx) => {
          stops.push({ id: `composer-right-${idx}`, kind: "single", items: [ctrl], entry: ctrl });
        });
      }
    }
  }

  return stops;
}

/**
 * Format a shortcut binding string (e.g. "Nav+1", "Mod+Backspace", "F1", "Mod+E")
 * into a compact, platform-accurate keycap badge label.
 */
export function formatCompactShortcutBadge(binding, { mac = defaultIsMac() } = {}) {
  const raw = String(binding || "").trim();
  if (!raw) return "";
  const strokes = raw.split(/\s+/).filter(Boolean);
  const formattedStrokes = strokes.map((stroke) => {
    const parts = stroke.split("+").filter(Boolean);
    if (parts.length === 0) return "";
    const keyPart = parts.pop();
    const mods = parts.map((mod) => {
      switch (mod) {
        case "Mod":
          return mac ? "⌘" : "Ctrl";
        case "Nav":
          return mac ? "⌘" : "Alt";
        case "Meta":
          return mac ? "⌘" : "Win";
        case "Ctrl":
        case "Control":
          return mac ? "⌃" : "Ctrl";
        case "Alt":
          return mac ? "⌥" : "Alt";
        case "Shift":
          return mac ? "⇧" : "Shift";
        case "EscapeHold":
          return "Esc+";
        case "CommandBackquoteHold":
          return mac ? "⌘`+" : "Esc+";
        default:
          return mod;
      }
    });
    const keyMap = {
      escape: "Esc",
      backspace: mac ? "⌫" : "Backspace",
      delete: mac ? "⌦" : "Del",
      enter: mac ? "↵" : "Enter",
      space: "Space",
      tab: "Tab",
      arrowleft: "←",
      arrowright: "→",
      arrowup: "↑",
      arrowdown: "↓",
    };
    const lowerKey = keyPart.toLowerCase();
    const prettyKey =
      keyMap[lowerKey] ||
      (/^f\d{1,2}$/i.test(keyPart) ? keyPart.toUpperCase() : keyPart.length === 1 ? keyPart.toUpperCase() : keyPart);
    if (mac) {
      return `${mods.join("")}${prettyKey}`;
    }
    return [...mods, prettyKey].join("+").replace(/\+\+/g, "+");
  });
  return formattedStrokes.filter(Boolean).join(" ");
}

/**
 * Resolve the REAL registered direct shortcut badge label for a focused navigation element.
 * Returns null if the element has NO registered shortcut (or user disabled/unbound it).
 */
export function resolveElementShortcutHint(
  el,
  {
    doc = typeof document !== "undefined" ? document : null,
    getBinding = null,
    mac = defaultIsMac(),
  } = {},
) {
  if (!el || el.nodeType !== 1) return null;
  const readBinding = (actionId) => {
    if (typeof getBinding !== "function") return "";
    return String(getBinding(actionId) || "").trim();
  };

  // 1. Top bar main tabs (Chat / Settings / ...) -> workspace.tab.select.1..3
  if (el.matches?.(".app-top-bar__center .main-mode-bar .tabs > button.tab-button")) {
    const parent = el.parentElement;
    if (parent) {
      const buttons = Array.from(parent.querySelectorAll(":scope > button.tab-button")).filter(
        isRovingCandidateElement,
      );
      const idx = buttons.indexOf(el);
      if (idx >= 0 && idx < 3) {
        const b = readBinding(`workspace.tab.select.${idx + 1}`);
        return b ? formatCompactShortcutBadge(b, { mac }) : null;
      }
    }
    return null;
  }

  // 2. Sidebar toggle button -> Escape (Esc)
  if (
    el.matches?.('.conversation-bar-actions--left > button[aria-label="全部对话"]') ||
    (el.matches?.(".conversation-bar-actions--left > button.conversation-icon-btn") &&
      el.getAttribute?.("aria-label") === "全部对话")
  ) {
    return formatCompactShortcutBadge("Escape", { mac });
  }

  // 3. Conversation tabs (1..9) -> chat.tab.select.1..9
  if (el.matches?.(".conversation-tabs > .conversation-tab")) {
    const tabId = el.getAttribute?.("data-tab-id");
    if (tabId === "__pending_project_create__") return null;
    const parent = el.parentElement;
    if (parent) {
      const numbered = Array.from(
        parent.querySelectorAll(':scope > .conversation-tab[data-tab-id]:not([data-tab-id="__pending_project_create__"])'),
      ).filter(isElementVisibleAndEnabled);
      const idx = numbered.indexOf(el);
      if (idx >= 0 && idx < 9) {
        const b = readBinding(`chat.tab.select.${idx + 1}`);
        return b ? formatCompactShortcutBadge(b, { mac }) : null;
      }
    }
    return null;
  }

  // 4. Three-dot conversation header menu -> Mod+Backspace
  if (el.matches?.(".conv-header-menu-trigger")) {
    return formatCompactShortcutBadge("Mod+Backspace", { mac });
  }

  // 5. Collaborative editor mode switcher -> previous/next mode shortcut on adjacent modes
  if (el.matches?.("button.sidebar-mode-switcher__seg[data-workspace-mode]")) {
    const switcher = el.closest?.(".sidebar-mode-switcher");
    if (switcher) {
      const modes = Array.from(
        switcher.querySelectorAll("button.sidebar-mode-switcher__seg[data-workspace-mode]"),
      ).filter(isRovingCandidateElement);
      const activeIdx = modes.findIndex(
        (m) => m.getAttribute?.("aria-selected") === "true" || m.classList?.contains("sidebar-mode-switcher__seg--active"),
      );
      const idx = modes.indexOf(el);
      if (activeIdx >= 0 && idx >= 0 && idx !== activeIdx) {
        if (idx === activeIdx - 1) {
          const b = readBinding("workspace.nav.mode.previous");
          return b ? formatCompactShortcutBadge(b, { mac }) : null;
        }
        if (idx === activeIdx + 1) {
          const b = readBinding("workspace.nav.mode.next");
          return b ? formatCompactShortcutBadge(b, { mac }) : null;
        }
      }
    }
    return null;
  }

  // 6. Collaborative editor top tabs (1..9) -> workspace.nav.tab.jump.1..9
  const wsTabHost = el.matches?.(WORKSPACE_TAB_SELECTOR) ? el : el.closest?.(WORKSPACE_TAB_SELECTOR);
  if (wsTabHost && doc) {
    const panelRoot = resolveActiveChatPanelRoot(doc);
    if (panelRoot) {
      const allTabs = Array.from(panelRoot.querySelectorAll(WORKSPACE_TAB_SELECTOR)).filter(
        isElementVisibleAndEnabled,
      );
      const idx = allTabs.indexOf(wsTabHost);
      if (idx >= 0 && idx < 9) {
        const b = readBinding(`workspace.nav.tab.jump.${idx + 1}`);
        return b ? formatCompactShortcutBadge(b, { mac }) : null;
      }
    }
    return null;
  }

  // 7. Minimized workspace restore button -> workspace.presentation.restore
  if (el.matches?.(".conversation-status-capsule__restore")) {
    const b = readBinding("workspace.presentation.restore");
    return b ? formatCompactShortcutBadge(b, { mac }) : null;
  }

  // 8. Composer bottom-right Device trigger -> Mod+E
  if (el.matches?.(DEVICE_TRIGGER_SELECTOR)) {
    return formatCompactShortcutBadge("Mod+E", { mac });
  }

  return null;
}

function findStopContaining(stops, el) {
  if (!el) return -1;
  for (let i = 0; i < stops.length; i += 1) {
    const stop = stops[i];
    if (stop.items.includes(el)) return i;
    if (stop.items.some((item) => typeof item.contains === "function" && item.contains(el))) {
      return i;
    }
  }
  return -1;
}

function findMessageEntryIndex(entries, el) {
  if (!el || !Array.isArray(entries)) return -1;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry.items.includes(el)) return i;
    if (entry.container && typeof entry.container.contains === "function" && entry.container.contains(el)) {
      return i;
    }
  }
  return -1;
}

function resolveFocusVisualHost(el) {
  if (!el || el.nodeType !== 1) return null;
  if (el.matches?.(".cowriter-doc-tab-segment-main")) {
    return el.closest?.(WORKSPACE_TAB_SELECTOR) || el;
  }
  if (el.matches?.(".conversation-status-capsule__restore")) {
    return el.closest?.(".conversation-status-capsule--workspace") || el;
  }
  return el;
}

function prefersReducedMotion(win) {
  if (!win || typeof win.matchMedia !== "function") return false;
  try {
    return Boolean(win.matchMedia("(prefers-reduced-motion: reduce)").matches);
  } catch {
    return false;
  }
}

/**
 * Determine whether native browser Tab moving from `fromEl` toward `toEl`
 * would naturally land directly on `toEl` (returns `false` -> let native Tab run untouched!)
 * vs needing a targeted bridge (returns `true` -> wrap boundary or unscoped element lies in between).
 */
function needsNativeTabGapBridge(doc, fromEl, toEl, backward) {
  if (!doc || !fromEl || !toEl || fromEl === toEl) return true;
  if (typeof fromEl.compareDocumentPosition !== "function") return true;
  const pos = fromEl.compareDocumentPosition(toEl);
  const inExpectedOrder = backward
    ? Boolean(pos & 2) // DOCUMENT_POSITION_PRECEDING
    : Boolean(pos & 4); // DOCUMENT_POSITION_FOLLOWING
  if (!inExpectedOrder) return true;

  // Check if any OTHER currently natively-tabbable element sits strictly between fromEl and toEl
  const allTabbable = Array.from(doc.querySelectorAll(NATIVE_TABBABLE_SELECTOR)).filter(
    isNativelyTabbableNow,
  );
  const fromIdx = allTabbable.indexOf(fromEl);
  const toIdx = allTabbable.indexOf(toEl);
  if (fromIdx < 0 || toIdx < 0) return true;
  const expectedNeighbor = backward ? fromIdx - 1 : fromIdx + 1;
  return toIdx !== expectedNeighbor;
}

function createFloatingShortcutBadgeHost(win, doc) {
  let layerEl = null;
  let badgeEl = null;
  let anchoredTarget = null;

  const ensureElements = () => {
    if (!doc?.body) return null;
    if (!layerEl || !layerEl.isConnected) {
      layerEl = doc.createElement("div");
      layerEl.className = "workspace-tab-cmd-badge-layer global-tab-shortcut-badge-layer";
      layerEl.setAttribute(BADGE_LAYER_ATTR, "true");
      layerEl.setAttribute("aria-hidden", "true");
      badgeEl = doc.createElement("span");
      badgeEl.className = "conversation-tab-cmd-badge global-tab-shortcut-badge";
      badgeEl.setAttribute(BADGE_ATTR, "true");
      badgeEl.hidden = true;
      layerEl.appendChild(badgeEl);
      doc.body.appendChild(layerEl);
    }
    return badgeEl;
  };

  const hide = () => {
    anchoredTarget = null;
    if (badgeEl) {
      badgeEl.hidden = true;
      badgeEl.textContent = "";
      badgeEl.removeAttribute("data-shortcut-label");
    }
  };

  const positionAt = (target, label) => {
    if (!target || !label || !isElementVisibleAndEnabled(target)) {
      hide();
      return;
    }
    const el = ensureElements();
    if (!el) return;
    const existingHoldBadge = target.querySelector?.(".conversation-tab-cmd-badge");
    if (existingHoldBadge && isElementVisibleAndEnabled(existingHoldBadge)) {
      hide();
      return;
    }
    anchoredTarget = target;
    el.textContent = label;
    el.setAttribute("data-shortcut-label", label);
    el.hidden = false;

    const anchorRectEl = target.closest?.(WORKSPACE_TAB_SELECTOR) || target;
    const rect = anchorRectEl.getBoundingClientRect?.();
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      hide();
      return;
    }
    const vw = win?.innerWidth || 1280;
    const vh = win?.innerHeight || 800;
    const badgeRect = el.getBoundingClientRect?.() || { width: 28, height: 14 };
    const bw = Math.max(badgeRect.width || 0, 18);
    const bh = Math.max(badgeRect.height || 0, 14);
    const margin = 6;
    let left = rect.right - bw + 2;
    let top = rect.bottom - bh + 4;
    if (left + bw > vw - margin) left = vw - bw - margin;
    if (left < margin) left = margin;
    if (top + bh > vh - margin) top = Math.max(margin, rect.top - bh - 2);
    if (top < margin) top = margin;

    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
  };

  const dispose = () => {
    hide();
    if (layerEl && layerEl.parentNode) {
      layerEl.parentNode.removeChild(layerEl);
    }
    layerEl = null;
    badgeEl = null;
  };

  return {
    show: positionAt,
    hide,
    getTarget: () => anchoredTarget,
    dispose,
  };
}

/**
 * Create the native-Tab-first roving-tabindex focus navigation controller.
 */
export function createGlobalTabFocusController({
  win = typeof window !== "undefined" ? window : null,
  doc = typeof document !== "undefined" ? document : null,
  getBinding = null,
  subscribeKeymap = null,
  isBlocked = () => false,
  acquireEscClaim = defaultAcquireEscClaim,
  mac = defaultIsMac(),
} = {}) {
  let keyboardModality = false;
  let armedFromEscBlur = false;
  let currentNavTarget = null;
  let holdModifierActive = false;
  let activeSettleHost = null;
  let activeSettleTimer = null;
  let activeSettleCleanup = null;
  let releaseNavEscClaim = null;
  let syncScheduled = false;
  let syncRafId = null;
  let observerSyncTimer = null;
  let observerSyncFirstQueuedAt = 0;

  /** Tracks original tabindex attribute (string | null) for elements whose tabindex we manage. */
  const managedTabIndexOriginals = new Map();
  const badgeHost = createFloatingShortcutBadgeHost(win, doc);

  const setManagedTabIndex = (el, value) => {
    if (!el || el.nodeType !== 1) return;
    if (!managedTabIndexOriginals.has(el)) {
      managedTabIndexOriginals.set(el, el.getAttribute("tabindex"));
    }
    if (!el.hasAttribute(ROVING_MANAGED_ATTR)) {
      el.setAttribute(ROVING_MANAGED_ATTR, "true");
    }
    const desired = String(value);
    if (el.getAttribute("tabindex") !== desired) {
      el.setAttribute("tabindex", desired);
    }
  };

  const restoreManagedElement = (el) => {
    if (!el || !managedTabIndexOriginals.has(el)) return;
    const orig = managedTabIndexOriginals.get(el);
    managedTabIndexOriginals.delete(el);
    el.removeAttribute?.(ROVING_MANAGED_ATTR);
    if (orig === null) el.removeAttribute?.("tabindex");
    else el.setAttribute?.("tabindex", orig);
  };

  const restoreAllManagedTabIndices = () => {
    for (const el of Array.from(managedTabIndexOriginals.keys())) {
      restoreManagedElement(el);
    }
  };

  /**
   * Synchronize roving `tabindex="0" / "-1"` strictly across our explicit roving groups
   * so each multi-item region exposes EXACTLY ONE native Tab entry point.
   */
  const syncRovingTabIndices = (stopsOverride = null) => {
    if (observerSyncTimer !== null) {
      win?.clearTimeout?.(observerSyncTimer);
      observerSyncTimer = null;
    }
    observerSyncFirstQueuedAt = 0;
    if (!doc) return;
    if (!hasVisibleChatWorkspace(doc)) {
      restoreAllManagedTabIndices();
      return;
    }
    const stops = stopsOverride || collectGlobalTabStops(doc);
    const active = doc.activeElement || null;
    const stillManaged = new Set();

    for (const stop of stops) {
      const isRovingGroup =
        stop.kind === "horizontal" || stop.kind === "message-area";
      if (!isRovingGroup) {
        // Single-item stops (Sidebar, New Conv, Mute, 3-dot, Model/Thinking/Agent, Device/Context/Usage):
        // leave their native tabindex untouched (restore if previously managed).
        for (const item of stop.items) {
          if (managedTabIndexOriginals.has(item)) restoreManagedElement(item);
        }
        continue;
      }

      // If focus is currently on an item inside this group, keep that item at tabindex="0"
      // so native Tab leaves cleanly from it; otherwise reset entry cleanly to stop.entry (index 0 / last turn toolbar).
      const focusedMember =
        active && stop.items.includes(active) ? active : stop.entry;

      for (const item of stop.items) {
        stillManaged.add(item);
        setManagedTabIndex(item, item === focusedMember ? 0 : -1);
      }

      if (Array.isArray(stop.extraSuppress)) {
        for (const sup of stop.extraSuppress) {
          if (!sup || sup.nodeType !== 1 || sup.isConnected === false) continue;
          stillManaged.add(sup);
          setManagedTabIndex(sup, -1);
        }
      }
    }

    // Restore any element that is no longer part of a roving group (e.g. removed/hidden/mode changed)
    for (const el of Array.from(managedTabIndexOriginals.keys())) {
      if (!stillManaged.has(el) || el.isConnected === false) {
        restoreManagedElement(el);
      }
    }
  };

  const scheduleRovingSync = () => {
    if (syncScheduled || !win) return;
    syncScheduled = true;
    const run = () => {
      syncScheduled = false;
      syncRafId = null;
      syncRovingTabIndices();
    };
    if (typeof win.requestAnimationFrame === "function") {
      syncRafId = win.requestAnimationFrame(run);
    } else {
      syncRafId = win.setTimeout?.(run, 0) ?? null;
    }
  };

  // Coalesce background DOM mutations (e.g. batch tool card mounts) into a trailing
  // sync with a bounded max-wait so sustained structural changes cannot starve updates.
  // Tab / Arrow / focusin still run syncRovingTabIndices() synchronously.
  const scheduleObserverRovingSync = () => {
    if (!win) return;
    if (typeof win.setTimeout !== "function") {
      scheduleRovingSync();
      return;
    }
    const now = Date.now();
    if (!observerSyncFirstQueuedAt) observerSyncFirstQueuedAt = now;
    const elapsed = now - observerSyncFirstQueuedAt;
    if (elapsed >= OBSERVER_ROVING_SYNC_MAX_WAIT_MS) {
      if (observerSyncTimer !== null) {
        win.clearTimeout?.(observerSyncTimer);
        observerSyncTimer = null;
      }
      observerSyncFirstQueuedAt = 0;
      scheduleRovingSync();
      return;
    }
    if (observerSyncTimer !== null) {
      win.clearTimeout?.(observerSyncTimer);
    }
    const delay = Math.min(OBSERVER_ROVING_SYNC_DEBOUNCE_MS, OBSERVER_ROVING_SYNC_MAX_WAIT_MS - elapsed);
    observerSyncTimer = win.setTimeout(() => {
      observerSyncTimer = null;
      observerSyncFirstQueuedAt = 0;
      scheduleRovingSync();
    }, delay);
  };

  const clearFocusSettle = () => {
    if (activeSettleTimer !== null) {
      win?.clearTimeout?.(activeSettleTimer);
      activeSettleTimer = null;
    }
    if (activeSettleCleanup) {
      activeSettleCleanup();
      activeSettleCleanup = null;
    }
    if (activeSettleHost) {
      activeSettleHost.removeAttribute?.(FOCUS_NAV_SETTLE_ATTR);
      activeSettleHost = null;
    }
  };

  const triggerFocusSettle = (el) => {
    clearFocusSettle();
    if (!el || prefersReducedMotion(win)) return;
    const host = resolveFocusVisualHost(el);
    if (!host || typeof host.setAttribute !== "function") return;
    host.removeAttribute?.(FOCUS_NAV_SETTLE_ATTR);
    void host.offsetWidth;
    host.setAttribute(FOCUS_NAV_SETTLE_ATTR, "true");
    activeSettleHost = host;
    const onAnimEnd = (ev) => {
      if (ev && ev.target !== host) return;
      if (activeSettleHost === host) clearFocusSettle();
    };
    host.addEventListener?.("animationend", onAnimEnd);
    host.addEventListener?.("animationcancel", onAnimEnd);
    activeSettleCleanup = () => {
      host.removeEventListener?.("animationend", onAnimEnd);
      host.removeEventListener?.("animationcancel", onAnimEnd);
    };
    if (win && typeof win.setTimeout === "function") {
      activeSettleTimer = win.setTimeout(() => {
        if (activeSettleHost === host) clearFocusSettle();
      }, FOCUS_SETTLE_FALLBACK_MS);
    }
  };

  const releaseTabModeEscClaim = () => {
    if (releaseNavEscClaim) {
      const release = releaseNavEscClaim;
      releaseNavEscClaim = null;
      release();
    }
  };

  const clearNavVisualState = () => {
    releaseTabModeEscClaim();
    clearFocusSettle();
    if (currentNavTarget) {
      currentNavTarget.removeAttribute?.(FOCUS_NAV_ACTIVE_ATTR);
      currentNavTarget = null;
    }
    badgeHost.hide();
  };

  const exitTabFocusModeByEscape = () => {
    const targetToBlur = currentNavTarget;
    const active = doc?.activeElement || null;
    exit();
    if (active && (active === targetToBlur || targetToBlur?.contains?.(active))) {
      try {
        active.blur?.();
      } catch {
        /* ignore */
      }
    }
    scheduleRovingSync();
  };

  const ensureTabModeEscClaim = () => {
    if (releaseNavEscClaim || typeof acquireEscClaim !== "function") return;
    releaseNavEscClaim = acquireEscClaim({
      blocking: false,
      shouldHandle: () => {
        if (!currentNavTarget) return false;
        if (isBlocked()) return false;
        if (!hasVisibleChatWorkspace(doc)) return false;
        if (doc?.querySelector?.(".conv-sidebar.is-open")) return false;
        const active = doc?.activeElement || null;
        if (!active) return false;
        if (active !== currentNavTarget && !currentNavTarget.contains?.(active)) return false;
        if (shouldYieldToIsolatedContext(active)) return false;
        return true;
      },
      onEscape: () => {
        exitTabFocusModeByEscape();
      },
    });
  };

  const refreshShortcutBadge = () => {
    if (!keyboardModality || holdModifierActive || !currentNavTarget) {
      badgeHost.hide();
      return;
    }
    if (isBlocked()) {
      clearNavVisualState();
      return;
    }
    const active = doc?.activeElement || null;
    if (!active || (active !== currentNavTarget && !currentNavTarget.contains?.(active))) {
      badgeHost.hide();
      return;
    }
    const label = resolveElementShortcutHint(currentNavTarget, { doc, getBinding, mac });
    if (!label) {
      badgeHost.hide();
      return;
    }
    badgeHost.show(currentNavTarget, label);
  };

  const activateNavVisualOn = (el, { animate = true } = {}) => {
    if (!el) return;
    const prevTarget = currentNavTarget;
    const changed = el !== prevTarget;
    if (prevTarget && prevTarget !== el) {
      prevTarget.removeAttribute?.(FOCUS_NAV_ACTIVE_ATTR);
      clearFocusSettle();
    }
    currentNavTarget = el;
    el.setAttribute?.(FOCUS_NAV_ACTIVE_ATTR, "true");
    if (animate && changed) {
      triggerFocusSettle(el);
    }
    refreshShortcutBadge();
    if (currentNavTarget) {
      ensureTabModeEscClaim();
    }
  };

  const focusStopElement = (el, stopsSnapshot = null) => {
    if (!el || typeof el.focus !== "function") return false;
    keyboardModality = true;
    armedFromEscBlur = false;
    // Ensure target is natively tabbable before focusing (in case it was tabindex="-1" inside a roving group)
    if (el.hasAttribute?.(ROVING_MANAGED_ATTR)) {
      setManagedTabIndex(el, 0);
    }
    try {
      el.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    } catch {
      /* ignore */
    }
    el.focus({ preventScroll: true });
    syncRovingTabIndices(stopsSnapshot);
    activateNavVisualOn(el, { animate: true });
    return true;
  };

  const armFromComposerEscape = () => {
    clearNavVisualState();
    holdModifierActive = false;
    keyboardModality = true;
    armedFromEscBlur = true;
    syncRovingTabIndices();
  };

  const enterFromComposerEmptyTab = () => {
    if (!doc || !hasVisibleChatWorkspace(doc) || isBlocked()) return false;
    const stops = collectGlobalTabStops(doc);
    if (stops.length === 0) return false;
    syncRovingTabIndices(stops);
    return focusStopElement(stops[0].entry, stops);
  };

  const exit = () => {
    armedFromEscBlur = false;
    keyboardModality = false;
    holdModifierActive = false;
    clearNavVisualState();
  };

  const shouldYieldToIsolatedContext = (target) => {
    if (isBlocked()) return true;
    const active = doc?.activeElement || null;
    const check = (node) => {
      if (!node || node.nodeType !== 1) return false;
      if (isEditableTextElement(node)) return true;
      if (typeof node.closest === "function" && node.closest(ISOLATED_CONTEXT_SELECTOR)) return true;
      return false;
    };
    return check(active) || check(target);
  };

  const onKeyDown = (e) => {
    if (!e || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;

    if (mac && e.key === "Meta" && currentNavTarget) {
      holdModifierActive = true;
      badgeHost.hide();
      return;
    }

    if (
      e.key === "Tab" ||
      e.key === "ArrowLeft" ||
      e.key === "ArrowRight" ||
      e.key === "ArrowUp" ||
      e.key === "ArrowDown" ||
      e.key === "Home" ||
      e.key === "End"
    ) {
      keyboardModality = true;
    }

    if (shouldYieldToIsolatedContext(e.target)) {
      if (e.key === "Escape") {
        // Esc closing an isolated overlay (like ContextRingHoverCard) may return focus to a stop -> keep keyboardModality as-is!
        clearNavVisualState();
      } else {
        armedFromEscBlur = false;
        clearNavVisualState();
      }
      return;
    }

    if (!hasVisibleChatWorkspace(doc)) {
      return;
    }

    if (e.key === "Escape") {
      // Active Tab focus mode Esc is consumed by escClaimRegistry's LIFO stack (blocking: false).
      // Only clear armed-from-composer-blur if an unconsumed Esc passes through.
      armedFromEscBlur = false;
      return;
    }

    if (currentNavTarget && (e.key === "Enter" || e.key === " ")) {
      win?.setTimeout?.(() => refreshShortcutBadge(), 0);
    }

    // 1. Native-Tab-first region stepping:
    //    Keep roving tabindex fresh BEFORE native Tab runs; let native browser Tab run directly
    //    whenever the next stop is already the immediate native tabbable neighbor!
    //    Only bridge at loop boundaries, Esc-blur body entry, or across unscoped editor/composer gaps.
    if (e.key === "Tab" && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const stops = collectGlobalTabStops(doc);
      if (stops.length === 0) return;
      syncRovingTabIndices(stops);

      const active = doc?.activeElement || null;
      const isRootFocus = !active || active === doc?.body || active === doc?.documentElement;

      if (isRootFocus) {
        // After el.blur() Chromium retains its internal sequential focus starting point at the
        // blurred composer (bottom of page), and Windows mounts caption buttons above .app-top-bar.
        // Bridge cleanly from document.body directly to Stop #1 (Tab) or last stop (Shift+Tab).
        const entryStop = e.shiftKey ? stops[stops.length - 1] : stops[0];
        e.preventDefault();
        e.stopPropagation();
        focusStopElement(entryStop.entry, stops);
        return;
      }

      const curIdx = findStopContaining(stops, active);
      if (curIdx < 0) return;

      const backward = Boolean(e.shiftKey);
      const isWrapBoundary = backward ? curIdx === 0 : curIdx === stops.length - 1;
      const nextIdx = (curIdx + (backward ? -1 : 1) + stops.length) % stops.length;
      const nextStop = stops[nextIdx];

      // Ensure the destination stop's entry item is tabindex="0" (already synced above, unless nextStop === curStop)
      if (!isWrapBoundary && !needsNativeTabGapBridge(doc, active, nextStop.entry, backward)) {
        // 100% NATIVE BROWSER TAB handles this transition directly!
        armedFromEscBlur = false;
        return;
      }

      // Minimal controlled bridge: loop wrap OR crossing unscoped composer/editor body
      e.preventDefault();
      e.stopPropagation();
      focusStopElement(nextStop.entry, stops);
      return;
    }

    // 2. Intra-group Arrow navigation (horizontal groups + message area vertical/horizontal)
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    const isHoriz = e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End";
    const isVert = e.key === "ArrowUp" || e.key === "ArrowDown";
    if (!isHoriz && !isVert) return;

    const active = doc?.activeElement || null;
    if (!active) return;
    const stops = collectGlobalTabStops(doc);
    const stopIdx = findStopContaining(stops, active);
    if (stopIdx < 0) return;
    const stop = stops[stopIdx];

    if (stop.kind === "horizontal" && isHoriz) {
      const items = stop.items;
      const itemIdx = items.indexOf(active);
      if (itemIdx < 0 || items.length === 0) return;
      const nextIdx =
        e.key === "Home"
          ? 0
          : e.key === "End"
            ? items.length - 1
            : e.key === "ArrowLeft"
              ? Math.max(0, itemIdx - 1)
              : Math.min(items.length - 1, itemIdx + 1);
      e.preventDefault();
      e.stopPropagation();
      if (nextIdx !== itemIdx) focusStopElement(items[nextIdx], stops);
      return;
    }

    if (stop.kind === "message-area") {
      const entries = stop.verticalEntries || [];
      const entryIdx = findMessageEntryIndex(entries, active);
      if (entryIdx < 0) return;
      const curEntry = entries[entryIdx];

      if (isHoriz && curEntry.items.length > 1) {
        const btnIdx = curEntry.items.indexOf(active);
        if (btnIdx < 0) return;
        const nextBtnIdx =
          e.key === "Home"
            ? 0
            : e.key === "End"
              ? curEntry.items.length - 1
              : e.key === "ArrowLeft"
                ? Math.max(0, btnIdx - 1)
                : Math.min(curEntry.items.length - 1, btnIdx + 1);
        e.preventDefault();
        e.stopPropagation();
        if (nextBtnIdx !== btnIdx) focusStopElement(curEntry.items[nextBtnIdx], stops);
        return;
      }

      if (isVert && entries.length > 0) {
        const nextEntryIdx =
          e.key === "ArrowUp"
            ? Math.max(0, entryIdx - 1)
            : Math.min(entries.length - 1, entryIdx + 1);
        e.preventDefault();
        e.stopPropagation();
        if (nextEntryIdx !== entryIdx) focusStopElement(entries[nextEntryIdx].entry, stops);
      }
    }
  };

  const onKeyUp = (e) => {
    if (mac && e?.key === "Meta" && holdModifierActive) {
      holdModifierActive = false;
      refreshShortcutBadge();
    }
  };

  const onPointerDown = () => {
    keyboardModality = false;
    armedFromEscBlur = false;
    holdModifierActive = false;
    clearNavVisualState();
    scheduleRovingSync();
  };

  const onFocusIn = (e) => {
    const target = e?.target || doc?.activeElement || null;
    if (!target || target.nodeType !== 1) return;

    if (!hasVisibleChatWorkspace(doc)) {
      clearNavVisualState();
      return;
    }

    const stops = collectGlobalTabStops(doc);
    // Keep roving tabindex synchronized whenever focus enters or leaves any group
    syncRovingTabIndices(stops);

    if (shouldYieldToIsolatedContext(target)) {
      armedFromEscBlur = false;
      clearNavVisualState();
      // If focus just returned to a global nav stop during a deferred useEscClaim release tick
      // (e.g. Esc closing ContextRingHoverCard / ModelPicker / ConversationHeaderMenu), re-sync once the claim clears.
      if (keyboardModality && !isEditableTextElement(target) && !target.closest?.(ISOLATED_CONTEXT_SELECTOR)) {
        win?.setTimeout?.(() => {
          if (!keyboardModality || doc?.activeElement !== target) return;
          if (shouldYieldToIsolatedContext(target)) return;
          const freshStops = collectGlobalTabStops(doc);
          if (findStopContaining(freshStops, target) >= 0) {
            syncRovingTabIndices(freshStops);
            activateNavVisualOn(target, { animate: true });
          }
        }, 20);
      }
      return;
    }

    const stopIdx = findStopContaining(stops, target);
    if (stopIdx < 0) {
      armedFromEscBlur = false;
      clearNavVisualState();
      return;
    }

    armedFromEscBlur = false;
    if (keyboardModality) {
      activateNavVisualOn(target, { animate: true });
    } else {
      clearNavVisualState();
    }
  };

  const onFocusOut = (e) => {
    if (currentNavTarget && !e?.relatedTarget) {
      win?.setTimeout?.(() => {
        if (!currentNavTarget) return;
        const active = doc?.activeElement || null;
        if (!active || (active !== currentNavTarget && !currentNavTarget.contains?.(active))) {
          clearNavVisualState();
        }
      }, 0);
    }
    // Re-sync roving entries after focus leaves a group so the group's entry resets to index 0
    scheduleRovingSync();
  };

  const onWindowBlur = () => {
    exit();
  };

  const onViewportChange = () => {
    if (currentNavTarget) refreshShortcutBadge();
  };

  const attach = () => {
    if (!win || !doc) return () => {};
    syncRovingTabIndices();

    let observer = null;
    if (typeof MutationObserver !== "undefined" && doc.body) {
      observer = new MutationObserver((records) => {
        if (records.some(isRovingMutationRelevant)) {
          scheduleObserverRovingSync();
        }
      });
      observer.observe(doc.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeOldValue: true,
        attributeFilter: ["class", "style", "hidden", "disabled", "inert", "aria-hidden", "aria-disabled", "data-scroll-hidden"],
      });
    }

    win.addEventListener("keydown", onKeyDown, true);
    win.addEventListener("keyup", onKeyUp, true);
    win.addEventListener("pointerdown", onPointerDown, true);
    win.addEventListener("blur", onWindowBlur);
    win.addEventListener("resize", onViewportChange);
    win.addEventListener("scroll", onViewportChange, true);
    doc.addEventListener("focusin", onFocusIn, true);
    doc.addEventListener("focusout", onFocusOut, true);
    const unsubKeymap = typeof subscribeKeymap === "function" ? subscribeKeymap(refreshShortcutBadge) : null;

    return () => {
      observer?.disconnect();
      if (observerSyncTimer !== null) {
        win.clearTimeout?.(observerSyncTimer);
        observerSyncTimer = null;
      }
      observerSyncFirstQueuedAt = 0;
      if (syncRafId !== null) {
        if (typeof win.cancelAnimationFrame === "function") win.cancelAnimationFrame(syncRafId);
        else win.clearTimeout?.(syncRafId);
        syncRafId = null;
        syncScheduled = false;
      }
      win.removeEventListener("keydown", onKeyDown, true);
      win.removeEventListener("keyup", onKeyUp, true);
      win.removeEventListener("pointerdown", onPointerDown, true);
      win.removeEventListener("blur", onWindowBlur);
      win.removeEventListener("resize", onViewportChange);
      win.removeEventListener("scroll", onViewportChange, true);
      doc.removeEventListener("focusin", onFocusIn, true);
      doc.removeEventListener("focusout", onFocusOut, true);
      unsubKeymap?.();
      exit();
      restoreAllManagedTabIndices();
      badgeHost.dispose();
    };
  };

  return {
    armFromComposerEscape,
    enterFromComposerEmptyTab,
    exit,
    syncRovingTabIndices,
    getMode: () => (currentNavTarget ? "active" : armedFromEscBlur ? "armed" : "idle"),
    getCurrentTarget: () => currentNavTarget,
    refreshShortcutBadge,
    attach,
  };
}

export function mountGlobalTabFocusNavigation(options) {
  const controller = createGlobalTabFocusController(options);
  const detach = controller.attach();
  activeController = controller;
  return () => {
    if (activeController === controller) activeController = null;
    detach();
  };
}

export function armEscGlobalTabNavigation() {
  activeController?.armFromComposerEscape?.();
}

export function enterGlobalTabNavigationFromComposer() {
  return Boolean(activeController?.enterFromComposerEmptyTab?.());
}

export function exitEscGlobalTabNavigation() {
  activeController?.exit?.();
}

export function getGlobalTabFocusMode() {
  return activeController?.getMode?.() || "idle";
}
