import React, { useCallback, useEffect, useMemo, useRef, useState, useId } from "react";
import { FileText, ListTodo, Code2, Upload, Globe } from "lucide-react";
import { useEscClaim } from "../lib/escClaimRegistry.js";
import CowriterFlowDocTreeSidebar from "./CowriterFlowDocTreeSidebar.jsx";
import CoplannerProjectTreeSidebar from "./CoplannerProjectTreeSidebar.jsx";
import { DocTreeManager } from "../tree/DocTreeManager.js";

/**
 * 输入区加号：本地上传 / FlowDoc 文档 / Coplanner 项目 / Cocoder（与 FlopsWeb Chat 一致 + 桌面工作区入口）。
 *
 * 优先使用 onPickFlowDocRef({ docId, title }) 创建 flowdoc_full 指针引用（chip 形式）；
 * 若调用方未提供，则降级走旧路径：把 `[FlowDoc 文档] doc_id: ...` 文本插入 textarea。
 *
 * 工作区入口不插消息 pill，纯粹通过回调让父级切左栏模式：
 *   - onOpenCoplanner(projectId)：弹项目选择器 → 选中后回调；未传则不显示菜单项。
 *   - onOpenCocoder()：临时入口，点即回调（暂不选文件/工作区）；未传则不显示菜单项。
 */
