/**
 * Esc-released global Tab focus navigation & contextual shortcut hint badge.
 *
 * Activated ONLY after plain Escape blurs the main chat composer (never hijacks
 * Tab inside composer text input, modals, sidebar, CoBrowser, CodeMirror, or
 * other independent contexts).
 *
 * Exact ordered stops (dynamically skipping hidden/absent/disabled items,
 * looping cleanly between last stop and top pill, never entering composer input):
 *   1. Top bar center pill (incl. subscription usage ring) — horizontal arrows
 *   2. Top-right widgets (if any) — horizontal arrows (preserves Alt+Arrow reorder)
 *   3. Sidebar open button
 *   4. New conversation button
 *   5. Conversation tabs (1st tab entry) — horizontal arrows
 *   6. Conversation top-right mute button
 *   7. Conversation top-right three-dot menu button
 *   8. Collaborative editor mode switcher (1st button, NOT active item) — horizontal arrows
 *   9. Collaborative editor top tabs (1st tab) — horizontal arrows
 *  10. Conversation top background agent / status capsules (if any, 1st item) — horizontal arrows
 *  11. Message area last turn end tool buttons (1st button) — horizontal arrows within row,
 *      vertical Up/Down arrows across previous agent message toolbars / tool cards / thinking blocks
 *  12. Composer bottom-left controls (Model, Thinking/Speed, Agent) — sequential Tab stops
 *  13. Composer bottom-right controls (Device, Context, Usage) — sequential Tab stops
 *  -> loops back to #1 Top bar center pill (Shift+Tab reverses cleanly).
 */

import { isMac as defaultIsMac } from "../shortcuts/core.mjs";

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
  ".project-nav-menu",
  ".conversation-tab-context-menu",
].join(", ");

const WORKSPACE_TAB_SELECTOR =
  "[data-coplanner-tab], [data-cowriter-doc-tab], [data-cocoder-tab], [data-cobrowser-tab]";

const BADGE_LAYER_ATTR = "data-global-tab-shortcut-badge-layer";
const BADGE_ATTR = "data-global-tab-shortcut-badge";
const FOCUS_NAV_ACTIVE_ATTR = "data-global-tab-nav-focus";

let activeController = null;

function isElementVisibleAndEnabled(el) {
  if (!el || el.nodeType !== 1) return false;
  if (el.isConnected === false) return false;
  if (el.disabled === true || el.getAttribute?.("aria-disabled") === "true") return false;
  if (el.hasAttribute?.("hidden")) return false;
  if (typeof el.closest === "function") {
    if (el.closest('[inert], [aria-hidden="true"], [hidden]')) return false;
  }
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    try {
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") return false;
    } catch {
      /* ignore */
    }
  }
  if (typeof el.getClientRects === "function") {
    const rects = el.getClientRects();
    if (!rects || rects.length === 0) return false;
    const r = rects[0];
    if (r && r.width <= 0 && r.height <= 0) return false;
  }
  return true;
}

