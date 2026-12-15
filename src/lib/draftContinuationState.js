/**
 * Pure state machine & Slate document helpers for Tab-triggered draft continuation.
 *
 * Designed to fuse cleanly with existing empty-composer reply recommendations:
 * - Never auto-triggers; only starts on explicit Tab when composer is non-empty and caret is at end.
 * - Preserves original Slate document (paragraphs, skill-pill, ref-pill) losslessly while cycling.
 * - Supports 1 primary option or multiple options (cycles options[0..n-1] -> original input -> options[0]).
 * - Hides on user edit and re-surfaces cached options without re-calling the model when user deletes
 *   back to the exact original input state (within the same conversation + tail + authorization).
 */

export const IDLE_DRAFT_CONTINUATION = Object.freeze({
  status: "idle", // "idle" | "loading" | "ready"
  conversationId: "",
  tailKey: "",
  requestSeq: 0,
  baseSignature: "",
  baseText: "",
  baseSkillSlug: null,
  baseRefKeys: [],
  baseDocument: null,
  options: [],
  activeIndex: null,
  activeSignature: "",
  visible: false,
  encrypted: false,
  protected: false,
});

export function computeDraftSignature({ text = "", skillSlug = null, refKeys = [] } = {}) {
  return JSON.stringify([
    typeof text === "string" ? text : "",
    skillSlug ? String(skillSlug) : null,
    Array.isArray(refKeys) ? refKeys.map((k) => String(k || "")) : [],
  ]);
}

export function buildContinuationDraftContext({
  refKeys = [],
  refDataByKey = null,
  pendingAttachments = [],
} = {}) {
  const draftRefs = [];
  if (Array.isArray(refKeys) && refDataByKey && typeof refDataByKey.get === "function") {
    for (const key of refKeys) {
      const ref = refDataByKey.get(key);
      if (!ref || typeof ref !== "object") continue;
      const mention = typeof ref.mention_text === "string" ? ref.mention_text.trim() : "";
      const title = typeof ref.title === "string" ? ref.title.trim() : "";
      const kind = typeof ref.kind === "string" ? ref.kind.trim() : "";
      if (mention || title) {
        draftRefs.push({
          ...(mention ? { mention: mention.slice(0, 160) } : {}),
          ...(title ? { title: title.slice(0, 160) } : {}),
          ...(kind ? { kind: kind.slice(0, 64) } : {}),
        });
      }
      if (draftRefs.length >= 16) break;
    }
  }

  const draftAttachments = [];
  if (Array.isArray(pendingAttachments)) {
    for (const att of pendingAttachments) {
      if (!att || typeof att !== "object" || att.status === "error") continue;
      const name = typeof att.name === "string" ? att.name.trim() : "";
      const kind = typeof att.kind === "string" ? att.kind.trim() : "";
      const mimeType = typeof att.mimeType === "string" ? att.mimeType.trim() : "";
      if (name || kind) {
        draftAttachments.push({
          ...(name ? { name: name.slice(0, 160) } : {}),
          ...(kind ? { kind: kind.slice(0, 32) } : {}),
          ...(mimeType ? { mime_type: mimeType.slice(0, 80) } : {}),
        });
      }
      if (draftAttachments.length >= 16) break;
    }
  }

  return { draftRefs, draftAttachments };
}

function cloneSlateDocument(doc) {
  if (!Array.isArray(doc) || doc.length === 0) {
    return [{ type: "paragraph", children: [{ text: "" }] }];
  }
  return JSON.parse(JSON.stringify(doc));
}

export function appendContinuationToSlateDocument(baseDocument, suffixText = "") {
  const doc = cloneSlateDocument(baseDocument);
  const suffix = typeof suffixText === "string" ? suffixText : "";
  if (!suffix) return doc;
  const lastParagraph = doc[doc.length - 1];
  if (!lastParagraph || !Array.isArray(lastParagraph.children)) {
    doc.push({ type: "paragraph", children: [{ text: suffix }] });
    return doc;
  }
  const kids = lastParagraph.children;
  const lastChild = kids[kids.length - 1];
  if (lastChild && typeof lastChild.text === "string" && !lastChild.type) {
    lastChild.text = `${lastChild.text}${suffix}`;
  } else {
    kids.push({ text: suffix });
  }
  return doc;
}

export function beginDraftContinuationLoading({
  conversationId,
  tailKey,
  requestSeq,
  baseSignature,
  baseText,
  baseSkillSlug = null,
  baseRefKeys = [],
  baseDocument,
}) {
  return {
    status: "loading",
    conversationId: String(conversationId || ""),
    tailKey: String(tailKey || ""),
    requestSeq: Number(requestSeq) || 0,
    baseSignature: String(baseSignature || ""),
    baseText: String(baseText || ""),
    baseSkillSlug: baseSkillSlug ? String(baseSkillSlug) : null,
    baseRefKeys: Array.isArray(baseRefKeys) ? baseRefKeys.map((k) => String(k || "")) : [],
    baseDocument: cloneSlateDocument(baseDocument),
    options: [],
    activeIndex: null,
    activeSignature: "",
    visible: true,
    encrypted: false,
    protected: false,
  };
}

