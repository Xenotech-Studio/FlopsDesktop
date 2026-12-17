/**
 * Pure data models & creation flow for the top-left "+" NewConversationMenu dropdown.
 *
 * Responsibilities:
 * - Default Agent selection (matching `resolveNewConversationAgentId`: prefer 'default', else first)
 * - Project sorting (matching `ConversationSidebar`: active first, archived last, zh-Hans-CN)
 * - Nested folder tree construction from `parent_id` (cycle-safe, orphan-safe, arbitrary depth)
 * - Flat visible tree rows for deterministic rendering & keyboard navigation
 * - Encrypted conversation creation with explicit `bound_agent_id` + optional project / folder placement
 */

import { MISSING_KUSER_ERROR, bindConversationToProject } from "./sidebarRecentFilter.mjs";

export { MISSING_KUSER_ERROR };

/**
 * Exact platform chord check for opening/toggling the top-left "+" New Conversation menu:
 * - macOS: Command + N (`metaKey` only, no Ctrl/Alt/Shift)
 * - Windows / Linux: Control + N (`ctrlKey` only, no Meta/Alt/Shift)
 */
export function isNewConversationMenuChord(event, { mac = false } = {}) {
  if (!event || event.defaultPrevented || event.repeat) return false;
  if (event.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229) return false;
  if (event.altKey || event.shiftKey) return false;
  if (mac) {
    if (!event.metaKey || event.ctrlKey) return false;
  } else if (!event.ctrlKey || event.metaKey) {
    return false;
  }
  return event.code === "KeyN" || String(event.key || "").toLowerCase() === "n";
}

/**
 * On Windows/Linux, Ctrl+N inside an xterm terminal is readline next-history (^N).
 * Mirrors `isTerminalCloseWordChord` in `main/shortcuts.mjs`.
 */
export function isTerminalNextHistoryChord(event, { mac = false, activeElement = null } = {}) {
  if (mac) return false;
  const target = event?.target || activeElement || null;
  if (target && typeof target.closest === "function" && target.closest(".xterm")) {
    return true;
  }
  if (activeElement && typeof activeElement.closest === "function" && activeElement.closest(".xterm")) {
    return true;
  }
  return false;
}

/**
 * Decide whether a keydown event should open or toggle-close the New Conversation menu.
 * Priority:
 * - Blocking modals (`aria-modal="true"`, `dialog:modal`, `.cobrowser-jsdialog`) ALWAYS win.
 * - When already open (and not mid-submit), pressing Mod+N again toggles closed.
 * - When closed, any active Esc claim (other menus/popovers/shortcut recorder) or Windows/Linux
 *   xterm `^N` takes precedence.
 */
export function shouldToggleNewConversationMenuShortcut(
  event,
  {
    mac = false,
    enabled = true,
    isOpen = false,
    submitting = false,
    hasBlockingModal = false,
    hasBlockingOverlay = false,
    activeElement = null,
  } = {},
) {
  if (!enabled) return false;
  if (!isNewConversationMenuChord(event, { mac })) return false;
  if (hasBlockingModal) return false;
  if (isOpen) return !submitting;
  if (hasBlockingOverlay) return false;
  if (isTerminalNextHistoryChord(event, { mac, activeElement })) return false;
  return true;
}

/**
 * Determine whether a previously focused element can safely receive focus back
 * when closing the menu via Escape / Cancel / Mod+N toggle.
 * Accepts a single container element or an array of menu/submenu container elements.
 */
export function isRestorableFocusTarget(el, popoverOrList = null) {
  if (!el || typeof el.focus !== "function") return false;
  if (el.isConnected === false) return false;
  const tag = String(el.tagName || "").toUpperCase();
  if (tag === "BODY" || tag === "HTML") return false;
  if (el.disabled === true) return false;
  const containers = Array.isArray(popoverOrList) ? popoverOrList : [popoverOrList];
  for (const box of containers) {
    if (box && typeof box.contains === "function" && box.contains(el)) {
      return false;
    }
  }
  if (typeof el.closest === "function" && el.closest('[inert], [aria-hidden="true"]')) {
    return false;
  }
  if (typeof el.getClientRects === "function") {
    const rects = el.getClientRects();
    if (!rects || rects.length === 0) return false;
  }
  return true;
}

