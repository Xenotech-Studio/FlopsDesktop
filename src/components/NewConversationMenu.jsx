import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertCircle,
  Bot,
  Check,
  ChevronRight,
  Folder,
  FolderKanban,
  Loader2,
  Lock,
  MessageSquare,
} from "lucide-react";
import { buildAuthHeaders, setFlowtaskSession } from "../flowtaskCoreInit.js";
import {
  hasVisibleAriaModal,
  hasVisibleBlockingModal,
  isEscClaimActive,
  useEscClaim,
} from "../lib/escClaimRegistry.js";
import { useBrowserOcclusionClaim } from "../lib/browserOcclusionRegistry.js";
import { isMac } from "../shortcuts/core.mjs";
import { formatAgentDisplayLabel } from "../utils/agentDisplay.js";
import {
  MISSING_KUSER_ERROR,
  bindConversationPlacement,
  buildLocationTreeRows,
  createConversationWithTarget,
  extractErrorMessage,
  hasLocalKUser,
  isRestorableFocusTarget,
  resolveDefaultAgentSelection,
  shouldToggleNewConversationMenuShortcut,
} from "../lib/newConversationMenu.mjs";
import "./new-conversation-menu.css";

const POPOVER_WIDTH = 292;
const VIEWPORT_MARGIN = 8;

function serverBaseOf(session) {
  return String(session?.server_base_url || "").trim().replace(/\/$/, "");
}

function getPopoverFocusables(root) {
  if (!root || typeof root.querySelectorAll !== "function") return [];
  return Array.from(
    root.querySelectorAll(
      'button:not([disabled]):not([tabindex="-1"]), [tabindex="0"]:not([disabled])',
    ),
  ).filter((el) => {
    if (!el || el.isConnected === false) return false;
    if (typeof el.getClientRects === "function") {
      const rects = el.getClientRects();
      if (!rects || rects.length === 0) return false;
    }
    return true;
  });
}

/**
 * Top-left "+" New Conversation dropdown:
 * Clicking "+" opens a minimalist popover to explicitly choose:
 *   1. Agent identity (`bound_agent_id`, via real `coreApi.getAgentIds` + `getAgentProfile`)
 *   2. Destination: "无项目" (default), a FlowTask project, or any (nested) folder inside a project
 * Creation only happens on explicit confirmation; Esc / outside click / "取消" closes without creating.
 */
