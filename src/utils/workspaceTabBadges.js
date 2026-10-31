import { workspaceFlatTabs, FLAT_TAB_BADGE_MAX } from './workspaceFlatTabs.js';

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
  const update = () => {
    const state = readState();
    const nodes = [];
    workspaceFlatTabs(state).slice(0, FLAT_TAB_BADGE_MAX).forEach((tab, index) => {
      if (tab.placeholder || tab.mode !== state.mode) return;
      const attribute = attributes[tab.mode];
      for (const target of document.querySelectorAll(`[${attribute}]`)) {
        if (target.getAttribute(attribute) !== tab.id || !target.getClientRects().length) continue;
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
        const badge = document.createElement('span');
        badge.className = 'workspace-tab-cmd-badge';
        badge.textContent = String(index + 1);
        badge.style.left = `${rect.right + 3}px`;
        badge.style.top = `${rect.bottom + 3}px`;
        nodes.push(badge);
      }
    });
    const layout = nodes.map(node => `${node.textContent}:${node.style.left}:${node.style.top}`).join(";");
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
    setVisible(visible) {
      if (!visible) return stop();
      if (frame !== null) return;
      document.body.append(layer);
      update();
    },
    destroy: stop,
  };
}