/**
 * Pure viewport-aware placement for the Level-2 submenu popover:
 * - Prefers right of the main popover aligned with the clicked row
 * - Flips left if right side overflows
 * - Stacks cleanly below the row on narrow screens so it never clips horizontally
 */
export function computeSubmenuPosition({
  anchorRect,
  popoverRect,
  submenuWidth = 264,
  submenuEstimatedHeight = 260,
  viewportWidth = 1024,
  viewportHeight = 768,
  margin = 8,
  gap = 6,
} = {}) {
  const vw = Math.max(240, Number(viewportWidth) || 1024);
  const vh = Math.max(240, Number(viewportHeight) || 768);
  const width = Math.min(submenuWidth, Math.max(200, vw - margin * 2));
  const pop = popoverRect || anchorRect || { left: margin, right: margin + 268, top: margin, bottom: margin + 40 };
  const anc = anchorRect || pop;

  const rightSpace = vw - margin - (pop.right + gap);
  const leftSpace = pop.left - gap - margin;

  if (rightSpace >= width || leftSpace >= width) {
    const placement = rightSpace >= width ? "right" : "left";
    const left =
      placement === "right"
        ? pop.right + gap
        : Math.max(margin, pop.left - gap - width);
    const estH = Math.min(submenuEstimatedHeight, vh - margin * 2);
    const maxTop = Math.max(margin, vh - estH - margin);
    const top = Math.max(margin, Math.min(anc.top - 6, maxTop));
    const maxHeight = Math.max(150, vh - top - margin);
    return {
      placement,
      left: Math.round(left),
      top: Math.round(top),
      width: Math.round(width),
      maxHeight: Math.round(maxHeight),
    };
  }

  // Narrow viewport fallback: overlay cleanly below the anchor row within viewport bounds.
  const left = Math.max(margin, Math.min(pop.left, vw - width - margin));
  const preferredTop = anc.bottom + 4;
  const maxTop = Math.max(margin, vh - 160 - margin);
  const top = Math.max(margin, Math.min(preferredTop, maxTop));
  const maxHeight = Math.max(140, vh - top - margin);
  return {
    placement: "below",
    left: Math.round(left),
    top: Math.round(top),
    width: Math.round(width),
    maxHeight: Math.round(maxHeight),
  };
}

/**
 * Decide whether an Enter keydown inside the main New Conversation popover
 * should immediately confirm creation:
 * - Blocked whenever a Level-2 submenu is open (Enter in submenu selects item, NEVER creates)
 * - Blocked during IME composition, key repeat, in-flight submission, or disabled state
 * - Respects Cancel and secondary alert action buttons (`重试` / `直接打开`) on plain Enter
 */
export function shouldConfirmOnMainMenuEnter(
  event,
  {
    activeSubmenu = null,
    canConfirm = false,
    submitting = false,
    activeElement = null,
  } = {},
) {
  if (!event || event.defaultPrevented || event.repeat) return false;
  if (event.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229) return false;
  if (event.key !== "Enter") return false;
  if (event.altKey || event.shiftKey) return false;
  if (activeSubmenu) return false;
  if (!canConfirm || submitting) return false;

  const isModEnter = Boolean(event.metaKey || event.ctrlKey);
  if (!isModEnter && activeElement && typeof activeElement.getAttribute === "function") {
    if (
      activeElement.getAttribute("data-new-conv-cancel") === "true" ||
      activeElement.getAttribute("data-new-conv-secondary-action") === "true"
    ) {
      return false;
    }
  }
  return true;
}

