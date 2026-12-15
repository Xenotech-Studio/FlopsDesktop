import {
  MID_GEN_SEND_MODE_ENTER_QUEUE,
  MID_GEN_SEND_MODE_ENTER_INTERJECT,
  MID_GEN_SEND_MODE_BOTH_INTERJECT,
  DEFAULT_MID_GEN_SEND_MODE,
  normalizeMidGenerationSendMode,
  resolveMidGenerationPrimaryAction,
  detectRuntimePlatform,
  midGenerationModifierLabel,
  resolveMidGenerationEnterAction,
} from "../flops-chat-ui/utils/midGenerationSendShortcut.js";

export {
  MID_GEN_SEND_MODE_ENTER_QUEUE,
  MID_GEN_SEND_MODE_ENTER_INTERJECT,
  MID_GEN_SEND_MODE_BOTH_INTERJECT,
  DEFAULT_MID_GEN_SEND_MODE,
  normalizeMidGenerationSendMode,
  resolveMidGenerationPrimaryAction,
  midGenerationModifierLabel,
  resolveMidGenerationEnterAction,
};

/** Helper: returns "trigger", "consume" for held-key repeats, or null when the key triggers interjection under `mode`. */
export function composerInterjectionKeyAction(
  event,
  platform = detectRuntimePlatform(),
  mode = DEFAULT_MID_GEN_SEND_MODE,
) {
  const resolved = resolveMidGenerationEnterAction(event, {
    mode,
    platform,
    allowWinAltCompat: true,
  });
  if (!resolved || resolved.intent !== "interject") return null;
  return resolved.action === "consume" ? "consume" : "trigger";
}
