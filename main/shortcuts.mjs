const action = (id, title, defaultBinding, scope, category, extra = {}) => ({
  id,
  title,
  defaultBinding,
  scope,
  category,
  ...extra,
});
// Keep this module dependency-free: main-process IPC validates the same schema
// as the renderer, and Electron packages it under main/**/*.
export const actions = [
  action("chat.tab.collapse", "折叠当前对话 tab", "Mod+-", "chat", "对话"),
  action("chat.tab.expand", "展开当前对话 tab", "Mod+=", "chat", "对话"),
  action("chat.tab.close", "关闭当前对话 tab", "Mod+W", "chat", "对话", {
    allowInInput: true,
  }),
  action("chat.refresh", "刷新当前对话", "Mod+R", "chat", "对话", {
    allowInInput: true,
  }),
  action("chat.composer.focus", "聚焦当前对话输入框", "Mod+T", "chat", "对话", {
    allowInInput: true,
  }),
  action("chat.tab.previous", "上一个对话", "Nav+ArrowLeft", "chat", "对话", {
    allowInInput: true,
  }),
  action("chat.tab.next", "下一个对话", "Nav+ArrowRight", "chat", "对话", {
    allowInInput: true,
  }),
  ...Array.from({ length: 9 }, (_, i) =>
    action(
      `chat.tab.select.${i + 1}`,
      `切换到第 ${i + 1} 个对话`,
      `Nav+${i + 1}`,
      "chat",
      "对话",
      { allowInInput: true },
    ),
  ),
  // These fixed bindings are handled by the workspace capture listener and
  // browserView mirror. Declare them here for settings and conflict detection.
  ...[
    ["tab.previous", "上一个工作区标签", "ArrowLeft"],
    ["tab.next", "下一个工作区标签", "ArrowRight"],
    ["mode.previous", "上一个工作区模式", "ArrowUp"],
    ["mode.next", "下一个工作区模式", "ArrowDown"],
    ...Array.from({ length: 9 }, (_, i) => [
      `tab.jump.${i + 1}`,
      `直达第 ${i + 1} 个工作区标签`,
      String(i + 1),
    ]),
  ].map(([id, title, key]) =>
    action(`workspace.nav.${id}`, title, `Nav+Shift+${key}`, "chat", "工作区导航", {
      fixedBinding: true,
      ...(id === "mode.previous" ? { macDefaultBinding: "Nav+Shift+," } : {}),
      ...(id === "mode.next" ? { macDefaultBinding: "Nav+Shift+." } : {}),
      macAlternateBindings:
        /^[1-9]$/.test(key) || key === "ArrowLeft" || key === "ArrowRight"
          ? [`Alt+${key}`]
          : id === "mode.previous"
            ? ["Alt+,"]
            : id === "mode.next"
              ? ["Alt+."]
              : [],
      allowInInput: true,
    }),
  ),
  action("workspace.presentation.minimize", "最小化协同编辑器", "", "chat", "工作区导航", {
    macDefaultBinding: "Mod+Shift+-",
    fixedBinding: true,
    allowInInput: true,
  }),
  action("workspace.presentation.restore", "展开协同编辑器", "", "chat", "工作区导航", {
    macDefaultBinding: "Mod+Shift+=",
    fixedBinding: true,
    allowInInput: true,
  }),
  ...Array.from({ length: 3 }, (_, i) =>
    action(
      `workspace.tab.select.${i + 1}`,
      `切换到第 ${i + 1} 个顶部 tab`,
      `F${i + 1}`,
      "global",
      "工作区",
      { allowInInput: true },
    ),
  ),
  ...Array.from({ length: 9 }, (_, i) =>
    action(
      `workspace.project.select.${i + 1}`,
      `切换到第 ${i + 1} 个项目`,
      `EscapeHold+${i + 1}`,
      "global",
      "工作区",
      { allowInInput: true, macDefaultBinding: `CommandBackquoteHold+${i + 1}` },
    ),
  ),
  action(
    "workspace.docs.open",
    "打开 Docs 工作区",
    "EscapeHold+`",
    "global",
    "工作区",
    { allowInInput: true, macDefaultBinding: "Mod+D" },
  ),
  action("app.theme.toggle", "切换亮色 / 暗色", "Mod+F1", "global", "应用", {
    allowInInput: true,
  }),
  action("settings.executor.open", "打开设置 → Executor", "", "global", "应用", {
    allowInInput: true,
    macDefaultBinding: "Mod+Escape",
  }),
];
export const isMac = () =>
  typeof window !== "undefined" &&
  (window.flopsCore?.platform
    ? window.flopsCore.platform === "darwin"
    : /Mac/i.test(globalThis.navigator?.platform || ""));
