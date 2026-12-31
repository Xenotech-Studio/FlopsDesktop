import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  ExternalLink,
  FileText,
  FolderKanban,
  Globe,
  Mic,
  Quote,
  Settings,
  Table2,
} from "lucide-react";
import { CocoderFileIcon } from "../cocoder-ui-core/lib/cocoderFileIcon.jsx";
import CocoderFileView from "../cocoder-ui-core/components/CocoderFileView.jsx";
import "../cocoder-ui-core/components/cocoder-desktop.css";
import { parseRootId, pathBasename } from "../cocoder-ui-core/lib/cocoderFs.js";
import CowriterDocPane from "./CowriterDocPane.jsx";
import { FlowDocItemMetaProvider } from "../flops-chat-ui";
import { DocTreeManager } from "../tree/DocTreeManager.js";
import { readCowriterDocItemSnapshot } from "../flowdoc/cowriterDocItemSnapshot.js";
import { readCowriterChromeTextPreset } from "../utils/cowriterEditorChromePreset.js";
import { ProjectGraphPanel } from "./ProjectGraphPanel.jsx";
import {
  fetchUserProjects,
  requestUserInfo,
  setFlowtaskSession,
  setFlowtaskTimeZone,
} from "../flowtaskCoreInit.js";
import { EditProjectModal } from "../flowtask-core";
import { acquireEscClaim } from "../lib/escClaimRegistry.js";
import {
  applyCocoderDomHandoff,
  applyCowriterDocHandoffBeforeMount,
  checkCocoderCloseSafety,
  checkCowriterCloseSafety,
  extractCocoderDomHandoff,
  extractCowriterDocHandoff,
  extractFlowtaskHandoff,
  inspectCocoderDomState,
  inspectFlowtaskEditingState,
} from "../lib/auxWorkspaceHandoff.js";

const FLOWTASK_WEB_ORIGIN = "https://task.xenotech.studio";

/**
 * Renders the appropriate tab leading icon for non-CoBrowser items inside
 * auxiliary workspace windows (CoBrowser continues using CobrowserTabIcon).
 */
export function AuxNonBrowserTabIcon({ item }) {
  if (!item) return null;
  const kind = String(item.kind || "").toLowerCase();
  if (kind === "cocoder") {
    const fileName = item.meta?.name || pathBasename(item.meta?.path || item.itemId || "") || item.title || "";
    return (
      <span className="aux-tab-kind-icon aux-tab-kind-icon--cocoder" aria-hidden="true">
        <CocoderFileIcon name={fileName} size={14} className="cocoder-file-tab-icon" />
        {item.meta?.dirty ? <span className="aux-tab-dirty-dot" title="有未保存改动" /> : null}
      </span>
    );
  }
  if (kind === "cowriter") {
    const docKind = String(item.meta?.docKind || "").toLowerCase();
    const Icon =
      docKind === "paper"
        ? BookOpen
        : docKind === "flowbase"
          ? Table2
          : docKind === "transcription"
            ? Mic
            : docKind === "webpage"
              ? Globe
              : FileText;
    return (
      <span className="aux-tab-kind-icon aux-tab-kind-icon--cowriter" aria-hidden="true">
        <Icon size={14} strokeWidth={2} />
      </span>
    );
  }
  if (kind === "coplanner") {
    return (
      <span className="aux-tab-kind-icon aux-tab-kind-icon--coplanner" aria-hidden="true">
        <FolderKanban size={14} strokeWidth={2} />
      </span>
    );
  }
  return null;
}

function buildAuxCoreAdapter(aux) {
  return {
    openExternal: (url) => {
      if (aux && typeof aux.openExternal === "function") {
        return aux.openExternal(url);
      }
      return Promise.resolve({ ok: false });
    },
  };
}

/* ───────────────────────── CoCoder File Host ───────────────────────── */

