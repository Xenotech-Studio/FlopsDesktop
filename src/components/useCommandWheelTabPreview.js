import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { isMac } from "../shortcuts/core.mjs";
import { createConversationTabPreview } from "../lib/commandWheelTabPreview.mjs";
import "./trackpad-tab-swipe.css";

export function useCommandWheelTabPreview(active, { read, locate, commit, isStepEvent, onPreviewChange }) {
  const latest = useRef({ read, locate, commit, isStepEvent, onPreviewChange });
  const controllerRef = useRef(null);
  useLayoutEffect(() => {
    latest.current = { read, locate, commit, isStepEvent, onPreviewChange };
  }, [read, locate, commit, isStepEvent, onPreviewChange]);

  useLayoutEffect(() => {
    if (!active) {
      controllerRef.current = null;
      return;
    }
    const mac = isMac();
    let highlighted = null;
    let previewedKey = null;
    const ctrl = createConversationTabPreview({
      view: window,
      mac,
      enableWheel: mac,
      enableKeyboardRepeat: true,
      read: () => latest.current.read(),
      commit: item => latest.current.commit(item),
      isStepEvent: event => Boolean(latest.current.isStepEvent?.(event)),
      preview: item => {
        highlighted?.removeAttribute("data-trackpad-preview");
        const anchor = item && latest.current.locate(item);
        highlighted = anchor?.element ?? null;
        if (highlighted) {
          highlighted.setAttribute("data-trackpad-preview", "");
          highlighted.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
        }
        const nextKey = item && highlighted ? item.key : null;
        if (nextKey !== previewedKey) {
          previewedKey = nextKey;
          latest.current.onPreviewChange?.(nextKey ? item : null, nextKey ? highlighted : null);
        }
      },
    });
    controllerRef.current = ctrl;
    return () => {
      if (controllerRef.current === ctrl) controllerRef.current = null;
      ctrl.dispose();
      if (previewedKey !== null) {
        previewedKey = null;
        latest.current.onPreviewChange?.(null, null);
      }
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