// Physical positions reserved for the conversation workspace capture handler.
export const isMacWorkspaceFoldChord = (e, mac = isMac()) =>
  mac && !!e?.metaKey && !!e.shiftKey && !e.altKey && !e.ctrlKey &&
  (e.code === "Equal" || e.code === "Minus");
export const isWindowCloseChord = (e, mac = isMac()) => {
  if (!e || e.isComposing || e.keyCode === 229 || e.repeat) return false;
  if (e.altKey || e.shiftKey) return false;
  if (mac ? (!e.metaKey || e.ctrlKey) : (!e.ctrlKey || e.metaKey)) return false;
  return e.code === "KeyW" || String(e.key || "").toLowerCase() === "w";
};
// On Windows/Linux, Ctrl+W inside an xterm terminal is readline werase (^W).
export const isTerminalCloseWordChord = (e, mac = isMac()) =>
  !mac && isWindowCloseChord(e, false) && !!e?.target?.closest?.(".xterm");
export function shouldFallbackCloseWindowOnModW({
  event,
  mac = isMac(),
  blocked = false,
  chatSurfaceActive = false,
  closeTabBinding = "",
}) {
  if (!event || event.defaultPrevented) return false;
  if (!isWindowCloseChord(event, mac)) return false;
  if (blocked) return false;
  if (isTerminalCloseWordChord(event, mac)) return false;
  if (chatSurfaceActive && closeTabBinding) {
    try {
      if (canonical(closeTabBinding, mac) === canonical("Mod+W", mac)) {
        return false;
      }
    } catch {}
  }
  return true;
}
export const isCommandBackquotePress = (e, mac = isMac()) =>
  mac && !e?.isComposing && e?.keyCode !== 229 && !e?.repeat &&
  e?.code === "Backquote" && !!e?.metaKey && !e?.ctrlKey && !e?.altKey;
export const isCommandBackquoteRelease = (e, mac = isMac()) =>
  mac && (e?.code === "Backquote" || e?.key === "Meta");
export const isPlainEscapePress = (e) =>
  !e?.defaultPrevented &&
  !e?.isComposing &&
  e?.keyCode !== 229 &&
  !e?.repeat &&
  e?.key === "Escape" &&
  !e?.metaKey &&
  !e?.ctrlKey &&
  !e?.altKey &&
  !e?.shiftKey;