export function normalizeOptionalId(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

export function hasLocalKUser(storage = null) {
  try {
    const store = storage || (typeof window !== "undefined" ? window.localStorage : null);
    return Boolean(store?.getItem?.("flowuser_kUser"));
  } catch {
    return false;
  }
}

export function resolveDefaultAgentSelection(agentIds) {
  if (!Array.isArray(agentIds) || agentIds.length === 0) return "";
  const cleaned = agentIds.map((id) => String(id || "").trim()).filter(Boolean);
  if (cleaned.includes("default")) return "default";
  return cleaned[0] || "";
}

export function sortProjectsForPicker(projects) {
  if (!Array.isArray(projects)) return [];
  const list = projects.filter((p) => p && p.id != null && String(p.id).trim());
  list.sort((a, b) => {
    const aa = a?.archived ? 1 : 0;
    const ab = b?.archived ? 1 : 0;
    if (aa !== ab) return aa - ab;
    return String(a?.name || "").localeCompare(String(b?.name || ""), "zh-Hans-CN");
  });
  return list;
}

/**
 * Build a cycle-safe, orphan-safe recursive folder tree for a single project.
 * Preserves API order among siblings (compatible with both v1 flat `parent_id: null`
 * and arbitrarily nested `parent_id: "<folderId>"`).
 */
export function buildFolderTree(folders) {
  if (!Array.isArray(folders) || folders.length === 0) return [];
  const byId = new Map();
  const ordered = [];

  for (const raw of folders) {
    if (!raw || raw.id == null) continue;
    const id = String(raw.id).trim();
    if (!id || byId.has(id)) continue;
    const parentId = normalizeOptionalId(
      raw.parent_id != null ? String(raw.parent_id) : null,
    );
    const node = {
      id,
      parentId: parentId === id ? null : parentId,
      name: String(raw.name || "(未命名文件夹)"),
      raw,
      children: [],
    };
    byId.set(id, node);
    ordered.push(node);
  }

  // Detect cycles before attaching so cyclical nodes promote cleanly to root.
  const createsCycle = (nodeId, targetParentId) => {
    const seen = new Set([nodeId]);
    let cur = targetParentId;
    while (cur && byId.has(cur)) {
      if (seen.has(cur)) return true;
      seen.add(cur);
      cur = byId.get(cur).parentId;
    }
    return false;
  };

  const roots = [];
  for (const node of ordered) {
    if (node.parentId && byId.has(node.parentId) && !createsCycle(node.id, node.parentId)) {
      byId.get(node.parentId).children.push(node);
    } else {
      roots.push(node);
    }
  }
  return roots;
}

/**
 * Build the flat visible list of tree rows for the location picker.
 * Folders with children are expanded by default unless their ID is in `collapsedFolderIds`.
 */
export function buildLocationTreeRows({
  projects = [],
  expandedProjectIds = new Set(),
  foldersByProject = {},
  collapsedFolderIds = new Set(),
} = {}) {
  const rows = [
    {
      key: "none",
      kind: "none",
      projectId: null,
      folderId: null,
      parentRowKey: null,
      depth: 0,
      hasChildren: false,
      expanded: false,
      label: "无项目",
      pathLabel: "无项目",
    },
  ];

  const sorted = sortProjectsForPicker(projects);
  for (const proj of sorted) {
    const pid = String(proj.id).trim();
    const projectName = String(proj.name || "(未命名项目)");
    const projectRowKey = `project:${pid}`;
    const isExpanded = expandedProjectIds.has(pid);
    const folderEntry = foldersByProject[pid] || null;
    const rawFolders = Array.isArray(folderEntry?.folders) ? folderEntry.folders : [];
    const folderTree = buildFolderTree(rawFolders);

    rows.push({
      key: projectRowKey,
      kind: "project",
      projectId: pid,
      folderId: null,
      parentRowKey: null,
      depth: 0,
      hasChildren: true,
      expanded: isExpanded,
      archived: Boolean(proj.archived),
      loadingFolders: Boolean(folderEntry?.loading),
      foldersError: folderEntry?.error || null,
      folderCount: rawFolders.length,
      label: projectName,
      pathLabel: projectName,
    });

    if (!isExpanded) continue;

    const walkFolders = (nodes, depth, parentRowKey, ancestorNames) => {
      for (const node of nodes) {
        const fid = node.id;
        const rowKey = `folder:${pid}:${fid}`;
        const hasChildren = node.children.length > 0;
        const expanded = hasChildren && !collapsedFolderIds.has(fid);
        const pathNames = [...ancestorNames, node.name];
        rows.push({
          key: rowKey,
          kind: "folder",
          projectId: pid,
          folderId: fid,
          parentRowKey,
          depth,
          hasChildren,
          expanded,
          label: node.name,
          pathLabel: `${projectName} / ${pathNames.join(" / ")}`,
        });
        if (expanded) {
          walkFolders(node.children, depth + 1, rowKey, pathNames);
        }
      }
    };

    walkFolders(folderTree, 1, projectRowKey, []);
  }

  return rows;
}

export function extractErrorMessage(err, fallback = "未知错误") {
  if (!err) return fallback;
  if (typeof err === "string") return err.trim() || fallback;
  if (typeof err.message === "string" && err.message.trim()) return err.message.trim();
  if (typeof err.detail === "string" && err.detail.trim()) return err.detail.trim();
  if (typeof err.error === "string" && err.error.trim()) return err.error.trim();
  return String(err) || fallback;
}

async function readHttpErrorDetail(res) {
  const statusText = `HTTP ${res?.status ?? "unknown"}`;
  if (!res || typeof res.json !== "function") return statusText;
  try {
    const body = await res.json();
    const detail = body?.detail || body?.error || body?.message;
    if (typeof detail === "string" && detail.trim()) return detail.trim();
  } catch {
    /* ignore non-JSON body */
  }
  return statusText;
}

/**
 * Bind a newly created conversation to an optional project and optional folder.
 * - No project & no folder -> no-op success
 * - Project root only -> reuses `bindConversationToProject` (Core IPC + HTTP `/placement` fallback)
 * - Project + folder -> atomic `POST /api/conversations/{cid}/placement` with both IDs
 */
export async function bindConversationPlacement({
  coreApi = null,
  conversationId,
  projectId = null,
  folderId = null,
  sessionBase = "",
  buildAuthHeaders = () => ({}),
  fetchImpl = typeof fetch === "function" ? fetch : null,
} = {}) {
  const cid = normalizeOptionalId(conversationId != null ? String(conversationId) : null);
  const pid = normalizeOptionalId(projectId != null ? String(projectId) : null);
  const fid = normalizeOptionalId(folderId != null ? String(folderId) : null);

  if (!pid && !fid) {
    return { bound: true, error: null };
  }
  if (!cid) {
    return { bound: false, error: new Error("缺少对话 ID") };
  }
  if (fid && !pid) {
    return { bound: false, error: new Error("选择文件夹时必须同时指定所属项目") };
  }

  if (!fid) {
    return bindConversationToProject({
      coreApi,
      conversationId: cid,
      projectId: pid,
      sessionBase,
      buildAuthHeaders,
      fetchImpl,
    });
  }

  const base = String(sessionBase || "").trim().replace(/\/$/, "");
  if (!base || typeof fetchImpl !== "function") {
    return { bound: false, error: new Error("项目文件夹归属接口不可用") };
  }

  try {
    const res = await fetchImpl(
      `${base}/api/conversations/${encodeURIComponent(cid)}/placement`,
      {
        method: "POST",
        headers: { ...buildAuthHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({ flowtask_project_id: pid, flowtask_folder_id: fid }),
      },
    );
    if (res && res.ok) {
      return { bound: true, error: null };
    }
    const detail = await readHttpErrorDetail(res);
    return { bound: false, error: new Error(detail) };
  } catch (e) {
    return { bound: false, error: e instanceof Error ? e : new Error(extractErrorMessage(e)) };
  }
}

/**
 * Create a new encrypted conversation with an explicitly chosen Agent identity
 * and optional project / folder destination.
 */
export async function createConversationWithTarget({
  coreApi,
  boundAgentId = "",
  projectId = null,
  folderId = null,
  sessionBase = "",
  buildAuthHeaders = () => ({}),
  hasKUser = null,
  fetchImpl = typeof fetch === "function" ? fetch : null,
  nowIso = () => new Date().toISOString(),
} = {}) {
  if (!coreApi || typeof coreApi.startConversation !== "function") {
    return { ok: false, stage: "validate", error: "当前版本不支持新建对话" };
  }

  const kUserPresent = typeof hasKUser === "function" ? Boolean(hasKUser()) : hasLocalKUser();
  if (!kUserPresent) {
    return { ok: false, stage: "validate", error: MISSING_KUSER_ERROR };
  }

  const pid = normalizeOptionalId(projectId != null ? String(projectId) : null);
  const fid = normalizeOptionalId(folderId != null ? String(folderId) : null);
  if (fid && !pid) {
    return { ok: false, stage: "validate", error: "选择文件夹时必须同时指定所属项目" };
  }

  const agentId = normalizeOptionalId(boundAgentId != null ? String(boundAgentId) : null);

  let createdRes;
  try {
    createdRes = await coreApi.startConversation({
      encrypted: true,
      ...(agentId ? { bound_agent_id: agentId } : undefined),
    });
  } catch (e) {
    return { ok: false, stage: "create", error: extractErrorMessage(e, "新建对话失败") };
  }

  if (createdRes && createdRes.ok === false) {
    return {
      ok: false,
      stage: "create",
      error: extractErrorMessage(createdRes.error || createdRes.detail, "新建对话失败"),
    };
  }

  const conv = createdRes?.conversation;
  const cid = normalizeOptionalId(conv?.id != null ? String(conv.id) : null);
  if (!cid) {
    return { ok: false, stage: "create", error: "未返回新对话" };
  }

  const newBoundAgentId = normalizeOptionalId(
    conv?.bound_agent_id != null ? String(conv.bound_agent_id) : agentId,
  );
  const newAgentProfile = conv?.agent_profile;
  const baseSeed = {
    title: conv?.title || "新对话",
    updated_at: conv?.updated_at || nowIso(),
    encrypted: Boolean(conv?.encrypted ?? true),
    insertAtStart: true,
    ...(newBoundAgentId ? { bound_agent_id: newBoundAgentId } : {}),
    ...(newAgentProfile ? { agent_profile: newAgentProfile } : {}),
  };

  if (pid) {
    const { bound, error: bindError } = await bindConversationPlacement({
      coreApi,
      conversationId: cid,
      projectId: pid,
      folderId: fid,
      sessionBase,
      buildAuthHeaders,
      fetchImpl,
    });
    if (!bound) {
      return {
        ok: false,
        stage: "bind",
        id: cid,
        seed: baseSeed,
        projectId: pid,
        folderId: fid,
        error: extractErrorMessage(bindError, "归属到所选位置失败"),
      };
    }
  }

  const seed = {
    ...baseSeed,
    ...(pid ? { flowtask_project_id: pid } : {}),
    ...(pid && fid ? { flowtask_folder_id: fid } : {}),
  };

  return {
    ok: true,
    id: cid,
    seed,
    boundAgentId: newBoundAgentId || "",
    projectId: pid,
    folderId: fid,
  };
}

// ── Account-level cross-device preference persistence (/api/user/layout-preferences) ──

export const NEW_CONVERSATION_PREF_KEY = "new_conversation_defaults";

function extractLayoutPreferencesMap(res) {
  if (!res || typeof res !== "object") return null;
  if (res.preferences && typeof res.preferences === "object") return res.preferences;
  return res;
}

/**
 * Stable per-account isolation key derived from the authenticated session.
 * Prefers `user_id` so silent access-token refreshes keep the same account scope,
 * while account switches / logout / re-login immediately reset all cached state.
 */
export function buildAccountIdentity(session) {
  if (!session || typeof session !== "object") return "";
  const base = String(session.server_base_url || "").trim().replace(/\/$/, "");
  const uid = normalizeOptionalId(
    session.user_id != null
      ? String(session.user_id)
      : session.user?.id != null
        ? String(session.user.id)
        : session.user?.user_id != null
          ? String(session.user.user_id)
          : null,
  );
  if (uid) return `${base}|uid:${uid}`;
  const tok = normalizeOptionalId(session.access_token != null ? String(session.access_token) : null);
  if (tok) return `${base}|tok:${tok}`;
  return base;
}

/**
 * Parse a persisted `new_conversation_defaults` preference object.
 * Distinguishes:
 * - 'missing': absent / null / undefined
 * - 'valid':   normalized { agentId, projectId, folderId, projectName, folderPath }
 * - 'invalid': malformed or inconsistent (e.g., folderId without projectId)
 */
export function parseNewConversationPreference(raw) {
  if (raw === undefined || raw === null) {
    return { status: "missing", value: null };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { status: "invalid", value: null };
  }

  const agentId =
    typeof raw.agent_id === "string"
      ? normalizeOptionalId(raw.agent_id)
      : typeof raw.agentId === "string"
        ? normalizeOptionalId(raw.agentId)
        : null;
  if (!agentId) {
    return { status: "invalid", value: null };
  }

  const rawProjectId = raw.project_id !== undefined ? raw.project_id : raw.projectId;
  let projectId = null;
  if (rawProjectId !== undefined && rawProjectId !== null && rawProjectId !== "") {
    if (typeof rawProjectId !== "string") {
      return { status: "invalid", value: null };
    }
    projectId = normalizeOptionalId(rawProjectId);
  }

  const rawFolderId = raw.folder_id !== undefined ? raw.folder_id : raw.folderId;
  let folderId = null;
  if (rawFolderId !== undefined && rawFolderId !== null && rawFolderId !== "") {
    if (typeof rawFolderId !== "string") {
      return { status: "invalid", value: null };
    }
    folderId = normalizeOptionalId(rawFolderId);
  }

  if (folderId && !projectId) {
    return { status: "invalid", value: null };
  }

  const rawProjectName = raw.project_name !== undefined ? raw.project_name : raw.projectName;
  const rawFolderPath = raw.folder_path !== undefined ? raw.folder_path : raw.folderPath;
  const projectName =
    projectId && typeof rawProjectName === "string" ? normalizeOptionalId(rawProjectName) : null;
  const folderPath =
    projectId && folderId && typeof rawFolderPath === "string"
      ? normalizeOptionalId(rawFolderPath)
      : null;

  return {
    status: "valid",
    value: {
      agentId,
      projectId,
      folderId,
      projectName,
      folderPath,
    },
  };
}

export function serializeNewConversationPreference({
  agentId = "",
  projectId = null,
  folderId = null,
  projectName = null,
  folderPath = null,
} = {}) {
  const aid = normalizeOptionalId(agentId != null ? String(agentId) : null);
  if (!aid) return null;
  const pid = normalizeOptionalId(projectId != null ? String(projectId) : null);
  const fid = pid ? normalizeOptionalId(folderId != null ? String(folderId) : null) : null;
  const pName = pid && typeof projectName === "string" ? normalizeOptionalId(projectName) : null;
  const fPath =
    pid && fid && typeof folderPath === "string" ? normalizeOptionalId(folderPath) : null;
  return {
    agent_id: aid,
    project_id: pid,
    folder_id: fid,
    project_name: pName,
    folder_path: fPath,
  };
}

/**
 * Read `new_conversation_defaults` from the account-level `/api/user/layout-preferences` store.
 * Prefers Core IPC (`coreApi.getLayoutPreferences`), falling back to direct HTTP
 * `GET /api/user/layout-preferences`. Never uses `localStorage`.
 */
export async function readNewConversationPreference({
  coreApi = null,
  sessionBase = "",
  buildAuthHeaders = () => ({}),
  fetchImpl = typeof fetch === "function" ? fetch : null,
} = {}) {
  if (coreApi && typeof coreApi.getLayoutPreferences === "function") {
    try {
      const res = await coreApi.getLayoutPreferences();
      if (res && res.ok === false) {
        return {
          ok: false,
          status: "error",
          value: null,
          error: extractErrorMessage(res.error || res.detail, "读取账号新建偏好失败"),
        };
      }
      const prefs = extractLayoutPreferencesMap(res);
      if (!prefs) {
        return { ok: true, status: "missing", value: null };
      }
      return { ok: true, ...parseNewConversationPreference(prefs[NEW_CONVERSATION_PREF_KEY]) };
    } catch (e) {
      return {
        ok: false,
        status: "error",
        value: null,
        error: extractErrorMessage(e, "读取账号新建偏好失败"),
      };
    }
  }

  const base = String(sessionBase || "").trim().replace(/\/$/, "");
  const headers = buildAuthHeaders() || {};
  if (base && headers.Authorization && typeof fetchImpl === "function") {
    try {
      const res = await fetchImpl(`${base}/api/user/layout-preferences`, { headers });
      if (!res || !res.ok) {
        const detail = await readHttpErrorDetail(res);
        return {
          ok: false,
          status: "error",
          value: null,
          error: detail,
        };
      }
      const data = await res.json();
      const prefs = extractLayoutPreferencesMap(data);
      if (!prefs) {
        return { ok: true, status: "missing", value: null };
      }
      return { ok: true, ...parseNewConversationPreference(prefs[NEW_CONVERSATION_PREF_KEY]) };
    } catch (e) {
      return {
        ok: false,
        status: "error",
        value: null,
        error: extractErrorMessage(e, "读取账号新建偏好失败"),
      };
    }
  }

  return {
    ok: false,
    status: "unavailable",
    value: null,
    error: "账号偏好服务不可用",
  };
}

/**
 * Persist `new_conversation_defaults` to the account-level `/api/user/layout-preferences` store
 * (server merge semantics). Call ONLY after conversation creation AND placement both succeed.
 * Never writes to `localStorage`.
 */
export async function saveNewConversationPreference(
  selection,
  {
    coreApi = null,
    sessionBase = "",
    buildAuthHeaders = () => ({}),
    fetchImpl = typeof fetch === "function" ? fetch : null,
  } = {},
) {
  const payload = serializeNewConversationPreference(selection);
  if (!payload) {
    return { ok: false, value: null, error: "无效的新建对话偏好" };
  }
  const normalized = parseNewConversationPreference(payload).value;

  if (coreApi && typeof coreApi.setLayoutPreferences === "function") {
    try {
      const res = await coreApi.setLayoutPreferences({
        [NEW_CONVERSATION_PREF_KEY]: payload,
      });
      if (res && res.ok === false) {
        return {
          ok: false,
          value: normalized,
          error: extractErrorMessage(res.error || res.detail, "保存账号新建偏好失败"),
        };
      }
      return { ok: true, value: normalized };
    } catch (e) {
      return {
        ok: false,
        value: normalized,
        error: extractErrorMessage(e, "保存账号新建偏好失败"),
      };
    }
  }

  const base = String(sessionBase || "").trim().replace(/\/$/, "");
  const headers = buildAuthHeaders() || {};
  if (base && headers.Authorization && typeof fetchImpl === "function") {
    try {
      const res = await fetchImpl(`${base}/api/user/layout-preferences`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...headers,
        },
        body: JSON.stringify({ [NEW_CONVERSATION_PREF_KEY]: payload }),
      });
      if (!res || !res.ok) {
        const detail = await readHttpErrorDetail(res);
        return { ok: false, value: normalized, error: detail };
      }
      return { ok: true, value: normalized };
    } catch (e) {
      return {
        ok: false,
        value: normalized,
        error: extractErrorMessage(e, "保存账号新建偏好失败"),
      };
    }
  }

  return { ok: false, value: normalized, error: "账号偏好服务不可用" };
}

