import { useRef, useState } from "react";

export const SPEED_MODES = ["fast", "ultrafast"];

/** Extract optional model_speed_modes map from /api/models/config; null means missing/unloaded. */
export function extractModelSpeedModes(config) {
  const raw = config?.model_speed_modes;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw;
}

/**
 * Look up supported speed modes strictly by full model ID (`<owner>:<market_id>`).
 * Returns:
 *  - `undefined` when catalog is missing or not loaded yet for the current session
 *  - `string[]` (subset of `['fast', 'ultrafast']`) when catalog is loaded
 */
export function speedModesForModel(modelSpeedModesMap, fullModelId) {
  if (!modelSpeedModesMap || typeof modelSpeedModesMap !== "object" || Array.isArray(modelSpeedModesMap)) {
    return undefined;
  }
  const id = typeof fullModelId === "string" ? fullModelId.trim() : "";
  if (!id) return [];
  if (!Object.prototype.hasOwnProperty.call(modelSpeedModesMap, id)) return [];
  const raw = modelSpeedModesMap[id];
  if (!Array.isArray(raw)) return [];
  return SPEED_MODES.filter((mode) => raw.includes(mode));
}

export function normalizeSavedSpeedPreference(value) {
  return value === "fast" || value === "ultrafast" ? value : null;
}

/**
 * Resolve effective outbound speed preference.
 * Fail-closed: missing/unloaded catalog (`options` not an array) or unsupported tier
 * NEVER emits `speed_preference` (returns `value: null`).
 * Only emits `fallbackFrom` when catalog IS loaded and a previously saved non-standard
 * tier is no longer supported by this full model.
 */
export function resolveSpeedPreference(saved, options) {
  const normalizedSaved = normalizeSavedSpeedPreference(saved);
  if (!Array.isArray(options)) {
    return { value: null, fallbackFrom: null, options: [] };
  }
  const supported = SPEED_MODES.filter((mode) => options.includes(mode));
  if (!normalizedSaved) {
    return { value: null, fallbackFrom: null, options: supported };
  }
  if (supported.includes(normalizedSaved)) {
    return { value: normalizedSaved, fallbackFrom: null, options: supported };
  }
  return { value: null, fallbackFrom: normalizedSaved, options: supported };
}

export function speedPreferenceKey(session, conversationId, model) {
  const server = String(session?.server_base_url || "").replace(/\/+$/, "");
  const user = String(session?.user_id ?? "");
  const fullModel = typeof model === "string" ? model.trim() : "";
  if (!server || !user || !conversationId || !fullModel) return null;
  return `chat.speedPreference.${JSON.stringify([server, user, String(conversationId), fullModel])}`;
}

/**
 * Mirrors useThinkingStrength persistence via window.localSettings, strictly scoped to
 * `[server_base_url, user_id, conversationId, fullModelId]`. No cross-account defaults.
 */
export function useSpeedPreference({ session, conversationId, model, options }) {
  const fullModel = typeof model === "string" ? model.trim() : "";
  const key = speedPreferenceKey(session, conversationId, fullModel);
  const scope = JSON.stringify([session?.server_base_url, session?.user_id, conversationId, fullModel]);
  const choiceRef = useRef(null);
  const [, refresh] = useState(0);
  const choice = choiceRef.current;
  const settings = typeof window === "undefined" ? null : window.localSettings;
  const rawSaved = key && settings ? settings.get(key) : (choice?.scope === scope ? choice.value : null);
  const { value, fallbackFrom } = resolveSpeedPreference(typeof rawSaved === "string" ? rawSaved : null, options);

  const persist = (targetKey, mode) => {
    if (targetKey && settings) {
      settings.set(targetKey, mode);
      settings.flush?.();
    }
  };

  const select = (mode) => {
    const target = mode === null || mode === "" || mode === "standard"
      ? null
      : normalizeSavedSpeedPreference(mode);
    if (target !== null) {
      if (!Array.isArray(options) || !options.includes(target)) return;
      persist(key, target);
      choiceRef.current = { scope, value: target };
      refresh((version) => version + 1);
      return;
    }
    if (key && settings && settings.get(key) != null) {
      persist(key, null);
    }
    choiceRef.current = { scope, value: null };
    refresh((version) => version + 1);
  };

  const adoptConversation = (id) => {
    const explicit = choiceRef.current;
    if (conversationId || explicit?.scope !== scope) return;
    if (explicit.value === "fast" || explicit.value === "ultrafast") {
      persist(speedPreferenceKey(session, id, fullModel), explicit.value);
    }
  };

  return [value, select, adoptConversation, fallbackFrom];
}
