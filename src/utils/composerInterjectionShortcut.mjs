import {
  MID_GEN_SEND_MODE_ENTER_QUEUE,
  MID_GEN_SEND_MODE_ENTER_INTERJECT,
  normalizeMidGenerationSendMode,
  detectRuntimePlatform,
  midGenerationModifierLabel,
  resolveMidGenerationEnterAction,
} from "../flops-chat-ui/utils/midGenerationSendShortcut.js";

export {
  MID_GEN_SEND_MODE_ENTER_QUEUE,
  MID_GEN_SEND_MODE_ENTER_INTERJECT,
  normalizeMidGenerationSendMode,
  midGenerationModifierLabel,
  resolveMidGenerationEnterAction,
};

/** Legacy helper: returns "trigger", "consume" for held-key repeats, or null for default enter_queue interject key. */
export function composerInterjectionKeyAction(event, platform = detectRuntimePlatform()) {
  const resolved = resolveMidGenerationEnterAction(event, {
    mode: MID_GEN_SEND_MODE_ENTER_QUEUE,
    platform,
    allowWinAltCompat: true,
  });
  if (!resolved || resolved.intent !== "interject") return null;
  return resolved.action === "consume" ? "consume" : "trigger";
}