function isFocusableElement(el) {
  if (!isElementVisibleAndEnabled(el)) return false;
  const tag = String(el.tagName || "").toUpperCase();
  const tabIndexAttr = el.getAttribute?.("tabindex");
  if (tabIndexAttr === "-1") return false;
  if (tag === "BUTTON" || tag === "SUMMARY" || tag === "A" || tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") {
    if (tag === "A" && !el.hasAttribute?.("href") && tabIndexAttr == null) return false;
    return true;
  }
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

function uniqueVisible(elements) {
  const seen = new Set();
  const out = [];
  for (const el of elements) {
    if (!el || seen.has(el)) continue;
    if (!isFocusableElement(el)) continue;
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

function resolveWorkspaceTabTarget(tabEl) {
  if (!tabEl) return null;
  if (isFocusableElement(tabEl)) return tabEl;
  const mainBtn = tabEl.querySelector?.(
    '.cowriter-doc-tab-segment-main, button:not(.cowriter-doc-tab-segment-dismiss):not([aria-label*="关闭"])',
  );
  if (mainBtn && isFocusableElement(mainBtn)) return mainBtn;
  return null;
}

function collectMessageAreaEntries(panelRoot) {
  if (!panelRoot || typeof panelRoot.querySelector !== "function") return [];
  const scrollRoot = panelRoot.querySelector(".chat-area-scroll");
  if (!scrollRoot || !isElementVisibleAndEnabled(scrollRoot)) return [];

  const rawNodes = scrollRoot.querySelectorAll(
    '.tool-card[tabindex="0"], button.thinking-block-toggle, details.assistant-thinking-block > summary, .markdown-content-toolbar-end, .tool-card-safety-actions',
  );
  const entries = [];
  const seen = new Set();

  for (const node of rawNodes) {
    if (!node || seen.has(node)) continue;
    // Skip items inside user bubbles (user spec: previous agent messages / tool cards / end turn tool buttons)
    if (node.closest?.(".user-bubble-wrap")) continue;

    if (
      node.matches?.(".markdown-content-toolbar-end") ||
      node.matches?.(".tool-card-safety-actions")
    ) {
      const buttons = uniqueVisible(node.querySelectorAll("button"));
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

    if (!isFocusableElement(node)) continue;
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
 *   { id, kind: 'horizontal' | 'single' | 'message-area', items: Element[], entry: Element, verticalEntries? }
 */
export function collectGlobalTabStops(doc = typeof document !== "undefined" ? document : null) {
  if (!doc || typeof doc.querySelector !== "function") return [];
  const stops = [];

  // 1. Top bar center pill (Chat, Settings, SubscriptionUsageRing OR Project/Docs pill controls)
  const topBarCenter = doc.querySelector(".app-top-bar__center");
  if (topBarCenter && isElementVisibleAndEnabled(topBarCenter)) {
    const pillItems = uniqueVisible(
      topBarCenter.querySelectorAll(
        ".main-mode-bar .tabs button.tab-button, .main-mode-bar .tabs .subscription-usage-ring, .tabs--project button.project-nav-chip-trigger, .tabs--project button.project-nav-chip-close, .tabs--project .project-nav-tabs button.tab-button, .tabs--project button.project-nav-chat-toggle",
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
    const widgetItems = uniqueVisible(
      topBarEnd.querySelectorAll(
        '.topbar-widgets--top-right .topbar-widget-item > button, .topbar-widgets--top-right button, .topbar-widgets--top-right [tabindex]:not([tabindex="-1"])',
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

  // 3-7. Conversation bar (only when ChatTab's conversation-bar is visible & not inert)
  const convBar = doc.querySelector('.conversation-bar:not([inert]):not([aria-hidden="true"])');
  if (convBar && isElementVisibleAndEnabled(convBar)) {
    const leftActions = convBar.querySelector(".conversation-bar-actions--left");
    if (leftActions && isElementVisibleAndEnabled(leftActions)) {
      const leftButtons = uniqueVisible(leftActions.querySelectorAll("button.conversation-icon-btn, button"));
      const sidebarBtn =
        leftButtons.find((b) => b.getAttribute?.("aria-label") === "全部对话") || leftButtons[0] || null;
      const newConvBtn =
        leftButtons.find((b) => b.getAttribute?.("aria-label") === "新建对话") ||
        (leftButtons[1] && leftButtons[1] !== sidebarBtn ? leftButtons[1] : null);

      // 3. Sidebar open button
      if (sidebarBtn) {
        stops.push({
          id: "sidebar-toggle",
          kind: "single",
          items: [sidebarBtn],
          entry: sidebarBtn,
        });
      }
      // 4. New conversation button
      if (newConvBtn) {
        stops.push({
          id: "new-conversation",
          kind: "single",
          items: [newConvBtn],
          entry: newConvBtn,
        });
      }
    }

    // 5. Conversation tabs (1st visible conversation tab; horizontal arrows move across tabs)
    const convTabs = uniqueVisible(convBar.querySelectorAll(".conversation-tabs > .conversation-tab"));
    if (convTabs.length > 0) {
      stops.push({
        id: "conversation-tabs",
        kind: "horizontal",
        items: convTabs,
        entry: convTabs[0],
      });
    }

    // 6. Conversation top-right mute button & 7. Three-dot menu button
    const rightActions = convBar.querySelector(".conversation-bar-actions:not(.conversation-bar-actions--left)");
    if (rightActions && isElementVisibleAndEnabled(rightActions)) {
      const muteBtn = rightActions.querySelector(".voice-toggle-btn");
      if (muteBtn && isFocusableElement(muteBtn)) {
        stops.push({
          id: "mute-toggle",
          kind: "single",
          items: [muteBtn],
          entry: muteBtn,
        });
      }
      const moreBtn = rightActions.querySelector(".conv-header-menu-trigger");
      if (moreBtn && isFocusableElement(moreBtn)) {
        stops.push({
          id: "header-menu",
          kind: "single",
          items: [moreBtn],
          entry: moreBtn,
        });
      }
    }
  }

  // Active conversation panel controls (#8 - #13)
  const panelRoot = resolveActiveChatPanelRoot(doc);
  if (panelRoot && isElementVisibleAndEnabled(panelRoot)) {
    // 8. Collaborative editor mode switcher (ALWAYS index 0 = first mode button, NOT active item!)
    const modeSwitcherButtons = uniqueVisible(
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
      const menuModeTriggers = uniqueVisible(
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
    const seenWs = new Set();
    for (const tabEl of rawWsTabs) {
      if (!isElementVisibleAndEnabled(tabEl)) continue;
      const target = resolveWorkspaceTabTarget(tabEl);
      if (target && !seenWs.has(target)) {
        seenWs.add(target);
        wsTabTargets.push(target);
      }
    }
    if (wsTabTargets.length > 0) {
      stops.push({
        id: "workspace-tabs",
        kind: "horizontal",
        items: wsTabTargets,
        entry: wsTabTargets[0],
      });
    }

    // 10. Conversation top background agent / status capsules (if any, 1st item)
    const capsulesWrap = panelRoot.querySelector(
      '.conversation-status-capsules:not([data-scroll-hidden="true"])',
    );
    if (capsulesWrap && isElementVisibleAndEnabled(capsulesWrap)) {
      const capsuleItems = uniqueVisible(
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

    // 11. Message area last turn end tool buttons (entry = 1st button of last end toolbar;
    //     Left/Right within toolbar row; Up/Down across previous agent messages/tool cards/thinking)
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

    // 12. Composer bottom-left controls (Model, Thinking/Speed, Agent) — sequential Tab stops
    const composerRow = panelRoot.querySelector(".chat-composer-model-agent-row");
    if (composerRow && isElementVisibleAndEnabled(composerRow)) {
      const leftInline = composerRow.querySelector(".composer-model-agent-inline");
      if (leftInline && isElementVisibleAndEnabled(leftInline)) {
        const leftControls = uniqueVisible(
          leftInline.querySelectorAll("button.model-trigger, button.speed-fallback-hint__dismiss"),
        );
        leftControls.forEach((ctrl, idx) => {
          stops.push({
            id: `composer-left-${idx}`,
            kind: "single",
            items: [ctrl],
            entry: ctrl,
          });
        });
      }

      // 13. Composer bottom-right controls (Device, Context, Usage) — sequential Tab stops
      const trailing = composerRow.querySelector(".chat-composer-trailing-widgets");
      if (trailing && isElementVisibleAndEnabled(trailing)) {
        const rightControls = uniqueVisible(
          trailing.querySelectorAll(
            "button.composer-executor-pill, .chat-composer-context-ring-tooltip, .chat-composer-usage-icon-tooltip",
          ),
        );
        rightControls.forEach((ctrl, idx) => {
          stops.push({
            id: `composer-right-${idx}`,
            kind: "single",
            items: [ctrl],
            entry: ctrl,
          });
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
  // Chords (space-separated multi-stroke) -> format each stroke cleanly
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
        isFocusableElement,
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
      ).filter(isFocusableElement);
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

  // 8. Composer bottom-right Device button -> Mod+E
  if (el.matches?.("button.composer-executor-pill")) {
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
    // If target already has an active visible hold-Command badge inside it, avoid overlapping duplicates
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
    // Anchor cleanly at bottom-right corner of the focused control (same convention as hold-Cmd badges),
    // clamped strictly inside viewport so nothing clips or escapes the window.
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
 * Create the Esc-released global Tab focus navigation controller.
 */
export function createGlobalTabFocusController({
  win = typeof window !== "undefined" ? window : null,
  doc = typeof document !== "undefined" ? document : null,
  getBinding = null,
  subscribeKeymap = null,
  isBlocked = () => false,
  mac = defaultIsMac(),
} = {}) {
  let mode = "idle"; // "idle" | "armed" | "active"
  let currentFocusedEl = null;
  let holdModifierActive = false;
  const badgeHost = createFloatingShortcutBadgeHost(win, doc);

  const clearFocusMarker = () => {
    if (currentFocusedEl) {
      currentFocusedEl.removeAttribute?.(FOCUS_NAV_ACTIVE_ATTR);
      currentFocusedEl = null;
    }
  };

  const refreshShortcutBadge = () => {
    if (mode !== "active" || holdModifierActive || !currentFocusedEl) {
      badgeHost.hide();
      return;
    }
    if (isBlocked()) {
      exit();
      return;
    }
    const active = doc?.activeElement || null;
    if (!active || (active !== currentFocusedEl && !currentFocusedEl.contains?.(active))) {
      badgeHost.hide();
      return;
    }
    const label = resolveElementShortcutHint(currentFocusedEl, { doc, getBinding, mac });
    if (!label) {
      badgeHost.hide();
      return;
    }
    badgeHost.show(currentFocusedEl, label);
  };

  const focusTarget = (el) => {
    if (!el || typeof el.focus !== "function") return false;
    clearFocusMarker();
    mode = "active";
    currentFocusedEl = el;
    el.setAttribute?.(FOCUS_NAV_ACTIVE_ATTR, "true");
    try {
      el.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    } catch {
      /* ignore */
    }
    el.focus({ preventScroll: true });
    refreshShortcutBadge();
    return true;
  };

  const armFromComposerEscape = () => {
    clearFocusMarker();
    badgeHost.hide();
    holdModifierActive = false;
    mode = "armed";
  };

  const exit = () => {
    if (mode === "idle" && !currentFocusedEl) return;
    mode = "idle";
    holdModifierActive = false;
    clearFocusMarker();
    badgeHost.hide();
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
    if (mode === "idle") return;

    // If user holds Meta on macOS (hold-Cmd badges), hide our single focus hint badge to avoid overlap
    if (mac && e.key === "Meta") {
      holdModifierActive = true;
      badgeHost.hide();
      return;
    }

    if (shouldYieldToIsolatedContext(e.target)) {
      exit();
      return;
    }

    // Escape is NOT consumed here: 2nd Esc falls through to open Esc sidebar cleanly & exits nav mode
    if (e.key === "Escape") {
      exit();
      return;
    }

    // If user activates a button/menu trigger via Enter/Space, re-check overlay claims next tick
    // so opening a menu/modal immediately clears the nav badge without waiting for another key.
    if (mode === "active" && (e.key === "Enter" || e.key === " ")) {
      win?.setTimeout?.(() => refreshShortcutBadge(), 0);
    }

    // 1. Global Tab / Shift+Tab navigation across ordered stops
    if (e.key === "Tab" && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const stops = collectGlobalTabStops(doc);
      if (stops.length === 0) {
        exit();
        return;
      }

      if (mode === "armed") {
        const nextStop = e.shiftKey ? stops[stops.length - 1] : stops[0];
        e.preventDefault();
        e.stopPropagation();
        focusTarget(nextStop.entry);
        return;
      }

      const active = doc?.activeElement || null;
      const curIdx = findStopContaining(stops, active);
      if (curIdx < 0) {
        exit();
        return;
      }
      const nextIdx = (curIdx + (e.shiftKey ? -1 : 1) + stops.length) % stops.length;
      e.preventDefault();
      e.stopPropagation();
      focusTarget(stops[nextIdx].entry);
      return;
    }

    // 2. Intra-group Arrow navigation (only when actively on a stop, plain arrows with no modifiers)
    if (mode !== "active") return;
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;

    const isHoriz = e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End";
    const isVert = e.key === "ArrowUp" || e.key === "ArrowDown";
    if (!isHoriz && !isVert) return;

    const stops = collectGlobalTabStops(doc);
    const active = doc?.activeElement || null;
    const stopIdx = findStopContaining(stops, active);
    if (stopIdx < 0) {
      exit();
      return;
    }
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
      focusTarget(items[nextIdx]);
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
        focusTarget(curEntry.items[nextBtnIdx]);
        return;
      }

      if (isVert && entries.length > 0) {
        const nextEntryIdx =
          e.key === "ArrowUp"
            ? Math.max(0, entryIdx - 1)
            : Math.min(entries.length - 1, entryIdx + 1);
        e.preventDefault();
        e.stopPropagation();
        focusTarget(entries[nextEntryIdx].entry);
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
    exit();
  };

  const onFocusIn = (e) => {
    if (mode === "idle") return;
    const target = e?.target || doc?.activeElement || null;
    if (!target) return;
    if (mode === "armed") {
      // Focus moved somewhere else before pressing Tab (e.g. Cmd+T or clicking a button)
      exit();
      return;
    }
    if (target === currentFocusedEl || currentFocusedEl?.contains?.(target)) {
      refreshShortcutBadge();
      return;
    }
    if (shouldYieldToIsolatedContext(target)) {
      exit();
      return;
    }
    // If focus moved programmatically to another stop (e.g. activating a tab), sync or exit cleanly
    const stops = collectGlobalTabStops(doc);
    if (findStopContaining(stops, target) >= 0) {
      clearFocusMarker();
      currentFocusedEl = target;
      target.setAttribute?.(FOCUS_NAV_ACTIVE_ATTR, "true");
      refreshShortcutBadge();
    } else {
      exit();
    }
  };

  const onWindowBlur = () => {
    exit();
  };

  const onViewportChange = () => {
    if (mode === "active") refreshShortcutBadge();
  };

  const attach = () => {
    if (!win || !doc) return () => {};
    win.addEventListener("keydown", onKeyDown, true);
    win.addEventListener("keyup", onKeyUp, true);
    win.addEventListener("pointerdown", onPointerDown, true);
    win.addEventListener("blur", onWindowBlur);
    win.addEventListener("resize", onViewportChange);
    win.addEventListener("scroll", onViewportChange, true);
    doc.addEventListener("focusin", onFocusIn, true);
    const unsubKeymap = typeof subscribeKeymap === "function" ? subscribeKeymap(refreshShortcutBadge) : null;

    return () => {
      win.removeEventListener("keydown", onKeyDown, true);
      win.removeEventListener("keyup", onKeyUp, true);
      win.removeEventListener("pointerdown", onPointerDown, true);
      win.removeEventListener("blur", onWindowBlur);
      win.removeEventListener("resize", onViewportChange);
      win.removeEventListener("scroll", onViewportChange, true);
      doc.removeEventListener("focusin", onFocusIn, true);
      unsubKeymap?.();
      exit();
      badgeHost.dispose();
    };
  };

  return {
    armFromComposerEscape,
    exit,
    getMode: () => mode,
    getCurrentTarget: () => currentFocusedEl,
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

export function exitEscGlobalTabNavigation() {
  activeController?.exit?.();
}

export function getGlobalTabFocusMode() {
  return activeController?.getMode?.() || "idle";
}
