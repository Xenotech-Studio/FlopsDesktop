import { normalizeCocoderLayout } from "../cocoder-ui-core/lib/cocoderIdentity.js";
import { isGitTabKey } from "../cocoder-ui-core/lib/cocoderGitTab.js";
import { isLensTabKey } from "../cocoder-ui-core/lib/cocoderLensTab.js";
import { splitCocoderPrefKeys } from "../cocoder-ui-core/lib/cocoderLayoutPrefs.js";
import { isTerminalKey } from "../cocoder-ui-core/lib/cocoderTerminal.js";

const KNOWN_MODES = ["cowriter", "coplanner", "cocoder", "cobrowser"];

function normStringList(arr) {
  return [
    ...new Set(
      (Array.isArray(arr) ? arr : [])
        .map((x) => String(x || "").trim())
        .filter(Boolean),
    ),
  ];
}

function pickActive(raw, ids) {
  const a = String(raw || "").trim();
  return a && ids.includes(a) ? a : ids[0] || null;
}

function hasRealCocoderRoot(ids) {
  return ids.some((id) => id !== "cocoder" && String(id).includes(":"));
}

function resolveCocoderWidthHint(slot) {
  const rawOpen = normStringList(slot?.open_files);
  const { keys } = splitCocoderPrefKeys(rawOpen);
  const files = keys.filter((k) => !isTerminalKey(k));
  const activeFile = files.length ? pickActive(slot?.active_file, files) : null;
  const isWide = Boolean(activeFile && (isGitTabKey(activeFile) || isLensTabKey(activeFile)));
  return {
    widthBucket: isWide ? "flowbase" : "",
    docKind: isWide ? "flowbase" : "",
  };
}

function buildHintForMode(mode, slot, { readDocType } = {}) {
  if (mode === "cowriter") {
    const ids = normStringList(slot?.doc_ids);
    if (ids.length === 0) return null;
    const activeDocId = pickActive(slot?.active_doc_id, ids);
    const rawType = typeof readDocType === "function" && activeDocId ? readDocType(activeDocId) : "";
    const docKind = String(rawType || "").trim();
    const isFlowbase = docKind === "flowbase";
    return {
      mode: "cowriter",
      widthBucket: isFlowbase ? "flowbase" : "",
      docKind: isFlowbase ? "flowbase" : docKind,
      supportsWideTree: true,
      sidebarAriaLabel: "外置文档目录",
      skeletonVariant: "doc",
    };
  }
  if (mode === "coplanner") {
    const ids = normStringList(slot?.project_ids);
    if (ids.length === 0) return null;
    return {
      mode: "coplanner",
      widthBucket: "xwide",
      docKind: "flowbase",
      supportsWideTree: true,
      sidebarAriaLabel: "项目目录",
      skeletonVariant: "planner",
    };
  }
  if (mode === "cocoder") {
    const ids = normStringList(slot?.project_ids);
    if (!hasRealCocoderRoot(ids)) return null;
    const { widthBucket, docKind } = resolveCocoderWidthHint(slot);
    return {
      mode: "cocoder",
      widthBucket,
      docKind,
      supportsWideTree: true,
      sidebarAriaLabel: "代码目录",
      skeletonVariant: "code",
    };
  }
  if (mode === "cobrowser") {
    if (!slot || typeof slot !== "object" || slot.open === false) return null;
    return {
      mode: "cobrowser",
      widthBucket: "xwide",
      docKind: "flowbase",
      supportsWideTree: false,
      sidebarAriaLabel: "",
      skeletonVariant: "browser",
    };
  }
  return null;
}

/**
 * Derive the outer first-screen boot skeleton layout hint from already-known
 * `cowriter_layout` metadata (bucketed or legacy single-slot).
 *
 * Fail-closed: unknown, empty, or missing layout state returns `null` so the
 * UI never guesses a workspace pane that may not exist.
 */