export function resolveDraftContinuationSuccess(
  state,
  {
    conversationId,
    tailKey,
    requestSeq,
    currentSignature,
    options,
    encrypted = false,
    isProtected = false,
  },
) {
  if (
    !state ||
    state.status !== "loading" ||
    state.requestSeq !== requestSeq ||
    state.conversationId !== String(conversationId || "") ||
    state.tailKey !== String(tailKey || "") ||
    state.baseSignature !== String(currentSignature || "")
  ) {
    return state?.status === "loading" && state.requestSeq === requestSeq
      ? IDLE_DRAFT_CONTINUATION
      : state || IDLE_DRAFT_CONTINUATION;
  }
  const validOptions = [];
  const seen = new Set();
  if (Array.isArray(options)) {
    for (const raw of options) {
      if (typeof raw !== "string" || !raw.trim() || /[\r\n]/.test(raw)) continue;
      const key = raw.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      validOptions.push(raw);
    }
  }
  if (validOptions.length === 0) {
    return IDLE_DRAFT_CONTINUATION;
  }
  return {
    ...state,
    status: "ready",
    options: validOptions,
    activeIndex: null,
    visible: true,
    encrypted: Boolean(encrypted),
    protected: Boolean(isProtected),
  };
}

export function cycleDraftContinuation(state) {
  if (!state || state.status !== "ready" || !state.visible || !state.options?.length) {
    return null;
  }
  const current = state.activeIndex;
  let nextIndex;
  if (current === null) {
    nextIndex = 0;
  } else if (current + 1 < state.options.length) {
    nextIndex = current + 1;
  } else {
    nextIndex = null;
  }
  const suffixText = nextIndex === null ? "" : state.options[nextIndex];
  const activeSignature =
    nextIndex === null
      ? ""
      : computeDraftSignature({
          text: `${state.baseText}${suffixText}`,
          skillSlug: state.baseSkillSlug,
          refKeys: state.baseRefKeys,
        });
  return {
    nextState: {
      ...state,
      activeIndex: nextIndex,
      activeSignature,
      visible: true,
    },
    suffixText,
    document: appendContinuationToSlateDocument(state.baseDocument, suffixText),
  };
}

export function revertDraftContinuationPreview(state) {
  if (!state || state.status !== "ready" || state.activeIndex === null) {
    return null;
  }
  return {
    nextState: {
      ...state,
      activeIndex: null,
      activeSignature: "",
      visible: true,
    },
    document: appendContinuationToSlateDocument(state.baseDocument, ""),
  };
}

export function reconcileDraftContinuationOnUserEdit(
  state,
  { currentSignature, isEmpty = false },
) {
  if (!state || state.status === "idle") {
    return { nextState: state || IDLE_DRAFT_CONTINUATION, abortInFlight: false };
  }
  if (state.status === "loading") {
    if (isEmpty || currentSignature !== state.baseSignature) {
      return { nextState: IDLE_DRAFT_CONTINUATION, abortInFlight: true };
    }
    return { nextState: state, abortInFlight: false };
  }
  if (state.status === "ready") {
    // Asynchronous Slate onChange echo (or pure caret movement) while holding the exact active preview:
    // keep the active preview intact instead of treating it as a user edit.
    if (
      !isEmpty &&
      state.activeIndex !== null &&
      state.activeSignature &&
      currentSignature === state.activeSignature
    ) {
      return { nextState: state, abortInFlight: false };
    }
    if (!isEmpty && currentSignature === state.baseSignature) {
      // User deleted/edited back to the exact original input -> re-surface cached options without re-calling model.
      if (state.visible && state.activeIndex === null) {
        return { nextState: state, abortInFlight: false };
      }
      return {
        nextState: {
          ...state,
          activeIndex: null,
          activeSignature: "",
          visible: true,
        },
        abortInFlight: false,
      };
    }
    if (!state.visible && state.activeIndex === null) {
      return { nextState: state, abortInFlight: false };
    }
    return {
      nextState: {
        ...state,
        activeIndex: null,
        activeSignature: "",
        visible: false,
      },
      abortInFlight: false,
    };
  }
  return { nextState: IDLE_DRAFT_CONTINUATION, abortInFlight: false };
}

export function shouldSuppressDraftPersistForContinuation(state) {
  return Boolean(
    state &&
      state.status === "ready" &&
      state.activeIndex !== null &&
      (state.encrypted || state.protected),
  );
}

export function shouldRevertContinuationOnRevoke(state) {
  return Boolean(
    state &&
      state.status === "ready" &&
      state.activeIndex !== null &&
      (state.encrypted || state.protected),
  );
}

export function resolveEffectiveRecommendationDisplay({
  ordinaryOptions = null,
  ordinarySelected = null,
  ordinaryGenerating = false,
  continuationState = IDLE_DRAFT_CONTINUATION,
  composerIsEmpty = true,
  composerSignature = "",
  ordinaryPreviewActive = false,
  continuationEligible = false,
}) {
  if (composerIsEmpty || ordinaryPreviewActive) {
    return {
      mode: "ordinary",
      options: ordinaryOptions,
      selected: ordinarySelected,
      generating: Boolean(ordinaryGenerating),
    };
  }
  if (!continuationEligible || !continuationState) {
    return {
      mode: "none",
      options: null,
      selected: null,
      generating: false,
    };
  }
  if (
    continuationState.status === "loading" &&
    continuationState.baseSignature === composerSignature
  ) {
    return {
      mode: "continuation",
      options: null,
      selected: null,
      generating: true,
    };
  }
  if (
    continuationState.status === "ready" &&
    continuationState.visible &&
    continuationState.options?.length > 0
  ) {
    const selected =
      continuationState.activeIndex !== null
        ? continuationState.options[continuationState.activeIndex] ?? null
        : null;
    return {
      mode: "continuation",
      options: continuationState.options,
      selected,
      generating: false,
    };
  }
  return {
    mode: "none",
    options: null,
    selected: null,
    generating: false,
  };
}
