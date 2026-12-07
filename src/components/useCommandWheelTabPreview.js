import { useLayoutEffect, useRef } from "react";
import { isMac } from "../shortcuts/core.mjs";
import { attachCommandWheelTabPreview } from "../lib/commandWheelTabPreview.mjs";
import "./trackpad-tab-swipe.css";

export function useCommandWheelTabPreview(active, { read, locate, commit }) {
  const latest = useRef({ read, locate, commit });
  useLayoutEffect(() => {
    latest.current = { read, locate, commit };
  }, [read, locate, commit]);

  useLayoutEffect(() => {
    const mac = isMac();
    if (!mac || !active) return;
    let highlighted = null;
    return attachCommandWheelTabPreview({
      view: window,
      mac,
      read: () => latest.current.read(),
      commit: item => latest.current.commit(item),
      preview: item => {
        highlighted?.removeAttribute("data-trackpad-preview");
        const anchor = item && latest.current.locate(item);
        highlighted = anchor?.element ?? null;
        if (!highlighted) return;
        highlighted.setAttribute("data-trackpad-preview", "");
        highlighted.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
      },
    });
  }, [active]);
}