/**
 * Resolve the human-readable path label for any (projectId, folderId) selection,
 * regardless of whether the project/folder is currently expanded in the location tree.
 */
export function resolveLocationDisplayLabel({
  projectId = null,
  folderId = null,
  projects = [],
  foldersByProject = {},
  fallbackProjectName = null,
  fallbackFolderPath = null,
} = {}) {
  const pid = normalizeOptionalId(projectId != null ? String(projectId) : null);
  const fid = pid ? normalizeOptionalId(folderId != null ? String(folderId) : null) : null;
  if (!pid) return "无项目";

  const proj = Array.isArray(projects)
    ? projects.find((p) => p && p.id != null && String(p.id).trim() === pid)
    : null;
  const projectName = proj
    ? String(proj.name || "(未命名项目)")
    : normalizeOptionalId(fallbackProjectName) || pid;

  if (!fid) return projectName;

  const rawFolders = Array.isArray(foldersByProject?.[pid]?.folders)
    ? foldersByProject[pid].folders
    : [];
  if (rawFolders.length > 0) {
    const tree = buildFolderTree(rawFolders);
    const findPath = (nodes, trail) => {
      for (const node of nodes) {
        const nextTrail = [...trail, node.name];
        if (node.id === fid) return nextTrail;
        if (node.children.length > 0) {
          const hit = findPath(node.children, nextTrail);
          if (hit) return hit;
        }
      }
      return null;
    };
    const pathNames = findPath(tree, []);
    if (pathNames) {
      return `${projectName} / ${pathNames.join(" / ")}`;
    }
  }

  return normalizeOptionalId(fallbackFolderPath) || `${projectName} / ${fid}`;
}