export default function NewConversationMenu({
  session = null,
  coreApi = null,
  fallbackAgentOptions = null,
  onCreatedConversation,
  onError,
  shortcutEnabled = false,
}) {
  const menuId = useId();
  const [open, setOpen] = useState(false);
  const [popoverStyle, setPopoverStyle] = useState(null);

  const [hasKUser, setHasKUser] = useState(() => hasLocalKUser());

  const [agentIds, setAgentIds] = useState([]);
  const [agentProfiles, setAgentProfiles] = useState({});
  const [agentsLoading, setAgentsLoading] = useState(false);
  const [agentsError, setAgentsError] = useState("");
  const [selectedAgentId, setSelectedAgentId] = useState("");

  const [projects, setProjects] = useState([]);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [projectsError, setProjectsError] = useState("");
  const [expandedProjectIds, setExpandedProjectIds] = useState(() => new Set());
  const [collapsedFolderIds, setCollapsedFolderIds] = useState(() => new Set());
  const [foldersByProject, setFoldersByProject] = useState({});

  const [selectedProjectId, setSelectedProjectId] = useState(null);
  const [selectedFolderId, setSelectedFolderId] = useState(null);
  const [focusedAgentId, setFocusedAgentId] = useState("");
  const [focusedTreeKey, setFocusedTreeKey] = useState("none");

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  /** When startConversation succeeded but placement failed, keep cid so retry never duplicates. */
  const [pendingBind, setPendingBind] = useState(null);

  const triggerRef = useRef(null);
  const popoverRef = useRef(null);
  const prevFocusRef = useRef(null);
  const agentItemRefs = useRef(new Map());
  const treeItemRefs = useRef(new Map());
  const openSeqRef = useRef(0);
  const submittingRef = useRef(false);
  submittingRef.current = submitting;
  const openRef = useRef(false);
  openRef.current = open;
  const focusOnOpenRef = useRef(false);

  const base = serverBaseOf(session);

  const computePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger || typeof window === "undefined") return;
    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    const width = Math.min(POPOVER_WIDTH, Math.max(220, vw - VIEWPORT_MARGIN * 2));
    const left = Math.max(
      VIEWPORT_MARGIN,
      Math.min(rect.left, vw - width - VIEWPORT_MARGIN),
    );
    const top = Math.max(
      VIEWPORT_MARGIN,
      Math.min(rect.bottom + 6, vh - 120),
    );
    const maxHeight = Math.max(200, vh - top - VIEWPORT_MARGIN);
    setPopoverStyle({
      left: `${Math.round(left)}px`,
      top: `${Math.round(top)}px`,
      maxHeight: `${Math.round(maxHeight)}px`,
    });
  }, []);

  const restoreFocusTarget = useCallback(() => {
    const prev = prevFocusRef.current;
    prevFocusRef.current = null;
    if (isRestorableFocusTarget(prev, popoverRef.current)) {
      prev.focus({ preventScroll: true });
      return;
    }
    if (triggerRef.current && triggerRef.current.isConnected && !triggerRef.current.disabled) {
      triggerRef.current.focus({ preventScroll: true });
    }
  }, []);

  const closeMenu = useCallback(
    ({ restoreFocus = false } = {}) => {
      if (submittingRef.current) return;
      openSeqRef.current += 1;
      focusOnOpenRef.current = false;
      setOpen(false);
      setSubmitError("");
      setPendingBind(null);
      if (restoreFocus) {
        restoreFocusTarget();
      } else {
        prevFocusRef.current = null;
      }
    },
    [restoreFocusTarget],
  );

  const handleEscClose = useCallback(() => {
    closeMenu({ restoreFocus: true });
  }, [closeMenu]);

  useEscClaim(open, handleEscClose);
  useBrowserOcclusionClaim(open);

  const loadAgents = useCallback(
    async (seq) => {
      if (!coreApi || typeof coreApi.getAgentIds !== "function") {
        const fallbackIds = Array.isArray(fallbackAgentOptions)
          ? fallbackAgentOptions.map((o) => String(o?.value || "").trim()).filter(Boolean)
          : [];
        if (seq !== openSeqRef.current) return;
        setAgentIds(fallbackIds);
        setSelectedAgentId((prev) =>
          prev && fallbackIds.includes(prev) ? prev : resolveDefaultAgentSelection(fallbackIds),
        );
        setAgentsError("");
        setAgentsLoading(false);
        return;
      }

      setAgentsLoading(true);
      setAgentsError("");
      try {
        const res = await coreApi.getAgentIds();
        if (seq !== openSeqRef.current) return;
        if (res && res.ok === false) {
          throw new Error(extractErrorMessage(res.error || res.detail, "加载 Agent 身份失败"));
        }
        const ids = Array.isArray(res?.agent_ids)
          ? res.agent_ids.map((x) => String(x || "").trim()).filter(Boolean)
          : [];
        setAgentIds(ids);
        setSelectedAgentId((prev) =>
          prev && ids.includes(prev) ? prev : resolveDefaultAgentSelection(ids),
        );

        if (ids.length > 0 && typeof coreApi.getAgentProfile === "function") {
          void Promise.all(
            ids.map(async (aid) => {
              try {
                const prof = await coreApi.getAgentProfile({ agent_id: aid });
                if (prof && typeof prof === "object" && prof.ok !== false) {
                  return [aid, prof];
                }
              } catch {
                /* best-effort profile enrichment */
              }
              return null;
            }),
          ).then((entries) => {
            if (seq !== openSeqRef.current) return;
            const map = {};
            for (const item of entries) {
              if (!item) continue;
              map[item[0]] = item[1];
            }
            if (Object.keys(map).length > 0) {
              setAgentProfiles((prev) => ({ ...prev, ...map }));
            }
          });
        }
      } catch (e) {
        if (seq !== openSeqRef.current) return;
        setAgentIds([]);
        setSelectedAgentId("");
        setAgentsError(extractErrorMessage(e, "加载 Agent 身份失败"));
      } finally {
        if (seq === openSeqRef.current) setAgentsLoading(false);
      }
    },
    [coreApi, fallbackAgentOptions],
  );

  const loadProjects = useCallback(
    async (seq) => {
      if (!base) {
        setProjects([]);
        setProjectsError("");
        setProjectsLoading(false);
        return;
      }
      setProjectsLoading(true);
      setProjectsError("");
      try {
        if (session) setFlowtaskSession(session);
        const res = await fetch(`${base}/api/flowtask/projects`, {
          headers: buildAuthHeaders(),
        });
        if (seq !== openSeqRef.current) return;
        if (!res.ok) {
          let detail = `HTTP ${res.status}`;
          try {
            const errJson = await res.json();
            if (errJson?.detail || errJson?.error) {
              detail = String(errJson.detail || errJson.error);
            }
          } catch {
            /* ignore */
          }
          throw new Error(detail);
        }
        const data = await res.json();
        if (seq !== openSeqRef.current) return;
        const list = Array.isArray(data)
          ? data
          : Array.isArray(data?.projects)
            ? data.projects
            : [];
        setProjects(list);
      } catch (e) {
        if (seq !== openSeqRef.current) return;
        setProjectsError(extractErrorMessage(e, "加载项目列表失败"));
      } finally {
        if (seq === openSeqRef.current) setProjectsLoading(false);
      }
    },
    [base, session],
  );

  const loadProjectFolders = useCallback(
    async (pid, seq = openSeqRef.current) => {
      if (!base || !pid) return;
      setFoldersByProject((prev) => ({
        ...prev,
        [pid]: {
          ...(prev[pid] || {}),
          loading: true,
          error: null,
        },
      }));
      try {
        if (session) setFlowtaskSession(session);
        const res = await fetch(
          `${base}/api/flowtask/projects/${encodeURIComponent(pid)}/folders`,
          { headers: buildAuthHeaders() },
        );
        if (seq !== openSeqRef.current) return;
        if (!res.ok) {
          let detail = `HTTP ${res.status}`;
          try {
            const errJson = await res.json();
            if (errJson?.detail || errJson?.error) {
              detail = String(errJson.detail || errJson.error);
            }
          } catch {
            /* ignore */
          }
          throw new Error(detail);
        }
        const data = await res.json();
        if (seq !== openSeqRef.current) return;
        const folders = Array.isArray(data?.folders) ? data.folders : [];
        setFoldersByProject((prev) => ({
          ...prev,
          [pid]: { loading: false, error: null, folders },
        }));
      } catch (e) {
        if (seq !== openSeqRef.current) return;
        setFoldersByProject((prev) => ({
          ...prev,
          [pid]: {
            loading: false,
            error: extractErrorMessage(e, "加载文件夹失败"),
            folders: Array.isArray(prev[pid]?.folders) ? prev[pid].folders : [],
          },
        }));
      }
    },
    [base, session],
  );

  const openMenu = useCallback(() => {
    if (!openRef.current) {
      const active = typeof document !== "undefined" ? document.activeElement : null;
      if (active && !popoverRef.current?.contains(active)) {
        prevFocusRef.current = active;
      }
    }
    const seq = ++openSeqRef.current;
    focusOnOpenRef.current = true;
    setHasKUser(hasLocalKUser());
    setSelectedAgentId(resolveDefaultAgentSelection(agentIds));
    setSelectedProjectId(null);
    setSelectedFolderId(null);
    setFocusedAgentId("");
    setFocusedTreeKey("none");
    setExpandedProjectIds(new Set());
    setCollapsedFolderIds(new Set());
    setFoldersByProject({});
    setSubmitError("");
    setPendingBind(null);
    computePosition();
    setOpen(true);
    void loadAgents(seq);
    void loadProjects(seq);
  }, [agentIds, computePosition, loadAgents, loadProjects]);

  const toggleMenu = useCallback(() => {
    if (openRef.current) {
      closeMenu({ restoreFocus: false });
    } else {
      openMenu();
    }
  }, [closeMenu, openMenu]);

  // Mac Command+N / Windows & Linux Control+N opens or toggles this dropdown without creating immediately.
  useEffect(() => {
    if (!shortcutEnabled) return undefined;
    const onShortcutKeyDown = (e) => {
      const triggerEl = triggerRef.current;
      const triggerVisible =
        Boolean(triggerEl && triggerEl.isConnected && !triggerEl.disabled) &&
        !triggerEl.closest?.('[inert], [aria-hidden="true"]') &&
        (typeof triggerEl.getClientRects !== "function" || triggerEl.getClientRects().length > 0);
      if (!triggerVisible && !openRef.current) return;

      const hasBlockingModal = hasVisibleBlockingModal() || hasVisibleAriaModal();
      const hasBlockingOverlay = isEscClaimActive();
      if (
        !shouldToggleNewConversationMenuShortcut(e, {
          mac: isMac(),
          enabled: shortcutEnabled,
          isOpen: openRef.current,
          submitting: submittingRef.current,
          hasBlockingModal,
          hasBlockingOverlay,
          activeElement: typeof document !== "undefined" ? document.activeElement : null,
        })
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      if (openRef.current) {
        closeMenu({ restoreFocus: true });
      } else {
        openMenu();
      }
    };
    window.addEventListener("keydown", onShortcutKeyDown, true);
    return () => window.removeEventListener("keydown", onShortcutKeyDown, true);
  }, [shortcutEnabled, openMenu, closeMenu]);

  // Outside mousedown closes without creating
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => {
      if (submittingRef.current) return;
      const target = e.target;
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) {
        return;
      }
      closeMenu({ restoreFocus: false });
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open, closeMenu]);

  // Keep position aligned on resize/scroll
  useEffect(() => {
    if (!open) return undefined;
    computePosition();
    const onReposition = () => computePosition();
    window.addEventListener("resize", onReposition);
    window.addEventListener("scroll", onReposition, true);
    return () => {
      window.removeEventListener("resize", onReposition);
      window.removeEventListener("scroll", onReposition, true);
    };
  }, [open, computePosition]);

  // Initial focus inside popover once opened (waits cleanly for initial agent load if still focused on popover)
  useLayoutEffect(() => {
    if (!open || !focusOnOpenRef.current || !popoverRef.current) return;
    const activeAgentBtn =
      (selectedAgentId && agentItemRefs.current.get(selectedAgentId)) ||
      agentItemRefs.current.get(agentIds[0]);
    if (activeAgentBtn && typeof activeAgentBtn.focus === "function") {
      focusOnOpenRef.current = false;
      activeAgentBtn.focus({ preventScroll: true });
      return;
    }
    if (agentsLoading) {
      if (document.activeElement !== popoverRef.current) {
        popoverRef.current.focus({ preventScroll: true });
      }
      return;
    }
    focusOnOpenRef.current = false;
    const firstTree = treeItemRefs.current.get("none");
    if (firstTree && typeof firstTree.focus === "function") {
      firstTree.focus({ preventScroll: true });
      return;
    }
    popoverRef.current.focus({ preventScroll: true });
  }, [open, agentsLoading, selectedAgentId, agentIds]);

  const agentOptions = useMemo(() => {
    return agentIds.map((id) => {
      const prof = agentProfiles[id] || null;
      const dn = typeof prof?.display_name === "string" ? prof.display_name.trim() : "";
      const label = dn || formatAgentDisplayLabel(id);
      const showSubId = Boolean(dn && id !== "default" && dn !== id);
      return {
        id,
        label,
        subId: showSubId ? id : "",
        encrypted: Boolean(prof?.encrypted),
      };
    });
  }, [agentIds, agentProfiles]);

  const locationRows = useMemo(
    () =>
      buildLocationTreeRows({
        projects,
        expandedProjectIds,
        foldersByProject,
        collapsedFolderIds,
      }),
    [projects, expandedProjectIds, foldersByProject, collapsedFolderIds],
  );

  const selectedLocationRow = useMemo(() => {
    if (!selectedProjectId) return locationRows[0] || null;
    if (selectedFolderId) {
      return (
        locationRows.find(
          (r) => r.projectId === selectedProjectId && r.folderId === selectedFolderId,
        ) || null
      );
    }
    return (
      locationRows.find(
        (r) => r.kind === "project" && r.projectId === selectedProjectId,
      ) || null
    );
  }, [locationRows, selectedProjectId, selectedFolderId]);

  const selectedLocationLabel = selectedLocationRow?.pathLabel || "无项目";

  const expandProject = useCallback(
    (pid) => {
      if (!pid) return;
      setExpandedProjectIds((prev) => {
        if (prev.has(pid)) return prev;
        const next = new Set(prev);
        next.add(pid);
        return next;
      });
      if (!foldersByProject[pid]) {
        void loadProjectFolders(pid);
      }
    },
    [foldersByProject, loadProjectFolders],
  );

  const toggleProjectExpanded = useCallback(
    (pid) => {
      if (!pid) return;
      setExpandedProjectIds((prev) => {
        const next = new Set(prev);
        if (next.has(pid)) {
          next.delete(pid);
        } else {
          next.add(pid);
          if (!foldersByProject[pid]) {
            void loadProjectFolders(pid);
          }
        }
        return next;
      });
    },
    [foldersByProject, loadProjectFolders],
  );

  const toggleFolderExpanded = useCallback((fid) => {
    if (!fid) return;
    setCollapsedFolderIds((prev) => {
      const next = new Set(prev);
      if (next.has(fid)) next.delete(fid);
      else next.add(fid);
      return next;
    });
  }, []);

  const activeAgentTabId = useMemo(() => {
    if (focusedAgentId && agentOptions.some((o) => o.id === focusedAgentId)) return focusedAgentId;
    if (selectedAgentId && agentOptions.some((o) => o.id === selectedAgentId)) return selectedAgentId;
    return agentOptions[0]?.id || "";
  }, [focusedAgentId, selectedAgentId, agentOptions]);

  const activeTreeTabKey = useMemo(() => {
    if (focusedTreeKey && locationRows.some((r) => r.key === focusedTreeKey)) return focusedTreeKey;
    if (selectedLocationRow?.key) return selectedLocationRow.key;
    return locationRows[0]?.key || "none";
  }, [focusedTreeKey, locationRows, selectedLocationRow]);

  const selectLocation = useCallback(
    (projectId, folderId, { autoExpandProject = false } = {}) => {
      setSelectedProjectId(projectId);
      setSelectedFolderId(folderId);
      setFocusedTreeKey(
        !projectId ? "none" : folderId ? `folder:${projectId}:${folderId}` : `project:${projectId}`,
      );
      setSubmitError("");
      if (autoExpandProject && projectId && !folderId) {
        expandProject(projectId);
      }
    },
    [expandProject],
  );

  const finishSuccess = useCallback(
    (cid, seed, projectId, folderId) => {
      openSeqRef.current += 1;
      prevFocusRef.current = null;
      setSubmitting(false);
      setSubmitError("");
      setPendingBind(null);
      setOpen(false);
      if (projectId || folderId) {
        try {
          window.dispatchEvent(
            new CustomEvent("flowtask-folders-changed", {
              detail: { project_id: projectId },
            }),
          );
        } catch {
          /* ignore */
        }
      }
      onCreatedConversation?.(cid, seed);
    },
    [onCreatedConversation],
  );

  const agentLoadBlocked = Boolean(agentsError && agentIds.length === 0);
  const canConfirm = Boolean(!submitting && hasKUser && !agentLoadBlocked);

  const handleConfirmCreate = useCallback(async () => {
    if (submittingRef.current) return;

    const kUserOk = hasLocalKUser();
    setHasKUser(kUserOk);
    if (!kUserOk) {
      setSubmitError(MISSING_KUSER_ERROR);
      onError?.(MISSING_KUSER_ERROR);
      return;
    }

    if (agentsError && agentIds.length === 0) {
      const msg = `无法确认 Agent 身份权限：${agentsError}`;
      setSubmitError(msg);
      onError?.(msg);
      return;
    }

    if (session) setFlowtaskSession(session);
    const reqSeq = openSeqRef.current;
    setSubmitting(true);
    setSubmitError("");
    onError?.("");

    try {
      // If a conversation was already created and only placement failed previously,
      // retry placement on that existing conversation instead of creating a duplicate.
      if (pendingBind?.id) {
        const { bound, error: bindErr } = await bindConversationPlacement({
          coreApi,
          conversationId: pendingBind.id,
          projectId: selectedProjectId,
          folderId: selectedFolderId,
          sessionBase: base,
          buildAuthHeaders,
        });
        if (reqSeq !== openSeqRef.current) return;
        if (bound) {
          const nextSeed = {
            ...pendingBind.seed,
            ...(selectedProjectId ? { flowtask_project_id: selectedProjectId } : {}),
            ...(selectedFolderId ? { flowtask_folder_id: selectedFolderId } : {}),
          };
          finishSuccess(pendingBind.id, nextSeed, selectedProjectId, selectedFolderId);
          return;
        }
        const errMsg = `对话已创建，但归属到「${selectedLocationLabel}」失败：${extractErrorMessage(bindErr, "未知错误")}`;
        setSubmitError(errMsg);
        onError?.(errMsg);
        setSubmitting(false);
        return;
      }

      const res = await createConversationWithTarget({
        coreApi,
        boundAgentId: selectedAgentId,
        projectId: selectedProjectId,
        folderId: selectedFolderId,
        sessionBase: base,
        buildAuthHeaders,
        hasKUser: () => kUserOk,
      });

      if (reqSeq !== openSeqRef.current) return;

      if (res.ok) {
        finishSuccess(res.id, res.seed, res.projectId, res.folderId);
        return;
      }

      if (res.stage === "bind" && res.id) {
        setPendingBind({ id: res.id, seed: res.seed, targetLabel: selectedLocationLabel });
        const errMsg = `对话已创建，但归属到「${selectedLocationLabel}」失败：${res.error || "未知错误"}`;
        setSubmitError(errMsg);
        onError?.(errMsg);
      } else {
        const rawErr = res.error || "未知错误";
        const errMsg = rawErr === MISSING_KUSER_ERROR ? rawErr : `新建对话失败：${rawErr}`;
        setSubmitError(errMsg);
        onError?.(errMsg);
      }
    } catch (e) {
      if (reqSeq !== openSeqRef.current) return;
      const errMsg = `新建对话失败：${extractErrorMessage(e)}`;
      setSubmitError(errMsg);
      onError?.(errMsg);
    } finally {
      if (reqSeq === openSeqRef.current) {
        setSubmitting(false);
      }
    }
  }, [
    agentsError,
    agentIds.length,
    base,
    coreApi,
    finishSuccess,
    onError,
    pendingBind,
    selectedAgentId,
    selectedFolderId,
    selectedLocationLabel,
    selectedProjectId,
    session,
  ]);

  const handleOpenUnboundCreated = useCallback(() => {
    if (!pendingBind?.id) return;
    finishSuccess(pendingBind.id, pendingBind.seed, null, null);
  }, [finishSuccess, pendingBind]);

  const handleAgentKeyDown = useCallback(
    (e, index) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const count = agentOptions.length;
      if (count === 0) return;

      let nextIndex = -1;
      if (e.key === "ArrowDown") nextIndex = (index + 1) % count;
      else if (e.key === "ArrowUp") nextIndex = (index - 1 + count) % count;
      else if (e.key === "Home") nextIndex = 0;
      else if (e.key === "End") nextIndex = count - 1;

      if (nextIndex >= 0) {
        e.preventDefault();
        e.stopPropagation();
        const target = agentOptions[nextIndex];
        if (target) {
          setFocusedAgentId(target.id);
          agentItemRefs.current.get(target.id)?.focus({ preventScroll: true });
        }
        return;
      }

      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        e.stopPropagation();
        if (pendingBind?.id) return;
        const cur = agentOptions[index];
        if (cur) {
          setSelectedAgentId(cur.id);
          setFocusedAgentId(cur.id);
          setSubmitError("");
        }
      }
    },
    [agentOptions, pendingBind],
  );

  const handleTreeKeyDown = useCallback(
    (e, row, index) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const count = locationRows.length;
      if (count === 0) return;

      if (e.key === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        const next = locationRows[(index + 1) % count];
        if (next) {
          setFocusedTreeKey(next.key);
          treeItemRefs.current.get(next.key)?.focus({ preventScroll: true });
        }
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        const prev = locationRows[(index - 1 + count) % count];
        if (prev) {
          setFocusedTreeKey(prev.key);
          treeItemRefs.current.get(prev.key)?.focus({ preventScroll: true });
        }
        return;
      }
      if (e.key === "Home") {
        e.preventDefault();
        e.stopPropagation();
        const first = locationRows[0];
        if (first) {
          setFocusedTreeKey(first.key);
          treeItemRefs.current.get(first.key)?.focus({ preventScroll: true });
        }
        return;
      }
      if (e.key === "End") {
        e.preventDefault();
        e.stopPropagation();
        const last = locationRows[count - 1];
        if (last) {
          setFocusedTreeKey(last.key);
          treeItemRefs.current.get(last.key)?.focus({ preventScroll: true });
        }
        return;
      }

      if (e.key === "ArrowRight") {
        e.preventDefault();
        e.stopPropagation();
        if (row.kind === "project") {
          if (!row.expanded) {
            expandProject(row.projectId);
          } else {
            const next = locationRows[index + 1];
            if (next && next.parentRowKey === row.key) {
              setFocusedTreeKey(next.key);
              treeItemRefs.current.get(next.key)?.focus({ preventScroll: true });
            }
          }
          return;
        }
        if (row.kind === "folder" && row.hasChildren) {
          if (!row.expanded) {
            toggleFolderExpanded(row.folderId);
          } else {
            const next = locationRows[index + 1];
            if (next && next.parentRowKey === row.key) {
              setFocusedTreeKey(next.key);
              treeItemRefs.current.get(next.key)?.focus({ preventScroll: true });
            }
          }
        }
        return;
      }

      if (e.key === "ArrowLeft") {
        e.preventDefault();
        e.stopPropagation();
        if (row.kind === "project" && row.expanded) {
          toggleProjectExpanded(row.projectId);
          return;
        }
        if (row.kind === "folder" && row.hasChildren && row.expanded) {
          toggleFolderExpanded(row.folderId);
          return;
        }
        if (row.parentRowKey) {
          setFocusedTreeKey(row.parentRowKey);
          treeItemRefs.current.get(row.parentRowKey)?.focus({ preventScroll: true });
        }
        return;
      }

      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        e.stopPropagation();
        selectLocation(row.projectId, row.folderId, {
          autoExpandProject: row.kind === "project",
        });
      }
    },
    [
      expandProject,
      locationRows,
      selectLocation,
      toggleFolderExpanded,
      toggleProjectExpanded,
    ],
  );

  const handlePopoverKeyDown = useCallback(
    (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        if (canConfirm) void handleConfirmCreate();
        return;
      }
      if (e.key === "Tab") {
        const focusables = getPopoverFocusables(popoverRef.current);
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;
        if (e.shiftKey) {
          if (active === first || !popoverRef.current?.contains(active)) {
            e.preventDefault();
            e.stopPropagation();
            last.focus({ preventScroll: true });
          }
        } else if (active === last || !popoverRef.current?.contains(active)) {
          e.preventDefault();
          e.stopPropagation();
          first.focus({ preventScroll: true });
        }
      }
    },
    [canConfirm, handleConfirmCreate],
  );

  const handleTriggerKeyDown = useCallback(
    (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "ArrowDown" && !openRef.current) {
        e.preventDefault();
        e.stopPropagation();
        openMenu();
      }
    },
    [openMenu],
  );

  const renderPopover = () => {
    if (!open || typeof document === "undefined") return null;

    return createPortal(
      <div
        id={menuId}
        ref={popoverRef}
        className="new-conv-menu-popover topbar-widget-popover"
        role="dialog"
        aria-label="新建对话"
        tabIndex={-1}
        style={popoverStyle || undefined}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={handlePopoverKeyDown}
        data-new-conv-menu="true"
      >
        {!hasKUser ? (
          <div className="new-conv-menu-alert new-conv-menu-alert--warn" role="alert">
            <div className="new-conv-menu-alert-body">
              <Lock size={13} strokeWidth={2} className="new-conv-menu-alert-icon" aria-hidden="true" />
              <span>{MISSING_KUSER_ERROR}</span>
            </div>
          </div>
        ) : null}

        {/* Section 1: Agent Identity */}
        <div className="new-conv-menu-section" data-section="agent">
          <div className="new-conv-menu-section-head">
            <span className="new-conv-menu-section-title">Agent 身份</span>
            {agentsLoading ? (
              <span className="new-conv-menu-section-meta">
                <Loader2 size={11} className="new-conv-menu-spin" aria-hidden="true" />
                加载中
              </span>
            ) : agentsError ? (
              <button
                type="button"
                className="new-conv-menu-inline-retry"
                onClick={() => void loadAgents(openSeqRef.current)}
              >
                重试
              </button>
            ) : null}
          </div>

          {agentsError && agentOptions.length === 0 ? (
            <div className="new-conv-menu-hint" role="alert">
              <span>{agentsError}</span>
            </div>
          ) : (
            <div
              className="new-conv-menu-list"
              role="radiogroup"
              aria-label="选择 Agent 身份"
            >
              {agentOptions.length === 0 && !agentsLoading ? (
                <div className="new-conv-menu-hint">暂无可用 Agent 身份</div>
              ) : null}
              {agentOptions.map((opt, idx) => {
                const selected = selectedAgentId === opt.id;
                return (
                  <button
                    key={opt.id}
                    ref={(el) => {
                      if (el) agentItemRefs.current.set(opt.id, el);
                      else agentItemRefs.current.delete(opt.id);
                    }}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    tabIndex={activeAgentTabId === opt.id ? 0 : -1}
                    disabled={Boolean(pendingBind?.id)}
                    className={`new-conv-menu-item${selected ? " is-selected" : ""}`}
                    data-agent-option={opt.id}
                    onFocus={() => setFocusedAgentId(opt.id)}
                    onClick={() => {
                      if (pendingBind?.id) return;
                      setSelectedAgentId(opt.id);
                      setFocusedAgentId(opt.id);
                      setSubmitError("");
                    }}
                    onKeyDown={(e) => handleAgentKeyDown(e, idx)}
                    title={opt.subId ? `${opt.label} (${opt.subId})` : opt.label}
                  >
                    <span className="new-conv-menu-item-icon" aria-hidden="true">
                      <Bot size={13} strokeWidth={2} />
                    </span>
                    <span className="new-conv-menu-item-label">{opt.label}</span>
                    {opt.subId ? (
                      <span className="new-conv-menu-item-sub">{opt.subId}</span>
                    ) : null}
                    {opt.encrypted ? (
                      <span
                        className="new-conv-menu-item-badge"
                        title="端到端加密身份"
                        aria-label="端到端加密身份"
                      >
                        <Lock size={11} strokeWidth={2.2} aria-hidden="true" />
                      </span>
                    ) : null}
                    {selected ? (
                      <Check size={13} strokeWidth={2.4} className="new-conv-menu-check" aria-hidden="true" />
                    ) : null}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Section 2: Project / Nested Folder Destination */}
        <div className="new-conv-menu-section" data-section="location">
          <div className="new-conv-menu-section-head">
            <span className="new-conv-menu-section-title">归属位置</span>
            {projectsLoading ? (
              <span className="new-conv-menu-section-meta">
                <Loader2 size={11} className="new-conv-menu-spin" aria-hidden="true" />
                加载中
              </span>
            ) : projectsError ? (
              <button
                type="button"
                className="new-conv-menu-inline-retry"
                onClick={() => void loadProjects(openSeqRef.current)}
              >
                重试
              </button>
            ) : null}
          </div>

          <div
            className="new-conv-menu-list new-conv-menu-list--tree"
            role="tree"
            aria-label="选择项目或文件夹"
          >
            {locationRows.map((row, idx) => {
              const isSelected =
                row.kind === "none"
                  ? selectedProjectId === null && selectedFolderId === null
                  : row.kind === "project"
                    ? selectedProjectId === row.projectId && selectedFolderId === null
                    : selectedProjectId === row.projectId && selectedFolderId === row.folderId;

              const indentPx = row.depth * 14;

              if (row.kind === "none") {
                return (
                  <button
                    key={row.key}
                    ref={(el) => {
                      if (el) treeItemRefs.current.set(row.key, el);
                      else treeItemRefs.current.delete(row.key);
                    }}
                    type="button"
                    role="treeitem"
                    aria-level={1}
                    aria-selected={isSelected}
                    tabIndex={activeTreeTabKey === row.key ? 0 : -1}
                    className={`new-conv-menu-item${isSelected ? " is-selected" : ""}`}
                    data-location-option="none"
                    onFocus={() => setFocusedTreeKey(row.key)}
                    onClick={() => selectLocation(null, null)}
                    onKeyDown={(e) => handleTreeKeyDown(e, row, idx)}
                  >
                    <span className="new-conv-menu-item-icon" aria-hidden="true">
                      <MessageSquare size={13} strokeWidth={2} />
                    </span>
                    <span className="new-conv-menu-item-label">无项目</span>
                    {isSelected ? (
                      <Check size={13} strokeWidth={2.4} className="new-conv-menu-check" aria-hidden="true" />
                    ) : null}
                  </button>
                );
              }

              const showChevron = row.kind === "project" || row.hasChildren;
              const folderStatusBelow =
                row.kind === "project" && row.expanded ? (
                  row.loadingFolders ? (
                    <div
                      key={`${row.key}:loading`}
                      className="new-conv-menu-hint"
                      style={{ paddingLeft: `${26 + 14}px` }}
                    >
                      <span>加载文件夹…</span>
                    </div>
                  ) : row.foldersError ? (
                    <div
                      key={`${row.key}:error`}
                      className="new-conv-menu-hint"
                      style={{ paddingLeft: `${26 + 14}px` }}
                    >
                      <span>文件夹加载失败</span>
                      <button
                        type="button"
                        className="new-conv-menu-inline-retry"
                        onClick={() => void loadProjectFolders(row.projectId)}
                      >
                        重试
                      </button>
                    </div>
                  ) : row.folderCount === 0 ? (
                    <div
                      key={`${row.key}:empty`}
                      className="new-conv-menu-hint"
                      style={{ paddingLeft: `${26 + 14}px` }}
                    >
                      <span>暂无文件夹</span>
                    </div>
                  ) : null
                ) : null;

              return (
                <React.Fragment key={row.key}>
                  <div
                    className={`new-conv-menu-tree-row${isSelected ? " is-selected" : ""}`}
                    style={indentPx > 0 ? { paddingLeft: `${indentPx}px` } : undefined}
                  >
                    {showChevron ? (
                      <button
                        type="button"
                        className="new-conv-menu-chevron-btn"
                        tabIndex={-1}
                        aria-label={
                          row.expanded
                            ? `收起${row.label}`
                            : `展开${row.label}`
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          if (row.kind === "project") {
                            toggleProjectExpanded(row.projectId);
                          } else {
                            toggleFolderExpanded(row.folderId);
                          }
                        }}
                      >
                        <ChevronRight
                          size={12}
                          strokeWidth={2.2}
                          className={`new-conv-menu-chevron${row.expanded ? " is-open" : ""}`}
                          aria-hidden="true"
                        />
                      </button>
                    ) : (
                      <span className="new-conv-menu-chevron-spacer" aria-hidden="true" />
                    )}
                    <button
                      ref={(el) => {
                        if (el) treeItemRefs.current.set(row.key, el);
                        else treeItemRefs.current.delete(row.key);
                      }}
                      type="button"
                      role="treeitem"
                      aria-level={row.depth + 1}
                      aria-expanded={showChevron ? row.expanded : undefined}
                      aria-selected={isSelected}
                      tabIndex={activeTreeTabKey === row.key ? 0 : -1}
                      className={`new-conv-menu-item${isSelected ? " is-selected" : ""}`}
                      data-location-option={row.key}
                      data-project-id={row.projectId || undefined}
                      data-folder-id={row.folderId || undefined}
                      data-folder-depth={row.kind === "folder" ? String(row.depth) : undefined}
                      onFocus={() => setFocusedTreeKey(row.key)}
                      onClick={() =>
                        selectLocation(row.projectId, row.folderId, {
                          autoExpandProject: row.kind === "project",
                        })
                      }
                      onKeyDown={(e) => handleTreeKeyDown(e, row, idx)}
                      title={row.pathLabel}
                    >
                      <span className="new-conv-menu-item-icon" aria-hidden="true">
                        {row.kind === "project" ? (
                          <FolderKanban size={13} strokeWidth={2} />
                        ) : (
                          <Folder size={13} strokeWidth={2} />
                        )}
                      </span>
                      <span className="new-conv-menu-item-label">{row.label}</span>
                      {row.archived ? (
                        <span className="new-conv-menu-item-tag">已归档</span>
                      ) : null}
                      {isSelected ? (
                        <Check size={13} strokeWidth={2.4} className="new-conv-menu-check" aria-hidden="true" />
                      ) : null}
                    </button>
                  </div>
                  {folderStatusBelow}
                </React.Fragment>
              );
            })}
            {projectsError ? (
              <div className="new-conv-menu-hint">
                <span>项目加载失败：{projectsError}</span>
              </div>
            ) : null}
          </div>
        </div>

        {/* Inline Creation / Binding Error */}
        {submitError ? (
          <div className="new-conv-menu-alert" role="alert" data-new-conv-error="true">
            <div className="new-conv-menu-alert-body">
              <AlertCircle size={13} strokeWidth={2} className="new-conv-menu-alert-icon" aria-hidden="true" />
              <span>{submitError}</span>
            </div>
            {pendingBind?.id ? (
              <div className="new-conv-menu-alert-actions">
                <button
                  type="button"
                  className="new-conv-menu-alert-btn"
                  disabled={submitting}
                  onClick={handleOpenUnboundCreated}
                >
                  直接打开
                </button>
                <button
                  type="button"
                  className="new-conv-menu-alert-btn"
                  disabled={submitting}
                  onClick={() => void handleConfirmCreate()}
                >
                  重试归属
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Minimalist Footer */}
        <div className="new-conv-menu-footer">
          <span className="new-conv-menu-summary" title={`端到端加密 · ${selectedLocationLabel}`}>
            <Lock size={11} strokeWidth={2.2} aria-hidden="true" />
            <span className="new-conv-menu-summary-text">{selectedLocationLabel}</span>
          </span>
          <div className="new-conv-menu-footer-actions">
            <button
              type="button"
              className="new-conv-menu-btn new-conv-menu-btn--ghost"
              disabled={submitting}
              onClick={() => closeMenu({ restoreFocus: true })}
              data-new-conv-cancel="true"
            >
              取消
            </button>
            <button
              type="button"
              className="new-conv-menu-btn new-conv-menu-btn--primary"
              disabled={!canConfirm}
              onClick={() => void handleConfirmCreate()}
              data-new-conv-confirm="true"
            >
              {submitting ? (
                <>
                  <Loader2 size={12} className="new-conv-menu-spin" aria-hidden="true" />
                  <span>创建中…</span>
                </>
              ) : pendingBind?.id ? (
                "重试归属"
              ) : (
                "创建对话"
              )}
            </button>
          </div>
        </div>
      </div>,
      document.body,
    );
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`conversation-icon-btn${open ? " is-active" : ""}`}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={toggleMenu}
        onKeyDown={handleTriggerKeyDown}
        title={`新建对话（${isMac() ? "⌘N" : "Ctrl+N"}）`}
        aria-label="新建对话"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
      >
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <line x1="12" y1="5" x2="12" y2="19" />
          <line x1="5" y1="12" x2="19" y2="12" />
        </svg>
      </button>
      {renderPopover()}
    </>
  );
}
