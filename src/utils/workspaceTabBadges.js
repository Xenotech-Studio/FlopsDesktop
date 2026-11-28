import { workspaceFlatTabBadges, workspaceModeShortcutBadges } from './workspaceFlatTabs.js';
import { isMac } from '../../main/shortcuts.mjs';
import { __iconNode as arrowLeft } from 'lucide-react/dist/esm/icons/arrow-left.js';
import { __iconNode as arrowRight } from 'lucide-react/dist/esm/icons/arrow-right.js';
import { __iconNode as arrowUp } from 'lucide-react/dist/esm/icons/arrow-up.js';
import { __iconNode as arrowDown } from 'lucide-react/dist/esm/icons/arrow-down.js';

const arrows = { left: arrowLeft, right: arrowRight, up: arrowUp, down: arrowDown };

function createArrow(direction) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const attrs = { width: 10, height: 10, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' };
  for (const [key, value] of Object.entries(attrs)) svg.setAttribute(key, String(value));
  for (const [tag, attributes] of arrows[direction]) {
    const node = document.createElementNS(svg.namespaceURI, tag);
    for (const [key, value] of Object.entries(attributes)) if (key !== 'key') node.setAttribute(key, value);
    svg.append(node);
  }
  return svg;
}

const attributes = {
  coplanner: 'data-coplanner-tab',
  cowriter: 'data-cowriter-doc-tab',
  cocoder: 'data-cocoder-tab',
  cobrowser: 'data-cobrowser-tab',
};

