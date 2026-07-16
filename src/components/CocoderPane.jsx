import React, { useEffect, useState } from "react";
import { X } from "lucide-react";
import LeftPaneLeadControls from "./LeftPaneLeadControls.jsx";
import CocoderFileTree from "./CocoderFileTree.jsx";
import CocoderFileView from "./CocoderFileView.jsx";
import { cocoderListDir, cocoderProbeStat } from "../lib/cocoderFs.js";
import { CocoderFileIcon } from "../lib/cocoderFileIcon.js";
import "../cocoder-desktop.css";

const COCODER_TREE_PANEL_ID = "cocoder-catalog-tree-panel";

/** 已打开文件 tab（复用 cowriter/coplanner 同款 .cowriter-doc-tab-segment 视觉）：点切换、× 关闭。 */
function CocoderFileTab({ file, isActive, onSelect, onClose }) {
  return (
    <div className={`cowriter-doc-tab-segment cocoder-file-tab${isActive ? " cowriter-doc-tab-segment--active" : ""}`} role="none">
      <button
        type="button"
        className="cowriter-doc-tab-segment-main"
        role="tab"
        aria-selected={isActive}
        onClick={() => onSelect(file.key)}
        title={file.path}
      >
        <CocoderFileIcon name={file.name} size={14} className="cocoder-file-tab-icon" />
        <span className="cowriter-doc-tab-segment-label">{file.name}</span>
      </button>
      <button
        type="button"
        className="cowriter-doc-tab-segment-dismiss"
        aria-label={`关闭 ${file.name}`}
        title="关闭"
        onClick={(e) => {
          e.stopPropagation();
          onClose(file.key);
        }}
      >
        <X className="cowriter-doc-tab-segment-dismiss-icon" size={10} strokeWidth={2} aria-hidden />
      </button>
    </div>
  );
}

/**
 * Cocoder 左侧工作区（代码工作区）：多根文件树 + 中间只读文件查看器。
 * 复用 Cowriter 的分屏外壳（.cowriter-doc-pane + floating bar）保证分屏几何一致。
 * 非 wide-tree：目录树在内联叠层抽屉里；wide-tree：树移到外置目录列（由 ChatConversationPanel 渲染），
 * 二者共享同一份 roots / activeFile（在 ChatConversationPanel 提升为状态）。
 */
