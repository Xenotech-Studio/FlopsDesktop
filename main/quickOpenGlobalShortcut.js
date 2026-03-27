/**
 * 全局「新开对话」快捷键：主键可配置，另固定尝试注册备用键 Control+Shift+G（与主键相同时跳过）。
 */

const DEFAULT_PRIMARY = "Shift+Space";
const SECONDARY = "Control+Shift+G";

/** @type {string[]} */
let registered = [];

/** @type {{ primary: string, primaryRegistered: boolean, secondaryRegistered: boolean }} */
let lastSummary = {
  primary: DEFAULT_PRIMARY,
  primaryRegistered: false,
  secondaryRegistered: false,
};

function resolvePrimaryFromSettings(s) {
  const raw = s && s.quickOpenGlobalPrimaryAccelerator;
  if (typeof raw !== "string") return DEFAULT_PRIMARY;
  const t = raw.trim();
  if (!t || t.length > 120) return DEFAULT_PRIMARY;
  return t;
}

function unregisterAll(globalShortcut) {
  for (const a of registered) {
    try {
      globalShortcut.unregister(a);
    } catch (_e) {}
  }
  registered = [];
}

/** @param {{ readWindowCloseSetting: () => object }} settings */
function registerQuickOpenGlobalShortcuts(globalShortcut, settings, onTrigger) {
  unregisterAll(globalShortcut);
  const s = settings.readWindowCloseSetting();
  const primary = resolvePrimaryFromSettings(s);
  const list = [primary];
  if (primary !== SECONDARY) list.push(SECONDARY);
  let primaryRegistered = false;
  let secondaryRegistered = false;
  for (let i = 0; i < list.length; i += 1) {
    const accelerator = list[i];
    const isPrimary = i === 0;
    try {
      const ok = globalShortcut.register(accelerator, onTrigger);
      if (ok) {
        registered.push(accelerator);
        if (isPrimary) primaryRegistered = true;
        else secondaryRegistered = true;
      } else {
        console.warn(
          `[FlopsDesktop] Global shortcut not registered: ${accelerator} (may be reserved by the OS or in use)`,
        );
      }
    } catch (err) {
      console.warn(`[FlopsDesktop] Global shortcut register error (${accelerator}):`, err?.message || err);
    }
  }
  lastSummary = { primary, primaryRegistered, secondaryRegistered };
  return lastSummary;
}

function getRegistrationSummary() {
  return {
    primary: lastSummary.primary,
    primaryRegistered: lastSummary.primaryRegistered,
    secondaryRegistered: lastSummary.secondaryRegistered,
    secondaryAccelerator: SECONDARY,
  };
}

function normalizePrimaryInput(raw) {
  if (typeof raw !== "string") return { ok: true, value: DEFAULT_PRIMARY };
  const t = raw.trim();
  if (!t) return { ok: true, value: DEFAULT_PRIMARY };
  if (t.length > 120) return { ok: false, error: "快捷键字符串过长" };
  return { ok: true, value: t };
}

module.exports = {
  DEFAULT_PRIMARY,
  SECONDARY,
  resolvePrimaryFromSettings,
  registerQuickOpenGlobalShortcuts,
  unregisterAll,
  getRegistrationSummary,
  normalizePrimaryInput,
};