/**
 * Validate a restored account preference against live authorized Agents, Projects, and Folders.
 * Prevents silently creating with a wrong Agent or into a wrong/unassigned location when
 * a previously remembered Agent, Project, or Folder was deleted, moved, or lost permission.
 */
export function validateSavedNewConversationTarget({
  savedPref = null,
  userTouchedAgent = false,
  userTouchedLocation = false,
  agentIds = [],
  agentsLoaded = false,
  agentsError = "",
  projects = [],
  projectsLoaded = false,
  projectsError = "",
  foldersByProject = {},
  formatAgentLabel = (id) => id,
} = {}) {
  if (!savedPref) {
    return {
      waitingVerification: false,
      agentIssue: null,
      locationIssue: null,
      isBlocked: false,
    };
  }

  let waitingVerification = false;
  let agentIssue = null;
  let locationIssue = null;

  if (!userTouchedAgent && savedPref.agentId) {
    if (agentsLoaded && !agentsError) {
      if (!Array.isArray(agentIds) || !agentIds.includes(savedPref.agentId)) {
        const label = formatAgentLabel(savedPref.agentId) || savedPref.agentId;
        agentIssue = {
          kind: "agent_unavailable",
          message: `上次使用的身份「${label}」已不可用或无权限，请重新选择`,
        };
      }
    }
  }

  if (!userTouchedLocation && savedPref.projectId) {
    const targetName =
      savedPref.folderPath || savedPref.projectName || savedPref.projectId;
    if (projectsError && !projectsLoaded) {
      locationIssue = {
        kind: "projects_load_error",
        retryTarget: "projects",
        message: `无法校验上次所属位置「${targetName}」（${projectsError}），请重试或重新选择`,
      };
    } else if (!projectsLoaded) {
      waitingVerification = true;
    } else {
      const proj = Array.isArray(projects)
        ? projects.find((p) => p && p.id != null && String(p.id).trim() === savedPref.projectId)
        : null;
      if (!proj) {
        const projLabel = savedPref.folderPath || savedPref.projectName || savedPref.projectId;
        locationIssue = {
          kind: "project_unavailable",
          message: `上次使用的项目「${projLabel}」已删除或无权限，请重新选择`,
        };
      } else if (savedPref.folderId) {
        const folderEntry = foldersByProject?.[savedPref.projectId] || null;
        if (!folderEntry || folderEntry.loading) {
          waitingVerification = true;
        } else if (folderEntry.error) {
          const folderLabel =
            savedPref.folderPath || `${proj.name || savedPref.projectId} / ${savedPref.folderId}`;
          locationIssue = {
            kind: "folders_load_error",
            retryTarget: "folders",
            projectId: savedPref.projectId,
            message: `无法校验上次所属文件夹「${folderLabel}」（${folderEntry.error}），请重试或重新选择`,
          };
        } else {
          const folders = Array.isArray(folderEntry.folders) ? folderEntry.folders : [];
          const foundFolder = folders.some(
            (f) => f && f.id != null && String(f.id).trim() === savedPref.folderId,
          );
          if (!foundFolder) {
            const folderLabel =
              savedPref.folderPath || `${proj.name || savedPref.projectId} / ${savedPref.folderId}`;
            locationIssue = {
              kind: "folder_unavailable",
              message: `上次使用的文件夹「${folderLabel}」已删除或无权限，请重新选择`,
            };
          }
        }
      }
    }
  }

  return {
    waitingVerification,
    agentIssue,
    locationIssue,
    isBlocked: Boolean(waitingVerification || agentIssue || locationIssue),
  };
}