export default function ComposerAttachWithFlowdoc({
  disabled,
  attachmentInputRef,
  setMessageInput,
  /** Slate composer：选 FlowDoc 后聚焦编辑器（优先于 messageTextareaRef） */
  composerRef = null,
  messageTextareaRef,
  getAuthHeaders,
  flowdocTxBase,
  getConversationId,
  getKConvWire = null,
  conversationTitleById = null,
  agentDisplayName = "",
  onPickFlowDocRef = null,
  onOpenCoplanner = null,
  onOpenCocoder = null,
  onOpenCobrowser = null,
}) {
  const domSafeId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const panelId = `composer-flowdoc-pick-${domSafeId}`;
  const menuDomId = `composer-attach-menu-${domSafeId}`;

  const [menuOpen, setMenuOpen] = useState(false);
  const [pickOpen, setPickOpen] = useState(false);
  const [coplannerPickOpen, setCoplannerPickOpen] = useState(false);
  const wrapRef = useRef(null);
  const coplannerPanelId = `composer-coplanner-pick-${domSafeId}`;

  const treeManager = useMemo(
    () =>
      new DocTreeManager({
        getAuthHeaders,
        getConversationId,
        getKConvWire,
        treeScope: "session",
        baseUrl: flowdocTxBase,
      }),
    [getAuthHeaders, getConversationId, getKConvWire, flowdocTxBase],
  );

  const handlePickedDoc = useCallback(
    (docId, label) => {
      const id = String(docId || "").trim();
      if (!id) return;
      const name = String(label || "").trim();
      const focusAfterPick = () => {
        requestAnimationFrame(() => {
          if (composerRef?.current?.focus) {
            composerRef.current.focus();
            return;
          }
          messageTextareaRef?.current?.focus?.();
        });
      };
      if (typeof onPickFlowDocRef === "function") {
        onPickFlowDocRef({ docId: id, title: name || id });
        focusAfterPick();
        return;
      }
      // 降级：旧路径——只插一行文本标记，无 chip
      const line = name ? `[FlowDoc 文档] doc_id: ${id} · ${name}` : `[FlowDoc 文档] doc_id: ${id}`;
      if (typeof setMessageInput === "function") {
        setMessageInput((prev) => {
          const t = String(prev || "").trimEnd();
          return t ? `${t}\n\n${line}\n` : `${line}\n`;
        });
      }
      focusAfterPick();
    },
    [onPickFlowDocRef, setMessageInput, messageTextareaRef, composerRef],
  );

  useEscClaim(menuOpen || pickOpen || coplannerPickOpen);
  useEffect(() => {
    if (!menuOpen && !pickOpen && !coplannerPickOpen) return;
    const onKey = (e) => {
      if (e.key !== "Escape") return;
      if (pickOpen) setPickOpen(false);
      else if (coplannerPickOpen) setCoplannerPickOpen(false);
      else setMenuOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [menuOpen, pickOpen, coplannerPickOpen]);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e) => {
      const el = wrapRef.current;
      if (!el || el.contains(e.target)) return;
      setMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [menuOpen]);

  const onToggleMenu = () => {
    if (disabled) return;
    setMenuOpen((v) => !v);
  };

  const onLocal = () => {
    setMenuOpen(false);
    requestAnimationFrame(() => attachmentInputRef?.current?.click?.());
  };

  const onFlowDoc = () => {
    setMenuOpen(false);
    setPickOpen(true);
  };

  const onCoplanner = () => {
    setMenuOpen(false);
    setCoplannerPickOpen(true);
  };

  const onCocoder = () => {
    setMenuOpen(false);
    if (typeof onOpenCocoder === "function") onOpenCocoder();
  };

  const onCobrowser = () => {
    setMenuOpen(false);
    if (typeof onOpenCobrowser === "function") onOpenCobrowser();
  };

  const handlePickedProject = useCallback(
    (projectId) => {
      const pid = String(projectId || "").trim();
      setCoplannerPickOpen(false);
      if (pid && typeof onOpenCoplanner === "function") onOpenCoplanner(pid);
    },
    [onOpenCoplanner],
  );

  return (
    <>
      <div className="composer-attach-wrap" ref={wrapRef}>
        <button
          type="button"
          onClick={onToggleMenu}
          className="attach-button"
          aria-label="添加附件"
          aria-expanded={menuOpen}
          aria-haspopup="menu"
          aria-controls={menuOpen ? menuDomId : undefined}
          disabled={disabled}
        >
          <svg viewBox="0 0 24 24" fill="none" className="attach-icon" aria-hidden="true">
            <path d="M12 5V19" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
            <path d="M5 12H19" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          </svg>
        </button>
        {menuOpen ? (
          <div id={menuDomId} className="composer-attach-menu" role="menu" aria-label="附件来源">
            {/* 工作区/文档类入口 */}
            <button
              type="button"
              role="menuitem"
              className="composer-attach-menu__item"
              onMouseDown={(e) => {
                e.preventDefault();
                onFlowDoc();
              }}
            >
              <FileText size={16} aria-hidden />
              <span>FlowDoc 文档…</span>
            </button>
            {typeof onOpenCoplanner === "function" ? (
              <button
                type="button"
                role="menuitem"
                className="composer-attach-menu__item"
                onMouseDown={(e) => {
                  e.preventDefault();
                  onCoplanner();
                }}
              >
                <ListTodo size={16} aria-hidden />
                <span>任务规划</span>
              </button>
            ) : null}
            {typeof onOpenCocoder === "function" ? (
              <button
                type="button"
                role="menuitem"
                className="composer-attach-menu__item"
                onMouseDown={(e) => {
                  e.preventDefault();
                  onCocoder();
                }}
              >
                <Code2 size={16} aria-hidden />
                <span>代码工作区</span>
              </button>
            ) : null}
            {typeof onOpenCobrowser === "function" ? (
              <button
                type="button"
                role="menuitem"
                className="composer-attach-menu__item"
                onMouseDown={(e) => {
                  e.preventDefault();
                  onCobrowser();
                }}
              >
                <Globe size={16} aria-hidden />
                <span>浏览器</span>
              </button>
            ) : null}

            {/* 本地上传单独分组，置底 */}
            <div className="composer-attach-menu__divider" role="separator" aria-hidden="true" />
            <button
              type="button"
              role="menuitem"
              className="composer-attach-menu__item"
              onMouseDown={(e) => {
                e.preventDefault();
                onLocal();
              }}
            >
              <Upload size={16} aria-hidden />
              <span>发送文件</span>
            </button>
          </div>
        ) : null}
      </div>
      {pickOpen ? (
        <CowriterFlowDocTreeSidebar
          open
          presentation="dialog"
          panelId={panelId}
          onClose={() => setPickOpen(false)}
          treeManager={treeManager}
          activeDocId=""
          openDocIds={[]}
          draftsSectionMode="session"
          currentConversationId={typeof getConversationId === "function" ? String(getConversationId() || "").trim() : ""}
          conversationTitleById={conversationTitleById}
          agentDisplayName={agentDisplayName}
          onPickDocument={(id, detail) => {
            setPickOpen(false);
            handlePickedDoc(id, detail?.label);
          }}
        />
      ) : null}
      {coplannerPickOpen ? (
        <CoplannerProjectTreeSidebar
          open
          presentation="dialog"
          panelId={coplannerPanelId}
          onClose={() => setCoplannerPickOpen(false)}
          selectedProjectId={null}
          onSelectProject={(pid) => handlePickedProject(pid)}
        />
      ) : null}
    </>
  );
}
