import { hasVisibleAriaModal } from "../lib/escClaimRegistry.js";
import { activeFlatTabKey, workspaceFlatTabs } from "../utils/workspaceFlatTabs.js";
import { SIDEBAR_MODES } from "./sidebarModes.js";
import { useTrackpadTabSwipe } from "./useTrackpadTabSwipe.js";

const TAB_ATTRIBUTES = {
  coplanner: "data-coplanner-tab",
  cowriter: "data-cowriter-doc-tab",
  cocoder: "data-cocoder-tab",
  cobrowser: "data-cobrowser-tab",
};

const visible = node => node.getClientRects().length > 0 &&
  node.checkVisibility({ visibilityProperty: true });

export function useWorkspaceTrackpadTabSwipe(active, bodyRef, readState, selectTab) {
  useTrackpadTabSwipe(active, {
    read: () => {
      const body = bodyRef.current;
      if (!body || !visible(body) || body.closest("[inert]") || hasVisibleAriaModal()) return null;
      const state = readState();
      return {
        activeKey: activeFlatTabKey(state),
        items: workspaceFlatTabs(state),
        regionFor: target => {
          const region = target?.closest(".cowriter-doc-pane-shell, .cowriter-external-tree-wrap");
          return body.contains(region) ? region : null;
        },
      };
    },
    locate: item => {
      const body = bodyRef.current;
      if (!body) return null;
      const state = readState();
      const tab = item.placeholder ? null : body.querySelector(
        `[${TAB_ATTRIBUTES[item.mode]}="${CSS.escape(item.id)}"]`,
      );
      if (item.mode === state.mode && tab && visible(tab)) return { element: tab };

      const modeButton = Array.from(body.querySelectorAll(
        `button[data-workspace-mode="${item.mode}"]`,
      )).find(visible);
      const header = Array.from(body.querySelectorAll(
        ".cowriter-doc-catalog-in-track--combo, .cowriter-doc-tabs",
      )).find(visible);
      const element = modeButton || header;
      if (!element) return null;

      const modeLabel = SIDEBAR_MODES.find(mode => mode.key === item.mode)?.label;
      if (item.placeholder) return { element, label: modeLabel };
      const ordinal = workspaceFlatTabs(state).filter(entry => entry.mode === item.mode)
        .findIndex(entry => entry.key === item.key) + 1;
      const title = tab?.getAttribute("title") || tab?.querySelector("[role=tab]")?.getAttribute("title");
      return { element, label: `${modeLabel} · ${title || `第 ${ordinal} 个标签`}` };
    },
    commit: selectTab,
  });
}