export default function CocoderPane({
  layoutMode,
  onSelectLayoutMode,
  hideModeSwitcher = false,
  activeLayoutModes = undefined,
  // ── Cocoder 数据 ──
  session,
  roots = [],
  deviceLabels = {},
  deviceWorkspaceRoots = {},
  onResolveWorkspaceRoot = () => {},
  activeFile = null,
  openFiles = [],
  activeFileKey = null,
  onOpenFile = () => {},
  onSelectFile = () => {},
  onCloseFile = () => {},
  onRemoveRoot = () => {},
  onInsertSelectionRef = () => {},
  onInsertDirRef = null,
  safeMode = false,
  onToggleSafeMode = () => {},
  revealTarget = null,
}) {
  const [treeOpen, setTreeOpen] = useState(false);
  const [fetchedWsRoots, setFetchedWsRoots] = useState({}); // deviceId → wsRoot（中心 map 缺失时惰性补齐）
  const [statSupportedMap, setStatSupportedMap] = useState({}); // deviceId → boolean（是否支持 local_stat_file）
  const showInlineTree = !hideModeSwitcher;
  const panelOpen = showInlineTree && treeOpen;

  const openFileAndCloseDrawer = (f) => {
    onOpenFile(f);
    setTreeOpen(false);
  };

  // 当前文件所属执行端的「工作区根」（local_* 相对路径起点，如 /home/ubuntu）——非 cocoder 打开的目录。
  // 供 breadcrumb 省略工作区前缀。优先中心 map，其次本地惰性缓存。
  const activeDeviceId = activeFile?.deviceId || "";
  const workspaceRoot = deviceWorkspaceRoots[activeDeviceId] || fetchedWsRoots[activeDeviceId] || "";
  // 当前执行端是否支持 local_stat_file：已探明 → boolean；未探明 → null（探测中，UI 走老行为不闪）。
  const executorSupportsStat =
    activeDeviceId && Object.prototype.hasOwnProperty.call(statSupportedMap, activeDeviceId)
      ? statSupportedMap[activeDeviceId]
      : null;

  // 首次遇到某执行端时探一次 stat 支持性（cocoderProbeStat 内部有模块级缓存，重复调也便宜）。
  useEffect(() => {
    if (!session || !activeDeviceId) return undefined;
    if (Object.prototype.hasOwnProperty.call(statSupportedMap, activeDeviceId)) return undefined;
    let cancelled = false;
    cocoderProbeStat({ session, deviceId: activeDeviceId })
      .then(({ ok }) => {
        if (cancelled) return;
        setStatSupportedMap((m) =>
          Object.prototype.hasOwnProperty.call(m, activeDeviceId) ? m : { ...m, [activeDeviceId]: Boolean(ok) },
        );
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [session, activeDeviceId, statSupportedMap]);

  // 未知则惰性 list 空路径拿 baseAbs（= 该执行端工作区根），登记回中心 map + 本地缓存（刷新/旧根兜底）。
  useEffect(() => {
    if (!session || !activeDeviceId || workspaceRoot) return undefined;
    let cancelled = false;
    cocoderListDir({ session, deviceId: activeDeviceId, path: "" })
      .then(({ baseAbs }) => {
        const wr = String(baseAbs || "").trim();
        if (cancelled || !wr) return;
        setFetchedWsRoots((m) => (m[activeDeviceId] ? m : { ...m, [activeDeviceId]: wr }));
        onResolveWorkspaceRoot(activeDeviceId, wr);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [session, activeDeviceId, workspaceRoot, onResolveWorkspaceRoot]);

  return (
    <aside
      className={`cowriter-doc-pane left-pane-cocoder${
        panelOpen ? " cowriter-doc-pane--flowdoc-tree-open" : ""
      }`}
      aria-label="代码工作区"
    >
      {showInlineTree ? (
        <>
          <div
            className={`cowriter-flowdoc-tree-backdrop${treeOpen ? " cowriter-flowdoc-tree-backdrop--visible" : ""}`}
            aria-hidden={!treeOpen}
            onClick={() => setTreeOpen(false)}
          />
          <div
            id={COCODER_TREE_PANEL_ID}
            className={`cowriter-flowdoc-tree-panel${treeOpen ? " cowriter-flowdoc-tree-panel--open" : ""}`}
            role="dialog"
            aria-label="代码目录"
            aria-hidden={!treeOpen}
          >
            <CocoderFileTree
              roots={roots}
              session={session}
              deviceLabels={deviceLabels}
              activeFileKey={activeFile ? `${activeFile.deviceId} ${activeFile.path}` : ""}
              onOpenFile={openFileAndCloseDrawer}
              onInsertDirRef={onInsertDirRef}
              onRemoveRoot={onRemoveRoot}
              headerSlot={<span className="cowriter-flowdoc-tree-panel-title">代码目录</span>}
              safeMode={safeMode}
              onToggleSafeMode={onToggleSafeMode}
            />
          </div>
        </>
      ) : null}

      <div className="cowriter-doc-floating-bar">
        <div className="cowriter-doc-tabs" role="tablist" aria-label="已打开的文件">
          <div className="cowriter-doc-tabs-scroll">
            <div className="cowriter-doc-tabs-track">
              {/* wide-tree 下模式切换器移到外置目录头部，这里隐藏；文件 tab 两种模式都常驻 */}
              {hideModeSwitcher ? null : (
                <LeftPaneLeadControls
                  mode={layoutMode}
                  onSelectMode={onSelectLayoutMode}
                  activeModes={activeLayoutModes}
                  catalogMode="tree"
                  onToggleTree={() => setTreeOpen((v) => !v)}
                  treeOpen={treeOpen}
                  treeAriaControls={COCODER_TREE_PANEL_ID}
                />
              )}
              {openFiles.map((f) => (
                <CocoderFileTab
                  key={f.key}
                  file={f}
                  isActive={f.key === activeFileKey}
                  onSelect={onSelectFile}
                  onClose={onCloseFile}
                />
              ))}
            </div>
          </div>
        </div>
      </div>

      <div className="left-pane-cocoder__body">
        <CocoderFileView
          session={session}
          file={activeFile}
          deviceName={activeFile ? deviceLabels[activeFile.deviceId] || activeFile.deviceId : ""}
          workspaceRoot={workspaceRoot}
          executorSupportsStat={executorSupportsStat}
          onInsertSelectionRef={onInsertSelectionRef}
          safeMode={safeMode}
          onToggleSafeMode={onToggleSafeMode}
          revealTarget={revealTarget}
        />
      </div>
    </aside>
  );
}
