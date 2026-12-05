import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { LS_KEYS, lsGet, lsSubscribe } from "../lib/localSettings.js";
import { attachTrackpadTabSwipe } from "../lib/trackpadTabSwipe.mjs";
import "./trackpad-tab-swipe.css";

export const trackpadTabSwipeSupported = () => window.flopsNativeScroll?.available === true;
const readEnabled = () => trackpadTabSwipeSupported() && lsGet(LS_KEYS.trackpadTabSwipeV1, false) === true;

export function useTrackpadTabSwipeEnabled() {
  return useSyncExternalStore(lsSubscribe, readEnabled);
}

function isVisiblePreview(element, { checkHit = true } = {}) {
  if (document.visibilityState !== "visible" ||
      !element?.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
  const rect = element.getBoundingClientRect();
  if (!rect.width || !rect.height || rect.left < 0 || rect.top < 0 ||
      rect.right > window.innerWidth || rect.bottom > window.innerHeight) return false;

  for (let parent = element.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(parent);
    const bounds = parent.getBoundingClientRect();
    const left = bounds.left + parent.clientLeft;
    const top = bounds.top + parent.clientTop;
    if (overflowX !== "visible" && (rect.left < left - 1 || rect.right > left + parent.clientWidth + 1)) return false;
    if (overflowY !== "visible" && (rect.top < top - 1 || rect.bottom > top + parent.clientHeight + 1)) return false;
  }
  return !checkHit || element.contains(document.elementFromPoint(
    rect.left + rect.width / 2, rect.top + rect.height / 2,
  ));
}

export function useTrackpadTabSwipe(active, { read, locate, commit }) {
  const enabled = useTrackpadTabSwipeEnabled();
  const latest = useRef({ read, locate, commit });
  useLayoutEffect(() => {
    latest.current = { read, locate, commit };
  }, [read, locate, commit]);

  useLayoutEffect(() => {
    if (!enabled || !active) return;
    let highlighted = null;
    let caption = null;
    let frame = 0;
    return attachTrackpadTabSwipe({
      view: window,
      bridge: window.flopsNativeScroll,
      read: () => latest.current.read(),
      commit: item => latest.current.commit(item),
      preview: (item, markPresented) => {
        cancelAnimationFrame(frame);
        frame = 0;
        highlighted?.removeAttribute("data-trackpad-preview");
        caption?.remove();
        caption = null;
        const anchor = item && latest.current.locate(item);
        highlighted = anchor?.element ?? null;
        if (!highlighted) return;
        highlighted.setAttribute("data-trackpad-preview", "");
        highlighted.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
        if (anchor.label) {
          caption = document.createElement("span");
          caption.className = "trackpad-tab-swipe-caption";
          caption.textContent = anchor.label;
          const rect = highlighted.getBoundingClientRect();
          caption.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - 248))}px`;
          caption.style.top = `${rect.bottom + 4}px`;
          document.body.append(caption);
        }
        const element = highlighted;
        const label = caption;
        const visible = () => element.hasAttribute("data-trackpad-preview") &&
          getComputedStyle(element).outlineStyle === "solid" && isVisiblePreview(element) &&
          (!label || isVisiblePreview(label, { checkHit: false }));
        // rAF runs before paint. The second callback allows one visible frame between
        // applying the preview and making it eligible for a subsequent Ended event.
        frame = requestAnimationFrame(() => {
          if (!visible()) return;
          frame = requestAnimationFrame(() => {
            frame = 0;
            if (visible()) markPresented(visible);
          });
        });
      },
    });
  }, [active, enabled]);
}
