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
  if (event.isComposing || event.keyCode === 229) return false;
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
 */
export function isRestorableFocusTarget(el, popoverEl = null) {
  if (!el || typeof el.focus !== "function") return false;
  if (el.isConnected === false) return false;
  const tag = String(el.tagName || "").toUpperCase();
  if (tag === "BODY" || tag === "HTML") return false;
  if (el.disabled === true) return false;
  if (popoverEl && typeof popoverEl.contains === "function" && popoverEl.contains(el)) {
    return false;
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
  const seed = {
    title: conv?.title || "新对话",
    updated_at: conv?.updated_at || nowIso(),
    encrypted: Boolean(conv?.encrypted ?? true),
    insertAtStart: true,
    ...(newBoundAgentId ? { bound_agent_id: newBoundAgentId } : {}),
    ...(newAgentProfile ? { agent_profile: newAgentProfile } : {}),
    ...(pid ? { flowtask_project_id: pid } : {}),
    ...(fid ? { flowtask_folder_id: fid } : {}),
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
        seed,
        projectId: pid,
        folderId: fid,
        error: extractErrorMessage(bindError, "归属到所选位置失败"),
      };
    }
  }

  return {
    ok: true,
    id: cid,
    seed,
    boundAgentId: newBoundAgentId || "",
    projectId: pid,
    folderId: fid,
  };
}