export const isEscapeRelease = (e) => e?.key === "Escape";
export function createSidebarShortcutController({
  mac = isMac(),
  isOpen,
  isBlocked,
  isProjectJumpConsumed = () => false,
  onOpen,
  onClose,
  onDoubleEscClose,
  onArm,
  now = Date.now,
}) {
  let escHeld = false;
  let commandBackquoteHeld = false;
  let lastEscOpenAt = 0;
  // Snapshot modal/claim state at capture time for plain Escape. If an
  // aria-modal dialog without delayed useEscClaim unmounts synchronously in a
  // target/document handler before window bubble, we still yield on that press.
  const blockedEvents = new WeakSet();

  const onCaptureKeyDown = (e) => {
    if (e?.key === "Escape" && !e?.metaKey && !e?.ctrlKey && !e?.altKey && !e?.shiftKey) {
      if (isBlocked?.()) blockedEvents.add(e);
    }
    if (!mac || !isCommandBackquotePress(e, true)) return;
    if (isBlocked?.()) return;
    e.preventDefault?.();
    e.stopPropagation?.();
    commandBackquoteHeld = true;
    if (!isOpen?.()) onArm?.(e);
  };

  const onCaptureKeyUp = (e) => {
    if (!mac || !isCommandBackquoteRelease(e, true)) return;
    if (!commandBackquoteHeld) return;
    commandBackquoteHeld = false;
    if (isProjectJumpConsumed?.()) return;
    if (isOpen?.()) onClose?.();
    else {
      lastEscOpenAt = 0;
      onOpen?.();
    }
  };

  const onBubbleKeyDown = (e) => {
    if (!isPlainEscapePress(e)) return;
    if (blockedEvents.has(e) || isBlocked?.()) return;
    if (isOpen?.()) {
      e.preventDefault?.();
      e.stopPropagation?.();
      onClose?.();
      if (now() - lastEscOpenAt < 500) onDoubleEscClose?.();
      return;
    }
    e.preventDefault?.();
    e.stopPropagation?.();
    escHeld = true;
    onArm?.(e);
  };

  const onBubbleKeyUp = (e) => {
    if (!isEscapeRelease(e) || !escHeld) return;
    escHeld = false;
    if (!mac && isProjectJumpConsumed?.()) return;
    onOpen?.();
    lastEscOpenAt = now();
  };

  const clear = () => {
    escHeld = false;
    commandBackquoteHeld = false;
  };

  const openForFind = () => {
    if (isOpen?.()) return;
    lastEscOpenAt = 0;
    onArm?.();
    onOpen?.();
  };

  const closeForFind = () => {
    if (!isOpen?.()) return;
    lastEscOpenAt = 0;
    onClose?.();
  };

  return {
    openForFind,
    closeForFind,
    onCaptureKeyDown,
    onCaptureKeyUp,
    onBubbleKeyDown,
    onBubbleKeyUp,
    clear,
  };
}
export function isSidebarSearchFocused({ isOpen, searchInput, activeElement, eventTarget }) {
  if (!isOpen || !searchInput) return false;
  return activeElement === searchInput || eventTarget === searchInput;
}
export function resolveSidebarFindAction({ isOpen, searchInput, activeElement, eventTarget }) {
  if (!isOpen) return "open";
  if (isSidebarSearchFocused({ isOpen, searchInput, activeElement, eventTarget })) return "close";
  return "focus";
}
export function mountSidebarFindShortcut(target, { platform, isBlocked, isOwnedEvent, onFind }) {
  if (platform !== "darwin" && platform !== "win32") return () => {};
  const mac = platform === "darwin";
  let composing = false;
  const eligibleEvents = new WeakSet();
  const startComposition = () => { composing = true; };
  const endComposition = () => { composing = false; };

  const onBubbleKeyDown = (event) => {
    if (!eligibleEvents.delete(event) || event.defaultPrevented || isBlocked()) return;
    event.preventDefault();
    if (!event.repeat) onFind(event);
  };
  const onCaptureKeyDown = (event) => {
    if (event.key?.toLowerCase() !== "f" || event.altKey || event.shiftKey ||
        (mac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) ||
        composing || event.isComposing || event.keyCode === 229 || isBlocked()) return;
    if (isOwnedEvent?.(event)) {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) onFind(event);
      return;
    }
    eligibleEvents.add(event);
    // Run after existing bubble handlers, including workspace Find handlers
    // registered on window.
    target.removeEventListener("keydown", onBubbleKeyDown);
    target.addEventListener("keydown", onBubbleKeyDown);
  };

  target.addEventListener("keydown", onCaptureKeyDown, true);
  target.addEventListener("compositionstart", startComposition, true);
  target.addEventListener("compositionend", endComposition, true);
  target.addEventListener("blur", endComposition);
  return () => {
    target.removeEventListener("keydown", onCaptureKeyDown, true);
    target.removeEventListener("keydown", onBubbleKeyDown);
    target.removeEventListener("compositionstart", startComposition, true);
    target.removeEventListener("compositionend", endComposition, true);
    target.removeEventListener("blur", endComposition);
  };
}
export const isMacCatalogDrawerShortcut = (e, mac = isMac()) =>
  mac && !e?.isComposing && e?.keyCode !== 229 && !e?.repeat &&
  !!e?.altKey && !e?.metaKey && !e?.ctrlKey &&
  (e?.code === "Backquote" || (!e?.shiftKey && (e?.code === "Tab" || e?.key === "Tab")));
