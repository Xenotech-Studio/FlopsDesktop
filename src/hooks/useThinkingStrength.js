import { useRef, useState } from "react";

const DEFAULT_PRIORITY = ["adaptive", "medium", "high", "low", "enabled"];

/** Only explicit choices are stored. Missing catalogue entries are unknown, not unsupported. */
export function resolveThinkingStrength(saved, options) {
  if (!Array.isArray(options)) return saved || null;
  if (saved && options.includes(saved)) return saved;
  return DEFAULT_PRIORITY.find((strength) => options.includes(strength)) || null;
}

export function thinkingStrengthKey(session, conversationId, model) {
  const server = String(session?.server_base_url || "").replace(/\/+$/, "");
  const user = String(session?.user_id ?? "");
  if (!server || !user || !conversationId || !model) return null;
  return `chat.thinkingStrength.${JSON.stringify([server, user, String(conversationId), model])}`;
}

/** Desktop preload hydrates this mirror before React mounts; no localStorage fallback. */
export function useThinkingStrength({ session, conversationId, model, options }) {
  const key = thinkingStrengthKey(session, conversationId, model);
  const scope = JSON.stringify([session?.server_base_url, session?.user_id, conversationId, model]);
  const choiceRef = useRef(null);
  const [, refresh] = useState(0);
  const choice = choiceRef.current;
  const settings = typeof window === "undefined" ? null : window.localSettings;
  const saved = (key && settings?.get(key)) || (choice?.scope === scope ? choice.value : null);
  const value = resolveThinkingStrength(typeof saved === "string" ? saved : null, options);
  const persist = (targetKey, strength) => {
    if (targetKey && settings) {
      settings.set(targetKey, strength);
      // Flush this explicit preference immediately, including a Cmd+R within the debounce window.
      settings.flush?.();
    }
  };
  const select = (strength) => {
    if (!Array.isArray(options) || !options.includes(strength)) return;
    persist(key, strength);
    // Welcome choices stay in this mount until the server assigns this panel a conversation.
    choiceRef.current = { scope, value: strength };
    refresh((version) => version + 1);
  };
  const adoptConversation = (id) => {
    const explicit = choiceRef.current;
    if (conversationId || explicit?.scope !== scope) return;
    persist(thinkingStrengthKey(session, id, model), explicit.value);
  };
  return [value, select, adoptConversation];
}