export function resolveBootWorkspaceHint(initialCowriterLayout, options = {}) {
  if (!initialCowriterLayout || typeof initialCowriterLayout !== "object") return null;
  const layout = normalizeCocoderLayout(initialCowriterLayout);
  if (!layout || typeof layout !== "object") return null;

  const rawLayoutMode = typeof layout.layout_mode === "string" ? layout.layout_mode.trim().toLowerCase() : "";
  if (rawLayoutMode) {
    if (!KNOWN_MODES.includes(rawLayoutMode)) return null;
    return buildHintForMode(rawLayoutMode, layout, options);
  }

  const cwHint = buildHintForMode("cowriter", layout.cowriter, options);
  const cpHint = buildHintForMode("coplanner", layout.coplanner, options);
  const ccHint = buildHintForMode("cocoder", layout.cocoder, options);
  const cbHint = buildHintForMode("cobrowser", layout.cobrowser, options);
  const hintByMode = {
    cowriter: cwHint,
    coplanner: cpHint,
    cocoder: ccHint,
    cobrowser: cbHint,
  };

  const activeMode = String(layout.active_mode || "").trim().toLowerCase();
  if (KNOWN_MODES.includes(activeMode) && hintByMode[activeMode]) {
    return hintByMode[activeMode];
  }
  // Mirror applyCowriterLayoutFromServerPayload fallback when active_mode is default/empty
  // but another known bucket is still open. Unknown non-default active_mode fails closed.
  if (!activeMode || activeMode === "default") {
    return cwHint || cpHint || ccHint || cbHint || null;
  }
  return null;
}

function toBucketedCopy(layout) {
  if (!layout || typeof layout !== "object") return { active_mode: "default" };
  const rawMode = typeof layout.layout_mode === "string" ? layout.layout_mode.trim().toLowerCase() : "";
  if (rawMode) {
    if (!KNOWN_MODES.includes(rawMode)) return { active_mode: "default" };
    const slot = { ...layout };
    delete slot.layout_mode;
    return { active_mode: rawMode, [rawMode]: slot };
  }
  const out = {
    active_mode: KNOWN_MODES.includes(String(layout.active_mode || "").trim().toLowerCase())
      ? String(layout.active_mode).trim().toLowerCase()
      : "default",
  };
  for (const mode of KNOWN_MODES) {
    if (layout[mode] && typeof layout[mode] === "object") {
      out[mode] = layout[mode];
    }
  }
  return out;
}

/**
 * Merge a server layout snapshot (full bucket) or legacy tool delta (`layout_mode`)
 * into the cached per-conversation `cowriter_layout` entry used on refresh.
 */
export function mergeCowriterLayoutUpdate(prevLayout, incomingLayout) {
  if (incomingLayout === null) return null;
  if (!incomingLayout || typeof incomingLayout !== "object") return prevLayout ?? null;

  const rawMode = typeof incomingLayout.layout_mode === "string" ? incomingLayout.layout_mode.trim().toLowerCase() : "";
  if (!rawMode) {
    return incomingLayout;
  }

  const bucket = toBucketedCopy(prevLayout);
  if (rawMode === "default") {
    const prevActive = bucket.active_mode;
    if (KNOWN_MODES.includes(prevActive)) delete bucket[prevActive];
    const remaining = KNOWN_MODES.find((m) => bucket[m] && typeof bucket[m] === "object");
    bucket.active_mode = remaining || "default";
    return bucket;
  }
  if (!KNOWN_MODES.includes(rawMode)) {
    return bucket;
  }

  const slot = { ...incomingLayout };
  delete slot.layout_mode;
  const emptyList =
    (rawMode === "cowriter" && normStringList(slot.doc_ids).length === 0) ||
    ((rawMode === "coplanner" || rawMode === "cocoder") && normStringList(slot.project_ids).length === 0) ||
    (rawMode === "cobrowser" && slot.open === false);

  if (emptyList) {
    delete bucket[rawMode];
    const remaining = KNOWN_MODES.find((m) => bucket[m] && typeof bucket[m] === "object");
    bucket.active_mode = remaining || "default";
  } else {
    bucket[rawMode] = slot;
    bucket.active_mode = rawMode;
  }
  return bucket;
}