export function conversationCollapseMutation(rows, id, collapsed) {
  const row = rows.find((item) => item.id === id);
  if (!row) return null;
  const next = typeof collapsed === "boolean" ? collapsed : !row.collapsed;
  return !!row.collapsed === next
    ? null
    : { op: "set_collapsed", id, collapsed: next };
}
export function canonical(binding, mac = isMac()) {
  return binding
    .trim()
    .split(/\s+/)
    .map((stroke) => {
      const parts = stroke
        .replace(/^Nav\+/, mac ? "Meta+" : "Alt+")
        .replace(/Mod/g, mac ? "Meta" : "Ctrl")
        .split("+");
      const key = parts.pop().toLowerCase();
      if (
        !/^(?:[a-z0-9`=\-.,/;\[\]\\']|f(?:[1-9]|1[0-2])|arrow(?:left|right|up|down)|escape|enter|space|tab|backspace|delete|home|end|pageup|pagedown)$/.test(
          key,
        )
      )
        throw new Error("不支持的按键");
      if (
        parts.some(
          (p) => !["EscapeHold", "CommandBackquoteHold", "Meta", "Ctrl", "Alt", "Shift"].includes(p),
        ) ||
        new Set(parts).size !== parts.length
      )
        throw new Error("无效修饰键");
      return ["EscapeHold", "CommandBackquoteHold", "Meta", "Ctrl", "Alt", "Shift"]
        .filter((p) => parts.includes(p))
        .concat(key)
        .join("+");
    })
    .join(" ");
}
// Printable punctuation bindings name the unshifted physical key. Letters
// remain layout-aware; canonical() handles Shift/Caps Lock case differences.
const punctuationCodes = {
  Backquote: "`", Minus: "-", Equal: "=", BracketLeft: "[",
  BracketRight: "]", Backslash: "\\", Semicolon: ";", Quote: "'",
  Comma: ",", Period: ".", Slash: "/",
};
const shiftedKeys = Object.fromEntries(
  [...'~!@#$%^&*()_+{}|:"<>?'].map((key, i) =>
    [key, [..."`1234567890-=[]\\;',./"][i]]),
);
export function eventBinding(e, mac = isMac()) {
  if (["Control", "Meta", "Alt", "Shift"].includes(e.key)) return "";
  let key = e.key === " " ? "Space" : e.key;
  if (key !== "+" && key !== "=" && /^(Digit|Numpad)[0-9]$/.test(e.code || ""))
    key = e.code.slice(-1);
  // Accept the printed plus sign on layouts where it is not on Equal.
  if (key === "+" || key === "=") key = "=";
  else key = punctuationCodes[e.code] || (e.shiftKey && shiftedKeys[key]) || key;
  const binding = [
    e.metaKey && (mac ? "Mod" : "Meta"),
    e.ctrlKey && (mac ? "Ctrl" : "Mod"),
    e.altKey && "Alt",
    e.shiftKey && "Shift",
    key,
  ]
    .filter(Boolean)
    .join("+");
  try {
    canonical(binding, mac);
    return binding;
  } catch {
    return "";
  }
}
export const reserved = (binding) =>
  [false, true].some((mac) =>
    binding
      .split(/\s+/)
      .some(
        (s) =>
          /^(Meta|Ctrl)\+(?:Shift\+)?[cvxqza]$/.test(canonical(s, mac)) ||
          [
            "Meta+Shift+r",
            "Ctrl+Shift+r",
            "Ctrl+Shift+i",
            "Meta+Alt+i",
            "Meta+Shift+i",
            "f12",
          ].includes(canonical(s, mac)),
      ),
  );
export function validateOverrides(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("键位必须是 JSON 对象");
  const out = {};
  for (const [id, binding] of Object.entries(value)) {
    if (
      !actions.some((a) => a.id === id) ||
      typeof binding !== "string" ||
      binding.length > 100
    )
      throw new Error(`无效动作或键位：${id}`);
    if (actions.find((a) => a.id === id)?.fixedBinding)
      throw new Error(`工作区导航键位固定：${id}`);
    if (binding) {
      if (binding.trim().split(/\s+/).length > 2)
        throw new Error("最多支持两段快捷键");
      canonical(binding);
      if (reserved(binding)) throw new Error("系统保留键不可使用");
    }
    out[id] = binding;
  }
  return out;
}
export function actionBindings(a, binding = a.defaultBinding, mac = isMac()) {
  return [binding, ...(mac ? a.macAlternateBindings || [] : [])].filter(Boolean);
}
export function defaultBindingFor(a, mac = isMac()) {
  return mac && Object.hasOwn(a, "macDefaultBinding") ? a.macDefaultBinding : a.defaultBinding;
}

export function formatBinding(binding) {
  return (
    binding
      .replace(/EscapeHold/g, "Esc（按住）")
      .replace(/CommandBackquoteHold/g, "Command `（按住）")
      .replace(/Nav/g, isMac() ? "Command" : "Alt")
      .replace(/Mod/g, isMac() ? "Command" : "Ctrl")
      .replace(/Alt/g, isMac() ? "Option" : "Alt")
      .replace(/Shift/g, "⇧")
      .replace(/\+/g, " ") || "未设置"
  );
}
export function createDispatcher({
  getBinding,
  mac = isMac(),
  now = Date.now,
}) {
  const handlers = new Map(),
    scopes = ["global"];
  let pending = null,
    escapeAt = null,
    commandBackquoteAt = null;
  return {
    register(id, run, enabled = () => true) {
      const entry = { run, enabled };
      handlers.set(id, entry);
      return () => {
        if (handlers.get(id) === entry) handlers.delete(id);
      };
    },
    pushScope(scope) {
      scopes.push(scope);
      return () => {
        const i = scopes.lastIndexOf(scope);
        if (i > 0) scopes.splice(i, 1);
      };
    },
    setEscapeHeld(held) {
      escapeAt = held ? now() : null;
      pending = null;
    },
    setCommandBackquoteHeld(held) {
      commandBackquoteAt = held ? now() : null;
      pending = null;
    },
    clear() {
      pending = null;
      escapeAt = null;
      commandBackquoteAt = null;
    },
    dispatch(e) {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        e.keyCode === 229 ||
        e.repeat ||
        scopes.at(-1) === "recording"
      )
        return false;
      // The conversation capture handler owns these physical keys. Never fall
      // back to the unshifted conversation-tab bindings when it has no action.
      if (isMacWorkspaceFoldChord(e, mac)) {
        pending = null;
        return false;
      }
      if (isTerminalCloseWordChord(e, mac)) {
        pending = null;
        return false;
      }
      const raw = eventBinding(e, mac);
      if (!raw) return false;
      // Fixed workspace aliases belong to the capture handler, even if an old
      // imported keymap assigns the same chord to another action.
      if (mac && actions.some(a => a.fixedBinding &&
          a.macAlternateBindings?.some(b => canonical(b, mac) === canonical(raw, mac)))) {
        pending = null;
        return false;
      }
      const held = escapeAt !== null && now() - escapeAt <= 5000;
      const commandBackquoteHeld = mac && commandBackquoteAt !== null && now() - commandBackquoteAt <= 5000;
      const rawCanonical = canonical(raw, mac);
      const stroke = commandBackquoteHeld
        ? `CommandBackquoteHold+${rawCanonical.split("+").filter((part) => part !== "Meta" && part !== "Shift").join("+")}`
        : canonical((held ? "EscapeHold+" : "") + raw, mac),
        input = !!e.target?.closest?.(
          'input,textarea,select,[contenteditable]:not([contenteditable="false"]),.cm-editor,.xterm',
        );
      if (pending && now() - pending.at > 1500) pending = null;
      const candidates = actions
        .filter(
          (a) =>
            a.enabled !== false &&
            handlers.get(a.id)?.enabled() &&
            (a.scope === "global" || scopes.includes(a.scope)) &&
            (!input ||
              (a.allowInInput &&
                (e.metaKey ||
                  e.ctrlKey ||
                  e.altKey ||
                  /^F\d+$/i.test(e.key) ||
                  held ||
                  commandBackquoteHeld ||
                  pending))),
        )
        .sort(
          (a, b) => scopes.lastIndexOf(b.scope) - scopes.lastIndexOf(a.scope),
        );
      const find = (sequence) =>
        candidates.filter((a) => {
          const b = getBinding(a.id);
          if (!b) return false;
          const c = canonical(b, mac);
          return c === sequence || c.startsWith(sequence + " ");
        });
      // Prefer explicit Shift shortcuts. For printable punctuation only, allow
      // Shift to produce the upper symbol of an unshifted physical-key binding.
      // Keep letters/digits strict so Ctrl+Shift+J never invokes Ctrl+J.
      const findStroke = (prefix) => {
        const exact = prefix + stroke;
        const matches = find(exact);
        if (matches.length) return { sequence: exact, matches };
        if (e.shiftKey && Object.values(punctuationCodes).includes(stroke.split("+").at(-1))) {
          const fallback = prefix + stroke.replace(/Shift\+/, "");
          return { sequence: fallback, matches: find(fallback) };
        }
        return { sequence: exact, matches };
      };
      let { sequence, matches } = findStroke(pending ? pending.stroke + " " : "");
      if (!matches.length && pending) {
        pending = null;
        ({ sequence, matches } = findStroke(""));
      }
      if (!matches.length) return false;
      e.preventDefault();
      e.stopPropagation?.();
      const complete = matches.find(
        (a) => canonical(getBinding(a.id), mac) === sequence,
      );
      if (complete) {
        pending = null;
        handlers.get(complete.id).run(e);
      } else pending = { stroke: sequence, at: now() };
      return true;
    },
  };
}
