import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertCircle,
  Bot,
  Check,
  ChevronRight,
  CornerDownLeft,
  Folder,
  FolderKanban,
  Loader2,
  Lock,
  MessageSquare,
  ShieldCheck,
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
  buildAccountIdentity,
  buildLocationTreeRows,
  computeSubmenuPosition,
  createConversationWithTarget,
  extractErrorMessage,
  hasLocalKUser,
  isRestorableFocusTarget,
  readNewConversationPreference,
  resolveDefaultAgentSelection,
  resolveLocationDisplayLabel,
  saveNewConversationPreference,
  shouldConfirmOnMainMenuEnter,
  shouldToggleNewConversationMenuShortcut,
  validateSavedNewConversationTarget,
} from "../lib/newConversationMenu.mjs";
import "./new-conversation-menu.css";

const MAIN_POPOVER_WIDTH = 272;
const SUBMENU_WIDTH = 264;
const VIEWPORT_MARGIN = 8;

function serverBaseOf(session) {
  return String(session?.server_base_url || "").trim().replace(/\/$/, "");
}

function getFocusableControls(root) {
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

function isImeEvent(e) {
  return Boolean(
    e && (e.isComposing || e.nativeEvent?.isComposing || e.keyCode === 229 || e.nativeEvent?.keyCode === 229),
  );
}

/**
 * Top-left "+" New Conversation dropdown:
 * - Compact main popover displays two rounded-rectangle summary rows:
 *     1. 「所用身份」 (current selected Agent identity + right arrow -> Level-2 submenu)
 *     2. 「所属项目」 (current selected No-Project / Project / Nested Folder + right arrow -> Level-2 submenu)
 * - Footer confirm CTA displays an Enter/Return icon; pressing Enter on the main popover
 *   immediately confirms creation (zero mouse required).
 * - When a Level-2 submenu is open, Enter prioritizes selecting the focused submenu item
 *   (closing ONLY the submenu, never creating). Esc exits layer-by-layer via escClaimRegistry LIFO.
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
  const agentSubmenuId = useId();
  const locationSubmenuId = useId();

  const [open, setOpen] = useState(false);
  /** null | "agent" | "location" */
  const [activeSubmenu, setActiveSubmenu] = useState(null);
  const [popoverStyle, setPopoverStyle] = useState(null);
  const [submenuStyle, setSubmenuStyle] = useState(null);

  const [hasKUser, setHasKUser] = useState(() => hasLocalKUser());

  const [agentIds, setAgentIds] = useState([]);
  const [agentProfiles, setAgentProfiles] = useState({});
  const [agentsLoading, setAgentsLoading] = useState(false);
  const [agentsLoaded, setAgentsLoaded] = useState(false);
  const [agentsError, setAgentsError] = useState("");
  const [selectedAgentId, setSelectedAgentId] = useState("");

  const [projects, setProjects] = useState([]);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [projectsError, setProjectsError] = useState("");
  const [expandedProjectIds, setExpandedProjectIds] = useState(() => new Set());
  const [collapsedFolderIds, setCollapsedFolderIds] = useState(() => new Set());
  const [foldersByProject, setFoldersByProject] = useState({});

  const [selectedProjectId, setSelectedProjectId] = useState(null);
  const [selectedFolderId, setSelectedFolderId] = useState(null);
  const [focusedAgentId, setFocusedAgentId] = useState("");
  const [focusedTreeKey, setFocusedTreeKey] = useState("none");

  const [savedPref, setSavedPref] = useState(null);
  const [prefLoading, setPrefLoading] = useState(false);
  const [prefNotice, setPrefNotice] = useState("");
  const [prefNoticeRetryable, setPrefNoticeRetryable] = useState(false);
  const [userTouchedAgent, setUserTouchedAgent] = useState(false);
  const [userTouchedLocation, setUserTouchedLocation] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  /** When startConversation succeeded but placement failed, keep cid so retry never duplicates. */
  const [pendingBind, setPendingBind] = useState(null);

  const triggerRef = useRef(null);
  const popoverRef = useRef(null);
  const submenuRef = useRef(null);
  const agentRowRef = useRef(null);
  const locationRowRef = useRef(null);
  const confirmBtnRef = useRef(null);
  const prevFocusRef = useRef(null);
  const agentItemRefs = useRef(new Map());
  const treeItemRefs = useRef(new Map());

  const openSeqRef = useRef(0);
  const submittingRef = useRef(false);
  submittingRef.current = submitting;
  const openRef = useRef(false);
  openRef.current = open;
  const activeSubmenuRef = useRef(null);
  activeSubmenuRef.current = activeSubmenu;
  const agentIdsRef = useRef([]);
  agentIdsRef.current = agentIds;
  const savedPrefRef = useRef(null);
  savedPrefRef.current = savedPref;
  const prefLoadingRef = useRef(false);
  prefLoadingRef.current = prefLoading;
  const userTouchedAgentRef = useRef(false);
  const userTouchedLocationRef = useRef(false);
  /** Per-account in-memory fallback for the current session only (cleared immediately on account switch). */
  const lastCommittedPrefRef = useRef(null);
  const focusMainOnOpenRef = useRef(false);
  const focusSubmenuOnOpenRef = useRef(false);

  const base = serverBaseOf(session);
  const accountIdentity = useMemo(() => buildAccountIdentity(session), [session]);
  const prevAccountIdentityRef = useRef(accountIdentity);

  // Strict per-account isolation: reset all cached & in-flight state immediately on account switch / logout / re-login.
  useEffect(() => {
    if (prevAccountIdentityRef.current === accountIdentity) return;
    prevAccountIdentityRef.current = accountIdentity;
    openSeqRef.current += 1;
    submittingRef.current = false;
    setSubmitting(false);
    agentIdsRef.current = [];
    lastCommittedPrefRef.current = null;
    savedPrefRef.current = null;
    prefLoadingRef.current = false;
    userTouchedAgentRef.current = false;
    userTouchedLocationRef.current = false;
    focusMainOnOpenRef.current = false;
    focusSubmenuOnOpenRef.current = false;
    setSavedPref(null);
    setPrefLoading(false);
    setPrefNotice("");
    setPrefNoticeRetryable(false);
    setUserTouchedAgent(false);
    setUserTouchedLocation(false);
    setAgentIds([]);
    setAgentProfiles({});
    setAgentsLoading(false);
    setAgentsLoaded(false);
    setAgentsError("");
    setSelectedAgentId("");
    setProjects([]);
    setProjectsLoading(false);
    setProjectsLoaded(false);
    setProjectsError("");
    setExpandedProjectIds(new Set());
    setCollapsedFolderIds(new Set());
    setFoldersByProject({});
    setSelectedProjectId(null);
    setSelectedFolderId(null);
    setFocusedAgentId("");
    setFocusedTreeKey("none");
    setSubmitError("");
    setPendingBind(null);
    setActiveSubmenu(null);
    if (openRef.current) {
      setOpen(false);
      prevFocusRef.current = null;
    }
  }, [accountIdentity]);

  const computeMainPosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger || typeof window === "undefined") return;
    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    const width = Math.min(MAIN_POPOVER_WIDTH, Math.max(220, vw - VIEWPORT_MARGIN * 2));
    const left = Math.max(
      VIEWPORT_MARGIN,
      Math.min(rect.left, vw - width - VIEWPORT_MARGIN),
    );
    const top = Math.max(
      VIEWPORT_MARGIN,
      Math.min(rect.bottom + 6, vh - 120),
    );
    const maxHeight = Math.max(180, vh - top - VIEWPORT_MARGIN);
    setPopoverStyle({
      left: `${Math.round(left)}px`,
      top: `${Math.round(top)}px`,
      width: `${Math.round(width)}px`,
      maxHeight: `${Math.round(maxHeight)}px`,
    });
  }, []);

  const computeSubmenuPos = useCallback((kind = activeSubmenuRef.current) => {
    if (!kind || typeof window === "undefined") return;
    const anchorEl = kind === "agent" ? agentRowRef.current : locationRowRef.current;
    const popEl = popoverRef.current;
    if (!anchorEl || !popEl) return;
    const anchorRect = anchorEl.getBoundingClientRect();
    const popoverRect = popEl.getBoundingClientRect();
    const subRect = submenuRef.current?.getBoundingClientRect?.() || null;
    const pos = computeSubmenuPosition({
      anchorRect,
      popoverRect,
      submenuWidth: SUBMENU_WIDTH,
      submenuEstimatedHeight: subRect && subRect.height > 40 ? subRect.height : 260,
      viewportWidth: window.innerWidth || 1024,
      viewportHeight: window.innerHeight || 768,
      margin: VIEWPORT_MARGIN,
      gap: 6,
    });
    setSubmenuStyle({
      left: `${pos.left}px`,
      top: `${pos.top}px`,
      width: `${pos.width}px`,
      maxHeight: `${pos.maxHeight}px`,
    });
  }, []);

  const restoreFocusTarget = useCallback(() => {
    const prev = prevFocusRef.current;
    prevFocusRef.current = null;
    if (isRestorableFocusTarget(prev, [popoverRef.current, submenuRef.current])) {
      prev.focus({ preventScroll: true });
      return;
    }
    if (triggerRef.current && triggerRef.current.isConnected && !triggerRef.current.disabled) {
      triggerRef.current.focus({ preventScroll: true });
    }
  }, []);

  const closeSubmenu = useCallback(({ restoreRowFocus = true } = {}) => {
    const prevKind = activeSubmenuRef.current;
    focusSubmenuOnOpenRef.current = false;
    setActiveSubmenu(null);
    if (restoreRowFocus && prevKind) {
      const targetRow = prevKind === "agent" ? agentRowRef.current : locationRowRef.current;
      if (targetRow && targetRow.isConnected && !targetRow.disabled) {
        targetRow.focus({ preventScroll: true });
      } else if (confirmBtnRef.current && confirmBtnRef.current.isConnected && !confirmBtnRef.current.disabled) {
        confirmBtnRef.current.focus({ preventScroll: true });
      } else {
        popoverRef.current?.focus({ preventScroll: true });
      }
    }
  }, []);

  const closeMenu = useCallback(
    ({ restoreFocus = false } = {}) => {
      if (submittingRef.current) return;
      openSeqRef.current += 1;
      focusMainOnOpenRef.current = false;
      focusSubmenuOnOpenRef.current = false;
      setActiveSubmenu(null);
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

  const handleMainEsc = useCallback(() => {
    closeMenu({ restoreFocus: true });
  }, [closeMenu]);

  const handleSubmenuEsc = useCallback(() => {
    closeSubmenu({ restoreRowFocus: true });
  }, [closeSubmenu]);

  // Layered LIFO Esc stack:
  // Layer 1 (main menu) registered first; Layer 2 (submenu) registered second so Esc closes submenu FIRST.
  useEscClaim(open, handleMainEsc);
  useEscClaim(Boolean(open && activeSubmenu), handleSubmenuEsc);
  useBrowserOcclusionClaim(open);

  const loadAgents = useCallback(
    async (seq) => {
      if (!coreApi || typeof coreApi.getAgentIds !== "function") {
        const fallbackIds = Array.isArray(fallbackAgentOptions)
          ? fallbackAgentOptions.map((o) => String(o?.value || "").trim()).filter(Boolean)
          : [];
        if (seq !== openSeqRef.current) return;
        agentIdsRef.current = fallbackIds;
        setAgentIds(fallbackIds);
        setAgentsLoaded(true);
        setSelectedAgentId((prev) => {
          if (userTouchedAgentRef.current) return prev || resolveDefaultAgentSelection(fallbackIds);
          if (savedPrefRef.current?.agentId) return savedPrefRef.current.agentId;
          if (prefLoadingRef.current && prev) return prev;
          return prev && fallbackIds.includes(prev) ? prev : resolveDefaultAgentSelection(fallbackIds);
        });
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
        agentIdsRef.current = ids;
        setAgentIds(ids);
        setAgentsLoaded(true);
        setSelectedAgentId((prev) => {
          if (userTouchedAgentRef.current) return prev || resolveDefaultAgentSelection(ids);
          if (savedPrefRef.current?.agentId) return savedPrefRef.current.agentId;
          if (prefLoadingRef.current && prev) return prev;
          return prev && ids.includes(prev) ? prev : resolveDefaultAgentSelection(ids);
        });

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
        agentIdsRef.current = [];
        setAgentIds([]);
        setAgentsLoaded(false);
        if (!savedPrefRef.current?.agentId && !userTouchedAgentRef.current) {
          setSelectedAgentId("");
        }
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
        setProjectsLoaded(true);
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
        setProjectsLoaded(true);
      } catch (e) {
        if (seq !== openSeqRef.current) return;
        setProjectsLoaded(false);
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

  const loadPreference = useCallback(
    async (seq) => {
      prefLoadingRef.current = true;
      setPrefLoading(true);
      try {
        if (session) setFlowtaskSession(session);
        const res = await readNewConversationPreference({
          coreApi,
          sessionBase: base,
          buildAuthHeaders,
        });
        if (seq !== openSeqRef.current) return;
        prefLoadingRef.current = false;
        setPrefLoading(false);

        const localFallback = lastCommittedPrefRef.current;

        if (res.ok && res.status === "valid" && res.value) {
          const remotePref = res.value;
          const matchesUnsynced =
            localFallback?.syncFailed &&
            localFallback.value &&
            localFallback.value.agentId === remotePref.agentId &&
            localFallback.value.projectId === remotePref.projectId &&
            localFallback.value.folderId === remotePref.folderId;

          if (localFallback?.syncFailed && localFallback.value && !matchesUnsynced) {
            const kept = localFallback.value;
            savedPrefRef.current = kept;
            setSavedPref(kept);
            setPrefNotice(
              `上次新建偏好同步失败（${localFallback.syncError || "网络异常"}），已保留本机本次选择`,
            );
            setPrefNoticeRetryable(false);
            if (!userTouchedAgentRef.current) setSelectedAgentId(kept.agentId);
            if (!userTouchedLocationRef.current) {
              setSelectedProjectId(kept.projectId);
              setSelectedFolderId(kept.folderId);
              if (kept.projectId && kept.folderId) {
                void loadProjectFolders(kept.projectId, seq);
              }
            }
            return;
          }

          savedPrefRef.current = remotePref;
          setSavedPref(remotePref);
          lastCommittedPrefRef.current = {
            value: remotePref,
            syncFailed: false,
            syncError: "",
          };
          setPrefNotice("");
          setPrefNoticeRetryable(false);
          if (!userTouchedAgentRef.current) {
            setSelectedAgentId(remotePref.agentId);
          }
          if (!userTouchedLocationRef.current) {
            setSelectedProjectId(remotePref.projectId);
            setSelectedFolderId(remotePref.folderId);
            if (remotePref.projectId && remotePref.folderId) {
              void loadProjectFolders(remotePref.projectId, seq);
            }
          }
          return;
        }

        if (res.ok) {
          if (localFallback?.syncFailed && localFallback.value) {
            const kept = localFallback.value;
            savedPrefRef.current = kept;
            setSavedPref(kept);
            setPrefNotice(
              `上次新建偏好同步失败（${localFallback.syncError || "网络异常"}），已保留本机本次选择`,
            );
            setPrefNoticeRetryable(false);
            if (!userTouchedAgentRef.current) setSelectedAgentId(kept.agentId);
            if (!userTouchedLocationRef.current) {
              setSelectedProjectId(kept.projectId);
              setSelectedFolderId(kept.folderId);
              if (kept.projectId && kept.folderId) {
                void loadProjectFolders(kept.projectId, seq);
              }
            }
            return;
          }

          savedPrefRef.current = null;
          setSavedPref(null);
          lastCommittedPrefRef.current = null;
          setPrefNotice("");
          setPrefNoticeRetryable(false);
          if (!userTouchedAgentRef.current) {
            setSelectedAgentId((prev) => {
              const liveIds = agentIdsRef.current;
              if (liveIds.length > 0) {
                return resolveDefaultAgentSelection(liveIds);
              }
              return prev || "";
            });
          }
          if (!userTouchedLocationRef.current) {
            setSelectedProjectId(null);
            setSelectedFolderId(null);
          }
          return;
        }

        // Network / service read failure: NEVER discard the user's current visible choice.
        if (localFallback?.value) {
          const kept = localFallback.value;
          savedPrefRef.current = kept;
          setSavedPref(kept);
          if (!userTouchedAgentRef.current) setSelectedAgentId(kept.agentId);
          if (!userTouchedLocationRef.current) {
            setSelectedProjectId(kept.projectId);
            setSelectedFolderId(kept.folderId);
            if (kept.projectId && kept.folderId) {
              void loadProjectFolders(kept.projectId, seq);
            }
          }
        } else {
          savedPrefRef.current = null;
          setSavedPref(null);
          if (!userTouchedAgentRef.current) {
            setSelectedAgentId(
              (prev) => prev || resolveDefaultAgentSelection(agentIdsRef.current),
            );
          }
        }

        if (res.status === "error") {
          setPrefNotice(
            `未能读取跨设备新建偏好（${res.error || "网络异常"}），已保留当前选择`,
          );
          setPrefNoticeRetryable(true);
        }
      } catch (e) {
        if (seq !== openSeqRef.current) return;
        prefLoadingRef.current = false;
        setPrefLoading(false);
        setPrefNotice(
          `未能读取跨设备新建偏好（${extractErrorMessage(e, "网络异常")}），已保留当前选择`,
        );
        setPrefNoticeRetryable(true);
      }
    },
    [base, coreApi, loadProjectFolders, session],
  );

  const openMenu = useCallback(() => {
    if (!openRef.current) {
      const active = typeof document !== "undefined" ? document.activeElement : null;
      if (active && !popoverRef.current?.contains(active) && !submenuRef.current?.contains(active)) {
        prevFocusRef.current = active;
      }
    }
    const seq = ++openSeqRef.current;
    focusMainOnOpenRef.current = true;
    focusSubmenuOnOpenRef.current = false;
    userTouchedAgentRef.current = false;
    userTouchedLocationRef.current = false;
    setUserTouchedAgent(false);
    setUserTouchedLocation(false);
    setActiveSubmenu(null);
    setHasKUser(hasLocalKUser());

    const seedPref = lastCommittedPrefRef.current?.value || null;
    savedPrefRef.current = seedPref;
    setSavedPref(seedPref);
    setSelectedAgentId(seedPref?.agentId || resolveDefaultAgentSelection(agentIdsRef.current));
    setSelectedProjectId(seedPref?.projectId || null);
    setSelectedFolderId(seedPref?.projectId ? seedPref.folderId || null : null);
    setFocusedAgentId("");
    setFocusedTreeKey(
      !seedPref?.projectId
        ? "none"
        : seedPref.folderId
          ? `folder:${seedPref.projectId}:${seedPref.folderId}`
          : `project:${seedPref.projectId}`,
    );
    setExpandedProjectIds(new Set());
    setCollapsedFolderIds(new Set());
    setFoldersByProject({});
    setAgentsLoaded(false);
    setProjectsLoaded(false);
    setSubmitError("");
    setPendingBind(null);
    if (lastCommittedPrefRef.current?.syncFailed) {
      setPrefNotice(
        `上次新建偏好同步失败（${lastCommittedPrefRef.current.syncError || "网络异常"}），已保留本机本次选择`,
      );
      setPrefNoticeRetryable(false);
    } else {
      setPrefNotice("");
      setPrefNoticeRetryable(false);
    }
    computeMainPosition();
    setOpen(true);
    void loadPreference(seq);
    void loadAgents(seq);
    void loadProjects(seq);
    if (seedPref?.projectId && seedPref?.folderId) {
      void loadProjectFolders(seedPref.projectId, seq);
    }
  }, [computeMainPosition, loadAgents, loadPreference, loadProjectFolders, loadProjects]);

  const toggleMenu = useCallback(() => {
    if (openRef.current) {
      closeMenu({ restoreFocus: false });
    } else {
      openMenu();
    }
  }, [closeMenu, openMenu]);

  const openSubmenu = useCallback(
    (kind) => {
      if (submittingRef.current) return;
      if (kind === "agent" && pendingBind?.id) return;
      if (kind === "location" && selectedProjectId) {
        const projectExists = projects.some(
          (p) => p && p.id != null && String(p.id).trim() === selectedProjectId,
        );
        if (projectExists) {
          setExpandedProjectIds((prev) => {
            if (prev.has(selectedProjectId)) return prev;
            const next = new Set(prev);
            next.add(selectedProjectId);
            return next;
          });
          if (!foldersByProject[selectedProjectId]) {
            void loadProjectFolders(selectedProjectId);
          }
        }
      }
      focusSubmenuOnOpenRef.current = true;
      setActiveSubmenu(kind);
      computeSubmenuPos(kind);
    },
    [computeSubmenuPos, foldersByProject, loadProjectFolders, pendingBind, projects, selectedProjectId],
  );

  const toggleSubmenu = useCallback(
    (kind) => {
      if (activeSubmenuRef.current === kind) {
        closeSubmenu({ restoreRowFocus: false });
      } else {
        openSubmenu(kind);
      }
    },
    [closeSubmenu, openSubmenu],
  );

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

  // Outside mousedown closes menu (and submenu) cleanly without creating
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => {
      if (submittingRef.current) return;
      const target = e.target;
      if (
        popoverRef.current?.contains(target) ||
        submenuRef.current?.contains(target) ||
        triggerRef.current?.contains(target)
      ) {
        return;
      }
      closeMenu({ restoreFocus: false });
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open, closeMenu]);

  // Keep main popover & submenu aligned on resize / scroll / dynamic submenu growth
  useEffect(() => {
    if (!open) return undefined;
    computeMainPosition();
    if (activeSubmenu) computeSubmenuPos(activeSubmenu);
    const onReposition = () => {
      computeMainPosition();
      if (activeSubmenuRef.current) computeSubmenuPos(activeSubmenuRef.current);
    };
    window.addEventListener("resize", onReposition);
    window.addEventListener("scroll", onReposition, true);
    return () => {
      window.removeEventListener("resize", onReposition);
      window.removeEventListener("scroll", onReposition, true);
    };
  }, [open, activeSubmenu, computeMainPosition, computeSubmenuPos]);

  useLayoutEffect(() => {
    if (!open || !activeSubmenu) return undefined;
    computeSubmenuPos(activeSubmenu);
    if (typeof ResizeObserver === "undefined" || !submenuRef.current) return undefined;
    const observer = new ResizeObserver(() => computeSubmenuPos(activeSubmenu));
    observer.observe(submenuRef.current);
    return () => observer.disconnect();
  }, [open, activeSubmenu, computeSubmenuPos]);

  // Initial focus inside main popover once opened
  useLayoutEffect(() => {
    if (!open || !focusMainOnOpenRef.current || !popoverRef.current) return;
    focusMainOnOpenRef.current = false;
    const target =
      (agentRowRef.current && !agentRowRef.current.disabled && agentRowRef.current) ||
      (locationRowRef.current && !locationRowRef.current.disabled && locationRowRef.current) ||
      popoverRef.current;
    target.focus({ preventScroll: true });
  }, [open]);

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

  const selectedAgentOption = useMemo(() => {
    if (selectedAgentId) {
      const found = agentOptions.find((o) => o.id === selectedAgentId);
      if (found) return found;
      return {
        id: selectedAgentId,
        label: formatAgentDisplayLabel(selectedAgentId),
        subId: "",
        encrypted: Boolean(agentProfiles[selectedAgentId]?.encrypted),
      };
    }
    return agentOptions[0] || null;
  }, [agentOptions, agentProfiles, selectedAgentId]);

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

  const selectedLocationLabel = useMemo(
    () =>
      selectedLocationRow?.pathLabel ||
      resolveLocationDisplayLabel({
        projectId: selectedProjectId,
        folderId: selectedFolderId,
        projects,
        foldersByProject,
        fallbackProjectName:
          savedPref && savedPref.projectId === selectedProjectId ? savedPref.projectName : null,
        fallbackFolderPath:
          savedPref &&
          savedPref.projectId === selectedProjectId &&
          savedPref.folderId === selectedFolderId
            ? savedPref.folderPath
            : null,
      }),
    [selectedLocationRow, selectedProjectId, selectedFolderId, projects, foldersByProject, savedPref],
  );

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

  // Initial focus inside Level-2 submenu once opened (waits cleanly if agents are still loading)
  useLayoutEffect(() => {
    if (!open || !activeSubmenu || !focusSubmenuOnOpenRef.current || !submenuRef.current) return;
    if (activeSubmenu === "agent") {
      const targetId =
        selectedAgentId && agentItemRefs.current.has(selectedAgentId)
          ? selectedAgentId
          : agentIds[0] || "";
      const targetBtn = targetId ? agentItemRefs.current.get(targetId) : null;
      if (targetBtn && typeof targetBtn.focus === "function") {
        focusSubmenuOnOpenRef.current = false;
        setFocusedAgentId(targetId);
        targetBtn.focus({ preventScroll: true });
        return;
      }
      if (agentsLoading) {
        if (document.activeElement !== submenuRef.current) {
          submenuRef.current.focus({ preventScroll: true });
        }
        return;
      }
      focusSubmenuOnOpenRef.current = false;
      const focusables = getFocusableControls(submenuRef.current);
      (focusables[0] || submenuRef.current).focus({ preventScroll: true });
      return;
    }

    // Location submenu: "无项目" is always present synchronously
    const desiredKey = selectedLocationRow?.key || "none";
    const targetTree =
      treeItemRefs.current.get(desiredKey) || treeItemRefs.current.get("none");
    focusSubmenuOnOpenRef.current = false;
    if (targetTree && typeof targetTree.focus === "function") {
      setFocusedTreeKey(desiredKey);
      targetTree.focus({ preventScroll: true });
    } else {
      submenuRef.current.focus({ preventScroll: true });
    }
  }, [open, activeSubmenu, agentsLoading, agentIds, selectedAgentId, selectedLocationRow]);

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

  const chooseAgentAndCloseSubmenu = useCallback(
    (agentId) => {
      if (pendingBind?.id) return;
      userTouchedAgentRef.current = true;
      setUserTouchedAgent(true);
      setSelectedAgentId(agentId);
      setFocusedAgentId(agentId);
      setSubmitError("");
      closeSubmenu({ restoreRowFocus: true });
    },
    [closeSubmenu, pendingBind],
  );

  const chooseLocationAndCloseSubmenu = useCallback(
    (projectId, folderId) => {
      userTouchedLocationRef.current = true;
      setUserTouchedLocation(true);
      setSelectedProjectId(projectId);
      setSelectedFolderId(folderId);
      setFocusedTreeKey(
        !projectId ? "none" : folderId ? `folder:${projectId}:${folderId}` : `project:${projectId}`,
      );
      setSubmitError("");
      closeSubmenu({ restoreRowFocus: true });
    },
    [closeSubmenu],
  );

  const persistPreferenceAfterSuccess = useCallback(
    async ({ agentId, projectId, folderId, reqSeq }) => {
      const resolvedProject = projectId
        ? projects.find((p) => p && p.id != null && String(p.id).trim() === projectId)
        : null;
      const projectName = projectId
        ? String(
            resolvedProject?.name ||
              (savedPrefRef.current?.projectId === projectId
                ? savedPrefRef.current?.projectName
                : "") ||
              "",
          ).trim() || null
        : null;
      const folderPath =
        projectId && folderId
          ? resolveLocationDisplayLabel({
              projectId,
              folderId,
              projects,
              foldersByProject,
              fallbackProjectName: projectName,
              fallbackFolderPath:
                savedPrefRef.current?.projectId === projectId &&
                savedPrefRef.current?.folderId === folderId
                  ? savedPrefRef.current?.folderPath
                  : null,
            })
          : null;

      const selection = {
        agentId,
        projectId: projectId || null,
        folderId: projectId ? folderId || null : null,
        projectName,
        folderPath,
      };

      if (session) setFlowtaskSession(session);
      const saveRes = await saveNewConversationPreference(selection, {
        coreApi,
        sessionBase: base,
        buildAuthHeaders,
      });
      if (reqSeq !== openSeqRef.current) return;

      const normalizedValue = saveRes.value || selection;
      if (saveRes.ok) {
        lastCommittedPrefRef.current = {
          value: normalizedValue,
          syncFailed: false,
          syncError: "",
        };
        savedPrefRef.current = normalizedValue;
        setSavedPref(normalizedValue);
        setPrefNotice("");
        setPrefNoticeRetryable(false);
      } else {
        const errDetail = saveRes.error || "网络异常";
        lastCommittedPrefRef.current = {
          value: normalizedValue,
          syncFailed: true,
          syncError: errDetail,
        };
        savedPrefRef.current = normalizedValue;
        setSavedPref(normalizedValue);
        if (errDetail !== "账号偏好服务不可用") {
          const warnMsg = `对话已创建，但新建偏好同步失败（${errDetail}），跨设备可能未更新`;
          setPrefNotice(warnMsg);
          setPrefNoticeRetryable(false);
          onError?.(warnMsg);
        }
      }
    },
    [base, coreApi, foldersByProject, onError, projects, session],
  );

  const finishSuccess = useCallback(
    (cid, seed, projectId, folderId) => {
      openSeqRef.current += 1;
      prevFocusRef.current = null;
      setSubmitting(false);
      setSubmitError("");
      setPendingBind(null);
      setActiveSubmenu(null);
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

  const prefValidation = useMemo(
    () =>
      validateSavedNewConversationTarget({
        savedPref,
        userTouchedAgent,
        userTouchedLocation,
        agentIds,
        agentsLoaded,
        agentsError,
        projects,
        projectsLoaded,
        projectsError,
        foldersByProject,
        formatAgentLabel: formatAgentDisplayLabel,
      }),
    [
      savedPref,
      userTouchedAgent,
      userTouchedLocation,
      agentIds,
      agentsLoaded,
      agentsError,
      projects,
      projectsLoaded,
      projectsError,
      foldersByProject,
    ],
  );

  const agentLoadBlocked = Boolean(agentsError && agentIds.length === 0);
  const waitingInitialAgents = Boolean(agentsLoading && !agentsLoaded);
  const waitingInitialPref = Boolean(prefLoading && (!userTouchedAgent || !userTouchedLocation));
  const waitingTargetVerification = Boolean(prefValidation.waitingVerification);
  const agentUnavailable = Boolean(prefValidation.agentIssue);
  const locationUnavailable = Boolean(prefValidation.locationIssue);

  const canConfirm = pendingBind?.id
    ? Boolean(!submitting && hasKUser && !locationUnavailable)
    : Boolean(
        !submitting &&
          hasKUser &&
          !agentLoadBlocked &&
          !waitingInitialAgents &&
          !waitingInitialPref &&
          !waitingTargetVerification &&
          !agentUnavailable &&
          !locationUnavailable &&
          Boolean(selectedAgentId),
      );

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

    if (!pendingBind?.id && (prefValidation.agentIssue || prefValidation.locationIssue)) {
      const msg =
        prefValidation.agentIssue?.message ||
        prefValidation.locationIssue?.message ||
        "上次保存的新建目标不可用，请重新选择";
      setSubmitError(msg);
      onError?.(msg);
      return;
    }

    if (!canConfirm) return;

    if (session) setFlowtaskSession(session);
    const reqSeq = openSeqRef.current;
    submittingRef.current = true;
    setSubmitting(true);
    setActiveSubmenu(null);
    setSubmitError("");
    onError?.("");

    try {
      // Retry placement on the ALREADY-CREATED conversation ID without creating a duplicate.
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
          await persistPreferenceAfterSuccess({
            agentId: pendingBind.agentId || selectedAgentId,
            projectId: selectedProjectId,
            folderId: selectedFolderId,
            reqSeq,
          });
          if (reqSeq !== openSeqRef.current) return;
          const {
            flowtask_project_id: _dropProjectId,
            flowtask_folder_id: _dropFolderId,
            ...cleanSeed
          } = pendingBind.seed || {};
          const nextSeed = {
            ...cleanSeed,
            ...(selectedProjectId ? { flowtask_project_id: selectedProjectId } : {}),
            ...(selectedProjectId && selectedFolderId
              ? { flowtask_folder_id: selectedFolderId }
              : {}),
          };
          finishSuccess(pendingBind.id, nextSeed, selectedProjectId, selectedFolderId);
          return;
        }
        const errMsg = `对话已创建，但归属到「${selectedLocationLabel}」失败：${extractErrorMessage(bindErr, "未知错误")}`;
        setSubmitError(errMsg);
        onError?.(errMsg);
        submittingRef.current = false;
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
        await persistPreferenceAfterSuccess({
          agentId: res.boundAgentId || selectedAgentId,
          projectId: res.projectId,
          folderId: res.folderId,
          reqSeq,
        });
        if (reqSeq !== openSeqRef.current) return;
        finishSuccess(res.id, res.seed, res.projectId, res.folderId);
        return;
      }

      if (res.stage === "bind" && res.id) {
        setPendingBind({
          id: res.id,
          seed: res.seed,
          agentId: selectedAgentId,
          targetLabel: selectedLocationLabel,
        });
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
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  }, [
    agentsError,
    agentIds.length,
    base,
    canConfirm,
    coreApi,
    finishSuccess,
    onError,
    pendingBind,
    persistPreferenceAfterSuccess,
    prefValidation,
    selectedAgentId,
    selectedFolderId,
    selectedLocationLabel,
    selectedProjectId,
    session,
  ]);

  const handleOpenUnboundCreated = useCallback(() => {
    if (!pendingBind?.id) return;
    const {
      flowtask_project_id: _dropProjectId,
      flowtask_folder_id: _dropFolderId,
      ...cleanSeed
    } = pendingBind.seed || {};
    finishSuccess(pendingBind.id, cleanSeed, null, null);
  }, [finishSuccess, pendingBind]);

  // ── Main Popover keyboard handling ──
  const handleMainRowKeyDown = useCallback(
    (e, kind) => {
      if (isImeEvent(e)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "ArrowRight" || e.key === " ") {
        e.preventDefault();
        e.stopPropagation();
        openSubmenu(kind);
      }
    },
    [openSubmenu],
  );

  const handleMainPopoverKeyDown = useCallback(
    (e) => {
      if (isImeEvent(e)) return;

      // Enter in main menu immediately confirms creation (when no submenu is open and target isn't Cancel/secondary)
      if (e.key === "Enter") {
        if (
          shouldConfirmOnMainMenuEnter(e, {
            activeSubmenu: activeSubmenuRef.current,
            canConfirm,
            submitting: submittingRef.current,
            activeElement: document.activeElement,
          })
        ) {
          e.preventDefault();
          e.stopPropagation();
          void handleConfirmCreate();
          return;
        }
        // Prevent Enter on summary rows from triggering button click (submenu toggle) when confirm is blocked.
        if (document.activeElement?.hasAttribute?.("data-main-row")) {
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }

      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const controls = getFocusableControls(popoverRef.current);
        if (controls.length === 0) return;
        e.preventDefault();
        e.stopPropagation();
        const curIdx = controls.indexOf(document.activeElement);
        const delta = e.key === "ArrowDown" ? 1 : -1;
        const nextIdx = curIdx < 0 ? 0 : (curIdx + delta + controls.length) % controls.length;
        controls[nextIdx]?.focus({ preventScroll: true });
        return;
      }

      if (e.key === "Tab") {
        const focusables = getFocusableControls(popoverRef.current);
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

  // ── Level-2 Submenu keyboard handling ──
  const handleAgentOptionKeyDown = useCallback(
    (e, index) => {
      if (isImeEvent(e)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const count = agentOptions.length;
      if (count === 0) return;

      if (e.key === "ArrowLeft") {
        e.preventDefault();
        e.stopPropagation();
        closeSubmenu({ restoreRowFocus: true });
        return;
      }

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
        if (e.repeat) return;
        e.preventDefault();
        e.stopPropagation();
        const cur = agentOptions[index];
        if (cur) chooseAgentAndCloseSubmenu(cur.id);
      }
    },
    [agentOptions, chooseAgentAndCloseSubmenu, closeSubmenu],
  );

  const handleTreeItemKeyDown = useCallback(
    (e, row, index) => {
      if (isImeEvent(e)) return;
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
          return;
        }
        // At top-level collapsed item ("无项目" or collapsed project), ArrowLeft returns to main row
        closeSubmenu({ restoreRowFocus: true });
        return;
      }

      if (e.key === "Enter" || e.key === " ") {
        if (e.repeat) return;
        e.preventDefault();
        e.stopPropagation();
        chooseLocationAndCloseSubmenu(row.projectId, row.folderId);
      }
    },
    [
      chooseLocationAndCloseSubmenu,
      closeSubmenu,
      expandProject,
      locationRows,
      toggleFolderExpanded,
      toggleProjectExpanded,
    ],
  );

  const handleSubmenuContainerKeyDown = useCallback(
    (e) => {
      if (isImeEvent(e)) return;

      // Never allow Enter inside submenu to fall through to main popover creation.
      if (e.key === "Enter") {
        const active = document.activeElement;
        if (active?.getAttribute?.("data-new-conv-secondary-action") === "true") {
          e.stopPropagation();
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        return;
      }

      if (e.key === "ArrowLeft" && document.activeElement === submenuRef.current) {
        e.preventDefault();
        e.stopPropagation();
        closeSubmenu({ restoreRowFocus: true });
        return;
      }

      if (e.key === "Tab") {
        e.preventDefault();
        e.stopPropagation();
        if (e.shiftKey) {
          closeSubmenu({ restoreRowFocus: true });
          return;
        }
        const focusables = getFocusableControls(submenuRef.current);
        if (focusables.length === 0) return;
        const curIdx = focusables.indexOf(document.activeElement);
        const nextIdx = curIdx < 0 ? 0 : (curIdx + 1) % focusables.length;
        focusables[nextIdx]?.focus({ preventScroll: true });
      }
    },
    [closeSubmenu],
  );

  const handleTriggerKeyDown = useCallback(
    (e) => {
      if (isImeEvent(e)) return;
      if (e.key === "ArrowDown" && !openRef.current) {
        e.preventDefault();
        e.stopPropagation();
        openMenu();
      }
    },
    [openMenu],
  );

  const renderLocationRowIcon = () => {
    if (!selectedProjectId) return <MessageSquare size={14} strokeWidth={2} />;
    if (selectedFolderId) return <Folder size={14} strokeWidth={2} />;
    return <FolderKanban size={14} strokeWidth={2} />;
  };

  const renderSubmenu = () => {
    if (!open || !activeSubmenu || typeof document === "undefined") return null;

    if (activeSubmenu === "agent") {
      return createPortal(
        <div
          id={agentSubmenuId}
          ref={submenuRef}
          className="new-conv-submenu-popover topbar-widget-popover"
          role="dialog"
          aria-label="选择所用身份"
          tabIndex={-1}
          style={submenuStyle || undefined}
          onMouseDown={(e) => e.stopPropagation()}
          onKeyDown={handleSubmenuContainerKeyDown}
          data-new-conv-submenu="agent"
        >
          <div className="new-conv-submenu-head">
            <span className="new-conv-submenu-title">所用身份</span>
            {agentsLoading ? (
              <span className="new-conv-section-meta">
                <Loader2 size={11} className="new-conv-menu-spin" aria-hidden="true" />
                加载中
              </span>
            ) : agentsError ? (
              <button
                type="button"
                className="new-conv-menu-inline-retry"
                data-new-conv-secondary-action="true"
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
                    className={`new-conv-menu-item${selected ? " is-selected" : ""}`}
                    data-agent-option={opt.id}
                    onFocus={() => setFocusedAgentId(opt.id)}
                    onClick={() => chooseAgentAndCloseSubmenu(opt.id)}
                    onKeyDown={(e) => handleAgentOptionKeyDown(e, idx)}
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
                        data-new-conv-encryption-icon="shield"
                      >
                        <ShieldCheck size={12} strokeWidth={2.25} aria-hidden="true" />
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
        </div>,
        document.body,
      );
    }

    return createPortal(
      <div
        id={locationSubmenuId}
        ref={submenuRef}
        className="new-conv-submenu-popover topbar-widget-popover"
        role="dialog"
        aria-label="选择所属项目或文件夹"
        tabIndex={-1}
        style={submenuStyle || undefined}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={handleSubmenuContainerKeyDown}
        data-new-conv-submenu="location"
      >
        <div className="new-conv-submenu-head">
          <span className="new-conv-submenu-title">所属项目</span>
          {projectsLoading ? (
            <span className="new-conv-section-meta">
              <Loader2 size={11} className="new-conv-menu-spin" aria-hidden="true" />
              加载中
            </span>
          ) : projectsError ? (
            <button
              type="button"
              className="new-conv-menu-inline-retry"
              data-new-conv-secondary-action="true"
              onClick={() => void loadProjects(openSeqRef.current)}
            >
              重试
            </button>
          ) : null}
        </div>

        <div
          className="new-conv-menu-list"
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
                  onClick={() => chooseLocationAndCloseSubmenu(null, null)}
                  onKeyDown={(e) => handleTreeItemKeyDown(e, row, idx)}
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
                      data-new-conv-secondary-action="true"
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
                      data-location-toggle={row.key}
                      aria-label={row.expanded ? `收起${row.label}` : `展开${row.label}`}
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
                    onClick={() => chooseLocationAndCloseSubmenu(row.projectId, row.folderId)}
                    onKeyDown={(e) => handleTreeItemKeyDown(e, row, idx)}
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
      </div>,
      document.body,
    );
  };

  const renderMainPopover = () => {
    if (!open || typeof document === "undefined") return null;

    const baseAgentDisplayText = selectedAgentOption
      ? selectedAgentOption.label
      : agentsLoading || prefLoading
        ? "加载中…"
        : agentsError
          ? "身份加载失败"
          : "FLOPS";
    const agentDisplayText = prefValidation.agentIssue
      ? `${baseAgentDisplayText}（已不可用）`
      : baseAgentDisplayText;

    const locationDisplayText = prefValidation.locationIssue
      ? prefValidation.locationIssue.retryTarget
        ? `${selectedLocationLabel}（待校验）`
        : `${selectedLocationLabel}（已不可用）`
      : selectedLocationLabel;

    const prefBlockedIssues = [
      prefValidation.agentIssue,
      prefValidation.locationIssue,
    ].filter(Boolean);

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
        onKeyDown={handleMainPopoverKeyDown}
        data-new-conv-menu="true"
      >
        {!hasKUser ? (
          <div
            className="new-conv-menu-alert new-conv-menu-alert--warn new-conv-menu-alert--top"
            role="alert"
          >
            <div className="new-conv-menu-alert-body">
              <Lock size={13} strokeWidth={2} className="new-conv-menu-alert-icon" aria-hidden="true" />
              <span>{MISSING_KUSER_ERROR}</span>
            </div>
          </div>
        ) : null}

        <div className="new-conv-menu-fields">
          {/* Row 1: 所用身份 */}
          <div className="new-conv-field" data-section="agent">
            <span className="new-conv-field-label">所用身份</span>
            <button
              ref={agentRowRef}
              type="button"
              className={`new-conv-selector-row${activeSubmenu === "agent" ? " is-open" : ""}${agentUnavailable ? " is-warning" : ""}`}
              data-main-row="agent"
              data-row-warning={agentUnavailable ? "true" : undefined}
              disabled={Boolean(pendingBind?.id)}
              aria-haspopup="dialog"
              aria-expanded={activeSubmenu === "agent"}
              aria-controls={activeSubmenu === "agent" ? agentSubmenuId : undefined}
              onClick={() => toggleSubmenu("agent")}
              onKeyDown={(e) => handleMainRowKeyDown(e, "agent")}
              title={
                selectedAgentOption?.subId
                  ? `${selectedAgentOption.label} (${selectedAgentOption.subId})`
                  : agentDisplayText
              }
            >
              <span className="new-conv-selector-icon" aria-hidden="true">
                {(agentsLoading || prefLoading) && !selectedAgentOption ? (
                  <Loader2 size={14} className="new-conv-menu-spin" />
                ) : (
                  <Bot size={14} strokeWidth={2} />
                )}
              </span>
              <span
                className={`new-conv-selector-value${!selectedAgentOption ? " is-muted" : ""}`}
              >
                {agentDisplayText}
              </span>
              {!agentUnavailable && selectedAgentOption?.subId ? (
                <span className="new-conv-menu-item-sub">{selectedAgentOption.subId}</span>
              ) : null}
              {!agentUnavailable && selectedAgentOption?.encrypted ? (
                <span
                  className="new-conv-menu-item-badge"
                  title="端到端加密身份"
                  aria-label="端到端加密身份"
                  data-new-conv-encryption-icon="shield"
                >
                  <ShieldCheck size={12} strokeWidth={2.25} aria-hidden="true" />
                </span>
              ) : null}
              <span className="new-conv-selector-arrow" aria-hidden="true">
                <ChevronRight size={14} strokeWidth={2.2} />
              </span>
            </button>
          </div>

          {/* Row 2: 所属项目 */}
          <div className="new-conv-field" data-section="location">
            <span className="new-conv-field-label">所属项目</span>
            <button
              ref={locationRowRef}
              type="button"
              className={`new-conv-selector-row${activeSubmenu === "location" ? " is-open" : ""}${locationUnavailable ? " is-warning" : ""}`}
              data-main-row="location"
              data-row-warning={locationUnavailable ? "true" : undefined}
              aria-haspopup="dialog"
              aria-expanded={activeSubmenu === "location"}
              aria-controls={activeSubmenu === "location" ? locationSubmenuId : undefined}
              onClick={() => toggleSubmenu("location")}
              onKeyDown={(e) => handleMainRowKeyDown(e, "location")}
              title={locationDisplayText}
            >
              <span className="new-conv-selector-icon" aria-hidden="true">
                {waitingTargetVerification ? (
                  <Loader2 size={14} className="new-conv-menu-spin" />
                ) : (
                  renderLocationRowIcon()
                )}
              </span>
              <span
                className={`new-conv-selector-value${!selectedProjectId ? " is-muted" : ""}`}
              >
                {locationDisplayText}
              </span>
              <span className="new-conv-selector-arrow" aria-hidden="true">
                <ChevronRight size={14} strokeWidth={2.2} />
              </span>
            </button>
          </div>
        </div>

        {/* Saved target unavailable / deleted / unauthorized guard (blocks silent wrong creation) */}
        {prefBlockedIssues.length > 0 ? (
          <div
            className="new-conv-menu-alert new-conv-menu-alert--warn"
            role="alert"
            data-new-conv-pref-warning="true"
          >
            {prefBlockedIssues.map((issue) => (
              <div key={issue.kind} className="new-conv-menu-alert-body">
                <AlertCircle size={13} strokeWidth={2} className="new-conv-menu-alert-icon" aria-hidden="true" />
                <span>{issue.message}</span>
              </div>
            ))}
            <div className="new-conv-menu-alert-actions">
              {prefValidation.locationIssue?.retryTarget === "projects" ? (
                <button
                  type="button"
                  className="new-conv-menu-alert-btn"
                  data-new-conv-secondary-action="true"
                  disabled={projectsLoading}
                  onClick={() => void loadProjects(openSeqRef.current)}
                >
                  重试
                </button>
              ) : null}
              {prefValidation.locationIssue?.retryTarget === "folders" &&
              prefValidation.locationIssue.projectId ? (
                <button
                  type="button"
                  className="new-conv-menu-alert-btn"
                  data-new-conv-secondary-action="true"
                  onClick={() =>
                    void loadProjectFolders(
                      prefValidation.locationIssue.projectId,
                      openSeqRef.current,
                    )
                  }
                >
                  重试
                </button>
              ) : null}
              {prefValidation.agentIssue ? (
                <button
                  type="button"
                  className="new-conv-menu-alert-btn"
                  data-new-conv-secondary-action="true"
                  onClick={() => openSubmenu("agent")}
                >
                  重选身份
                </button>
              ) : null}
              {prefValidation.locationIssue ? (
                <button
                  type="button"
                  className="new-conv-menu-alert-btn"
                  data-new-conv-secondary-action="true"
                  onClick={() => openSubmenu("location")}
                >
                  重选项目
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        {/* Non-blocking network / cross-device preference sync notice */}
        {prefNotice ? (
          <div
            className="new-conv-menu-alert new-conv-menu-alert--warn"
            role="status"
            data-new-conv-pref-notice="true"
          >
            <div className="new-conv-menu-alert-body">
              <AlertCircle size={13} strokeWidth={2} className="new-conv-menu-alert-icon" aria-hidden="true" />
              <span>{prefNotice}</span>
            </div>
            {prefNoticeRetryable ? (
              <div className="new-conv-menu-alert-actions">
                <button
                  type="button"
                  className="new-conv-menu-alert-btn"
                  data-new-conv-secondary-action="true"
                  disabled={prefLoading}
                  onClick={() => void loadPreference(openSeqRef.current)}
                >
                  重试同步
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Agent auth/load error right inside main popover so user sees it immediately */}
        {agentsError && agentOptions.length === 0 ? (
          <div className="new-conv-menu-alert" role="alert" data-new-conv-agent-error="true">
            <div className="new-conv-menu-alert-body">
              <AlertCircle size={13} strokeWidth={2} className="new-conv-menu-alert-icon" aria-hidden="true" />
              <span>{agentsError}</span>
            </div>
            <div className="new-conv-menu-alert-actions">
              <button
                type="button"
                className="new-conv-menu-alert-btn"
                data-new-conv-secondary-action="true"
                disabled={agentsLoading}
                onClick={() => void loadAgents(openSeqRef.current)}
              >
                重试
              </button>
            </div>
          </div>
        ) : null}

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
                  data-new-conv-secondary-action="true"
                  disabled={submitting}
                  onClick={handleOpenUnboundCreated}
                >
                  直接打开
                </button>
                <button
                  type="button"
                  className="new-conv-menu-alert-btn"
                  data-new-conv-secondary-action="true"
                  disabled={submitting}
                  onClick={() => void handleConfirmCreate()}
                >
                  重试归属
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Minimalist Footer with Enter icon */}
        <div className="new-conv-menu-footer">
          <span
            className="new-conv-menu-summary"
            title="端到端加密对话"
            aria-label="端到端加密对话"
            data-new-conv-encryption-icon="shield"
          >
            <ShieldCheck size={12} strokeWidth={2.25} aria-hidden="true" />
            <span className="new-conv-menu-summary-text">端到端加密</span>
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
              ref={confirmBtnRef}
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
              ) : waitingInitialPref || waitingTargetVerification ? (
                <>
                  <Loader2 size={12} className="new-conv-menu-spin" aria-hidden="true" />
                  <span>校验中…</span>
                </>
              ) : (
                <>
                  <span>{pendingBind?.id ? "重试归属" : "创建对话"}</span>
                  <CornerDownLeft
                    size={12}
                    strokeWidth={2.2}
                    className="new-conv-enter-icon"
                    data-new-conv-enter-icon="true"
                    aria-hidden="true"
                  />
                </>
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
      {renderMainPopover()}
      {renderSubmenu()}
    </>
  );
}
