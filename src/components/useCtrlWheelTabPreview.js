import { useLayoutEffect, useRef } from "react";
import { attachCtrlWheelTabPreview } from "../lib/ctrlWheelTabPreview.mjs";
import "./trackpad-tab-swipe.css";

export function useCtrlWheelTabPreview(active, { read, locate, commit }) {
  const latest = useRef({ read, locate, commit });
  useLayoutEffect(() => {
    latest.current = { read, locate, commit };
  }, [read, locate, commit]);

  useLayoutEffect(() => {
    if (!active) return;
    let highlighted = null;
    return attachCtrlWheelTabPreview({
      view: window,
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
