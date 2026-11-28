import { workspaceFlatTabBadges, workspaceModeShortcutBadges } from './workspaceFlatTabs.js';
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
export function mountWorkspaceTabBadges(readState) {
  const layer = document.createElement('div');
  layer.className = 'workspace-tab-cmd-badge-layer';
  layer.setAttribute('aria-hidden', 'true');
  let frame = null;
  let previousLayout = "";
  let optionAlias = false;
  const update = () => {
    const state = readState();
    const nodes = [];
    const hints = [
      ...workspaceFlatTabBadges(state)
        .filter(tab => !tab.placeholder && tab.mode === state.mode)
        .map(tab => ({ ...tab, attribute: attributes[tab.mode], targetId: tab.id })),
      ...workspaceModeShortcutBadges(state)
        .map(tab => ({ ...tab, attribute: 'data-workspace-mode', targetId: tab.mode })),
    ];
    hints.forEach((hint) => {
      // Mac Option supports 1..9 and horizontal ←/→ tab stepping (including cross-mode tabDirection),
      // while vertical ↑/↓ remains chat scrolling (only ⌘⇧↑/↓ switches modes).
      const tab = optionAlias
        ? {
            ...hint,
            direction: hint.direction === 'up' || hint.direction === 'down' ? null : hint.direction,
          }
        : hint;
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
        badge.dataset.direction = tab.direction || '';
        badge.dataset.tabDirection = tab.tabDirection || '';
        if (attribute === 'data-workspace-mode') badge.dataset.workspaceMode = tab.mode;
        if (tab.number != null) {
          const number = document.createElement('span');
          number.textContent = String(tab.number);
          badge.append(number);
        }
        for (const direction of [tab.direction, tab.tabDirection].filter(Boolean)) {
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
    const layout = nodes.map(node => `${node.dataset.workspaceMode || ""}:${node.dataset.number}:${node.dataset.direction}:${node.dataset.tabDirection}:${node.style.left}:${node.style.top}`).join(";");
    if (layout !== previousLayout) {
      layer.replaceChildren(...nodes);
      previousLayout = layout;
    }
    frame = requestAnimationFrame(update);
  };
  const stop = () => {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    layer.remove();
    layer.replaceChildren();
    previousLayout = "";
  };
  return {
    setVisible(visible, optionAliasOnly = false) {
      optionAlias = optionAliasOnly;
      if (!visible) return stop();
      if (frame !== null) return;
      document.body.append(layer);
      update();
    },
    destroy: stop,
  };
}
