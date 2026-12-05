import { createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { useTrackpadTabSwipe } from "../../src/components/useTrackpadTabSwipe.js";
import { useWorkspaceTrackpadTabSwipe } from "../../src/components/useWorkspaceTrackpadTabSwipe.js";
import SidebarModeSwitcher from "../../src/components/SidebarModeSwitcher.jsx";
import { LS_KEYS, lsSet } from "../../src/lib/localSettings.js";

// Match the stylesheet order in src/index.js: ChatTab dependencies, then global styles.
import "../../src/app.css";
import "../../src/cowriter-desktop.css";
import "../../src/theme-desktop.css";

const result = window.result = { commits: [], wheels: [] };
const trace = window.swipeTrace = [];
function sampleView(type, extra = {}) {
  const target = document.querySelector("[data-trackpad-preview]");
  const rail = target?.closest(".conversation-tabs-wrap, .cowriter-doc-tabs-scroll");
  const rect = target?.getBoundingClientRect();
  const bounds = rail?.getBoundingClientRect();
  trace.push({
    at: Number(performance.now().toFixed(2)), type, ...extra,
    target: target?.textContent,
    mode: target?.getAttribute("data-workspace-mode") ?? undefined,
    outline: target && getComputedStyle(target).outlineStyle,
    visible: !!rect && rect.width > 0 && (!bounds ||
      (rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1)),
    scrollLeft: rail?.scrollLeft,
    selected: result.commits.at(-1) ?? "a",
  });
}
new MutationObserver(() => sampleView("attribute")).observe(document.body, {
  subtree: true, attributes: true, attributeFilter: ["data-trackpad-preview"],
});
window.flopsNativeScroll.onEvent(({ phase, momentumPhase, timestamp, deltaX, deltaY }) =>
  sampleView("ipc", { phase, momentumPhase, timestamp, deltaX, deltaY }));
function frame() {
  sampleView("frame");
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
window.setSwipeEnabled = enabled => lsSet(LS_KEYS.trackpadTabSwipeV1, enabled);
window.addEventListener("wheel", event => {
  setTimeout(() => {
    result.wheels.push([event.isTrusted, event.defaultPrevented]);
    sampleView("wheel", { deltaX: event.deltaX, deltaY: event.deltaY, prevented: event.defaultPrevented });
  }, 0);
}, true);

const items = ["a", "b", "c", "d", "e", "f", "g", "h"].map(key => ({ key }));
const workspace = {
  activeModes: ["cowriter", "cocoder"],
  mode: "cowriter",
  cowriter: { ids: ["doc1", "doc2"], activeId: "doc1" },
  cocoder: { ids: ["file1", "file2"], activeId: "file1" },
};

function Fixture() {
  const bodyRef = useRef(document.querySelector("main"));
  useTrackpadTabSwipe(true, {
    read: () => ({
      activeKey: "a", items,
      regionFor: target => target?.closest(".chat-body-main"),
    }),
    locate: item => ({ element: document.querySelector(`[data-chat-tab="${item.key}"]`) }),
    commit: item => result.commits.push(item.key),
  });
  useWorkspaceTrackpadTabSwipe(true, bodyRef, () => workspace, item => result.commits.push(item.key));
  return null;
}

createRoot(document.querySelector("#hooks")).render(createElement(Fixture));
createRoot(document.querySelector("#mode-chrome")).render(createElement(SidebarModeSwitcher, {
  mode: workspace.mode,
  activeModes: workspace.activeModes,
}));
