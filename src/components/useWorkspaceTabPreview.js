import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { isMac } from "../shortcuts/core.mjs";
import { createConversationTabPreview } from "../lib/commandWheelTabPreview.mjs";
import "./trackpad-tab-swipe.css";

const WORKSPACE_TAB_ATTRS = {
  coplanner: "data-coplanner-tab",
  cowriter: "data-cowriter-doc-tab",
  cocoder: "data-cocoder-tab",
  cobrowser: "data-cobrowser-tab",
};

function cssEscape(value) {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(String(value));
  }
  return String(value).replace(/["\\]/g, "\\$&");
}

function isVisibleNode(el) {
  if (!el || el.isConnected === false) return false;
  if (typeof el.getClientRects === "function" && el.getClientRects().length === 0) return false;
  if (typeof el.closest === "function" && el.closest('[inert], [aria-hidden="true"]')) return false;
  return true;
}

/**
 * 定位协同编辑器工作区预选目标对应的可见 DOM：
 * - 同模式且非空占位格：直接高亮当前模式顶部 tab 条里对应的 tab 节点；
 * - 跨模式或空占位格（目标模式 tab 条尚未渲染）：高亮对应的模式切换按钮 `button[data-workspace-mode]`。
 */
export function resolveWorkspacePreviewTarget(item, hostEl, activeMode) {
  if (!item || !hostEl || typeof hostEl.querySelectorAll !== "function") return null;
  const attr = WORKSPACE_TAB_ATTRS[item.mode];
  if (attr && !item.placeholder && item.id && item.mode === activeMode) {
    const selector = `[${attr}="${cssEscape(item.id)}"]`;
    for (const candidate of hostEl.querySelectorAll(selector)) {
      if (isVisibleNode(candidate)) return candidate;
    }
  }
  if (item.mode) {
    const modeSelector = `button[data-workspace-mode="${cssEscape(item.mode)}"]`;
    for (const btn of hostEl.querySelectorAll(modeSelector)) {
      if (isVisibleNode(btn)) return btn;
    }
  }
  return null;
}

export function useWorkspaceTabPreview(active, { read, commit, getHost, getActiveMode, isStepEvent }) {
  const latest = useRef({ read, commit, getHost, getActiveMode, isStepEvent });
  const controllerRef = useRef(null);
  useLayoutEffect(() => {
    latest.current = { read, commit, getHost, getActiveMode, isStepEvent };
  }, [read, commit, getHost, getActiveMode, isStepEvent]);

  useLayoutEffect(() => {
    if (!active) {
      controllerRef.current = null;
      return;
    }
    const mac = isMac();
    let highlighted = null;
    const ctrl = createConversationTabPreview({
      view: window,
      mac,
      enableWheel: false,
      read: () => latest.current.read(),
      commit: (item) => latest.current.commit(item),
      isStepEvent: (event) => Boolean(latest.current.isStepEvent?.(event)),
      preview: (item) => {
        highlighted?.removeAttribute("data-trackpad-preview");
        highlighted = item
          ? resolveWorkspacePreviewTarget(item, latest.current.getHost?.(), latest.current.getActiveMode?.())
          : null;
        if (!highlighted) return;
        highlighted.setAttribute("data-trackpad-preview", "");
        highlighted.scrollIntoView?.({ block: "nearest", inline: "nearest", behavior: "instant" });
      },
    });
    controllerRef.current = ctrl;
    return () => {
      if (controllerRef.current === ctrl) controllerRef.current = null;
      ctrl.dispose();
    };
  }, [active]);

  const stepByKeyboard = useCallback((delta, event, opts) => {
    if (!controllerRef.current) return { handled: false, fallbackImmediate: true };
    return controllerRef.current.stepByKeyboard(delta, event, opts);
  }, []);

  const cancel = useCallback(() => {
    controllerRef.current?.cancel?.();
  }, []);

  return useMemo(() => ({ stepByKeyboard, cancel }), [stepByKeyboard, cancel]);
}