export function AuxCocoderItemHost({
  item,
  active,
  session,
  aux,
  registerHandlers,
  onNotify,
}) {
  const containerRef = useRef(null);
  const [safeMode, setSafeMode] = useState(() => Boolean(item?.meta?.safeMode));
  const safeModeRef = useRef(safeMode);
  safeModeRef.current = safeMode;
  const [handoffState, setHandoffState] = useState(null);
  const handoffConsumedRef = useRef(false);

  const file = useMemo(() => {
    const parsed = parseRootId(item?.itemId || "");
    const deviceId = String(item?.meta?.deviceId || parsed.deviceId || "").trim();
    const filePath = String(item?.meta?.path || item?.meta?.filePath || parsed.path || "").trim();
    if (!deviceId || !filePath) return null;
    return { deviceId, path: filePath };
  }, [item?.itemId, item?.meta?.deviceId, item?.meta?.path, item?.meta?.filePath]);

  // Consume one-shot live handoff snapshot on initial mount (unsaved buffer, cursor, scroll, safeMode).
  useEffect(() => {
    if (!aux || !item?.itemKey || handoffConsumedRef.current) return undefined;
    handoffConsumedRef.current = true;
    let alive = true;
    void Promise.resolve()
      .then(() => aux.consumeItemHandoff?.(item.itemKey))
      .then((res) => {
        if (!alive || !res?.ok || !res.handoff) return;
        if (typeof res.handoff.safeMode === "boolean") {
          setSafeMode(res.handoff.safeMode);
          safeModeRef.current = res.handoff.safeMode;
        }
        setHandoffState(res.handoff);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [aux, item?.itemKey]);

  // Apply transferred CodeMirror unsaved buffer / cursor / scroll once CocoderFileView initializes.
  useEffect(() => {
    if (!handoffState || !containerRef.current) return undefined;
    return applyCocoderDomHandoff(containerRef.current, handoffState, {
      onApplied: () => {
        setHandoffState(null);
      },
    });
  }, [handoffState]);

  const pushLiveState = useCallback(() => {
    if (!aux?.reportItemLiveState || !item?.itemKey || !containerRef.current) return;
    const extracted = extractCocoderDomHandoff(containerRef.current, {
      safeMode: safeModeRef.current,
      offline: false,
      file,
    });
    if (extracted.ok) {
      void aux.reportItemLiveState(item.itemKey, {
        dirty: Boolean(extracted.dirty),
        extChanged: Boolean(extracted.extChanged),
        offline: false,
        blockedReason: "",
        blockedMessage: "",
        handoffSnapshot: extracted.handoff,
      }).catch(() => {});
    } else {
      const dom = inspectCocoderDomState(containerRef.current, { safeMode: safeModeRef.current });
      void aux.reportItemLiveState(item.itemKey, {
        dirty: Boolean(dom.dirty),
        extChanged: Boolean(dom.extChanged),
        blockedReason: extracted.reason || "blocked",
        blockedMessage: extracted.userMessage || "",
      }).catch(() => {});
    }
  }, [aux, item?.itemKey, file]);

  // Periodically sync dirty/unsaved buffer snapshot while editing so synchronous aux window close
  // always has the freshest unsaved text in main-process memory.
  const pushTimerRef = useRef(null);
  const scheduleLivePush = useCallback(() => {
    if (pushTimerRef.current) clearTimeout(pushTimerRef.current);
    pushTimerRef.current = setTimeout(() => {
      pushTimerRef.current = null;
      pushLiveState();
    }, 180);
  }, [pushLiveState]);

  useEffect(() => () => {
    if (pushTimerRef.current) clearTimeout(pushTimerRef.current);
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return undefined;
    const onInputOrKey = () => scheduleLivePush();
    el.addEventListener("input", onInputOrKey, true);
    el.addEventListener("keyup", onInputOrKey, true);
    const mo = typeof MutationObserver !== "undefined"
      ? new MutationObserver(() => scheduleLivePush())
      : null;
    mo?.observe(el, { subtree: true, childList: true, attributes: true, attributeFilter: ["class"] });
    return () => {
      el.removeEventListener("input", onInputOrKey, true);
      el.removeEventListener("keyup", onInputOrKey, true);
      mo?.disconnect();
    };
  }, [scheduleLivePush]);

  // Register beforeClose and exportHandoff handlers for this itemKey.
  useEffect(() => {
    if (!registerHandlers || !item?.itemKey) return undefined;
    return registerHandlers(item.itemKey, {
      beforeClose: async () => {
        if (!containerRef.current) return { ok: true };
        return checkCocoderCloseSafety(containerRef.current, { safeMode: safeModeRef.current, offline: false });
      },
      exportHandoff: async () => {
        if (!containerRef.current) return { ok: true, handoff: null };
        return extractCocoderDomHandoff(containerRef.current, {
          safeMode: safeModeRef.current,
          offline: false,
          file,
        });
      },
    });
  }, [registerHandlers, item?.itemKey, file]);

  const handleInsertSelectionRef = useCallback(
    (payload) => {
      if (!aux?.deliverWorkspaceRef || !item?.itemKey || !payload) return;
      void aux
        .deliverWorkspaceRef({
          itemKey: item.itemKey,
          conversationId: item.ownerConversationId,
          refDescriptor: {
            kind: "local_file_lines",
            deviceId: payload.deviceId || file?.deviceId || "",
            path: payload.path || file?.path || "",
            name: payload.name || pathBasename(file?.path || ""),
            lineStart: payload.lineStart,
            lineEnd: payload.lineEnd,
            text: payload.text,
          },
        })
        .then((res) => {
          if (res?.ok) onNotify?.("已引用选中代码到对话输入框");
        })
        .catch(() => {});
    },
    [aux, item?.itemKey, item?.ownerConversationId, file, onNotify],
  );

  if (!session || !file) {
    return (
      <div className="aux-kind-slot aux-kind-slot--placeholder" hidden={!active}>
        <div className="aux-empty-card">
          <div className="aux-empty-title">正在连接 CoCoder 会话…</div>
          <p className="aux-empty-desc">等待主窗口会话鉴权同步完成后加载代码文件。</p>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className="aux-kind-slot aux-kind-slot--cocoder"
      data-aux-kind="cocoder"
      data-aux-item-key={item.itemKey}
      style={{ display: active ? "flex" : "none" }}
    >
      <CocoderFileView
        session={session}
        file={file}
        deviceName={String(item.meta?.deviceName || "")}
        workspaceRoot={String(item.meta?.workspaceRoot || "")}
        safeMode={safeMode}
        onToggleSafeMode={() => {
          setSafeMode((prev) => {
            const next = !prev;
            safeModeRef.current = next;
            scheduleLivePush();
            return next;
          });
        }}
        onUserEdit={scheduleLivePush}
        onInsertSelectionRef={handleInsertSelectionRef}
        active={active}
        hidden={!active}
      />
    </div>
  );
}

/* ───────────────────────── FlowDoc Host ───────────────────────── */

export function AuxFlowDocItemHost({
  item,
  active,
  session,
  aux,
  registerHandlers,
  onNotify,
}) {
  const containerRef = useRef(null);
  const [handoffReady, setHandoffReady] = useState(false);
  const pendingScrollRef = useRef(null);
  const [chromeTextPreset, setChromeTextPreset] = useState(() => readCowriterChromeTextPreset());
  const docId = String(item?.itemId || "").trim();
  const convId = String(item?.ownerConversationId || "").trim();

  const serverBaseUrl = String(session?.server_base_url || "").trim().replace(/\/$/, "");
  const token = String(session?.access_token || "").trim();
  const getAuthHeaders = useCallback(() => {
    const h = {};
    if (token) h.Authorization = `Bearer ${token}`;
    const dev = String(session?.device_id || "").trim();
    if (dev) h["X-Flops-Device-Id"] = dev;
    return h;
  }, [token, session?.device_id]);

  const txBase = useMemo(
    () => (serverBaseUrl ? `${serverBaseUrl}/api/flowdoc/tx` : "/api/flowdoc/tx"),
    [serverBaseUrl],
  );
  const treeManager = useMemo(
    () => new DocTreeManager({ getAuthHeaders, baseUrl: txBase, conversationId: convId }),
    [getAuthHeaders, txBase, convId],
  );
  const auxCoreAdapter = useMemo(() => buildAuxCoreAdapter(aux), [aux]);

  const collabUser = useMemo(
    () =>
      session?.user_id
        ? { id: String(session.user_id), nickname: String(session.nickname || "") }
        : null,
    [session?.user_id, session?.nickname],
  );

  // Consume Yjs CRDT handoff BEFORE mounting CowriterDocPane so frame 0 already has all edits.
  useEffect(() => {
    let alive = true;
    setHandoffReady(false);
    void Promise.resolve()
      .then(() => aux?.consumeItemHandoff?.(item?.itemKey))
      .then((res) => {
        if (!alive) return;
        if (res?.ok && res.handoff) {
          applyCowriterDocHandoffBeforeMount(docId, convId, res.handoff);
          if (Number.isFinite(res.handoff.scrollTop) && res.handoff.scrollTop > 0) {
            pendingScrollRef.current = res.handoff.scrollTop;
          }
        }
        setHandoffReady(true);
      })
      .catch(() => {
        if (alive) setHandoffReady(true);
      });
    return () => {
      alive = false;
    };
  }, [aux, item?.itemKey, docId, convId]);

  // Restore scrollTop after mount if handed off.
  useEffect(() => {
    if (!handoffReady || pendingScrollRef.current == null || !containerRef.current) return undefined;
    const targetScroll = pendingScrollRef.current;
    pendingScrollRef.current = null;
    const t = setTimeout(() => {
      const scroller = containerRef.current?.querySelector?.(".cowriter-rich-editor-wrap, .paper-editor-scroll");
      if (scroller) scroller.scrollTop = targetScroll;
    }, 120);
    return () => clearTimeout(t);
  }, [handoffReady]);

  const fetchDocItemName = useCallback(
    async (id) => {
      try {
        const it = await treeManager.getItem(id);
        const name = it?.name != null ? String(it.name).trim() : "";
        if (id === docId && name && aux?.reportItemLiveState && item?.itemKey) {
          const docKind = it?.type === "document" ? "rich" : String(it?.type || "");
          void aux.reportItemLiveState(item.itemKey, {
            title: name,
            ...(docKind ? { docKind } : {}),
          }).catch(() => {});
        }
        return name || null;
      } catch (_e) {
        return null;
      }
    },
    [treeManager, docId, aux, item?.itemKey],
  );

  const peekDocItemName = useCallback((id) => {
    const n = readCowriterDocItemSnapshot(id)?.name;
    return n != null && String(n).trim() ? String(n).trim() : null;
  }, []);

  // Push fresh Yjs handoff periodically while active so even synchronous window close preserves edits.
  useEffect(() => {
    if (!active || !handoffReady || !aux?.reportItemLiveState || !item?.itemKey) return undefined;
    const syncHandoff = () => {
      const res = extractCowriterDocHandoff(docId, convId, containerRef.current, {
        docKind: item.meta?.docKind || "",
        title: item.title || "",
      });
      if (res.ok) {
        void aux.reportItemLiveState(item.itemKey, {
          dirty: Boolean(res.handoff?.pendingQueueCount > 0),
          handoffSnapshot: res.handoff,
        }).catch(() => {});
      }
    };
    const timer = setInterval(syncHandoff, 1500);
    return () => {
      clearInterval(timer);
      syncHandoff();
    };
  }, [active, handoffReady, aux, item?.itemKey, item?.meta?.docKind, item?.title, docId, convId]);

  useEffect(() => {
    if (!registerHandlers || !item?.itemKey) return undefined;
    return registerHandlers(item.itemKey, {
      beforeClose: async () => checkCowriterCloseSafety(docId, convId, containerRef.current),
      exportHandoff: async () =>
        extractCowriterDocHandoff(docId, convId, containerRef.current, {
          docKind: item.meta?.docKind || "",
          title: item.title || "",
        }),
    });
  }, [registerHandlers, item?.itemKey, item?.meta?.docKind, item?.title, docId, convId]);

  const handlePickSelectionAsChatRef = useCallback(
    (payload) => {
      if (!aux?.deliverWorkspaceRef || !item?.itemKey || !payload) return;
      void aux
        .deliverWorkspaceRef({
          itemKey: item.itemKey,
          conversationId: convId,
          refDescriptor: {
            kind: "flowdoc_selection",
            docId: payload.docId || docId,
            title: payload.title || item.title || docId,
            selectionMd: payload.selectionMd || "",
          },
        })
        .then((res) => {
          if (res?.ok) onNotify?.("已引用选中文档内容到对话输入框");
        })
        .catch(() => {});
    },
    [aux, item?.itemKey, item?.title, convId, docId, onNotify],
  );

  if (!session || !docId) {
    return (
      <div className="aux-kind-slot aux-kind-slot--placeholder" hidden={!active}>
        <div className="aux-empty-card">
          <div className="aux-empty-title">正在连接 FlowDoc 会话…</div>
          <p className="aux-empty-desc">等待主窗口会话鉴权同步完成后加载协同文档。</p>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className="aux-kind-slot aux-kind-slot--cowriter"
      data-aux-kind="cowriter"
      data-aux-item-key={item.itemKey}
      data-cowriter-chrome-text-preset={chromeTextPreset}
      style={{ display: active ? "flex" : "none" }}
    >
      {handoffReady ? (
        <FlowDocItemMetaProvider
          conversationId={convId}
          fetchItemName={fetchDocItemName}
          peekItemName={peekDocItemName}
        >
          <CowriterDocPane
            openDocIds={[docId]}
            activeDocId={docId}
            conversationId={convId}
            serverBaseUrl={serverBaseUrl}
            getAuthHeaders={getAuthHeaders}
            token={token}
            collabUser={collabUser}
            onSelectDoc={() => {}}
            onOpenDoc={() => {}}
            onCloseDoc={() => void aux?.closeItem?.(item.itemKey)}
            chromeTextPreset={chromeTextPreset}
            onChromeTextPresetChange={setChromeTextPreset}
            coreApi={auxCoreAdapter}
            hideInlineTreeUI
            hideFloatingBar
            onPickSelectionAsChatRef={handlePickSelectionAsChatRef}
            paneActive={active}
          />
        </FlowDocItemMetaProvider>
      ) : null}
    </div>
  );
}

/* ───────────────────────── FlowTask Project Host ───────────────────────── */

export function AuxFlowTaskItemHost({
  item,
  active,
  session,
  aux,
  registerHandlers,
  onNotify,
}) {
  const containerRef = useRef(null);
  const [detailCardSlot, setDetailCardSlot] = useState(null);
  const [projectMeta, setProjectMeta] = useState(null);
  const [editingProject, setEditingProject] = useState(null);
  const projectId = String(item?.itemId || "").trim();
  const userId = session?.user_id ? String(session.user_id) : "";

  // Keep flowtask-core singleton session & timezone synchronized inside this aux renderer.
  useEffect(() => {
    if (!session) return;
    setFlowtaskSession(session);
    if (session.time_zone) setFlowtaskTimeZone(session.time_zone);
  }, [session]);

  // Fetch authoritative project metadata (read-only) to sync exact project title.
  useEffect(() => {
    if (!session || !projectId) return undefined;
    let alive = true;
    setFlowtaskSession(session);
    void fetchUserProjects()
      .then((list) => {
        if (!alive || !Array.isArray(list)) return;
        const found = list.find((p) => String(p?.id) === projectId) || null;
        setProjectMeta(found);
        if (found?.name && aux?.reportItemLiveState && item?.itemKey) {
          void aux.reportItemLiveState(item.itemKey, { title: String(found.name) }).catch(() => {});
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [session, projectId, aux, item?.itemKey]);

  // Track active inline editing / modal state so main process can protect against losing edits.
  useEffect(() => {
    if (!active || !aux?.reportItemLiveState || !item?.itemKey) return undefined;
    const syncEditing = () => {
      const st = inspectFlowtaskEditingState(containerRef.current);
      const isEditingNow = Boolean(st.editing || editingProject);
      void aux.reportItemLiveState(item.itemKey, {
        editing: isEditingNow,
        blockedReason: isEditingNow ? "coplanner_editing_in_progress" : "",
        blockedMessage: isEditingNow
          ? "当前 FlowTask 项目有正在编辑的任务内容或未关闭的弹窗，请先确认或取消后再跨窗迁移。"
          : "",
      }).catch(() => {});
    };
    const timer = setInterval(syncEditing, 350);
    return () => clearInterval(timer);
  }, [active, aux, item?.itemKey, editingProject]);

  useEffect(() => {
    if (!registerHandlers || !item?.itemKey) return undefined;
    return registerHandlers(item.itemKey, {
      beforeClose: async () => {
        if (editingProject) {
          return {
            ok: false,
            blocked: true,
            reason: "coplanner_editing_in_progress",
            userMessage: "请先关闭项目设置弹窗后再关闭标签页。",
          };
        }
        const st = inspectFlowtaskEditingState(containerRef.current);
        if (st.editing) {
          return {
            ok: false,
            blocked: true,
            reason: "coplanner_editing_in_progress",
            userMessage: "当前 FlowTask 项目有正在编辑的任务或未关闭弹窗，请先确认或取消后再关闭。",
          };
        }
        return { ok: true };
      },
      exportHandoff: async () => {
        if (editingProject) {
          return {
            ok: false,
            blocked: true,
            reason: "coplanner_editing_in_progress",
            userMessage: "请先关闭项目设置弹窗后再跨窗迁移。",
          };
        }
        return extractFlowtaskHandoff(containerRef.current, {
          projectId,
          title: projectMeta?.name || item.title || projectId,
        });
      },
    });
  }, [registerHandlers, item?.itemKey, item?.title, projectId, projectMeta?.name, editingProject]);

  const nodeContextMenuExtras = useMemo(() => {
    const convId = String(item?.ownerConversationId || "").trim();
    if (!aux?.deliverWorkspaceRef || !projectId || !convId || convId === "__flowtask__" || convId === "__global__") {
      return [];
    }
    return [
      {
        key: "insert_task_ref",
        label: "引用到对话",
        icon: <Quote size={14} />,
        onClick: (nodeId, nodeData) => {
          void aux
            .deliverWorkspaceRef({
              itemKey: item.itemKey,
              conversationId: convId,
              refDescriptor: {
                kind: "flowtask_task",
                taskId: String(nodeId),
                projectId,
                title: String(nodeData?.title || ""),
                mode: "task",
              },
            })
            .then((res) => {
              if (res?.ok) onNotify?.("已引用任务节点到对话输入框");
            })
            .catch(() => {});
        },
      },
      {
        key: "insert_task_ref_subtree",
        label: "引用任务及子树到对话",
        icon: <Quote size={14} />,
        onClick: (nodeId, nodeData) => {
          void aux
            .deliverWorkspaceRef({
              itemKey: item.itemKey,
              conversationId: convId,
              refDescriptor: {
                kind: "flowtask_task",
                taskId: String(nodeId),
                projectId,
                title: String(nodeData?.title || ""),
                mode: "subtree",
              },
            })
            .then((res) => {
              if (res?.ok) onNotify?.("已引用任务及子树到对话输入框");
            })
            .catch(() => {});
        },
      },
    ];
  }, [aux, item?.itemKey, item?.ownerConversationId, projectId, onNotify]);

  if (!session || !projectId) {
    return (
      <div className="aux-kind-slot aux-kind-slot--placeholder" hidden={!active}>
        <div className="aux-empty-card">
          <div className="aux-empty-title">正在连接 FlowTask 项目…</div>
          <p className="aux-empty-desc">等待主窗口会话鉴权同步完成后加载项目规划图。</p>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className="aux-kind-slot aux-kind-slot--coplanner"
      data-aux-kind="coplanner"
      data-aux-item-key={item.itemKey}
      style={{ display: active ? "flex" : "none" }}
    >
      <div className="aux-flowtask-toolbar">
        <div className="aux-flowtask-toolbar__meta">
          <FolderKanban size={14} strokeWidth={2} aria-hidden />
          <span className="aux-flowtask-toolbar__title">{projectMeta?.name || item.title || projectId}</span>
          {projectMeta?.archived ? (
            <span className="aux-flowtask-toolbar__badge">已归档</span>
          ) : null}
        </div>
        <div className="aux-flowtask-toolbar__actions">
          {projectMeta ? (
            <button
              type="button"
              className="aux-flowtask-toolbar__btn"
              title="项目设置"
              onClick={() => setEditingProject(projectMeta)}
            >
              <Settings size={13} strokeWidth={2} aria-hidden />
              <span>设置</span>
            </button>
          ) : null}
          <button
            type="button"
            className="aux-flowtask-toolbar__btn"
            title="在 FlowTask 独立站打开"
            onClick={() => {
              const url = new URL(`/p/${encodeURIComponent(projectId)}`, FLOWTASK_WEB_ORIGIN);
              void aux?.openExternal?.(url.toString());
            }}
          >
            <ExternalLink size={13} strokeWidth={2} aria-hidden />
            <span>独立站</span>
          </button>
        </div>
      </div>
      <div className="aux-flowtask-body">
        <div className="coplanner-graph-host aux-flowtask-graph-host">
          {active ? (
            <ProjectGraphPanel
              key={projectId}
              projectId={projectId}
              userId={userId}
              unorganizedTopOffset={12}
              unorganizedLeftOffset={16}
              sidebarId={`aux-coplanner-inspector-${projectId}`}
              uiSize="small"
              layout="bottom"
              bottomPanelSlot={detailCardSlot}
              nodeContextMenuExtras={nodeContextMenuExtras}
            />
          ) : null}
        </div>
        <div className="coplanner-detail-slot aux-flowtask-detail-slot" ref={setDetailCardSlot} />
      </div>
      {editingProject ? (
        <div className="ftc-root">
          <EditProjectModal
            visible
            project={editingProject}
            onClose={() => setEditingProject(null)}
            onSuccess={(updated) => {
              setEditingProject(null);
              if (updated?.name) {
                setProjectMeta((prev) => ({ ...(prev || {}), ...updated }));
                void aux?.reportItemLiveState?.(item.itemKey, { title: String(updated.name) }).catch(() => {});
              }
            }}
            onDeleted={() => {
              setEditingProject(null);
              void aux?.closeItem?.(item.itemKey);
            }}
            requestUserInfo={requestUserInfo}
            onEscRegister={acquireEscClaim}
          />
        </div>
      ) : null}
    </div>
  );
}
