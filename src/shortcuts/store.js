import { mountBrowserNavigationKeys } from "./browserNavigationKeys.js";
import { useEffect, useSyncExternalStore } from "react";
import { actions, createDispatcher, defaultBindingFor, validateOverrides } from "./core.mjs";
import {
  isEscClaimActive,
  hasVisibleAriaModal,
} from "../lib/escClaimRegistry.js";
import { consumeActiveTabPreviewEscape } from "../lib/commandWheelTabPreview.mjs";
import { mountGlobalTabFocusNavigation } from "../lib/globalTabFocusNav.mjs";
let overrides = {},
  api,
  ready = false,
  loadError = "",
  revision = 0;
const listeners = new Set();
const emit = () => {
  revision++;
  listeners.forEach((fn) => fn());
};
export const getBinding = (id) =>
  overrides[id] ?? defaultBindingFor(actions.find((a) => a.id === id) || {}) ?? "";
export function subscribeKeymap(fn) {
  if (typeof fn !== "function") return () => {};
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export const dispatcher = createDispatcher({ getBinding });
export function useKeymap() {
  useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => revision,
  );
  return { overrides, ready, getBinding, loadError };
}
export async function saveKeymap(next) {
  const valid = validateOverrides(next);
  if (!api?.setKeymap) throw new Error("快捷键存储尚未连接");
  const result = await api.setKeymap({ overrides: valid });
  overrides = validateOverrides(result.overrides);
  loadError = "";
  dispatcher.clear();
  emit();
}
export function useShortcut(id, run, enabled = true) {
  useEffect(
    () => dispatcher.register(id, run, () => enabled),
    [id, run, enabled],
  );
}
export function useShortcutScope(scope, enabled = true) {
  useEffect(
    () => (enabled ? dispatcher.pushScope(scope) : undefined),
    [scope, enabled],
  );
}
export function useShortcutHost(coreApi) {
  useEffect(() => {
    api = coreApi;
    let alive = true;
    coreApi
      ?.getKeymap?.()
      .then((res) => {
        if (alive) {
          overrides = validateOverrides(res.overrides || {});
          ready = true;
          emit();
        }
      })
      .catch((error) => {
        if (alive) {
          overrides = {};
          ready = true;
          loadError = `无法读取已保存的快捷键，暂用默认值：${error.message}`;
          emit();
        }
      });
    const unmountBrowserKeys = mountBrowserNavigationKeys(coreApi?.browser);
    const unmountGlobalTabNav = mountGlobalTabFocusNavigation({
      win: window,
      doc: document,
      getBinding,
      subscribeKeymap,
      isBlocked: () =>
        isEscClaimActive() ||
        hasVisibleAriaModal() ||
        Boolean(document.querySelector("dialog:modal")),
    });
    const onKey = (e) => {
        const cocoderOwnsCommandD = /Mac/i.test(globalThis.navigator?.platform || "") &&
          e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey &&
          String(e.key || "").toLowerCase() === "d" &&
          e.target?.closest?.(".left-pane-cocoder .cm-editor");
        if (cocoderOwnsCommandD) return;
        if (consumeActiveTabPreviewEscape(e)) return;
        if (ready && !isEscClaimActive() && !hasVisibleAriaModal())
          dispatcher.dispatch(e);
      },
      clear = () => dispatcher.clear();
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", clear);
    return () => {
      unmountGlobalTabNav();
      unmountBrowserKeys();
      alive = false;
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", clear);
    };
  }, [coreApi]);
}