// Read the very same snapshot as numeric navigation, including normalized IDs and
// empty-mode placeholders. Only this small DOM layer updates while keys are held.
export function mountWorkspaceTabBadges(readState, opts = {}) {
  const mac = typeof opts.isMac === 'boolean' ? opts.isMac : isMac();
  const layer = document.createElement('div');
  layer.className = 'workspace-tab-cmd-badge-layer';
  layer.setAttribute('aria-hidden', 'true');
  let frame = null;
  let observer = null;
  let previousLayout = "";
  let optionHeld = false;
  const hasVisibleModal = () => {
    for (const modal of document.querySelectorAll('[aria-modal="true"]:not([aria-hidden="true"])')) {
      if (modal.getClientRects().length) return true;
    }
    return false;
  };
  const render = () => {
    const nodes = [];
    if (!hasVisibleModal()) {
      const state = readState();
      const hints = [
        ...workspaceFlatTabBadges(state)
          .filter(tab => !tab.placeholder && tab.mode === state.mode)
          .map(tab => ({ ...tab, attribute: attributes[tab.mode], targetId: tab.id })),
        ...workspaceModeShortcutBadges(state)
          .map(tab => ({ ...tab, attribute: 'data-workspace-mode', targetId: tab.mode })),
      ];
      hints.forEach((hint) => {
        const tab = hint;
        if (tab.number == null && !tab.direction && !tab.tabDirection) return;
        const attribute = tab.attribute;
        for (const target of document.querySelectorAll(`${attribute === 'data-workspace-mode' ? 'button' : ''}[${attribute}]`)) {
          if (target.getAttribute(attribute) !== tab.targetId || !target.getClientRects().length) continue;
          // Inactive chat panels keep their layout with visibility:hidden. Their
          // rectangles still exist, but projecting them into the body overlay
          // makes invisible buttons' badges appear over the active switcher.
          if (!target.checkVisibility({ visibilityProperty: true, opacityProperty: true }) ||
              target.closest('[inert], [aria-hidden="true"]')) continue;
          const rect = target.getBoundingClientRect();
          if (!rect.width || !rect.height) continue;
          // Hide tabs whose trailing edge is scrolled out, but allow the badge
          // itself to protrude beyond the scrollport and its rounded clip-path.
          let visible = rect.right > 0 && rect.right <= innerWidth && rect.bottom > 0 && rect.top < innerHeight;
          for (let parent = target.parentElement; visible && parent && parent !== document.body; parent = parent.parentElement) {
            const style = getComputedStyle(parent);
            if (/(auto|scroll|hidden|clip)/.test(style.overflowX)) {
              const bounds = parent.getBoundingClientRect();
              visible = rect.right > bounds.left && rect.right <= bounds.right + 1;
            }
          }
          if (!visible) continue;
          // A portal menu can cover a tab without hiding its layout. Do not paint
          // that tab's badge above the menu; the overlay itself ignores hit tests.
          // Probe inside the rounded trailing cap, not its clipped corner.
          const hit = document.elementFromPoint(rect.right - Math.min(rect.width, rect.height) / 2, rect.top + rect.height / 2);
          if (!hit || !target.contains(hit)) continue;
          const badge = document.createElement('span');
          badge.className = 'workspace-tab-cmd-badge';
          badge.dataset.number = tab.number == null ? '' : String(tab.number);
          const modeGlyph = mac && attribute === 'data-workspace-mode'
            ? (tab.direction === 'up' ? '<' : tab.direction === 'down' ? '>' : '')
            : '';
          badge.dataset.direction = modeGlyph || tab.direction || '';
          badge.dataset.tabDirection = tab.tabDirection || '';
          if (attribute === 'data-workspace-mode') badge.dataset.workspaceMode = tab.mode;
          if (tab.number != null) {
            const number = document.createElement('span');
            number.textContent = String(tab.number);
            badge.append(number);
          }
          if (modeGlyph) {
            const keyLabel = document.createElement('span');
            keyLabel.textContent = modeGlyph;
            badge.append(keyLabel);
          }
          const arrowDirections = modeGlyph
            ? [tab.tabDirection].filter(Boolean)
            : [tab.direction, tab.tabDirection].filter(Boolean);
          for (const direction of arrowDirections) {
            const arrow = document.createElement('span');
            arrow.className = 'workspace-tab-cmd-arrow';
            arrow.append(createArrow(direction));
            badge.append(arrow);
          }
          badge.style.left = `${rect.right + 3}px`;
          badge.style.top = `${rect.bottom + 3}px`;
          nodes.push(badge);
        }
      });

      // Mac-only Option-held hints for existing Option+↑/↓ chat scroll & Option+Space voice input.
      if (mac && optionHeld) {
        const chatArea = opts.getChatArea?.();
        if (chatArea && chatArea.getClientRects().length &&
            chatArea.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
            !chatArea.closest('[inert], [aria-hidden="true"]')) {
          const rect = chatArea.getBoundingClientRect();
          if (rect.width >= 40 && rect.height >= 40 &&
              rect.right > 0 && rect.left < innerWidth && rect.bottom > 0 && rect.top < innerHeight) {
            const badge = document.createElement('span');
            badge.className = 'workspace-tab-cmd-badge workspace-tab-cmd-badge--vertical';
            badge.dataset.optionHint = 'chat-scroll';
            for (const dir of ['up', 'down']) {
              const arrow = document.createElement('span');
              arrow.className = 'workspace-tab-cmd-arrow';
              arrow.append(createArrow(dir));
              badge.append(arrow);
            }
            badge.style.left = `${Math.min(rect.right - 4, innerWidth - 4)}px`;
            badge.style.top = `${Math.max(rect.top + 18, Math.min(rect.bottom - 18, rect.top + rect.height / 2))}px`;
            nodes.push(badge);
          }
        }
        const host = opts.getHost?.();
        const micBtn = host?.querySelector?.('.composer-mic-button');
        if (micBtn && micBtn.getClientRects().length &&
            micBtn.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
            !micBtn.closest('[inert], [aria-hidden="true"]')) {
          const rect = micBtn.getBoundingClientRect();
          const inViewport = rect.width > 0 && rect.height > 0 &&
            rect.right > 0 && rect.left < innerWidth && rect.bottom > 0 && rect.top < innerHeight;
          const hit = inViewport
            ? document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
            : null;
          if (hit && (micBtn.contains(hit) || micBtn.parentElement?.contains(hit))) {
            const badge = document.createElement('span');
            badge.className = 'workspace-tab-cmd-badge workspace-tab-cmd-badge--space';
            badge.dataset.optionHint = 'voice-space';
            const label = document.createElement('span');
            label.textContent = '空格';
            badge.append(label);
            badge.style.left = `${Math.min(rect.right + 4, innerWidth - 2)}px`;
            badge.style.top = `${Math.min(rect.bottom + 3, innerHeight - 2)}px`;
            nodes.push(badge);
          }
        }
        const drawerBtn = host?.querySelector?.(
          'button[aria-controls="cowriter-flowdoc-tree-panel"], button[aria-controls="cocoder-catalog-tree-panel"]',
        );
        if (drawerBtn && drawerBtn.getClientRects().length &&
            drawerBtn.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
            !drawerBtn.closest('[inert], [aria-hidden="true"]')) {
          const rect = drawerBtn.getBoundingClientRect();
          const inViewport = rect.width > 0 && rect.height > 0 &&
            rect.right > 0 && rect.left < innerWidth && rect.bottom > 0 && rect.top < innerHeight;
          const hit = inViewport
            ? document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
            : null;
          if (hit && drawerBtn.contains(hit)) {
            const badge = document.createElement('span');
            badge.className = 'workspace-tab-cmd-badge workspace-tab-cmd-badge--drawer';
            badge.dataset.optionHint = 'catalog-drawer';
            const backtick = document.createElement('span');
            backtick.textContent = '`';
            const tabKey = document.createElement('span');
            tabKey.className = 'workspace-tab-cmd-arrow';
            tabKey.textContent = 'Tab';
            badge.append(backtick, tabKey);
            // Anchor at top-right of the drawer button so it stays clear of the
            // adjacent workspace mode badge (bottom-right) and the first tab.
            badge.style.left = `${Math.min(rect.right + 4, innerWidth - 2)}px`;
            badge.style.top = `${Math.max(rect.top + 4, 14)}px`;
            nodes.push(badge);
          }
        }
      }
    }
    const layout = nodes.map(node => `${node.dataset.optionHint || ""}:${node.dataset.workspaceMode || ""}:${node.dataset.number || ""}:${node.dataset.direction || ""}:${node.dataset.tabDirection || ""}:${node.style.left}:${node.style.top}`).join(";");
    if (layout !== previousLayout) {
      layer.replaceChildren(...nodes);
      previousLayout = layout;
    }
  };
  const tick = () => {
    render();
    frame = requestAnimationFrame(tick);
  };
  const stop = () => {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    optionHeld = false;
    layer.remove();
    layer.replaceChildren();
    previousLayout = "";
  };
  return {
    setVisible(visible, isOptionHeld = false) {
      optionHeld = Boolean(isOptionHeld);
      if (!visible) return stop();
      if (!layer.isConnected) document.body.append(layer);
      if (!observer && typeof MutationObserver === 'function' && document.body) {
        observer = new MutationObserver((records) => {
          if (records.every(r => layer.contains(r.target))) return;
          render();
        });
        observer.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['aria-modal', 'aria-hidden', 'inert'],
        });
      }
      render();
      if (frame === null) frame = requestAnimationFrame(tick);
    },
    destroy: stop,
  };
}
