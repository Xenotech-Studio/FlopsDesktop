import MinimizeWorkspaceButton from "./MinimizeWorkspaceButton.jsx";
import { useDeletedTreeTabs } from "./useDeletedTreeTabs.js";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { hasVisibleAriaModal, useEscClaim } from '../lib/escClaimRegistry.js';
import { isMac, isMacCatalogDrawerShortcut } from '../shortcuts/core.mjs';
import { backdropDismiss } from '../utils/backdropDismiss.js';
import {
  ArrowUpRight,
  Check,
  ChevronRight,
  Crosshair,
  FolderOpen,
  Globe,
  Link2,
  MoreHorizontal,
  Plus,
  Quote,
  RefreshCw,
  Settings,
  X,
  XCircle,
} from 'lucide-react';
import { SubdocMark } from '../flowdoc-editor-core/flowbase/Icons.jsx';
import * as Y from 'yjs';
import RichEditor from '../flowdoc-editor-core/Editor.jsx';
import EditorSkeleton from '../flowdoc-editor-core/Editor/components/EditorSkeleton.jsx';
import FloatingOutline from '../flowdoc-editor-core/Editor/components/FloatingOutline.jsx';
import TranscriptionEditor from '../flowdoc-editor-core/TranscriptionEditor.jsx';
import PaperEditor from '../flowdoc-editor-core/PaperEditor.jsx';
import WebPageEditor from '../flowdoc-editor-core/WebPageEditor.jsx';
import DocumentBlockEditor from '../flowdoc-editor-core/DocumentBlockEditor.jsx';
import { FastapiWSProvider } from '../flowdoc-editor-core/SyncProvider.js';
import { DocTreeManager } from '../tree/DocTreeManager.js';
import {
  formatFlowDocCardHeaderTitle,
  useFlowDocItemTitle,
  TAB_DRAG_MIMES,
  computeTabReorderSlot,
  tabDragSession,
} from '../flops-chat-ui';
import { FlowBaseView, setFlowBaseAuthProvider, setFlowBaseApiBaseUrl } from '../flowdoc-editor-core/flowbase';
import CowriterFlowDocTreeSidebar from './CowriterFlowDocTreeSidebar.jsx';
import FeishuSyncModal from './FeishuSyncModal.jsx';
import { createFeishuSyncApi } from '../lib/flowdocFeishuApi.js';
import LeftPaneLeadControls from './LeftPaneLeadControls.jsx';
import FlowDocToast from './FlowDocToast.jsx';
import { normalizeCowriterChromeTextPreset } from '../utils/cowriterEditorChromePreset.js';
import { isCowriterCreateDraftDocId } from '../utils/cowriterCreateDocDraft.js';
import { normalizeSubdocRefs } from '../utils/subdocsMeta.js';
import {
  readCowriterDocItemSnapshot,
  writeCowriterDocItemSnapshot,
} from '../flowdoc/cowriterDocItemSnapshot.js';
import {
  acquireDocSession,
  consumeDocSessionUndoResetNotice,
  makeDocSessionKey,
  recordDocSessionUndoState,
  retainDocSession,
} from '../flowdoc/cowriterDocSession.js';
import {
  createCobrowserPointerTabDragController,
  getUntransformedTabRect,
  serializeClientRect,
} from '../lib/cobrowserPointerTabDrag.mjs';
import {
  formatFlowdocBlockerMessage,
  inspectCowriterPreBlurBlocker,
} from '../lib/auxWorkspaceHandoff.js';
import { createTabDragClickSuppressor } from './CobrowserChromeShared.jsx';

/** FlowDoc 网页访问域（与 FlopsWeb VITE_FLOWDOC_WEB_ORIGIN 默认值一致），用于 tab 右键菜单外链 */
const FLOWDOC_WEB_ORIGIN = 'https://doc.xenotech.studio';

/** 拖拽重排 / 拖入 composer 引用共用的自定义 dataTransfer 类型（与共享 tabDragSession 同源）。 */
const COWRITER_TAB_DRAG_MIME = TAB_DRAG_MIMES.FLOWDOC;

/**
 * 论文图片全屏预览顶部避让偏移（px）：让开 macOS hiddenInset 标题栏可拖区（红绿灯）。
 * 与 app.css 中 .window-macos-drag-strip 的 28px 高度对齐。Web 端不需要，保持默认 0。
 */
const PAPER_IMAGE_PREVIEW_TOP_OFFSET = 28;

const PROMOTE_SUBDOC_CONFIRM_MSG =
  '将把此内嵌文档移入侧栏文档树，与当前宿主文档同级，并紧挨在宿主之后。该操作目前不可恢复（无法自动变回内嵌关系）。确定继续吗？';

/** 「新建内嵌文档」子菜单选项（与 FlowDoc SUBDOC_CREATE_OPTIONS 一致） */
const SUBDOC_CREATE_OPTIONS = [
  { type: 'document', name: '新文档', label: '富文本文档' },
  { type: 'webpage', name: '新网页', label: '网页' },
  { type: 'transcription', name: '新录音转写', label: '录音转写' },
  { type: 'paper', name: '新 PDF 论文', label: 'PDF 论文' },
];

/** paper 锚点下新建内嵌文档的默认文件名（与 FlowDoc 一致：大写短名，便于在 PDF/HTML 旁展示） */
const PAPER_SUBDOC_DEFAULT_NAMES = {
  webpage: 'WEB',
  transcription: 'REC',
  paper: 'REF',
};

/**
 * 可作内嵌文档锚点的类型（与 FlowDoc SUBDOC_ANCHOR_TYPES / 服务端 _subdoc_anchor_types 一致）。
 * 三处渲染内嵌文档胶囊：paper 走 PaperEditor 顶栏、flowbase 走 FlowBaseView 侧栏，
 * 其余（document/transcription/webpage）走本文件的 cowriter-doc-subdoc-strip。
 */
const SUBDOC_ANCHOR_TYPES = ['document', 'transcription', 'webpage', 'paper', 'flowbase'];

/**
 * 从内容元素向上找最近的滚动容器（computed overflow-y 为 auto/scroll）。
 *
 * 内嵌文档的滚动容器按锚点类型分属不同代码库，宿主拿不到统一的 ref：
 *   - paper    → core PaperEditor 的 .paper-subdoc-embed
 *   - flowbase → core FlowBaseView 的 .flowbase-subdoc-embed
 *   - 其余     → 本文件在 strip 路径自己套的 .cowriter-rich-editor-wrap
 * 三者都已是 overflow-y:auto，故不再另套滚动层（会变成双层滚动），改为运行时上溯认领。
 * 判定用 computed style 而非 scrollHeight——后者在内容未超长时为假。
 */
function findScrollParent(el) {
  let n = el && el.parentElement;
  while (n) {
    const oy = getComputedStyle(n).overflowY;
    if (oy === 'auto' || oy === 'scroll') return n;
    n = n.parentElement;
  }
  return null;
}

/** 两组 subdoc 引用是否等价；相同则复用旧数组，避免 seed→对账 时白刷一轮 subdoc 名字请求 */
function sameSubdocRefs(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((x, i) => x.id === b[i].id && x.type === b[i].type);
}

/** 树 item.type → 本文件的 docKind；未知类型返回 null（走 'unsupported' / 'loading'） */
function docKindFromItemType(t) {
  if (t === 'paper') return 'paper';
  if (t === 'flowbase') return 'flowbase';
  if (t === 'document') return 'rich';
  if (t === 'transcription') return 'transcription';
  if (t === 'webpage') return 'webpage';
  return null;
}

/**
 * 网页文档显示模式（与 FlowDoc 配置弹窗同三档，写同一份 meta.mode）。
 * remote/snapshot 由 RemoteBrowserEditor 连 `${location.host}/api/webpage/*`——桌面端渲染进程没有
 * 同源后端，这两档在 Cowriter 里连不上，但仍允许设置（网页端打开同一文档时生效），选项旁标注提示。
 */
const WEBPAGE_MODE_OPTIONS = [
  { value: 'iframe', label: 'iframe 嵌入', hint: '快速，可能被目标站 CSP 拦截' },
  { value: 'remote', label: '远程浏览器', hint: '仅网页端可用' },
  { value: 'snapshot', label: '快照', hint: '仅网页端可用' },
];

/** Web：无远端 base 时用站内相对路径；与 Desktop 传入 session.server_base_url 时行为一致 */
function flowdocTxBase(serverBaseUrl) {
  const s = String(serverBaseUrl || '').trim().replace(/\/$/, '');
  if (s) return `${s}/api/flowdoc/tx`;
  return '/api/flowdoc/tx';
}

function flowdocWsServerUrl(serverBaseUrl) {
  const root = String(serverBaseUrl || '').trim().replace(/\/$/, '');
  if (!root) return '';
  try {
    const u = new URL(root);
    const wsProto = u.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${wsProto}//${u.host}/api/flowdoc`;
  } catch {
    return '';
  }
}

function flowdocHttpApiRoot(serverBaseUrl) {
  const s = String(serverBaseUrl || '').trim().replace(/\/$/, '');
  if (s) return `${s}/api/flowdoc`;
  return '';
}

const TEXT_PRESET_MENU_EST_W = 240;
const TEXT_PRESET_MENU_EST_H = 148;

function clampCowriterTextPresetMenuPos(clientX, clientY) {
  const pad = 8;
  const w = typeof window !== 'undefined' ? window.innerWidth : 800;
  const h = typeof window !== 'undefined' ? window.innerHeight : 600;
  const x = Math.min(Math.max(pad, clientX), w - TEXT_PRESET_MENU_EST_W - pad);
  const y = Math.min(Math.max(pad, clientY), h - TEXT_PRESET_MENU_EST_H - pad);
  return { x, y };
}

/** Mac：Command+点击；Windows/Linux：Ctrl+点击。Shift+点击亦保留目录（避免 Mac 上 Ctrl+左键触发系统菜单） */
function flowDocTreeClickKeepsSidebarOpen(e) {
  if (!e) return false;
  if (e.shiftKey) return true;
  const mac =
    typeof navigator !== 'undefined' &&
    (/(?:Mac|iPhone|iPad|iPod)/i.test(navigator.platform || '') || /Mac OS/i.test(navigator.userAgent || ''));
  return mac ? e.metaKey : e.ctrlKey;
}

/** 与 FlowTask ProjectViewToggle 一致：灰色轨道 + 选中项白色浮片；多文档时可关单页。
 *  isPreview（VS Code 风格预览 tab）：标签斜体；双击标题转常驻（onPromote）。
 *  isDragSource：本 tab 是拖拽重排的源，半透明提示「正在移动」（插入位指示线见 track 里的独立元素）。 */
/**
 * 单文档时顶栏左侧的文档名（只读文本，非 tab）。
 * 多文档才有切换 tab；只有一篇时旧版顶栏左侧整个是空的——在 Docs 独立页那种「扁平文档站」外观下
 * 这块空白很显眼，故由宿主开 showSingleDocTitle 显示文档名（对齐 FlowDoc 独立站顶栏的标题位）。
 */
function CowriterDocPaneTitle({ docId, conversationId, labelOverride }) {
  const resolvedName = useFlowDocItemTitle(docId, conversationId);
  const label = useMemo(() => {
    const o = typeof labelOverride === 'string' ? labelOverride.trim() : '';
    if (o) return o;
    // 只要真标题，不要 formatFlowDocCardHeaderTitle 的 `标题 (doc_id)` —— 那个格式是给工具卡
    // 消歧用的（agent 输出里 id 有意义）；页面顶栏的文档名带一串 id 只会挤掉标题本身。
    // 名字尚未解析回来时宁可先显示占位，也不要退回裸 id。
    const n = typeof resolvedName === 'string' ? resolvedName.trim() : '';
    return n || '未命名文档';
  }, [labelOverride, resolvedName]);
  return (
    <span className="cowriter-doc-pane-title" title={label}>
      {label}
    </span>
  );
}

function CowriterDocTabSegment({
  docId,
  conversationId,
  isActive,
  onSelect,
  onCloseTab,
  allowClose,
  labelOverride,
  onContextMenu,
  isPreview = false,
  onPromote = null,
  isDragSource = false,
  onPointerDown = null,
  onDragStart = null,
  onDragEnd = null,
}) {
  const dragSuppressorRef = useRef(null);
  if (!dragSuppressorRef.current) {
    dragSuppressorRef.current = createTabDragClickSuppressor();
  }
  const resolvedName = useFlowDocItemTitle(docId, conversationId);
  const label = useMemo(() => {
    const o = typeof labelOverride === 'string' ? labelOverride.trim() : '';
    if (o) return o;
    return formatFlowDocCardHeaderTitle(resolvedName, docId) || docId || '—';
  }, [labelOverride, resolvedName, docId]);

  const refTitle = useMemo(() => {
    const o = typeof labelOverride === 'string' ? labelOverride.trim() : '';
    if (o) return o;
    const n = typeof resolvedName === 'string' ? resolvedName.trim() : '';
    return n || docId || '';
  }, [labelOverride, resolvedName, docId]);
  const canRef = !isCowriterCreateDraftDocId(docId);

  const handleContextMenu = useCallback(
    (e) => {
      if (typeof onContextMenu !== 'function') return;
      e.preventDefault();
      e.stopPropagation();
      const rect = e.currentTarget.getBoundingClientRect();
      onContextMenu(docId, { rect, label: refTitle || label });
    },
    [onContextMenu, docId, label, refTitle],
  );

  const draggable = typeof onDragStart === 'function' && typeof onPointerDown !== 'function';

  return (
    <div
      className={`cowriter-doc-tab-segment${isActive ? ' cowriter-doc-tab-segment--active' : ''}${
        isPreview ? ' cowriter-doc-tab-segment--preview' : ''
      }${isDragSource ? ' cowriter-doc-tab-segment--drag-source browser-tab--dragging' : ''}`}
      role="none"
      data-cowriter-doc-tab={docId}
      draggable={draggable}
      onPointerDown={
        typeof onPointerDown === 'function'
          ? (e) => onPointerDown(e, dragSuppressorRef.current, docId, { title: refTitle, canRef })
          : undefined
      }
      onDragStart={
        draggable
          ? (e) => {
              e.dataTransfer.setData(COWRITER_TAB_DRAG_MIME, docId);
              e.dataTransfer.effectAllowed = canRef ? 'copyMove' : 'move';
              onDragStart(docId, { title: refTitle, canRef });
            }
          : undefined
      }
      onDragEnd={draggable ? onDragEnd : undefined}
      onContextMenu={handleContextMenu}
    >
      <button
        type="button"
        className="cowriter-doc-tab-segment-main"
        role="tab"
        aria-selected={isActive}
        id={`cowriter-tab-${docId}`}
        onClick={() => {
          if (isDragSource || dragSuppressorRef.current?.isSuppressed?.()) return;
          onSelect(docId);
        }}
        onDoubleClick={isPreview && typeof onPromote === 'function' ? () => onPromote(docId) : undefined}
        title={label}
      >
        <span className="cowriter-doc-tab-segment-label">{label}</span>
      </button>
      {allowClose ? (
        <button
          type="button"
          className="cowriter-doc-tab-segment-dismiss"
          aria-label={`关闭文档 ${label}`}
          title="关闭此文档"
          onClick={(e) => {
            e.stopPropagation();
            onCloseTab(docId);
          }}
        >
          <X className="cowriter-doc-tab-segment-dismiss-icon" size={10} strokeWidth={2} aria-hidden />
        </button>
      ) : null}
    </div>
  );
}

function CowriterLocalDraftSession({ docId, hidden, localDraftMarkdown, chromeTextPreset = 'default' }) {
  const id = typeof docId === 'string' ? docId.trim() : '';
  const draftMd = typeof localDraftMarkdown === 'string' ? localDraftMarkdown : '';
  const preset =
    chromeTextPreset === 'small' || chromeTextPreset === 'compact' || chromeTextPreset === 'default'
      ? chromeTextPreset
      : 'default';
  const editorWrapperClass =
    preset === 'default' ? 'editor-wrapper' : `editor-wrapper flowdoc-editor-text-preset-${preset}`;
  return (
    <div className="cowriter-doc-session-layer" role="tabpanel" aria-labelledby={`cowriter-tab-${id}`} hidden={hidden}>
      <div className="cowriter-doc-pane-body cowriter-doc-pane-body--rich cowriter-doc-session-body">
        <div className="cowriter-rich-editor-wrap" data-cowriter-chrome-text-preset={preset}>
          <div className={editorWrapperClass}>
            <DocumentBlockEditor content={draftMd} docId={id} editable={false} />
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * 单个文档：富文本为 Yjs + WS + RichEditor；Paper 为 PaperEditor（无 Yjs）。隐藏时富文本仍挂载以保持协同连接。
 */
/**
 * 不走 Yjs 的 docKind：落到这些类型时会话池会断掉投机建立的连接。
 * 'loading' 刻意**不在**列表里 —— 类型未知时先连，与 getItem 并行，省一个串行往返。
 */
const NON_YJS_DOC_KINDS = ['paper', 'webpage', 'flowbase', 'unsupported', 'error'];

/** 骨架屏兜底超时（ms）：core 的 onReady 万一没接上，宿主也不能被永久卡在骨架态（core 侧兜底 3s） */
const SKELETON_FALLBACK_MS = 5000;
/** 淡出过渡时长兜底卸载（须 > cowriter-desktop.css 里的 transition 时长） */
const SKELETON_FADE_MS = 260;

/**
 * 编辑器骨架屏状态机：编辑器**始终挂载**，骨架绝对定位盖在它上面，
 * onReady（或兜底超时）后淡出，过渡结束再卸载 —— 全程不换 DOM，所以不会跳位。
 *
 * 不做 docId 变化时的复位：session 组件在池里按 key={docId} 挂载，一个实例只服务一个文档；
 * 而且复位 effect 会晚于子组件的 onReady effect 执行，反而会把已就绪的状态又推回未就绪。
 */
function useEditorSkeleton() {
  const [ready, setReady] = useState(false);
  const [mounted, setMounted] = useState(true);

  useEffect(() => {
    if (ready) return undefined;
    const t = window.setTimeout(() => setReady(true), SKELETON_FALLBACK_MS);
    return () => window.clearTimeout(t);
  }, [ready]);

  useEffect(() => {
    if (!ready || !mounted) return undefined;
    // 用定时器而不是 transitionend：标签页隐藏（display:none）时过渡事件根本不会触发
    const t = window.setTimeout(() => setMounted(false), SKELETON_FADE_MS);
    return () => window.clearTimeout(t);
  }, [ready, mounted]);

  const onEditorReady = useCallback(() => setReady(true), []);
  return { ready, mounted, onEditorReady };
}

function CowriterConnectedDocSession({
  docId,
  conversationId,
  getAuthHeaders,
  token,
  serverBaseUrl,
  hidden,
  focusAnchorRequest,
  onFocusAnchorHandled,
  /** 打开锚点后切换到该内嵌 subdoc（Paper 顶栏胶囊）；就绪后由 onConsumedPendingSubdocTab 清除 */
  pendingSubdocTabId = null,
  onConsumedPendingSubdocTab,
  /** 转为普通文档后在 Cowriter 中打开该文档（与侧栏 onOpenDoc 一致） */
  onCowriterOpenDoc = null,
  chromeTextPreset,
  /** 当前打开文档总数（用于 header 视图切换 tab 的 HTML top padding：单文档更矮、多文档更高） */
  hasDocTabs = false,
  paperViewModeTogglePlacement = 'bottom',
  paperHeaderSlotId = 'flowdoc-paper-header-slot',
  /** 登录用户系统的用户 id，与 WebSocket access_token 一致（不再使用临时 u_*） */
  collabUser = null,
  /** 桌面端：经 Electron shell 在系统浏览器打开外链 */
  coreApi = null,
  /** 选区→聊天引用：可选回调；提供时 RichEditor 选区悬浮工具栏新增"引用到聊天" */
  onPickSelectionAsChatRef = null,
  /** Paper 双语阅读模式切换时上抛（用于宿主放宽文档区宽度）；签名 (wide: boolean) => void */
  onDocWideChange = null,
  /** 跨窗口迁入后的非阻塞提示回调（由父级 CowriterDocPane 直连 FlowDocToast，避免子→父 useEffect 竞态） */
  onUndoResetNotice = null,
}) {
  const id = typeof docId === 'string' ? docId.trim() : '';

  const treeBase = flowdocTxBase(serverBaseUrl);
  const treeManager = useMemo(
    () =>
      new DocTreeManager({
        getAuthHeaders,
        getConversationId: () => String(conversationId || '').trim(),
        baseUrl: treeBase,
      }),
    [getAuthHeaders, conversationId, treeBase],
  );

  /**
   * 上次见过的 item type / name / meta，按 docId 维度落 localStorage（与 FlopsWeb 共用同一套实现）。
   * 同一文档重开时直接用它渲染首帧，跳过"正在加载文档…"占位；背景 getItem 回来再对账 + 写回快照。
   */
  const seedSnapshot = useMemo(() => {
    if (!id) return null;
    const snap = readCowriterDocItemSnapshot(id);
    if (!snap || !docKindFromItemType(snap.type)) return null;
    return snap;
  }, [id]);
  const seedMeta = seedSnapshot?.meta && typeof seedSnapshot.meta === 'object' ? seedSnapshot.meta : {};

  const [docKind, setDocKind] = useState(() => docKindFromItemType(seedSnapshot?.type) || 'loading');
  const [paperPdfUrl, setPaperPdfUrl] = useState(() =>
    seedSnapshot?.type === 'paper' && typeof seedMeta.pdf_url === 'string' ? seedMeta.pdf_url : '',
  );
  const [paperMeta, setPaperMeta] = useState(() =>
    seedSnapshot?.type === 'paper' ? { ...seedMeta } : null,
  );
  const [docLoadError, setDocLoadError] = useState('');
  /** flowbase 节点在树 meta 里指向的 base_id（原生渲染多维表格用） */
  const [flowbaseBaseId, setFlowbaseBaseId] = useState(() =>
    seedSnapshot?.type === 'flowbase' && typeof seedMeta.base_id === 'string' ? seedMeta.base_id : '',
  );
  /** 树 API 已解析的富文本书名，传入 RichEditor 避免与 getItem(id) 重复请求 */
  const [richDocTreeTitle, setRichDocTreeTitle] = useState(() => {
    if (seedSnapshot?.type !== 'document') return null;
    const n = seedSnapshot.name;
    return n != null && String(n).trim() ? String(n).trim() : null;
  });
  /** Paper 锚点 meta.subdocs（与 FlowDoc 一致；Cowriter 侧栏不列出 subdoc，但在 Paper 顶栏胶囊展示） */
  const [anchorSubdocs, setAnchorSubdocs] = useState(() =>
    seedSnapshot ? normalizeSubdocRefs(seedMeta) : [],
  );
  const [subdocActiveTab, setSubdocActiveTab] = useState('main');
  const [subdocNamesById, setSubdocNamesById] = useState({});
  const [nestedPaperPdfUrl, setNestedPaperPdfUrl] = useState('');
  const [nestedPaperMeta, setNestedPaperMeta] = useState(null);
  const [subdocWebPageUrl, setSubdocWebPageUrl] = useState('');
  const [subdocWebPageMode, setSubdocWebPageMode] = useState('iframe');
  /** 顶层 webpage 文档的 meta.url / meta.mode（tab 菜单「配置网页…」写入这两个字段） */
  const [webPageUrl, setWebPageUrl] = useState(() =>
    seedSnapshot?.type === 'webpage' && typeof seedMeta.url === 'string' ? seedMeta.url : '',
  );
  const [webPageMode, setWebPageMode] = useState(() =>
    seedSnapshot?.type === 'webpage' && typeof seedMeta.mode === 'string' && seedMeta.mode
      ? seedMeta.mode
      : 'iframe',
  );
  const [subdocTabMenuOpenId, setSubdocTabMenuOpenId] = useState(null);
  const [subdocTabMenuPlacement, setSubdocTabMenuPlacement] = useState(null);
  const subdocTabMenuDropdownRef = useRef(null);
  /** 浮动标题大纲：滚动容器（.cowriter-rich-editor-wrap）+ 编辑内容（.editor-wrapper）的 ref，用于动态测 gutter */
  const richScrollWrapRef = useRef(null);
  const richContentRef = useRef(null);

  const authReady = typeof getAuthHeaders === 'function';
  const tokenOk = typeof token === 'string' && token.trim().length > 0;
  const missingTokenMsg = id && authReady && !tokenOk ? '未登录，无法建立文档协同连接' : '';

  const httpRoot = flowdocHttpApiRoot(serverBaseUrl);
  const wsServerUrl = flowdocWsServerUrl(serverBaseUrl);

  /** 富文本 / 听写正文的骨架屏（编辑器常驻挂载，骨架盖在上面淡出） */
  const editorSkeleton = useEditorSkeleton();

  /* provider 工厂在渲染期读这两个 ref：它们的身份变化不该重建 WS 连接
     （鉴权头每次调用现取，协同身份由下方 setUser effect 增量更新）。 */
  const getAuthHeadersRef = useRef(getAuthHeaders);
  getAuthHeadersRef.current = getAuthHeaders;
  const collabUserRef = useRef(collabUser);
  collabUserRef.current = collabUser;

  /** docKind → 是否可挂内嵌文档（'rich' 即树里的 type='document'；与 SUBDOC_ANCHOR_TYPES 对应） */
  const isSubdocAnchorKind = ['paper', 'flowbase', 'rich', 'transcription', 'webpage'].includes(docKind);
  /** 胶囊由本文件渲染的锚点：paper 交给 PaperEditor 顶栏、flowbase 交给 FlowBaseView 侧栏，其余在这儿 */
  const ownsSubdocStrip = ['rich', 'transcription', 'webpage'].includes(docKind);

  useEffect(() => {
    if (!id || !authReady || !tokenOk) {
      setDocKind('loading');
      setPaperMeta(null);
      setPaperPdfUrl('');
      setDocLoadError('');
      setAnchorSubdocs([]);
      setRichDocTreeTitle(null);
      return undefined;
    }
    let cancelled = false;
    /*
     * 有 seedSnapshot 时不重置为 'loading' / 不清标题：让 seeded 首帧保持住，背景 getItem 回来再对账。
     * 没 seed 时按老路径走（首次打开该文档，本地没有任何可信信息）。
     */
    if (!seedSnapshot) {
      setDocKind('loading');
      setRichDocTreeTitle(null);
    }
    setDocLoadError('');
    (async () => {
      try {
        const item = await treeManager.getItem(id);
        if (cancelled) return;
        writeCowriterDocItemSnapshot(id, item);
        const t = item?.type;
        // 所有锚点类型都可挂内嵌文档（不止 paper）：先统一取 meta.subdocs，再按类型分派主体渲染
        const anchorRefs = SUBDOC_ANCHOR_TYPES.includes(t)
          ? normalizeSubdocRefs(item?.meta && typeof item.meta === 'object' ? item.meta : {})
          : [];
        if (t === 'paper') {
          setRichDocTreeTitle(null);
          const meta = item.meta && typeof item.meta === 'object' ? item.meta : {};
          setPaperPdfUrl(typeof meta.pdf_url === 'string' ? meta.pdf_url : '');
          setPaperMeta({ ...meta });
          setAnchorSubdocs((prev) => (sameSubdocRefs(prev, anchorRefs) ? prev : anchorRefs));
          setDocKind('paper');
        } else if (t === 'flowbase') {
          setRichDocTreeTitle(null);
          setPaperMeta(null);
          setPaperPdfUrl('');
          setAnchorSubdocs((prev) => (sameSubdocRefs(prev, anchorRefs) ? prev : anchorRefs));
          const meta = item?.meta && typeof item.meta === 'object' ? item.meta : {};
          setFlowbaseBaseId(typeof meta.base_id === 'string' ? meta.base_id : '');
          setDocKind('flowbase');
        } else if (t === 'document') {
          const nm = item?.name;
          setRichDocTreeTitle(nm != null && String(nm).trim() ? String(nm).trim() : null);
          setPaperMeta(null);
          setPaperPdfUrl('');
          setAnchorSubdocs((prev) => (sameSubdocRefs(prev, anchorRefs) ? prev : anchorRefs));
          setDocKind('rich');
        } else if (t === 'transcription') {
          // 顶层 transcription：与富文本同走 Yjs（snapshot + WS provider），但挂 TranscriptionEditor。
          setRichDocTreeTitle(null);
          setPaperMeta(null);
          setPaperPdfUrl('');
          setAnchorSubdocs((prev) => (sameSubdocRefs(prev, anchorRefs) ? prev : anchorRefs));
          setDocKind('transcription');
        } else if (t === 'webpage') {
          // 顶层 webpage：无 Yjs 正文，只按 meta.url / meta.mode 渲染（与内嵌 webpage subdoc 同一个编辑器）
          setRichDocTreeTitle(null);
          setPaperMeta(null);
          setPaperPdfUrl('');
          setAnchorSubdocs((prev) => (sameSubdocRefs(prev, anchorRefs) ? prev : anchorRefs));
          const meta = item?.meta && typeof item.meta === 'object' ? item.meta : {};
          setWebPageUrl(typeof meta.url === 'string' ? meta.url : '');
          setWebPageMode(typeof meta.mode === 'string' && meta.mode ? meta.mode : 'iframe');
          setDocKind('webpage');
        } else {
          setRichDocTreeTitle(null);
          setPaperMeta(null);
          setPaperPdfUrl('');
          setAnchorSubdocs([]);
          setDocKind('unsupported');
        }
      } catch (e) {
        if (cancelled) return;
        // 有 seed 时保留首帧（用户已能看 / 编辑），背景对账失败静默；无 seed 才落错误占位
        if (seedSnapshot) return;
        setRichDocTreeTitle(null);
        setDocLoadError(e?.message || '加载文档信息失败');
        setAnchorSubdocs([]);
        setDocKind('error');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [id, treeManager, authReady, tokenOk, seedSnapshot]);

  useEffect(() => {
    setSubdocActiveTab('main');
  }, [id]);

  useEffect(() => {
    setSubdocTabMenuOpenId(null);
  }, [id]);

  useEffect(() => {
    if (!anchorSubdocs.length) {
      setSubdocNamesById({});
      return undefined;
    }
    let cancelled = false;
    (async () => {
      const next = {};
      for (const e of anchorSubdocs) {
        try {
          const it = await treeManager.getItem(e.id);
          if (it) next[e.id] = it.name || '无标题';
        } catch {
          /* ignore */
        }
      }
      if (!cancelled) setSubdocNamesById(next);
    })();
    return () => {
      cancelled = true;
    };
  }, [anchorSubdocs, treeManager]);

  useEffect(() => {
    if (subdocActiveTab === 'main') return;
    if (!anchorSubdocs.some((s) => s.id === subdocActiveTab)) {
      setSubdocActiveTab('main');
    }
  }, [subdocActiveTab, anchorSubdocs]);

  useEffect(() => {
    const onTitle = async (ev) => {
      const did = ev.detail?.docId;
      if (!did) return;
      if (!anchorSubdocs.some((s) => s.id === did)) return;
      try {
        const item = await treeManager.getItem(did);
        if (item?.name) setSubdocNamesById((prev) => ({ ...prev, [did]: item.name }));
      } catch {
        /* ignore */
      }
    };
    window.addEventListener('docTitleUpdated', onTitle);
    return () => window.removeEventListener('docTitleUpdated', onTitle);
  }, [anchorSubdocs, treeManager]);

  useEffect(() => {
    const onRefresh = async (ev) => {
      const aid = ev.detail?.anchorDocId != null ? String(ev.detail.anchorDocId).trim() : '';
      if (!aid || aid !== id || !isSubdocAnchorKind) return;
      try {
        const item = await treeManager.getItem(id);
        if (item?.meta && typeof item.meta === 'object') {
          setAnchorSubdocs(normalizeSubdocRefs(item.meta));
        }
      } catch {
        /* ignore */
      }
    };
    window.addEventListener('flowdocAnchorSubdocsRefresh', onRefresh);
    return () => window.removeEventListener('flowdocAnchorSubdocsRefresh', onRefresh);
  }, [id, isSubdocAnchorKind, treeManager]);

  // tab 菜单「配置网页…」保存后就地生效：不重挂 session、也不重拉 item（写入方已带上新值）
  useEffect(() => {
    const onWebPageConfig = (ev) => {
      const d = ev?.detail || {};
      if (String(d.docId || '').trim() !== id) return;
      setWebPageUrl(typeof d.url === 'string' ? d.url : '');
      setWebPageMode(typeof d.mode === 'string' && d.mode ? d.mode : 'iframe');
    };
    window.addEventListener('cowriterWebPageConfigChanged', onWebPageConfig);
    return () => window.removeEventListener('cowriterWebPageConfigChanged', onWebPageConfig);
  }, [id]);

  const handleRenameSubdoc = useCallback(
    async (subdocId) => {
      setSubdocTabMenuOpenId(null);
      if (!subdocId) return;
      const cur = subdocNamesById[subdocId]?.trim() || '无标题';
      const name = window.prompt('内嵌文档标题', cur);
      if (name == null) return;
      const t = name.trim();
      if (!t) return;
      try {
        await treeManager.updateDocTitle(subdocId, t);
        setSubdocNamesById((prev) => ({ ...prev, [subdocId]: t }));
        window.dispatchEvent(new CustomEvent('docTitleUpdated', { detail: { docId: subdocId } }));
      } catch (e) {
        console.error('Failed to rename subdoc:', e);
        window.dispatchEvent(
          new CustomEvent('flowdoc-toast', { detail: { message: '重命名失败', type: 'error' } }),
        );
      }
    },
    [subdocNamesById, treeManager],
  );

  const handleDeleteSubdoc = useCallback(
    async (subdocId) => {
      setSubdocTabMenuOpenId(null);
      if (!id || !subdocId) return;
      if (!window.confirm('确定删除该内嵌文档？内容将不可恢复。')) return;
      try {
        /*
         * 摘指针 + 删本体都在服务端一次完成：客户端不再读锚点、算数组、整份写回。
         * 那条老路是 subdoc 丢失的根因——本地基准只要旧一拍（别端、别标签页，或 agent
         * 在服务端直接建了 NOTE/EXP），期间新增的就会被整数组覆盖抹掉指针而永久脱链。
         * 顺带也不再经 normalizeSubdocRefs 往返，历史 string 形态 ref 不会被吞掉。
         */
        const { subdocs } = await treeManager.deleteSubdoc(subdocId, id);
        const subs = normalizeSubdocRefs({ subdocs });
        setAnchorSubdocs(subs);
        setSubdocActiveTab((active) => (active === subdocId ? 'main' : active));
        setSubdocNamesById((prev) => {
          const next = { ...prev };
          delete next[subdocId];
          return next;
        });
        window.dispatchEvent(
          new CustomEvent('flowdoc-toast', { detail: { message: '已删除内嵌文档', type: 'success' } }),
        );
        window.dispatchEvent(
          new CustomEvent('flowdocAnchorSubdocsRefresh', { detail: { anchorDocId: id } }),
        );
      } catch (e) {
        console.error('Failed to delete subdoc:', e);
        window.dispatchEvent(
          new CustomEvent('flowdoc-toast', { detail: { message: '删除失败', type: 'error' } }),
        );
      }
    },
    [id, treeManager],
  );

  const handleConfirmPromoteSubdoc = useCallback(
    async (promotedId, wasViewing) => {
      if (!promotedId || !id) return;
      try {
        await treeManager.promoteSubdocToTree(promotedId);
        // promote 改的是宿主的 meta.subdocs，客户端只作废了 subdoc 自己的缓存；不点名宿主会读到旧列表（胶囊残留）
        treeManager.invalidateItemCache(id);
        const parent = await treeManager.getItem(id);
        setAnchorSubdocs(normalizeSubdocRefs(parent.meta || {}));
        setSubdocNamesById((prev) => {
          const next = { ...prev };
          delete next[promotedId];
          return next;
        });
        setSubdocActiveTab('main');
        setSubdocTabMenuOpenId(null);
        window.dispatchEvent(new CustomEvent('flowdocDocTreeChanged'));
        if (wasViewing && typeof onCowriterOpenDoc === 'function') {
          onCowriterOpenDoc(promotedId);
        }
        window.dispatchEvent(
          new CustomEvent('flowdocRevealTreeItem', { detail: { itemId: promotedId } }),
        );
        window.dispatchEvent(
          new CustomEvent('flowdoc-toast', { detail: { message: '已转为普通文档', type: 'success' } }),
        );
      } catch (e) {
        console.error('Failed to promote subdoc:', e);
        window.dispatchEvent(
          new CustomEvent('flowdoc-toast', { detail: { message: '转换失败', type: 'error' } }),
        );
      }
    },
    [id, treeManager, onCowriterOpenDoc],
  );

  useLayoutEffect(() => {
    if (!subdocTabMenuOpenId) {
      setSubdocTabMenuPlacement(null);
      return;
    }
    const sync = () => {
      const el = document.querySelector(`[data-subdoc-tab-more="${subdocTabMenuOpenId}"]`);
      if (!el) return;
      const r = el.getBoundingClientRect();
      setSubdocTabMenuPlacement({
        top: r.bottom + 2,
        right: Math.max(8, window.innerWidth - r.right),
      });
    };
    sync();
    window.addEventListener('resize', sync);
    window.addEventListener('scroll', sync, true);
    return () => {
      window.removeEventListener('resize', sync);
      window.removeEventListener('scroll', sync, true);
    };
  }, [subdocTabMenuOpenId]);

  useEscClaim(!!subdocTabMenuOpenId);
  useEffect(() => {
    if (!subdocTabMenuOpenId) return;
    const close = () => setSubdocTabMenuOpenId(null);
    const onPointerDown = (e) => {
      if (e.target.closest(`[data-subdoc-tab-menu="${subdocTabMenuOpenId}"]`)) return;
      if (subdocTabMenuDropdownRef.current?.contains(e.target)) return;
      close();
    };
    const onKey = (e) => {
      if (e.key === 'Escape') close();
    };
    const isEmbeddedFocus = () => {
      const ae = document.activeElement;
      const tag = ae?.tagName;
      return tag === 'IFRAME' || tag === 'WEBVIEW';
    };
    const pollId = window.setInterval(() => {
      if (isEmbeddedFocus()) close();
    }, 120);
    const onWindowBlur = () => close();
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('blur', onWindowBlur);
    return () => {
      window.clearInterval(pollId);
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('blur', onWindowBlur);
    };
  }, [subdocTabMenuOpenId]);

  useEffect(() => {
    const sid = typeof pendingSubdocTabId === 'string' ? pendingSubdocTabId.trim() : '';
    if (!sid || typeof onConsumedPendingSubdocTab !== 'function') return;
    if (docKind === 'loading') return;
    if (!isSubdocAnchorKind) {
      onConsumedPendingSubdocTab();
      return;
    }
    // 新建 NOTE 等：meta.subdocs 可能尚未刷新；等 flowdocAnchorSubdocsRefresh 后再切换，勿提前 consume
    if (!anchorSubdocs.some((s) => s.id === sid)) {
      return;
    }
    setSubdocActiveTab(sid);
    onConsumedPendingSubdocTab();
  }, [pendingSubdocTabId, docKind, isSubdocAnchorKind, anchorSubdocs, onConsumedPendingSubdocTab]);

  // eslint-disable-next-line react-hooks/exhaustive-deps -- 按 docId 换新文档
  /*
   * ydoc / provider 都从跨挂载的会话池里取（见 cowriterDocSession.js）：
   *  - 面板卸载再挂回来时正文还在，编辑器首帧就是内容，不再等一整个 snapshot 往返；
   *  - provider 渲染期同步可得（对齐 FlowDoc standalone 的 getDocProvider），
   *    不再走 effect + setTimeout(0) + setState 那一帧「正在连接协同编辑…」。
   *
   * 连接**不等 docKind**：只要 id / 鉴权 / wsServerUrl 齐了就先连（docKind==='loading' 也连），
   * 与 getItem 并行跑，省掉「先问类型、再连」的串行往返。等 docKind 落成 paper / webpage /
   * flowbase 等不走 Yjs 的类型时 providerKey 变空串，池会就地断开这条投机连接（不留孤儿 WS）。
   * 短命连接不会写脏数据：provider 只在 30s 定时检查且更新量超阈值时才 POST snapshot。
   */
  const yjsEligible =
    Boolean(id && authReady && tokenOk) && !NON_YJS_DOC_KINDS.includes(docKind);
  const docSessionKey = makeDocSessionKey(id, conversationId);
  const providerKey =
    yjsEligible && wsServerUrl
      ? [id, String(conversationId || '').trim(), wsServerUrl, token.trim()].join(' ')
      : '';
  const docSession = acquireDocSession(docSessionKey, providerKey, (poolYdoc) => {
    const cid = String(conversationId || '').trim();
    return new FastapiWSProvider({
      serverUrl: wsServerUrl,
      docId: id,
      ydoc: poolYdoc,
      debug: false,
      accessToken: token.trim(),
      snapshotSearch: cid ? `?conversation_id=${encodeURIComponent(cid)}` : '',
      getSnapshotHeaders: () => getAuthHeadersRef.current(),
      collabUser:
        collabUserRef.current && collabUserRef.current.id
          ? {
              id: String(collabUserRef.current.id),
              nickname:
                typeof collabUserRef.current.nickname === 'string'
                  ? collabUserRef.current.nickname
                  : '',
            }
          : null,
    });
  });
  const ydoc = docSession.ydoc;
  const provider = docSession.provider;

  /** 引用计数：挂载期间保住会话，卸载后延迟销毁（见池里的 DISPOSE_DELAY_MS） */
  useEffect(() => retainDocSession(docSessionKey), [docSessionKey]);

  /** 追踪真实 Editor 派发的 Y.UndoManager 历史态，供跨窗导出精准判断是否确有本地撤销栈 */
  useEffect(() => {
    if (!id || NON_YJS_DOC_KINDS.includes(docKind) || typeof window === 'undefined') return undefined;
    const onHistoryState = (ev) => {
      const detail = ev?.detail;
      if (!detail || String(detail.docId || '') !== id) return;
      recordDocSessionUndoState(id, conversationId, {
        canUndo: Boolean(detail.canUndo),
        canRedo: Boolean(detail.canRedo),
      });
    };
    window.addEventListener('editorHistoryStateChanged', onHistoryState);
    return () => window.removeEventListener('editorHistoryStateChanged', onHistoryState);
  }, [id, conversationId, docKind]);

  /** 跨窗口迁入后给出非阻塞提示：直调父级回调（避免首次挂载时子 effect 早于父 effect 注册监听导致丢 Toast） */
  const onUndoResetNoticeRef = useRef(onUndoResetNotice);
  onUndoResetNoticeRef.current = onUndoResetNotice;
  useEffect(() => {
    if (!id || NON_YJS_DOC_KINDS.includes(docKind)) return;
    const undoNotice = consumeDocSessionUndoResetNotice(id, conversationId);
    if (!undoNotice) return;
    if (typeof onUndoResetNoticeRef.current === 'function') {
      onUndoResetNoticeRef.current(undoNotice);
    } else if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('flowdoc-toast', {
          detail: { message: undoNotice, type: 'info', duration: 4500 },
        }),
      );
    }
  }, [id, conversationId, docKind]);

  useEffect(() => {
    if (!yjsEligible || !httpRoot) return undefined;
    const ac = new AbortController();
    const cid = String(conversationId || '').trim();
    const q = cid ? `?conversation_id=${encodeURIComponent(cid)}` : '';
    (async () => {
      try {
        const res = await fetch(`${httpRoot}/doc/${encodeURIComponent(id)}/snapshot${q}`, {
          headers: getAuthHeaders(),
          signal: ac.signal,
        });
        /*
         * 404 = 服务端明确「这个文档还没有任何内容」—— 这同样是一次**确定性答复**，
         * 必须上报。新建文档正是这条路径：快照 404、空文档 WS 也不推帧，
         * 若不上报就要干等编辑器侧的长兜底超时，这期间 editor.children 是 []，
         * 点一下第一行就会崩在 Editor.start(editor, [])（详见 core 里 editableReadOnly 的注释）。
         * 上报后 seed 立刻执行 —— 语义是「服务端确认没内容，可以放心 seed」，
         * 而不是「还没同步就抢着写」，与 hydration 闸门的初衷一致。
         */
        if (res.status === 404) {
          provider?.markSynced?.('snapshot-404');
          return;
        }
        // 其余非 2xx（401/403/5xx…）不是关于「文档有没有内容」的答复，可能只是鉴权或后端故障，
        // 不上报，留给 WS 首帧或编辑器侧长兜底；网络失败/abort 走下面的 catch，同样不上报。
        if (!res.ok) return;
        const buf = new Uint8Array(await res.arrayBuffer());
        if (buf.byteLength > 0) {
          Y.applyUpdate(ydoc, buf);
        }
        /*
         * 200 即服务端已就本文档给出答复：有内容是答复，**明确为空也是答复**。
         * 编辑器拿这个信号区分「文档确实是空的」与「还没同步」，据此才敢往空文档写占位块。
         */
        provider?.markSynced?.('snapshot');
      } catch {
        /* 忽略 */
      }
    })();
    return () => ac.abort();
  }, [yjsEligible, id, conversationId, ydoc, provider, getAuthHeaders, httpRoot]);


  useEffect(() => {
    if (!provider || !collabUser?.id) return;
    provider.setUser({
      id: String(collabUser.id),
      nickname: typeof collabUser.nickname === 'string' ? collabUser.nickname : '',
    });
  }, [provider, collabUser?.id, collabUser?.nickname]);

  // 任意锚点类型都可能有内嵌文档（anchorSubdocs 只在锚点类型下被填充；不在列表里的 id 由上方 effect 复位回 main）
  const subdocEffectiveId = useMemo(() => {
    if (subdocActiveTab === 'main') return null;
    return subdocActiveTab;
  }, [subdocActiveTab]);

  const subdocEffectiveType = useMemo(() => {
    if (subdocActiveTab === 'main') return null;
    return anchorSubdocs.find((s) => s.id === subdocActiveTab)?.type || null;
  }, [subdocActiveTab, anchorSubdocs]);

  const richFocusAnchorRequest =
    focusAnchorRequest && focusAnchorRequest.docId === id ? focusAnchorRequest : null;
  const subdocEmbedRichFocusRequest =
    focusAnchorRequest && focusAnchorRequest.docId === subdocEffectiveId ? focusAnchorRequest : null;

  /*
   * 内嵌富文本文档的浮动大纲接线。与主文档（richScrollWrapRef/richContentRef）同构，但滚动容器
   * 三条路径各不相同且有两条在 core 里，故用 findScrollParent 在挂载时上溯认领：
   *   contentCb 拿到 .editor-wrapper → 存进 contentRef（喂 editorContentRef）→ 上溯出滚动容器。
   * scrollRef 必须随认领结果换新对象：FloatingOutline 的一众 effect 把 scrollContainerRef 放在
   * 依赖里读 .current，若沿用同一个 ref 对象，认领完成不会触发重跑，大纲会停在「没有滚动容器」态。
   */
  const subdocContentRef = useRef(null);
  const [subdocScrollEl, setSubdocScrollEl] = useState(null);
  const subdocContentCb = useCallback((el) => {
    subdocContentRef.current = el;
    setSubdocScrollEl(el ? findScrollParent(el) : null);
  }, []);
  const subdocScrollRef = useMemo(() => ({ current: subdocScrollEl }), [subdocScrollEl]);

  /** Cowriter 内仅对富文本 subdoc 建 Yjs（与主文档会话一致）；听写 subdoc 见下方占位 */
  const subdocYjsId = useMemo(() => {
    if (!subdocEffectiveId || subdocEffectiveType !== 'document') {
      return null;
    }
    return subdocEffectiveId;
  }, [subdocEffectiveId, subdocEffectiveType]);

  const subdocYdoc = useMemo(() => new Y.Doc(), [subdocYjsId || '']);

  useEffect(() => {
    if (subdocEffectiveType !== 'paper' || !subdocEffectiveId) {
      setNestedPaperPdfUrl('');
      setNestedPaperMeta(null);
      return undefined;
    }
    let cancelled = false;
    (async () => {
      try {
        const item = await treeManager.getItem(subdocEffectiveId);
        if (cancelled || !item) return;
        const meta = item.meta || {};
        setNestedPaperPdfUrl(typeof meta.pdf_url === 'string' ? meta.pdf_url : '');
        setNestedPaperMeta(typeof meta === 'object' ? meta : {});
      } catch {
        if (!cancelled) {
          setNestedPaperPdfUrl('');
          setNestedPaperMeta({});
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [subdocEffectiveType, subdocEffectiveId, treeManager]);

  useEffect(() => {
    if (subdocEffectiveType !== 'webpage' || !subdocEffectiveId) {
      setSubdocWebPageUrl('');
      setSubdocWebPageMode('iframe');
      return undefined;
    }
    let cancelled = false;
    (async () => {
      try {
        const item = await treeManager.getItem(subdocEffectiveId);
        if (cancelled || !item) return;
        const meta = item.meta || {};
        setSubdocWebPageUrl(meta.url || '');
        setSubdocWebPageMode(meta.mode || 'iframe');
      } catch {
        if (!cancelled) {
          setSubdocWebPageUrl('');
          setSubdocWebPageMode('iframe');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [subdocEffectiveType, subdocEffectiveId, treeManager]);

  useEffect(() => {
    if (!subdocYjsId || !authReady || !tokenOk || !httpRoot) return undefined;
    const ac = new AbortController();
    const cid = String(conversationId || '').trim();
    const q = cid ? `?conversation_id=${encodeURIComponent(cid)}` : '';
    (async () => {
      try {
        const res = await fetch(`${httpRoot}/doc/${encodeURIComponent(subdocYjsId)}/snapshot${q}`, {
          headers: getAuthHeaders(),
          signal: ac.signal,
        });
        // 同主文档：404 是「确认没内容」的确定性答复，要上报；其余非 2xx 不是，不上报。
        // 读 ref 而非 subdocProvider 变量：后者声明在本 effect 之后，进不了依赖数组。
        if (res.status === 404) {
          subdocProviderCacheRef.current?.provider?.markSynced?.('snapshot-404');
          return;
        }
        if (!res.ok) return;
        const buf = new Uint8Array(await res.arrayBuffer());
        if (buf.byteLength > 0) {
          Y.applyUpdate(subdocYdoc, buf);
        }
        // 200 即服务端已答复，编辑器据此才敢往空文档写占位块。
        // subdocYdoc 是 per-mount 新建的（非池化），这条路径比主文档更容易撞上"未同步即判空"。
        subdocProviderCacheRef.current?.provider?.markSynced?.('snapshot');
      } catch {
        /* ignore */
      }
    })();
    return () => ac.abort();
  }, [subdocYjsId, subdocYdoc, conversationId, getAuthHeaders, authReady, tokenOk, httpRoot]);

  /** 内嵌 doc 的 provider：与主文档同一套渲染期同步取/建，避免切进内嵌文档时先闪一帧「加载中…」 */
  const subdocProviderCacheRef = useRef(null);
  const subdocProviderKey =
    subdocYjsId && authReady && tokenOk && wsServerUrl
      ? [subdocYjsId, String(conversationId || '').trim(), wsServerUrl, token.trim()].join(' ')
      : '';
  const subdocProvider = useMemo(() => {
    const cached = subdocProviderCacheRef.current;
    if (cached && cached.key === subdocProviderKey) return cached.provider;
    if (cached) {
      subdocProviderCacheRef.current = null;
      try {
        cached.provider.destroy?.();
      } catch {
        /* ignore */
      }
    }
    if (!subdocProviderKey) return null;
    const cid = String(conversationId || '').trim();
    const p = new FastapiWSProvider({
      serverUrl: wsServerUrl,
      docId: subdocYjsId,
      ydoc: subdocYdoc,
      debug: false,
      accessToken: token.trim(),
      snapshotSearch: cid ? `?conversation_id=${encodeURIComponent(cid)}` : '',
      getSnapshotHeaders: () => getAuthHeadersRef.current(),
      collabUser:
        collabUserRef.current && collabUserRef.current.id
          ? {
              id: String(collabUserRef.current.id),
              nickname:
                typeof collabUserRef.current.nickname === 'string'
                  ? collabUserRef.current.nickname
                  : '',
            }
          : null,
    });
    subdocProviderCacheRef.current = { key: subdocProviderKey, provider: p };
    return p;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 同主文档：key 已涵盖全部创建入参
  }, [subdocProviderKey, subdocYdoc]);

  useEffect(
    () => () => {
      const c = subdocProviderCacheRef.current;
      if (!c) return;
      subdocProviderCacheRef.current = null;
      try {
        c.provider.destroy?.();
      } catch {
        /* ignore */
      }
    },
    [],
  );

  useEffect(() => {
    if (!subdocProvider || !collabUser?.id) return;
    subdocProvider.setUser({
      id: String(collabUser.id),
      nickname: typeof collabUser.nickname === 'string' ? collabUser.nickname : '',
    });
  }, [subdocProvider, collabUser?.id, collabUser?.nickname]);

  const subdocYjsData = useMemo(() => {
    if (!subdocYjsId || !subdocProvider || subdocEffectiveType !== 'document') {
      return null;
    }
    return { ydoc: subdocYdoc, provider: subdocProvider };
  }, [
    subdocYjsId,
    subdocProvider,
    subdocEffectiveType,
    subdocYdoc,
  ]);

  const subdocEmbed = useMemo(() => {
    if (subdocActiveTab === 'main') return null;
    const loading = (
      <div
        style={{
          padding: '40px',
          textAlign: 'center',
          color: 'rgba(55, 53, 47, 0.6)',
        }}
      >
        <p>加载中…</p>
      </div>
    );
    if (!subdocEffectiveType) return loading;
    if (subdocEffectiveType === 'transcription') {
      const root = String(serverBaseUrl || '').trim().replace(/\/$/, '');
      const openInFlowdoc = root && id ? `${root}/${id}` : '';
      return (
        <div
          className="cowriter-doc-pane-placeholder"
          style={{
            padding: '40px',
            textAlign: 'center',
            color: 'rgba(55, 53, 47, 0.65)',
          }}
        >
          <p>听写型内嵌文档需在 FlowDoc 全屏中编辑与播放。</p>
          {openInFlowdoc ? (
            <a
              href={openInFlowdoc}
              target="_blank"
              rel="noopener noreferrer"
              className="cowriter-doc-pane-external-link"
              onClick={(e) => {
                if (coreApi && typeof coreApi.openExternal === 'function') {
                  e.preventDefault();
                  void coreApi.openExternal(openInFlowdoc);
                }
              }}
            >
              在 FlowDoc 打开主文档
            </a>
          ) : null}
        </div>
      );
    }
    if (subdocEffectiveType === 'document') {
      if (!subdocYjsData) return loading;
      /*
       * 内嵌 doc 的选区引用：在转发给 Chat 之前注入宿主 paper 的 id 与标题（与 FlopsWeb 一致）。
       * 内嵌 doc 不在 Cowriter 侧栏树里，单凭 subdoc id 让 agent 回溯宿主 paper 查不到；
       * 带上 host_doc_id 后 agent 既能 read 选区原文走 subdoc id，又能从 host_doc_id 拉宿主上下文。
       */
      const subdocTitleHint = subdocNamesById[subdocEffectiveId] || '';
      const wrappedPickSelectionForEmbed =
        typeof onPickSelectionAsChatRef === 'function'
          ? (payload) =>
              onPickSelectionAsChatRef({
                ...payload,
                hostDocId: id,
                hostDocType: docKind === 'paper' ? 'paper' : undefined,
                hostTitle: richDocTreeTitle || '',
              })
          : null;
      /*
       * 大纲与编辑器平级放进「当前路径的滚动容器」里，不再另套一层滚动：
       *   paper/flowbase → core 的 .paper-subdoc-embed / .flowbase-subdoc-embed 已是 overflow-y:auto，
       *                    直接当兄弟塞进去即可（也保住 core 那两条 `> .editor-wrapper` 版心规则——
       *                    中间插 div 会让子代选择器失配，居中/内距全丢）。
       *   strip 路径     → core 不管，本文件补一层 .cowriter-rich-editor-wrap（与主文档同一个类，
       *                    滚动/内距/滚动条样式/大纲钉住线一次到位）。
       */
      const inner = (
        <>
          <FloatingOutline
            scrollContainerRef={subdocScrollRef}
            editorContentRef={subdocContentRef}
          />
          <RichEditor
            ydoc={subdocYjsData.ydoc}
            provider={subdocYjsData.provider}
            docId={subdocEffectiveId}
            treeManager={treeManager}
            contentRef={subdocContentCb}
            initialDocTitle={subdocTitleHint || undefined}
            focusAnchorRequest={subdocEmbedRichFocusRequest}
            onFocusAnchorHandled={onFocusAnchorHandled}
            editorPaneHidden={hidden}
            chromeTextPreset={chromeTextPreset}
            viewerUserId={collabUser?.id ? String(collabUser.id) : null}
            onPickSelectionAsChatRef={wrappedPickSelectionForEmbed}
          />
        </>
      );
      return ownsSubdocStrip ? (
        <div className="cowriter-rich-editor-wrap">{inner}</div>
      ) : (
        inner
      );
    }
    if (subdocEffectiveType === 'webpage') {
      return (
        <WebPageEditor url={subdocWebPageUrl} mode={subdocWebPageMode} docId={subdocEffectiveId} />
      );
    }
    if (subdocEffectiveType === 'paper') {
      return (
        <PaperEditor
          docId={subdocEffectiveId}
          pdfUrl={nestedPaperPdfUrl}
          paperMeta={nestedPaperMeta}
          onPdfUrlChange={setNestedPaperPdfUrl}
          onPaperMetaChange={(meta) =>
            setNestedPaperMeta(meta && typeof meta === 'object' ? meta : {})
          }
          getAuthHeaders={getAuthHeaders}
          serverBaseUrl={serverBaseUrl}
          viewModeTogglePlacement="bottom"
          imagePreviewTopOffset={PAPER_IMAGE_PREVIEW_TOP_OFFSET}
          onBilingualModeChange={(wide) => onDocWideChange?.(id, wide)}
        />
      );
    }
    return (
      <div
        style={{
          padding: '40px',
          textAlign: 'center',
          color: 'rgba(55, 53, 47, 0.6)',
        }}
      >
        <p>暂不支持该类型的内嵌文档</p>
      </div>
    );
  }, [
    docKind,
    subdocActiveTab,
    subdocEffectiveType,
    subdocEffectiveId,
    subdocYjsData,
    chromeTextPreset,
    collabUser?.id,
    subdocWebPageUrl,
    subdocWebPageMode,
    nestedPaperPdfUrl,
    nestedPaperMeta,
    getAuthHeaders,
    serverBaseUrl,
    id,
    subdocEmbedRichFocusRequest,
    onFocusAnchorHandled,
    coreApi,
    onDocWideChange,
    ownsSubdocStrip,
    subdocScrollRef,
    subdocContentCb,
    treeManager,
    hidden,
    onPickSelectionAsChatRef,
  ]);

  if (!id) return null;

  let body = null;
  if (!missingTokenMsg) {
    if (docKind === 'loading') {
      body = (
        <div className="cowriter-doc-pane-placeholder" aria-busy="true">
          <p>正在加载文档…</p>
        </div>
      );
    } else if (docKind === 'error') {
      body = (
        <div className="cowriter-doc-pane-placeholder cowriter-doc-pane-error">
          <p>{docLoadError}</p>
        </div>
      );
    } else if (docKind === 'unsupported') {
      body = (
        <div className="cowriter-doc-pane-placeholder">
          <p className="cowriter-doc-pane-empty">此文档类型暂不能在 Cowriter 中打开。</p>
        </div>
      );
    } else if (docKind === 'paper') {
      body = (
        <div className="cowriter-doc-pane-body cowriter-doc-pane-body--paper cowriter-doc-session-body">
          <PaperEditor
            docId={id}
            pdfUrl={paperPdfUrl}
            paperMeta={paperMeta}
            onPdfUrlChange={setPaperPdfUrl}
            onPaperMetaChange={setPaperMeta}
            getAuthHeaders={getAuthHeaders}
            serverBaseUrl={serverBaseUrl}
            viewModeTogglePlacement={hidden ? 'bottom' : paperViewModeTogglePlacement}
            paperHeaderSlotId={paperHeaderSlotId}
            paperSubdocEmbed={subdocEmbed}
            flowdocAnchorSubdocs={anchorSubdocs}
            flowdocSubdocNamesById={subdocNamesById}
            flowdocSubdocActiveTab={subdocActiveTab}
            onFlowdocSubdocTab={setSubdocActiveTab}
            flowdocGuestRead={false}
            flowdocSubdocMenuOpenId={subdocTabMenuOpenId}
            flowdocSetSubdocMenuId={setSubdocTabMenuOpenId}
            imagePreviewTopOffset={PAPER_IMAGE_PREVIEW_TOP_OFFSET}
            htmlTopPadding={hidden || paperViewModeTogglePlacement !== 'header' ? 0 : hasDocTabs ? 108 : 52}
            onBilingualModeChange={(wide) => onDocWideChange?.(id, wide)}
          />
        </div>
      );
    } else if (docKind === 'webpage') {
      body = (
        <div className="cowriter-doc-pane-body cowriter-doc-pane-body--webpage cowriter-doc-session-body">
          <WebPageEditor url={webPageUrl} mode={webPageMode} docId={id} />
        </div>
      );
    } else if (docKind === 'flowbase') {
      // 注入宿主鉴权 + API 绝对 base：Desktop 无同源后端，FlowBaseView 内 /api/base 相对请求
      // 会打到 webpack dev server(localhost) 而 ERR_CONNECTION_REFUSED；用 serverBaseUrl 指向 Flops 后端。
      setFlowBaseAuthProvider(getAuthHeaders);
      setFlowBaseApiBaseUrl(serverBaseUrl);
      body = (
        <div className="cowriter-doc-pane-body cowriter-doc-pane-body--flowbase cowriter-doc-session-body">
          <FlowBaseView
            baseId={flowbaseBaseId}
            docId={id}
            subdocs={anchorSubdocs}
            subdocNames={subdocNamesById}
            activeEntry={subdocActiveTab === 'main' ? null : subdocActiveTab}
            onOpenSubdoc={(sid) => setSubdocActiveTab(sid || 'main')}
            editorSlot={subdocEmbed}
          />
        </div>
      );
    } else if (docKind === 'transcription') {
      // 顶层 transcription：只读播放（TranscriptionEditor 无 readOnly prop，播放态由组件内部提供）；
      // 与富文本共用 ydoc / WS provider。内嵌 transcription 子文档仍走上方占位（分栏内无法编辑）。
      body = (
        <div className="cowriter-doc-pane-body cowriter-doc-pane-body--rich cowriter-doc-session-body">
          <div className="cowriter-rich-editor-wrap">
            <TranscriptionEditor
              ydoc={ydoc}
              provider={provider}
              docId={id}
              treeManager={treeManager}
              chromeTextPreset={chromeTextPreset}
              onReady={editorSkeleton.onEditorReady}
            />
          </div>
          {editorSkeleton.mounted ? (
            <div
              className={`cowriter-doc-pane-skeleton${
                editorSkeleton.ready ? ' cowriter-doc-pane-skeleton--done' : ''
              }`}
              aria-busy={editorSkeleton.ready ? undefined : 'true'}
            >
              <EditorSkeleton chromeTextPreset={chromeTextPreset} />
            </div>
          ) : null}
        </div>
      );
    } else if (docKind === 'rich') {
      body = (
        <div className="cowriter-doc-pane-body cowriter-doc-pane-body--rich cowriter-doc-session-body">
          <div className="cowriter-rich-editor-wrap" ref={richScrollWrapRef}>
            {/* 浮动标题大纲：挂在滚动容器层级（此 wrap），动态测量 gutter；见 FloatingOutline.jsx */}
            <FloatingOutline
              scrollContainerRef={richScrollWrapRef}
              editorContentRef={richContentRef}
            />
            <RichEditor
              ydoc={ydoc}
              provider={provider}
              docId={id}
              treeManager={treeManager}
              contentRef={richContentRef}
              initialDocTitle={richDocTreeTitle != null ? richDocTreeTitle : undefined}
              focusAnchorRequest={richFocusAnchorRequest}
              onFocusAnchorHandled={onFocusAnchorHandled}
              editorPaneHidden={hidden}
              chromeTextPreset={chromeTextPreset}
              viewerUserId={collabUser?.id ? String(collabUser.id) : null}
              onPickSelectionAsChatRef={onPickSelectionAsChatRef}
              onReady={editorSkeleton.onEditorReady}
            />
          </div>
          {editorSkeleton.mounted ? (
            <div
              className={`cowriter-doc-pane-skeleton${
                editorSkeleton.ready ? ' cowriter-doc-pane-skeleton--done' : ''
              }`}
              aria-busy={editorSkeleton.ready ? undefined : 'true'}
            >
              <EditorSkeleton chromeTextPreset={chromeTextPreset} />
            </div>
          ) : null}
        </div>
      );
    }
    // paper 由 PaperEditor、flowbase 由 FlowBaseView 自己安排内嵌文档的位置；其余锚点在这里以 embed 顶替主体
    if (ownsSubdocStrip && subdocActiveTab !== 'main' && subdocEmbed) {
      body = (
        <div className="cowriter-doc-pane-body cowriter-doc-pane-body--subdoc cowriter-doc-session-body">
          {subdocEmbed}
        </div>
      );
    }
  }

  /** 富文本 / 听写 / 网页锚点的内嵌文档胶囊行（paper、flowbase 各有自己的宿主 UI，不走这里）。
   *  交互对齐 PaperEditor 内嵌胶囊：点非激活胶囊=切换，点已激活胶囊=开合它的操作菜单（重命名/转普通/删除）。 */
  const anchorMainLabel = (richDocTreeTitle || '').trim() || '主文档';
  const subdocStrip =
    !missingTokenMsg && ownsSubdocStrip && anchorSubdocs.length > 0 ? (
      <div className="cowriter-doc-subdoc-strip" role="tablist" aria-label="内嵌文档">
        <button
          type="button"
          role="tab"
          aria-selected={subdocActiveTab === 'main'}
          title={anchorMainLabel}
          className={`cowriter-doc-subdoc-pill${
            subdocActiveTab === 'main' ? ' cowriter-doc-subdoc-pill--active' : ''
          }`}
          onClick={() => {
            setSubdocTabMenuOpenId(null);
            setSubdocActiveTab('main');
          }}
        >
          <span className="cowriter-doc-subdoc-pill__label">{anchorMainLabel}</span>
        </button>
        {anchorSubdocs.map((s) => {
          const label = (subdocNamesById[s.id] || '').trim() || '无标题';
          const active = subdocActiveTab === s.id;
          return (
            <div key={s.id} className="cowriter-doc-subdoc-entry" role="none" data-subdoc-tab-menu={s.id}>
              <button
                type="button"
                role="tab"
                aria-selected={active}
                aria-haspopup="menu"
                aria-expanded={subdocTabMenuOpenId === s.id}
                title={active ? `${label}（再次点击展开操作）` : label}
                data-subdoc-tab-more={s.id}
                className={`cowriter-doc-subdoc-pill${active ? ' cowriter-doc-subdoc-pill--active' : ''}`}
                onClick={() => {
                  if (active) {
                    setSubdocTabMenuOpenId((prev) => (prev === s.id ? null : s.id));
                    return;
                  }
                  setSubdocTabMenuOpenId(null);
                  setSubdocActiveTab(s.id);
                }}
              >
                <SubdocMark size={12} className="cowriter-doc-subdoc-pill__mark" />
                <span className="cowriter-doc-subdoc-pill__label">{label}</span>
              </button>
            </div>
          );
        })}
      </div>
    ) : null;

  return (
    <>
      <div
        className="cowriter-doc-session-layer"
        role="tabpanel"
        aria-labelledby={`cowriter-tab-${id}`}
        data-aux-owner-conv={conversationId || undefined}
        data-aux-owner-doc={id || undefined}
        data-aux-subdoc-active={subdocActiveTab !== 'main' ? 'true' : undefined}
        hidden={hidden}
      >
        {missingTokenMsg ? (
          <div className="cowriter-doc-pane-body cowriter-doc-pane-body--rich cowriter-doc-session-body">
            <div className="cowriter-doc-pane-placeholder cowriter-doc-pane-error">
              <p>{missingTokenMsg}</p>
            </div>
          </div>
        ) : (
          <>
            {subdocStrip}
            {body}
          </>
        )}
      </div>
      {subdocTabMenuOpenId && subdocTabMenuPlacement
        ? createPortal(
            <div
              ref={subdocTabMenuDropdownRef}
              className="webpage-header-subtab-dropdown cowriter-paper-subdoc-tab-dropdown"
              style={{
                top: subdocTabMenuPlacement.top,
                right: subdocTabMenuPlacement.right,
              }}
              role="menu"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                role="menuitem"
                className="webpage-header-subtab-dropdown__item"
                onClick={() => void handleRenameSubdoc(subdocTabMenuOpenId)}
              >
                重命名…
              </button>
              <button
                type="button"
                role="menuitem"
                className="webpage-header-subtab-dropdown__item"
                onClick={() => {
                  const sid = subdocTabMenuOpenId;
                  const wasViewing = subdocActiveTab === sid;
                  setSubdocTabMenuOpenId(null);
                  if (!sid) return;
                  if (!window.confirm(PROMOTE_SUBDOC_CONFIRM_MSG)) return;
                  void handleConfirmPromoteSubdoc(sid, wasViewing);
                }}
              >
                转为普通文档…
              </button>
              <button
                type="button"
                role="menuitem"
                className="webpage-header-subtab-dropdown__item webpage-header-subtab-dropdown__item--danger"
                onClick={() => void handleDeleteSubdoc(subdocTabMenuOpenId)}
              >
                删除…
              </button>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

function CowriterSingleDocSession(props) {
  const id = typeof props.docId === 'string' ? props.docId.trim() : '';
  if (isCowriterCreateDraftDocId(id)) {
    return (
      <CowriterLocalDraftSession
        docId={id}
        hidden={props.hidden}
        localDraftMarkdown={props.localDraftMarkdown}
        chromeTextPreset={props.chromeTextPreset}
      />
    );
  }
  /*
   * 连接型文档必须有绝对的 server base：desktop 没有同源后端，serverBaseUrl 为空时
   * flowdocTxBase/WS/httpRoot 会回退到相对地址、打到 webpack dev server(:4000) → 401。
   * session 经 coreApi.session() 异步就绪，启动初帧(尤其恢复已打开文档时) serverBaseUrl 还是空，
   * 此时不能挂载会立即发起远端调用(getItem / WS 连接 / init PATCH isEmpty)的编辑器子树。
   * 这是该子树的硬前置条件，不是兜底压制 —— 没有 base 就不该运行。base 到位后正常挂载。
   */
  if (!String(props.serverBaseUrl || '').trim()) {
    return (
      <div
        className="cowriter-doc-pane-base-pending"
        style={{ padding: '40px', textAlign: 'center', color: 'rgba(55, 53, 47, 0.6)' }}
      >
        <p>加载中…</p>
      </div>
    );
  }
  return <CowriterConnectedDocSession {...props} />;
}

/**
 * Cowriter 左侧：支持多文档标签；顶栏（标签 + 关闭）悬浮在正文之上。
 */
export default function CowriterDocPane({
  openDocIds,
  activeDocId,
  conversationId,
  conversationTitleById = null,
  agentDisplayName = '',
  serverBaseUrl = '',
  getAuthHeaders,
  token,
  onSelectDoc,
  onOpenDoc,
  /** 内联树单击：以预览方式打开（VS Code 风格斜体临时 tab）；未提供时单击退化为 onOpenDoc */
  onOpenDocAsPreview = null,
  onCloseDoc,
  /** tab 右键「关闭其他」：批量关闭（一次 setState），保留传入 docId */
  onCloseOtherDocs = null,
  /** tab 拖拽重排：签名 (fromIndex, toIndex)，索引按 openDocIds 原数组计 */
  onReorderDocs = null,
  /** 当前预览 tab 的 docId（null=无）：标签斜体；双击标题/编辑内容经 onPromoteDoc 转常驻 */
  previewDocId = null,
  onPromoteDoc = null,
  /** tab 右键「在文件树中定位」：上报宿主（宽树模式定位外置目录列，inline 模式定位抽屉树） */
  onRequestRevealInTree = null,
  /** 定位请求（{docId,nonce}|null）：inline 模式收到后自动展开抽屉，并透传给内嵌树 */
  treeRevealTarget = null,
  onTreeRevealed = null,
  /** 对话级偏好：打开/切换文档时自动在文件树中定位；右键菜单开关 */
  autoRevealInTree = true,
  onToggleAutoRevealInTree = null,
  onClosePane,
  onMinimizePane,
  /** 顶栏关闭钮的文案（对话左栏是「收起文档面板」，Docs 独立页是「关闭当前文档」） */
  closePaneLabel = '收起文档面板（恢复单列聊天）',
  /** 只有一篇文档时，顶栏左侧显示文档名（Docs 独立页的扁平顶栏用；对话左栏保持原来的留空） */
  showSingleDocTitle = false,
  focusAnchorRequest,
  onFocusAnchorHandled,
  pendingSubdocTab = null,
  onConsumePendingSubdocTab,
  chromeTextPreset,
  onChromeTextPresetChange,
  /** 桌面端：经 Electron `shell.openExternal` 在系统默认浏览器打开 */
  coreApi = null,
  tabTitleOverrides = {},
  localDraftMarkdownByDocId = {},
  collabUser = null,
  hideInlineTreeUI = false,
  /** 选区→聊天引用：可选回调；签名 ({ docId, title, selectionMd }) => void */
  onPickSelectionAsChatRef = null,
  /** 全文→聊天引用：可选回调；签名 (docId, { label }) => void。tab 右键菜单"引用全文到对话"启用条件 */
  onPickDocAsChatRef = null,
  /** 左侧工作区当前模式（"cowriter"|"coplanner"|"cocoder"）；提供时 floating bar 渲染三态切换器 */
  layoutMode = null,
  /** 切换左侧工作区模式的回调；签名 (mode) => void */
  onSelectLayoutMode = null,
  /** string[]：只显示「当前有打开项」的 mode，透传给 LeftPaneLeadControls */
  activeLayoutModes = undefined,
  /** 顶栏模式切换器形态 "menu" | "capsule"，由宿主按宽度桶 / 目录列状态决定（见 LeftPaneLeadControls） */
  leadSwitcher = 'menu',
  /** Paper 双语阅读模式切换时上抛（用于宿主放宽文档区宽度）；签名 (wide: boolean) => void */
  onDocWideChange = null,
  /** 本对话是否是当前打开的那个（宿主 isActive）：只有它预取全部文档 tab，见下方 activatedDocIds */
  paneActive = true,
  /** 内联目录抽屉宽度（px）与拖拽回调：与宽屏外置侧栏同源 */
  treeWidth = undefined,
  onTreeResizeStart = null,
  /** 窄屏内联目录抽屉头部右侧附加操作（如固定为三栏按钮） */
  treeHeaderActions = null,
  /** 可选：为加密对话生成 X-Flops-K-Conv-Wire 供草稿区跨对话授权树查询 */
  getKConvWire = null,
  /** 独立辅助窗口复用时隐藏自带顶栏（由辅助窗口统一承载多类型/多对话标签栏） */
  hideFloatingBar = false,
  /** 辅助窗口移出/拖拽回调（可选，仅主窗口对话左栏传入） */
  auxWindows = [],
  onAuxDetachDoc = null,
  onAuxDragStartDoc = null,
  onAuxDragEndDoc = null,
  onAuxBuildDragPayloadDoc = null,
  onAuxNotice = null,
}) {
  const ids = useMemo(() => (Array.isArray(openDocIds) ? openDocIds : []), [openDocIds]);
  const hasDocTabs = ids.length > 1 || (ids.length === 1 && Boolean(onMinimizePane));
  useDeletedTreeTabs(ids, onCloseDoc);
  // 文档 session 挂载池：挂载过就一直挂着（再切回即时、不重拉 snapshot、Yjs 连接不断）。
  // 原先是懒挂载（只有活动 + 被切到过的才挂），于是后台 tab 要等切过去才拉数据；现在改为
  // 进对话即把本对话所有打开的文档都挂上（各自拉 snapshot + 开 Yjs websocket），切过去时已就绪。
  const [activatedDocIds, setActivatedDocIds] = useState(() => new Set());
  useEffect(() => {
    const aid = String(activeDocId || '').trim();
    if (!aid) return;
    setActivatedDocIds((prev) => {
      if (prev.has(aid)) return prev;
      const next = new Set(prev);
      next.add(aid);
      return next;
    });
  }, [activeDocId]);
  // 预取其余文档 tab（对齐 Cocoder 文件/git tab 池）：只对当前打开的对话做——后台对话的
  // CowriterDocPane 同样常驻挂载，不加这道门会把没打开的对话的文档也连上。
  // 延后一个宏任务：让上面那条 effect 先提交、活动文档先挂载先发请求，后台文档排其后。
  useEffect(() => {
    if (!paneActive || ids.length === 0) return undefined;
    const t = setTimeout(() => {
      setActivatedDocIds((prev) => {
        let next = null;
        for (const d of ids) {
          const k = String(d || '').trim();
          if (!k || prev.has(k)) continue;
          next = next || new Set(prev);
          next.add(k);
        }
        return next || prev;
      });
    }, 0);
    return () => clearTimeout(t);
  }, [paneActive, ids]);

  /**
   * Paper 双语加宽：按 docId 记录各面板上报的加宽态，只把「当前活动文档」的值上抛宿主。
   * 宿主 cowriterDocWide 是单一 bool、last-writer-wins：双语论文 A 置 true 后切到普通论文 B 时，A 的面板
   * 仍挂载（docId 不变、渲染期复位不触发）、不会撤回，B 又因去重不发 false → 旧 true 卡住、宽度收不回。
   * 按 doc 存值 + 按活动文档派生，天然无竞态：隐藏面板的陈旧值不影响当前活动文档的派生结果。
   */
  const [wideByDoc, setWideByDoc] = useState({});
  const handleDocWide = useCallback((docId, wide) => {
    const key = String(docId || '').trim();
    if (!key) return;
    setWideByDoc((prev) => (prev[key] === wide ? prev : { ...prev, [key]: wide }));
  }, []);
  /** 关闭的文档剪枝，避免陈旧值在重开时误判（重开是全新实例、初始非双语） */
  useEffect(() => {
    setWideByDoc((prev) => {
      const open = new Set(ids.map((d) => String(d).trim()));
      let changed = false;
      const next = {};
      for (const k of Object.keys(prev)) {
        if (open.has(k)) next[k] = prev[k];
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [ids]);
  const activeDocWide = !!wideByDoc[String(activeDocId || '').trim()];
  useEffect(() => {
    onDocWideChange?.(activeDocWide);
  }, [activeDocWide, onDocWideChange]);
  const cowriterPaperHeaderSlotId = useMemo(
    () => `cowriter-paper-header-${String(conversationId || '').replace(/[^a-zA-Z0-9_-]/g, '_')}`,
    [conversationId],
  );
  /** PDF/HTML 切换胶囊：始终走顶栏 portal；多文档时由 CSS 把胶囊下移到 tab 行下方，避开文档切换 */
  const paperViewModeTogglePlacement = 'header';
  const tabsScrollRef = useRef(null);
  const tabsTrackRef = useRef(null);
  const paneRef = useRef(null);
  const docStackRef = useRef(null);
  const [treeSidebarOpen, setTreeSidebarOpen] = useState(false);
  useEffect(() => {
    if (hideInlineTreeUI) setTreeSidebarOpen(false);
  }, [hideInlineTreeUI]);
  useEffect(() => {
    if (!paneActive || hideInlineTreeUI || !isMac()) return undefined;
    const toggleInlineTree = (e) => {
      if (e.type !== 'keydown' || !isMacCatalogDrawerShortcut(e)) return;
      const el = paneRef.current;
      if (!el || el.getClientRects().length === 0 || el.closest('[inert]')) return;
      if (hasVisibleAriaModal()) return;
      e.preventDefault();
      e.stopPropagation();
      setTreeSidebarOpen((open) => !open);
    };
    window.addEventListener('keydown', toggleInlineTree, true);
    return () => window.removeEventListener('keydown', toggleInlineTree, true);
  }, [paneActive, hideInlineTreeUI]);
  const [tabsScrollOverflowing, setTabsScrollOverflowing] = useState(false);
  /** 文档区内向下滚 → tab 收矮；向上滚 → 还原。切会话/换文档时回正常状态。 */
  const [tabsCollapsed, setTabsCollapsed] = useState(false);
  /** collapsed 状态下 paper 胶囊左对齐 active tab 左边的像素偏移；null = 未测量/不适用 */
  const [paperHeaderLeftPx, setPaperHeaderLeftPx] = useState(null);
  const [flowdocToast, setFlowdocToast] = useState({ isOpen: false, message: '', type: 'info', duration: 2200 });
  const [textPresetMenuPos, setTextPresetMenuPos] = useState(null);
  const textPresetMenuRef = useRef(null);
  /** 顶部 tab 右键菜单：null 或 {docId, label, x, y}（视口坐标，已 clamp） */
  const [tabCtxMenu, setTabCtxMenu] = useState(null);
  const tabCtxMenuRef = useRef(null);
  const kebabBtnRef = useRef(null);
  /** tab 菜单里与文档类型/meta 有关的项（配置网页 / 新建内嵌文档 / 公开分享）所需的 item 信息，按 docId 缓存 */
  const [docMetaById, setDocMetaById] = useState({});
  /** tab 菜单「新建内嵌文档」二级菜单展开态 */
  const [ctxSubdocMenuOpen, setCtxSubdocMenuOpen] = useState(false);
  /** 「配置网页…」弹窗：null 或 {docId, url, mode} */
  const [webPageConfig, setWebPageConfig] = useState(null);
  /** 「同步管理…」（飞书同步）弹窗：正在管理的 docId，'' = 关闭 */
  const [feishuSyncDocId, setFeishuSyncDocId] = useState('');
  /** 上者的父文档 id（内嵌文档=宿主，侧栏树文档=上级节点），供弹窗推荐父文档用的知识库节点 */
  const [feishuSyncParentDocId, setFeishuSyncParentDocId] = useState('');
  /** 本组件新建内嵌文档后要切过去的 subdoc（结构/消费协议与宿主的 pendingSubdocTab 一致） */
  const [localPendingSubdocTab, setLocalPendingSubdocTab] = useState(null);

  useEffect(() => {
    setTabsCollapsed(false);
  }, [conversationId, activeDocId]);

  useEffect(() => {
    const el = paneRef.current;
    if (!el) return undefined;
    // 粘滞：仅在文档真实滚动（scroll 事件）后才把 wheel 的 deltaY 计入累加器；
    // 同向累计到阈值才切换；方向反转 / IDLE 无事件 → 清零。
    // 双阈值：向下收起更敏感，向上展开更迟钝；额外：滚到顶时向上 wheel 立即展开。
    const COLLAPSE_THRESHOLD = 120;
    const EXPAND_THRESHOLD = 700;
    const IDLE_MS = 800;
    const PENDING_MS = 150;
    let acc = 0;
    let lastDir = 0;
    let idleTimer = null;
    let pending = 0;
    let pendingTimer = null;
    const reset = () => {
      acc = 0;
      lastDir = 0;
    };
    const findScrollAncestor = (start) => {
      let n = start;
      while (n && n !== el && n.nodeType === 1) {
        if (n.scrollHeight > n.clientHeight) {
          const cs = window.getComputedStyle(n);
          if (cs.overflowY === 'auto' || cs.overflowY === 'scroll') return n;
        }
        n = n.parentElement;
      }
      return null;
    };
    const onWheel = (e) => {
      const d = e.deltaY;
      if (Math.abs(d) < 1) return;
      // 向上 wheel 且文档已到顶：立刻展开（不走累计、也不依赖 scroll 事件）
      if (d < 0) {
        const sc = findScrollAncestor(e.target);
        if (sc && sc.scrollTop <= 0) {
          setTabsCollapsed(false);
          acc = 0;
          lastDir = 0;
          pending = 0;
          if (pendingTimer) {
            clearTimeout(pendingTimer);
            pendingTimer = null;
          }
          return;
        }
      }
      pending += d;
      if (pendingTimer) clearTimeout(pendingTimer);
      pendingTimer = setTimeout(() => {
        pending = 0;
        pendingTimer = null;
      }, PENDING_MS);
    };
    const onScrollCapture = () => {
      const d = pending;
      if (d === 0) return;
      pending = 0;
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        pendingTimer = null;
      }
      const dir = d > 0 ? 1 : -1;
      if (dir !== lastDir) {
        acc = 0;
        lastDir = dir;
      }
      acc += d;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(reset, IDLE_MS);
      if (acc >= COLLAPSE_THRESHOLD) {
        setTabsCollapsed(true);
        acc = 0;
      } else if (acc <= -EXPAND_THRESHOLD) {
        setTabsCollapsed(false);
        acc = 0;
      }
    };
    el.addEventListener('wheel', onWheel, { passive: true });
    // scroll 不冒泡，用 capture 捕获子树任意元素的 scroll
    el.addEventListener('scroll', onScrollCapture, true);
    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('scroll', onScrollCapture, true);
      if (idleTimer) clearTimeout(idleTimer);
      if (pendingTimer) clearTimeout(pendingTimer);
    };
  }, []);

  /**
   * collapsed 时 paper 胶囊固定 150px：内容窄→CSS 居中；溢出→横向滚。
   * 滚动条隐藏，wheel 仅在 pill 实际溢出时拦截转横向并 stopPropagation，
   * 避免在 pill 上滚动误触发 pane 的 collapse/expand。
   */
  useEffect(() => {
    if (!tabsCollapsed) return undefined;
    const paneEl = paneRef.current;
    if (!paneEl) return undefined;
    const slot = paneEl.querySelector(`#${CSS.escape(cowriterPaperHeaderSlotId)}`);
    if (!slot) return undefined;
    let pill = null;
    const onWheel = (e) => {
      if (!pill) return;
      if (pill.scrollWidth <= pill.clientWidth + 1) return;
      const dx = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (!dx) return;
      e.preventDefault();
      e.stopPropagation();
      pill.scrollLeft += dx;
    };
    const attach = () => {
      const next = slot.querySelector('.paper-view-mode-pill');
      if (next === pill) return;
      if (pill) pill.removeEventListener('wheel', onWheel);
      pill = next;
      if (pill) pill.addEventListener('wheel', onWheel, { passive: false });
    };
    attach();
    const mo = new MutationObserver(attach);
    mo.observe(slot, { childList: true, subtree: true });
    return () => {
      mo.disconnect();
      if (pill) pill.removeEventListener('wheel', onWheel);
    };
  }, [tabsCollapsed, cowriterPaperHeaderSlotId]);

  /**
   * collapsed + 多文档时，把 paper 胶囊水平左端对齐到 active tab 按钮左边。
   * 监听 tab 横向滚动 / 窗口尺寸 / active 切换；以 CSS 变量下发，CSS 负责定位与过渡。
   */
  useLayoutEffect(() => {
    if (!tabsCollapsed || !hasDocTabs) {
      setPaperHeaderLeftPx(null);
      return undefined;
    }
    const paneEl = paneRef.current;
    if (!paneEl) return undefined;
    const aid = String(activeDocId || '').trim();
    if (!aid) {
      setPaperHeaderLeftPx(null);
      return undefined;
    }
    let raf = 0;
    const measure = () => {
      const floatingBar = paneEl.querySelector('.cowriter-doc-floating-bar');
      const tabBtn = paneEl.querySelector(`#cowriter-tab-${CSS.escape(aid)}`);
      const seg = tabBtn?.closest('.cowriter-doc-tab-segment');
      if (!floatingBar || !seg) {
        setPaperHeaderLeftPx(null);
        return;
      }
      const a = seg.getBoundingClientRect();
      const f = floatingBar.getBoundingClientRect();
      const next = Math.max(0, Math.round(a.left - f.left));
      setPaperHeaderLeftPx((prev) => (prev === next ? prev : next));
    };
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(measure);
    };
    measure();
    schedule();
    const scrollEl = tabsScrollRef.current;
    scrollEl?.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    let ro;
    if (typeof ResizeObserver !== 'undefined' && tabsTrackRef.current) {
      ro = new ResizeObserver(schedule);
      ro.observe(tabsTrackRef.current);
    }
    return () => {
      cancelAnimationFrame(raf);
      scrollEl?.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      ro?.disconnect();
    };
  }, [tabsCollapsed, activeDocId, hasDocTabs, tabsScrollOverflowing]);

  useEscClaim(!!textPresetMenuPos);
  useEffect(() => {
    if (!textPresetMenuPos) return undefined;
    const onEsc = (ev) => {
      if (ev.key === 'Escape') setTextPresetMenuPos(null);
    };
    const onPointerDown = (ev) => {
      if (textPresetMenuRef.current?.contains(ev.target)) return;
      setTextPresetMenuPos(null);
    };
    const t = window.setTimeout(() => {
      document.addEventListener('pointerdown', onPointerDown, true);
    }, 0);
    window.addEventListener('keydown', onEsc);
    return () => {
      window.clearTimeout(t);
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onEsc);
    };
  }, [textPresetMenuPos]);

  const treeBase = flowdocTxBase(serverBaseUrl);
  const paneTreeManager = useMemo(
    () =>
      new DocTreeManager({
        getAuthHeaders,
        getConversationId: () => String(conversationId || '').trim(),
        getKConvWire,
        treeScope: 'session',
        baseUrl: treeBase,
      }),
    [getAuthHeaders, conversationId, getKConvWire, treeBase],
  );

  /**
   * 飞书同步 API：全部经 serverBaseUrl 上的 Flops 代理 /api/feishu/*（Desktop 无同源后端）。
   * 与树/快照同一套鉴权（Flops token），FlowDoc 侧用户由代理透传的 Authorization 解析。
   */
  const feishuSyncApi = useMemo(
    () => createFeishuSyncApi({ serverBaseUrl, getAuthHeaders }),
    [serverBaseUrl, getAuthHeaders],
  );

  /**
   * 同步弹窗开着时解析它的父文档 id：内嵌文档取宿主（meta.subdocOf），侧栏树里的文档取 parentId。
   * 弹窗拿它去查父文档配的知识库父节点，好把新建的飞书文档放到同一分支下。
   * parentId 常常是文件夹——文件夹不会有同步目标，弹窗那边查出来是空、静默跳过，不必在这里判类型。
   */
  useEffect(() => {
    const did = String(feishuSyncDocId || '').trim();
    if (!did) {
      setFeishuSyncParentDocId('');
      return undefined;
    }
    let cancelled = false;
    (async () => {
      try {
        const item = await paneTreeManager.getItem(did);
        const meta = item?.meta && typeof item.meta === 'object' ? item.meta : {};
        const pid = String(meta.subdocOf || item?.parentId || '').trim();
        console.log('[feishu-sync] CowriterDocPane resolved parentDocId:', { did, itemType: item?.type, subdocOf: meta.subdocOf, parentId: item?.parentId, pid });
        if (!cancelled) setFeishuSyncParentDocId(pid && pid !== did ? pid : '');
      } catch {
        if (!cancelled) setFeishuSyncParentDocId('');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [feishuSyncDocId, paneTreeManager]);

  /** 外链统一走系统浏览器（Electron 里 target=_blank 会开出一个没有壳的窗口） */
  const openExternalUrl = useCallback(
    (url) => {
      const u = String(url || '').trim();
      if (!u) return;
      if (coreApi && typeof coreApi.openExternal === 'function') void coreApi.openExternal(u);
      else window.open(u, '_blank', 'noopener,noreferrer');
    },
    [coreApi],
  );

  /**
   * tab 菜单里跟文档类型/meta 有关的三项（配置网页 / 新建内嵌文档 / 公开分享）需要 item 信息。
   * 菜单是 portal 弹层、开合频繁，故按 docId 缓存：切活动文档时预取（走 kebab 打开时已就位），
   * 右键非活动 tab 时按需补取；每次开菜单都再刷一次，取回网页端可能刚改过的 publicShare。
   */
  const loadDocMeta = useCallback(
    async (docId) => {
      const did = String(docId || '').trim();
      if (!did) return null;
      try {
        const item = await paneTreeManager.getItem(did);
        const meta = item?.meta && typeof item.meta === 'object' ? item.meta : {};
        const info = {
          type: typeof item?.type === 'string' ? item.type : '',
          publicShare: !!meta.publicShare,
          isSubdoc: !!meta.subdocOf,
          url: typeof meta.url === 'string' ? meta.url : '',
          mode: typeof meta.mode === 'string' && meta.mode ? meta.mode : 'iframe',
        };
        setDocMetaById((prev) => ({ ...prev, [did]: info }));
        return info;
      } catch {
        return null;
      }
    },
    [paneTreeManager],
  );

  const handleDocStackContextMenu = useCallback((e) => {
    if (e.target.closest('.cowriter-doc-pane-footer')) return;
    e.preventDefault();
    const { x, y } = clampCowriterTextPresetMenuPos(e.clientX, e.clientY);
    setTextPresetMenuPos({ x, y });
  }, []);

  const docMetaByIdRef = useRef(docMetaById);
  docMetaByIdRef.current = docMetaById;

  /**
   * 打开菜单前先把该文档的 meta 取到手再 setTabCtxMenu：菜单里「配置网页 / 新建内嵌文档 / 公开分享」
   * 三项的显隐与勾选都读 meta，先渲染后异步补数据会让首帧少项、开关显示成 OFF（用户实测到的）。
   * 已有缓存则立即开、后台刷新（活动文档常已预取，右键手感不掉）。
   */
  const openTabCtxMenu = useCallback(
    async (docId, geometry) => {
      const did = String(docId || '').trim();
      if (!did) return;
      if (!docMetaByIdRef.current[did]) await loadDocMeta(did);
      else void loadDocMeta(did);
      setTabCtxMenu({ docId: did, ...geometry });
    },
    [loadDocMeta],
  );

  const handleTabContextMenu = useCallback(
    (docId, payload) => {
      if (!docId) return;
      const rect = payload?.rect;
      if (!rect) return;
      const label = String(payload?.label || '').trim() || docId;
      const pad = 8;
      const menuW = 200;
      const menuH = 300;
      const vw = typeof window !== 'undefined' ? window.innerWidth : 800;
      const vh = typeof window !== 'undefined' ? window.innerHeight : 600;
      /** 菜单贴着 tab 左缘向右错开 18px、底缘下方 4px 开口；溢出视口时往里 clamp */
      const x = Math.min(Math.max(pad, rect.left + 18), vw - menuW - pad);
      const y = Math.min(Math.max(pad, rect.bottom + 4), vh - menuH - pad);
      void openTabCtxMenu(docId, { label, x, y });
    },
    [openTabCtxMenu],
  );

  /** 右上角 … 按钮 → 弹出当前文档的上下文菜单 */
  const handleKebabClick = useCallback(() => {
    if (!activeDocId) return;
    const btn = kebabBtnRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const pad = 8;
    const menuW = 200;
    const menuH = 280;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 800;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 600;
    const x = Math.min(Math.max(pad, rect.right - menuW), vw - menuW - pad);
    const y = Math.min(Math.max(pad, rect.bottom + 4), vh - menuH - pad);
    void openTabCtxMenu(activeDocId, { label: '', x, y });
  }, [activeDocId, openTabCtxMenu]);

  useEscClaim(!!tabCtxMenu);
  useEffect(() => {
    if (!tabCtxMenu) return undefined;
    const onEsc = (ev) => {
      if (ev.key === 'Escape') setTabCtxMenu(null);
    };
    const onPointerDown = (ev) => {
      if (tabCtxMenuRef.current?.contains(ev.target)) return;
      setTabCtxMenu(null);
    };
    const t = window.setTimeout(() => {
      document.addEventListener('pointerdown', onPointerDown, true);
    }, 0);
    window.addEventListener('keydown', onEsc);
    return () => {
      window.clearTimeout(t);
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onEsc);
    };
  }, [tabCtxMenu]);

  useLayoutEffect(() => {
    const handleFlowdocToast = (event) => {
      const detail = event?.detail || {};
      const message = typeof detail.message === 'string' ? detail.message : '';
      if (!message) return;
      const type = typeof detail.type === 'string' ? detail.type : 'info';
      const duration = typeof detail.duration === 'number' && detail.duration > 0 ? detail.duration : 2200;
      setFlowdocToast({ isOpen: true, message, type, duration });
    };
    window.addEventListener('flowdoc-toast', handleFlowdocToast);
    return () => window.removeEventListener('flowdoc-toast', handleFlowdocToast);
  }, []);

  const handleUndoResetNotice = useCallback((message) => {
    if (!message) return;
    setFlowdocToast({ isOpen: true, message: String(message), type: 'info', duration: 4500 });
  }, []);

  const dismissFlowdocToast = useCallback(() => {
    setFlowdocToast((t) => ({ ...t, isOpen: false }));
  }, []);

  useEffect(() => {
    const did = String(activeDocId || '').trim();
    if (!did || docMetaByIdRef.current[did]) return;
    void loadDocMeta(did);
  }, [activeDocId, loadDocMeta]);

  const ctxMenuDocId = tabCtxMenu ? String(tabCtxMenu.docId || '').trim() : '';

  useEffect(() => {
    if (!tabCtxMenu) setCtxSubdocMenuOpen(false);
  }, [tabCtxMenu]);

  /** 关掉的文档剪枝，避免缓存无限长（重开时会重新拉取） */
  useEffect(() => {
    const open = new Set(ids.map((d) => String(d).trim()));
    setDocMetaById((prev) => {
      let changed = false;
      const next = {};
      for (const k of Object.keys(prev)) {
        if (open.has(k)) next[k] = prev[k];
        else changed = true;
      }
      return changed ? next : prev;
    });
    // 同步管理弹窗跟着它管理的文档走：tab 被关掉就收起，避免停在一篇已不在的文档上
    setFeishuSyncDocId((cur) => (cur && !open.has(cur) ? '' : cur));
  }, [ids]);

  /** 公开分享：写 item.meta.publicShare（与 FlowDoc 同一份 meta——开启后网页端持链接可免登录只读） */
  const handleToggleDocPublicShare = useCallback(
    async (docId, next) => {
      const did = String(docId || '').trim();
      if (!did) return;
      try {
        const item = await paneTreeManager.getItem(did);
        const meta = {
          ...(item?.meta && typeof item.meta === 'object' ? item.meta : {}),
          publicShare: next,
        };
        await paneTreeManager.updateItem(did, { meta });
        setDocMetaById((prev) => ({
          ...prev,
          [did]: { ...(prev[did] || {}), publicShare: next },
        }));
        setFlowdocToast({
          isOpen: true,
          message: next ? '已开启公开分享' : '已关闭公开分享',
          type: 'success',
        });
      } catch (e) {
        console.error('Failed to toggle public share:', e);
        setFlowdocToast({ isOpen: true, message: '更新分享设置失败', type: 'error' });
      }
    },
    [paneTreeManager],
  );

  /**
   * 新建内嵌文档：走 createSubdoc（skipTreeAttach，服务端写父级 meta.subdocs），随后
   * 广播 flowdocAnchorSubdocsRefresh 让锚点 session 刷新胶囊，并借 pendingSubdocTab 通道切过去
   * （该通道会等 meta.subdocs 刷新到位再切，避免切到尚未入列的 id 被复位回 main）。
   */
  const handleCreateSubdocFromMenu = useCallback(
    async (anchorDocId, opt) => {
      const aid = String(anchorDocId || '').trim();
      if (!aid || !opt) return;
      try {
        const parent = await paneTreeManager.getItem(aid);
        const subs = normalizeSubdocRefs(parent?.meta || {});
        // paper 锚点沿用 FlowDoc 的大写短名（NOTE/EXP/DOC、WEB/REC/REF），与网页端建出来的一致
        let createName = opt.name;
        if (parent?.type === 'paper') {
          if (opt.type === 'document') {
            const n = subs.filter((x) => x.type === 'document').length;
            createName = n === 0 ? 'NOTE' : n === 1 ? 'EXP' : 'DOC';
          } else {
            createName = PAPER_SUBDOC_DEFAULT_NAMES[opt.type] || opt.name;
          }
        }
        const created = await paneTreeManager.createSubdoc(aid, opt.type, createName);
        window.dispatchEvent(
          new CustomEvent('flowdocAnchorSubdocsRefresh', { detail: { anchorDocId: aid } }),
        );
        if (created?.id) {
          // 右键的是非活动 tab 时先切过去，否则该 session 可能还没挂载、切 subdoc 无处生效
          if (aid !== String(activeDocId || '').trim()) onSelectDoc?.(aid);
          setLocalPendingSubdocTab({ anchorId: aid, subdocId: created.id });
        }
      } catch (e) {
        console.error('Failed to create subdoc:', e);
        setFlowdocToast({ isOpen: true, message: '创建内嵌文档失败', type: 'error' });
      }
    },
    [paneTreeManager, activeDocId, onSelectDoc],
  );

  const handleOpenWebPageConfig = useCallback(
    async (docId) => {
      const did = String(docId || '').trim();
      if (!did) return;
      const info = docMetaById[did] || (await loadDocMeta(did));
      setWebPageConfig({ docId: did, url: info?.url || '', mode: info?.mode || 'iframe' });
    },
    [docMetaById, loadDocMeta],
  );

  const handleSaveWebPageConfig = useCallback(async () => {
    const cfg = webPageConfig;
    const did = String(cfg?.docId || '').trim();
    if (!did) return;
    const url = String(cfg.url || '').trim();
    const mode = cfg.mode || 'iframe';
    try {
      const item = await paneTreeManager.getItem(did);
      const meta = {
        ...(item?.meta && typeof item.meta === 'object' ? item.meta : {}),
        url,
        mode,
      };
      await paneTreeManager.updateItem(did, { meta });
      setDocMetaById((prev) => ({ ...prev, [did]: { ...(prev[did] || {}), url, mode } }));
      window.dispatchEvent(
        new CustomEvent('cowriterWebPageConfigChanged', { detail: { docId: did, url, mode } }),
      );
      setWebPageConfig(null);
      setFlowdocToast({ isOpen: true, message: '已保存网页配置', type: 'success' });
    } catch (e) {
      console.error('Failed to save webpage config:', e);
      setFlowdocToast({ isOpen: true, message: '保存网页配置失败', type: 'error' });
    }
  }, [webPageConfig, paneTreeManager]);

  // 「配置网页…」弹窗打开期间认领 Esc（让路机制见 escClaimRegistry），并支持 Esc 关闭
  useEscClaim(!!webPageConfig);
  useEffect(() => {
    if (!webPageConfig) return undefined;
    const onKey = (ev) => {
      if (ev.key === 'Escape') setWebPageConfig(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [webPageConfig]);

  /** 本地 pending（菜单新建 subdoc）优先于宿主传入的；消费回调按来源分派 */
  const localPendingSubdocTabRef = useRef(null);
  localPendingSubdocTabRef.current = localPendingSubdocTab;
  const effectivePendingSubdocTab = localPendingSubdocTab || pendingSubdocTab;
  const handleConsumePendingSubdocTab = useCallback(() => {
    if (localPendingSubdocTabRef.current) {
      setLocalPendingSubdocTab(null);
      return;
    }
    onConsumePendingSubdocTab?.();
  }, [onConsumePendingSubdocTab]);

  const openDocFromTree = useCallback(
    (docId, e, opts) => {
      const doc = typeof docId === 'string' ? docId.trim() : '';
      if (!doc) return;
      const isPreview = !!(opts && opts.preview) && typeof onOpenDocAsPreview === 'function';
      // 预览单击不关抽屉：连续单击浏览多个文档是预览模式的主用法（双击转常驻时照常关闭）
      const keepTreeOpen = isPreview || flowDocTreeClickKeepsSidebarOpen(e);
      if (isPreview) {
        onOpenDocAsPreview(doc);
      } else if (typeof onOpenDoc === 'function') {
        onOpenDoc(doc);
      } else if (ids.includes(doc)) {
        onSelectDoc?.(doc);
      } else {
        return;
      }
      if (!keepTreeOpen) setTreeSidebarOpen(false);
    },
    [onOpenDoc, onOpenDocAsPreview, onSelectDoc, ids],
  );

  // 收到「在文件树中定位」请求（inline 抽屉模式）：自动展开抽屉，让内嵌树能滚动/高亮到目标。
  // 宽树模式（hideInlineTreeUI）下目录列常驻、由宿主直接渲染外置树，本组件不处理。
  const treeRevealNonce = treeRevealTarget?.nonce;
  useEffect(() => {
    if (treeRevealNonce == null) return;
    if (!hideInlineTreeUI) setTreeSidebarOpen(true);
  }, [treeRevealNonce, hideInlineTreeUI]);

  /**
   * 预览 tab 编辑检测：文档内容被用户编辑 → 转常驻（VS Code 语义：编辑即固定）。
   * 用户输入只会发生在可见（active）的 session 层（hidden 层收不到输入事件），故 active===preview
   * 时的 input/paste/cut 即认定为编辑。捕获阶段挂在文档 stack 容器上，不进编辑器内部
   * （RichEditor 在 flowdoc-editor-core 子模块里，不为此加 onUserEdit 回调）；协同远端变更 /
   * snapshot 应用是程序性 DOM 更新，不触发 input 事件，不会误 promote。
   */
  useEffect(() => {
    const el = docStackRef.current;
    const pv = String(previewDocId || '').trim();
    const aid = String(activeDocId || '').trim();
    if (!el || !pv || pv !== aid || typeof onPromoteDoc !== 'function') return undefined;
    const onEdit = () => onPromoteDoc(pv);
    el.addEventListener('input', onEdit, true);
    el.addEventListener('paste', onEdit, true);
    el.addEventListener('cut', onEdit, true);
    return () => {
      el.removeEventListener('input', onEdit, true);
      el.removeEventListener('paste', onEdit, true);
      el.removeEventListener('cut', onEdit, true);
    };
  }, [previewDocId, activeDocId, onPromoteDoc]);

  const openDocIdsKey = ids.join('\0');

  const syncTabsScrollOverflow = useCallback(() => {
    const el = tabsScrollRef.current;
    if (!el) return;
    const next = el.scrollWidth > el.clientWidth + 1;
    setTabsScrollOverflowing((prev) => (prev === next ? prev : next));
  }, []);

  useLayoutEffect(() => {
    const scrollEl = tabsScrollRef.current;
    const trackEl = tabsTrackRef.current;
    if (!scrollEl) return undefined;

    let raf = 0;
    const scheduleSync = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(syncTabsScrollOverflow);
    };

    scheduleSync();

    const ro = new ResizeObserver(scheduleSync);
    ro.observe(scrollEl);
    if (trackEl) ro.observe(trackEl);

    let mo;
    if (trackEl && typeof MutationObserver !== 'undefined') {
      mo = new MutationObserver(scheduleSync);
      mo.observe(trackEl, { subtree: true, childList: true, characterData: true });
    }

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      mo?.disconnect();
    };
  }, [openDocIdsKey, activeDocId, conversationId, syncTabsScrollOverflow, tabsScrollOverflowing]);

  useEffect(() => {
    if (ids.length <= 1) return undefined;
    const el = tabsScrollRef.current;
    if (!el) return undefined;
    const onWheel = (e) => {
      if (el.scrollWidth <= el.clientWidth + 1) return;
      if (Math.abs(e.deltaY) < Math.abs(e.deltaX)) return;
      el.scrollLeft += e.deltaY;
      e.preventDefault();
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [ids.length, tabsScrollOverflowing]);

  // ── tab 拖拽重排 + 拖入 composer 引用（共享 tabDragSession 状态机）──
  const reorderEnabled = typeof onReorderDocs === 'function';
  const idsRef = useRef(ids);
  idsRef.current = ids;
  const onReorderDocsRef = useRef(onReorderDocs);
  onReorderDocsRef.current = onReorderDocs;
  const dragTabDocIdRef = useRef(null);
  const tabDragSessionIdRef = useRef(null);
  const [dragTabDocId, setDragTabDocId] = useState(null);
  const [dropIndicatorLeft, setDropIndicatorLeft] = useState(null);

  // 拖拽悬停在滚动容器边缘 40px 内时自动横向滚动，把滚出视口的 tab 带回来。
  // setInterval 驱动（拖拽期间 rAF 与 dragover 节奏都不可靠）；滚动后不主动重算指示线，
  // Chromium 拖拽中即使指针不动 dragover 也会持续触发，下一次事件自然刷新。
  const tabAutoScrollRef = useRef({ timer: null, dir: 0 });
  const stopTabAutoScroll = useCallback(() => {
    const s = tabAutoScrollRef.current;
    if (s.timer) clearInterval(s.timer);
    s.timer = null;
    s.dir = 0;
  }, []);
  const updateTabAutoScroll = useCallback(
    (clientX) => {
      const scrollEl = tabsScrollRef.current;
      let dir = 0;
      if (scrollEl && scrollEl.scrollWidth > scrollEl.clientWidth + 1) {
        const rect = scrollEl.getBoundingClientRect();
        if (clientX < rect.left + 40) dir = -1;
        else if (clientX > rect.right - 40) dir = 1;
      }
      const s = tabAutoScrollRef.current;
      if (dir === s.dir) return;
      stopTabAutoScroll();
      if (!dir) return;
      s.dir = dir;
      s.timer = setInterval(() => {
        const el = tabsScrollRef.current;
        if (el) el.scrollLeft += dir * 8;
      }, 16);
    },
    [stopTabAutoScroll],
  );
  const auxWorkspaceApi = coreApi?.auxWorkspace || null;
  const auxWorkspaceApiRef = useRef(auxWorkspaceApi);
  auxWorkspaceApiRef.current = auxWorkspaceApi;
  const onAuxNoticeRef = useRef(onAuxNotice);
  onAuxNoticeRef.current = onAuxNotice;
  const pointerTabDragRef = useRef(null);
  if (!pointerTabDragRef.current) {
    pointerTabDragRef.current = createCobrowserPointerTabDragController({
      getAuxApi: () => auxWorkspaceApiRef.current,
      onBlocked: (msg) => onAuxNoticeRef.current?.(msg),
    });
  }
  const usePointerAuxDrag = Boolean(
    !hideFloatingBar &&
      conversationId &&
      auxWorkspaceApi &&
      typeof auxWorkspaceApi.ptrDragStart === 'function' &&
      typeof onAuxBuildDragPayloadDoc === 'function',
  );
  useEffect(() => {
    if (!auxWorkspaceApi || typeof auxWorkspaceApi.onPtrDragCancelled !== 'function') return undefined;
    return auxWorkspaceApi.onPtrDragCancelled((payload) => {
      pointerTabDragRef.current?.cancelFromMain?.(payload?.dragId || '', payload?.reason || 'main-cancelled');
    });
  }, [auxWorkspaceApi]);

  const computeDocTabReorderSlot = useCallback((docId, clientX) => {
    if (!reorderEnabled) return null;
    const track = tabsTrackRef.current;
    if (!track || !docId || !Number.isFinite(Number(clientX))) return null;
    const tabs = Array.from(track.querySelectorAll('[data-cowriter-doc-tab]'));
    if (tabs.length <= 1) return null;
    const fromIndex = idsRef.current.indexOf(docId);
    if (fromIndex < 0) return null;
    return computeTabReorderSlot({
      rects: tabs.map((el) => getUntransformedTabRect(el)),
      fromIndex,
      clientX: Number(clientX),
      trackLeft: track.getBoundingClientRect().left,
      indicatorWidth: 2,
    });
  }, [reorderEnabled]);

  useEffect(() => {
    const el = paneRef.current;
    if (!el) return undefined;
    const clearIme = () => {
      el.removeAttribute('data-aux-ime-composing');
      for (const layer of el.querySelectorAll('[data-aux-ime-composing="true"]')) {
        layer.removeAttribute('data-aux-ime-composing');
      }
    };
    const onCompStart = (ev) => {
      const layer = ev.target?.closest?.('.cowriter-doc-session-layer') || el;
      layer.setAttribute('data-aux-ime-composing', 'true');
    };
    el.addEventListener('compositionstart', onCompStart, true);
    el.addEventListener('compositionend', clearIme, true);
    el.addEventListener('blur', clearIme, true);
    return () => {
      el.removeEventListener('compositionstart', onCompStart, true);
      el.removeEventListener('compositionend', clearIme, true);
      el.removeEventListener('blur', clearIme, true);
      clearIme();
    };
  }, []);

  const handlePointerDocTabDown = useCallback(
    (e, clickSuppressor, docId, meta = null) => {
      const id = String(docId || '').trim();
      if (!id || !pointerTabDragRef.current) return;
      const canRef = meta ? Boolean(meta.canRef) : !isCowriterCreateDraftDocId(id);
      const refTitle = String(meta?.title || '').trim() || id;
      const docType = docMetaById[id]?.type || '';
      const docKind = docType === 'document' ? 'rich' : docType;
      const isThisActiveDoc = id === String(activeDocId || '').trim();
      // Snapshot pre-blur loss-prone inline states (EditableTitle dirty/editing/saving, FlowBase
      // inline edit, ImageCropOverlay, IME composing) synchronously on pointerdown BEFORE focus shifts.
      // EquationPopover is intentionally NOT snapshotted here because it commits synchronously on mousedown.
      const preBlurBlocker = !isCowriterCreateDraftDocId(id)
        ? inspectCowriterPreBlurBlocker(paneRef.current, {
            docId: id,
            conversationId,
            docKind,
            isActiveDoc: isThisActiveDoc,
          })
        : { blocked: false };
      pointerTabDragRef.current.begin(e, {
        getSourceTabStripRect: () =>
          serializeClientRect(paneRef.current?.querySelector?.('.cowriter-doc-floating-bar') || tabsTrackRef.current),
        getSourceContainerRect: () => serializeClientRect(paneRef.current),
        getPreviewSize: () => {
          const r = serializeClientRect(paneRef.current);
          return r ? { width: r.width, height: r.height } : { width: 920, height: 660 };
        },
        buildStartPayload: () => {
          if (preBlurBlocker?.blocked) {
            return {
              kind: 'cowriter',
              itemId: id,
              ownerConversationId: conversationId,
              title: refTitle,
              url: '',
              meta: { docKind },
              handoffState: null,
              canLosslessTransfer: false,
              blockedCode: 'cowriter_active_modal_blocked',
              blockedReason: formatFlowdocBlockerMessage(preBlurBlocker, 'move'),
              refDescriptor:
                canRef && typeof onPickDocAsChatRef === 'function'
                  ? { kind: 'flowdoc_full', docId: id, title: refTitle, ...(docType ? { docType } : {}) }
                  : null,
            };
          }
          const built = onAuxBuildDragPayloadDoc?.(id, {
            title: refTitle,
            docKind,
            isDraft: isCowriterCreateDraftDocId(id),
            isActiveDoc: isThisActiveDoc,
          });
          return {
            kind: 'cowriter',
            itemId: id,
            ownerConversationId: conversationId,
            title: refTitle,
            url: '',
            meta: { docKind },
            ...(built && typeof built === 'object' ? built : {}),
            refDescriptor:
              canRef && typeof onPickDocAsChatRef === 'function'
                ? { kind: 'flowdoc_full', docId: id, title: refTitle, ...(docType ? { docType } : {}) }
                : null,
          };
        },
        computeReorderSlot: (clientX) => computeDocTabReorderSlot(id, clientX),
        onDragActiveChange: (isActiveDrag) => {
          dragTabDocIdRef.current = isActiveDrag ? id : null;
          setDragTabDocId(isActiveDrag ? id : null);
        },
        onReorderSlotChange: (slot) => {
          setDropIndicatorLeft(slot ? slot.left : null);
        },
        onReorderCommit: (slot) => {
          if (!slot || typeof slot.index !== 'number') return;
          const fromIdx = idsRef.current.indexOf(id);
          if (fromIdx < 0 || slot.index === fromIdx || slot.index === fromIdx + 1) return;
          onReorderDocsRef.current?.(fromIdx, slot.index);
        },
        onSuppressClickStart: () => clickSuppressor?.markDragStart?.(),
        onSuppressClickEnd: () => clickSuppressor?.markDragEnd?.(),
      });
    },
    [activeDocId, conversationId, docMetaById, onAuxBuildDragPayloadDoc, onPickDocAsChatRef, computeDocTabReorderSlot],
  );

  useEffect(() => () => {
    stopTabAutoScroll();
    pointerTabDragRef.current?.cancel?.('unmount');
    if (tabDragSessionIdRef.current != null) {
      tabDragSession.endSession(tabDragSessionIdRef.current);
      tabDragSessionIdRef.current = null;
    }
  }, [stopTabAutoScroll]);

  const handleTabDragStart = useCallback(
    (docId, meta = null) => {
      const id = String(docId || '').trim();
      if (!id) return;
      dragTabDocIdRef.current = id;
      setDragTabDocId(id);
      const canRef = meta ? Boolean(meta.canRef) : !isCowriterCreateDraftDocId(id);
      const refTitle = String(meta?.title || '').trim() || id;
      const sessionId = tabDragSession.startSession({
        sourceKind: 'flowdoc',
        mime: COWRITER_TAB_DRAG_MIME,
        dragItemId: id,
        refDescriptor: canRef ? { kind: 'flowdoc_full', docId: id, title: refTitle } : null,
        onCommitReorder: (slot) => {
          if (!slot || typeof slot.index !== 'number') return;
          const fromIdx = idsRef.current.indexOf(id);
          if (fromIdx < 0 || slot.index === fromIdx || slot.index === fromIdx + 1) return;
          onReorderDocsRef.current?.(fromIdx, slot.index);
        },
        onSyncVisual: () => {
          const visible = tabDragSession.getVisibleReorderTarget(sessionId);
          setDropIndicatorLeft(visible ? visible.left : null);
        },
        onEnd: () => {
          if (tabDragSessionIdRef.current === sessionId) {
            tabDragSessionIdRef.current = null;
          }
          dragTabDocIdRef.current = null;
          setDragTabDocId(null);
          setDropIndicatorLeft(null);
          stopTabAutoScroll();
        },
      });
      tabDragSessionIdRef.current = sessionId;
      onAuxDragStartDoc?.(id, {
        title: refTitle,
        docKind: docMetaById[id]?.type === 'document' ? 'rich' : (docMetaById[id]?.type || ''),
        isDraft: isCowriterCreateDraftDocId(id),
        isActiveDoc: id === String(activeDocId || '').trim(),
      });
    },
    [activeDocId, stopTabAutoScroll, onAuxDragStartDoc, docMetaById],
  );
  const clearTabDrag = useCallback((e) => {
    const draggedId = dragTabDocIdRef.current;
    const sessionId = tabDragSessionIdRef.current;
    if (sessionId != null) {
      tabDragSession.endSession(sessionId);
    } else {
      dragTabDocIdRef.current = null;
      setDragTabDocId(null);
      setDropIndicatorLeft(null);
      stopTabAutoScroll();
    }
    if (draggedId) {
      onAuxDragEndDoc?.(draggedId, e);
    }
  }, [stopTabAutoScroll, onAuxDragEndDoc]);

  // 仅认本组件 dragstart 发起的拖拽；外部文件拖入 / 文档树的行拖拽不带本 sessionId，原样冒泡。
  const onTabsDragOver = useCallback(
    (e) => {
      const sessionId = tabDragSessionIdRef.current;
      if (sessionId == null || !reorderEnabled) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'move';
      const track = tabsTrackRef.current;
      if (!track) return;
      const tabs = Array.from(track.querySelectorAll('[data-cowriter-doc-tab]'));
      if (!tabs.length) return;
      const rects = tabs.map((el) => el.getBoundingClientRect());
      const fromIndex = idsRef.current.indexOf(dragTabDocIdRef.current);
      const slot = computeTabReorderSlot({
        rects,
        fromIndex,
        clientX: e.clientX,
        trackLeft: track.getBoundingClientRect().left,
        indicatorWidth: 2,
      });
      tabDragSession.setReorderTarget(sessionId, slot);
      updateTabAutoScroll(e.clientX);
    },
    [reorderEnabled, updateTabAutoScroll],
  );
  // 离开轨道不清空已激活的排序落点，仅停自动滚动；松手在窗内非 composer 区仍按白线落位。
  const onTabsDragLeave = useCallback(
    (e) => {
      const rt = e.relatedTarget;
      if (rt && e.currentTarget.contains(rt)) return;
      stopTabAutoScroll();
    },
    [stopTabAutoScroll],
  );
  const onTabsDrop = useCallback(
    (e) => {
      const sessionId = tabDragSessionIdRef.current;
      if (sessionId == null || !reorderEnabled) return;
      e.preventDefault();
      e.stopPropagation();
      tabDragSession.commitReorder(sessionId);
    },
    [reorderEnabled],
  );

  const tabDragEnabled = reorderEnabled || typeof onPickDocAsChatRef === 'function';
  const docTabsTrack = (
    <div
      className={`cowriter-doc-tabs-track${reorderEnabled ? ' cowriter-doc-tabs-track--reorderable' : ''}`}
      ref={tabsTrackRef}
      onDragOver={reorderEnabled ? onTabsDragOver : undefined}
      onDragLeave={reorderEnabled ? onTabsDragLeave : undefined}
      onDrop={reorderEnabled ? onTabsDrop : undefined}
    >
      {!hideInlineTreeUI ? (
        <LeftPaneLeadControls
          mode={layoutMode}
          onSelectMode={onSelectLayoutMode}
          activeModes={activeLayoutModes}
          catalogMode="tree"
          onToggleTree={() => setTreeSidebarOpen((v) => !v)}
          treeOpen={treeSidebarOpen}
          treeAriaControls="cowriter-flowdoc-tree-panel"
          switcher={leadSwitcher}
        />
      ) : null}
      {showSingleDocTitle && ids.length === 1 && !hasDocTabs ? (
        <CowriterDocPaneTitle
          docId={ids[0]}
          conversationId={conversationId}
          labelOverride={tabTitleOverrides[ids[0]]}
        />
      ) : null}
      {hasDocTabs
        ? ids.map((docId) => (
            <CowriterDocTabSegment
              key={docId}
              docId={docId}
              conversationId={conversationId}
              isActive={docId === activeDocId}
              onSelect={onSelectDoc}
              onCloseTab={onCloseDoc}
              allowClose
              labelOverride={tabTitleOverrides[docId]}
              onContextMenu={handleTabContextMenu}
              isPreview={docId === previewDocId}
              onPromote={onPromoteDoc}
              isDragSource={docId === dragTabDocId}
              onPointerDown={usePointerAuxDrag ? handlePointerDocTabDown : null}
              onDragStart={!usePointerAuxDrag && tabDragEnabled ? handleTabDragStart : null}
              onDragEnd={!usePointerAuxDrag && tabDragEnabled ? clearTabDrag : null}
            />
          ))
        : null}
      {/* 拖拽重排插入位指示线：独立元素挂 track（相对定位）里，绝对定位到目标缝隙上，
          不借 tab 的 ::after 越界绘制（受 tab overflow:hidden 裁剪、Chromium 下不稳）。 */}
      {dropIndicatorLeft !== null ? (
        <div className="cowriter-doc-tab-drop-indicator" style={{ left: dropIndicatorLeft }} aria-hidden />
      ) : null}
    </div>
  );

  // tab 菜单里按文档类型/meta 显隐的三项（与 FlowDoc 顶栏「更多」菜单同款判定）；meta 未取回前先不渲染
  const ctxDocInfo = ctxMenuDocId ? docMetaById[ctxMenuDocId] || null : null;
  const ctxShowWebPageConfig = ctxDocInfo?.type === 'webpage';
  const ctxShowSubdocCreate =
    !!ctxDocInfo && SUBDOC_ANCHOR_TYPES.includes(ctxDocInfo.type) && !ctxDocInfo.isSubdoc;
  const ctxShowPublicShare = ctxDocInfo?.type === 'document';
  /** 飞书同步只支持富文本文档（与 FlowDoc 顶栏 showFeishuSyncInMore 同判定）；需要后端代理故要有 serverBaseUrl */
  const ctxShowFeishuSync = ctxDocInfo?.type === 'document' && !!String(serverBaseUrl || '').trim();
  const ctxShowDocGroup =
    ctxShowWebPageConfig || ctxShowSubdocCreate || ctxShowPublicShare || ctxShowFeishuSync;

  return (
    <aside
      ref={paneRef}
      className={`cowriter-doc-pane${hideFloatingBar ? ' cowriter-doc-pane--aux-hosted' : ''}${
        !hideInlineTreeUI && treeSidebarOpen ? ' cowriter-doc-pane--flowdoc-tree-open' : ''
      }${tabsCollapsed ? ' cowriter-doc-pane--scroll-collapsed' : ''}${
        tabsCollapsed && paperHeaderLeftPx != null
          ? ' cowriter-doc-pane--paper-header-left-known'
          : ''
      }`}
      style={
        paperHeaderLeftPx != null
          ? { '--cowriter-paper-header-left': `${paperHeaderLeftPx}px` }
          : undefined
      }
      aria-label="文档区"
      data-aux-owner-conv={conversationId || undefined}
      data-aux-active-doc={activeDocId || undefined}
    >
      {!hideInlineTreeUI ? (
        <CowriterFlowDocTreeSidebar
          open={treeSidebarOpen}
          onClose={() => setTreeSidebarOpen(false)}
          treeManager={paneTreeManager}
          activeDocId={activeDocId}
          openDocIds={ids}
          onOpenDocument={openDocFromTree}
          autoRevealActive={autoRevealInTree}
          revealTarget={treeSidebarOpen ? treeRevealTarget : null}
          onRevealed={onTreeRevealed}
          treeWidth={treeWidth}
          onResizeStart={onTreeResizeStart}
          headerActions={treeHeaderActions}
          draftsSectionMode="session"
          currentConversationId={conversationId}
          conversationTitleById={conversationTitleById}
          agentDisplayName={agentDisplayName}
        />
      ) : null}
      {!hideFloatingBar ? (
      <div className="cowriter-doc-floating-bar">
        <div
          className={`cowriter-doc-paper-header-center${
            hasDocTabs ? ' cowriter-doc-paper-header-center--with-tabs' : ''
          }`}
          aria-hidden="true"
        >
          <div id={cowriterPaperHeaderSlotId} className="flowdoc-paper-header-slot" />
        </div>
        <div className="cowriter-doc-tabs" role="tablist" aria-label="已打开的文档">
          {tabsScrollOverflowing ? (
            <div className="cowriter-doc-tabs-scroll-shell">
              <div className="cowriter-doc-tabs-scroll cowriter-doc-tabs-scroll--overflowing" ref={tabsScrollRef}>
                {docTabsTrack}
              </div>
            </div>
          ) : (
            <div className="cowriter-doc-tabs-scroll" ref={tabsScrollRef}>
              {docTabsTrack}
            </div>
          )}
        </div>

        <div className="cowriter-doc-close-slot">
          <button
            type="button"
            ref={kebabBtnRef}
            className="cowriter-doc-pane-kebab"
            onClick={handleKebabClick}
            title="文档操作"
            aria-label="文档操作"
          >
            <MoreHorizontal size={16} strokeWidth={2} aria-hidden />
          </button>
          {onMinimizePane ? <MinimizeWorkspaceButton onClick={onMinimizePane} /> : (
            <button
              type="button"
              className="cowriter-doc-pane-close"
              onClick={onClosePane}
              title={closePaneLabel}
              aria-label={closePaneLabel}
            >
              <X size={16} strokeWidth={2} aria-hidden />
            </button>
          )}
        </div>
      </div>
      ) : null}
      <div className="cowriter-doc-pane-stack" ref={docStackRef} onContextMenu={handleDocStackContextMenu}>
        {ids.map((docId) => {
          // 还没进池的文档先占位不挂载（不拉 snapshot/不开 websocket）：预取只对当前打开的对话做，
          // 后台对话的文档 tab 一直停在这条占位分支上，切到该对话才随预取 effect 补挂。
          if (docId !== activeDocId && !activatedDocIds.has(docId)) {
            return (
              <div
                key={docId}
                className="cowriter-doc-session-layer"
                role="tabpanel"
                aria-labelledby={`cowriter-tab-${docId}`}
                data-aux-owner-conv={conversationId || undefined}
                data-aux-owner-doc={docId || undefined}
                hidden
                aria-hidden="true"
              />
            );
          }
          return (
          <CowriterSingleDocSession
            key={docId}
            docId={docId}
            conversationId={conversationId}
            getAuthHeaders={getAuthHeaders}
            token={token}
            serverBaseUrl={serverBaseUrl}
            hidden={docId !== activeDocId}
            focusAnchorRequest={activeDocId === docId ? focusAnchorRequest : null}
            onFocusAnchorHandled={onFocusAnchorHandled}
            pendingSubdocTabId={
              effectivePendingSubdocTab &&
              String(effectivePendingSubdocTab.anchorId || '').trim() === String(docId).trim()
                ? String(effectivePendingSubdocTab.subdocId || '').trim()
                : null
            }
            onConsumedPendingSubdocTab={handleConsumePendingSubdocTab}
            onCowriterOpenDoc={onOpenDoc}
            chromeTextPreset={chromeTextPreset}
            hasDocTabs={hasDocTabs}
            paperViewModeTogglePlacement={paperViewModeTogglePlacement}
            paperHeaderSlotId={cowriterPaperHeaderSlotId}
            localDraftMarkdown={localDraftMarkdownByDocId[docId] ?? ''}
            collabUser={collabUser}
            coreApi={coreApi}
            onPickSelectionAsChatRef={onPickSelectionAsChatRef}
            onDocWideChange={handleDocWide}
            onUndoResetNotice={handleUndoResetNotice}
          />
          );
        })}
      </div>
      <FlowDocToast
        isOpen={flowdocToast.isOpen}
        message={flowdocToast.message}
        type={flowdocToast.type}
        duration={flowdocToast.duration}
        onClose={dismissFlowdocToast}
      />
      {textPresetMenuPos ? (
        <div
          ref={textPresetMenuRef}
          className="cowriter-doc-text-preset-menu"
          role="menu"
          aria-label="文档字号"
          style={{ left: textPresetMenuPos.x, top: textPresetMenuPos.y }}
          onPointerDown={(ev) => ev.stopPropagation()}
        >
          <div className="cowriter-doc-text-preset-menu-heading">文档字号</div>
          {[
            { value: 'small', label: '更小' },
            { value: 'compact', label: '紧凑' },
            { value: 'default', label: '标准（与 FlowDoc 一致）' },
          ].map(({ value, label }) => (
            <button
              key={value}
              type="button"
              role="menuitemradio"
              aria-checked={chromeTextPreset === value}
              className={
                chromeTextPreset === value
                  ? 'cowriter-doc-text-preset-menu-item cowriter-doc-text-preset-menu-item--active'
                  : 'cowriter-doc-text-preset-menu-item'
              }
              onClick={() => {
                onChromeTextPresetChange?.(normalizeCowriterChromeTextPreset(value));
                setTextPresetMenuPos(null);
              }}
            >
              {label}
            </button>
          ))}
        </div>
      ) : null}
      {tabCtxMenu
        ? createPortal(
            <div
              ref={tabCtxMenuRef}
              className="webpage-header-subtab-dropdown cowriter-doc-tab-context-menu"
              style={{ top: tabCtxMenu.y, left: tabCtxMenu.x }}
              role="menu"
              aria-label="文档标签操作"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                role="menuitem"
                className="webpage-header-subtab-dropdown__item"
                onClick={() => {
                  const did = tabCtxMenu.docId;
                  setTabCtxMenu(null);
                  if (did) onCloseDoc?.(did);
                }}
              >
                <X className="cowriter-doc-tab-context-menu__item-icon" size={14} strokeWidth={2} aria-hidden />
                <span>关闭</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="webpage-header-subtab-dropdown__item"
                disabled={typeof onCloseOtherDocs !== 'function' || ids.length <= 1}
                onClick={() => {
                  const did = tabCtxMenu.docId;
                  setTabCtxMenu(null);
                  if (did && typeof onCloseOtherDocs === 'function') onCloseOtherDocs(did);
                }}
              >
                <XCircle className="cowriter-doc-tab-context-menu__item-icon" size={14} strokeWidth={2} aria-hidden />
                <span>关闭其他</span>
              </button>
              {typeof onAuxDetachDoc === 'function' && !isCowriterCreateDraftDocId(tabCtxMenu.docId) ? (
                <>
                  <div className="cowriter-doc-tab-context-menu__sep" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    className="webpage-header-subtab-dropdown__item"
                    onClick={() => {
                      const did = tabCtxMenu.docId;
                      const lbl = tabCtxMenu.label;
                      const kindStr = ctxDocInfo?.type === 'document' ? 'rich' : (ctxDocInfo?.type || '');
                      setTabCtxMenu(null);
                      if (did) onAuxDetachDoc(did, { title: lbl, docKind: kindStr, isActiveDoc: did === String(activeDocId || '').trim() });
                    }}
                  >
                    <ArrowUpRight className="cowriter-doc-tab-context-menu__item-icon" size={14} strokeWidth={2} aria-hidden />
                    <span>移出到独立辅助窗口</span>
                  </button>
                  {Array.isArray(auxWindows) && auxWindows.map((aw, awIdx) => (
                    <button
                      key={aw.auxWindowId}
                      type="button"
                      role="menuitem"
                      className="webpage-header-subtab-dropdown__item"
                      onClick={() => {
                        const did = tabCtxMenu.docId;
                        const lbl = tabCtxMenu.label;
                        const kindStr = ctxDocInfo?.type === 'document' ? 'rich' : (ctxDocInfo?.type || '');
                        setTabCtxMenu(null);
                        if (did) onAuxDetachDoc(did, { title: lbl, docKind: kindStr, targetAuxWindowId: aw.auxWindowId, isActiveDoc: did === String(activeDocId || '').trim() });
                      }}
                    >
                      <ArrowUpRight className="cowriter-doc-tab-context-menu__item-icon" size={14} strokeWidth={2} aria-hidden />
                      <span>移入辅助窗口 {awIdx + 1}</span>
                    </button>
                  ))}
                </>
              ) : null}
              <div className="cowriter-doc-tab-context-menu__sep" role="separator" />
              <button
                type="button"
                role="menuitem"
                className="webpage-header-subtab-dropdown__item"
                disabled={typeof onRequestRevealInTree !== 'function'}
                onClick={() => {
                  const did = tabCtxMenu.docId;
                  setTabCtxMenu(null);
                  if (did && typeof onRequestRevealInTree === 'function') onRequestRevealInTree(did);
                }}
              >
                <FolderOpen className="cowriter-doc-tab-context-menu__item-icon" size={14} strokeWidth={2} aria-hidden />
                <span>在文件树中定位</span>
              </button>
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={autoRevealInTree}
                className="webpage-header-subtab-dropdown__item"
                disabled={typeof onToggleAutoRevealInTree !== 'function'}
                onClick={() => {
                  setTabCtxMenu(null);
                  onToggleAutoRevealInTree?.();
                }}
              >
                <Crosshair className="cowriter-doc-tab-context-menu__item-icon" size={14} strokeWidth={2} aria-hidden />
                <span className="cowriter-doc-tab-context-menu__grow">自动在文件树中定位</span>
                {autoRevealInTree ? (
                  <Check className="cowriter-doc-tab-context-menu__check" size={12} strokeWidth={2} aria-hidden />
                ) : (
                  <span className="cowriter-doc-tab-context-menu__off">OFF</span>
                )}
              </button>
              {ctxShowDocGroup ? (
                <div className="cowriter-doc-tab-context-menu__sep" role="separator" />
              ) : null}
              {ctxShowWebPageConfig ? (
                <button
                  type="button"
                  role="menuitem"
                  className="webpage-header-subtab-dropdown__item"
                  onClick={() => {
                    const did = tabCtxMenu.docId;
                    setTabCtxMenu(null);
                    void handleOpenWebPageConfig(did);
                  }}
                >
                  <Settings className="cowriter-doc-tab-context-menu__item-icon" size={14} strokeWidth={2} aria-hidden />
                  <span>配置网页…</span>
                </button>
              ) : null}
              {ctxShowSubdocCreate ? (
                <div className="cowriter-doc-tab-context-menu__submenu-wrap">
                  <button
                    type="button"
                    role="menuitem"
                    aria-haspopup="menu"
                    aria-expanded={ctxSubdocMenuOpen}
                    className="webpage-header-subtab-dropdown__item"
                    onClick={(e) => {
                      e.stopPropagation();
                      setCtxSubdocMenuOpen((v) => !v);
                    }}
                  >
                    <Plus className="cowriter-doc-tab-context-menu__item-icon" size={14} strokeWidth={2} aria-hidden />
                    <span className="cowriter-doc-tab-context-menu__grow">新建内嵌文档</span>
                    <ChevronRight
                      className="cowriter-doc-tab-context-menu__submenu-chevron"
                      size={14}
                      strokeWidth={2}
                      aria-hidden
                    />
                  </button>
                  {ctxSubdocMenuOpen ? (
                    <div
                      className="webpage-header-subtab-dropdown cowriter-doc-tab-context-menu cowriter-doc-tab-context-menu__submenu"
                      role="menu"
                      aria-label="内嵌文档类型"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {SUBDOC_CREATE_OPTIONS.map((opt) => (
                        <button
                          key={opt.type}
                          type="button"
                          role="menuitem"
                          className="webpage-header-subtab-dropdown__item"
                          onClick={() => {
                            const did = tabCtxMenu.docId;
                            setTabCtxMenu(null);
                            void handleCreateSubdocFromMenu(did, opt);
                          }}
                        >
                          <SubdocMark className="cowriter-doc-tab-context-menu__item-icon" size={14} />
                          <span>{opt.label}</span>
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
              {ctxShowPublicShare ? (
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={!!ctxDocInfo.publicShare}
                  className="webpage-header-subtab-dropdown__item"
                  title="开启后持有链接者可免登录只读本文档"
                  onClick={() => {
                    const did = tabCtxMenu.docId;
                    const next = !ctxDocInfo.publicShare;
                    setTabCtxMenu(null);
                    void handleToggleDocPublicShare(did, next);
                  }}
                >
                  <Globe className="cowriter-doc-tab-context-menu__item-icon" size={14} strokeWidth={2} aria-hidden />
                  <span className="cowriter-doc-tab-context-menu__grow">公开分享</span>
                  {ctxDocInfo.publicShare ? (
                    <Check className="cowriter-doc-tab-context-menu__check" size={12} strokeWidth={2} aria-hidden />
                  ) : (
                    <span className="cowriter-doc-tab-context-menu__off">OFF</span>
                  )}
                </button>
              ) : null}
              {ctxShowFeishuSync ? (
                <button
                  type="button"
                  role="menuitem"
                  className="webpage-header-subtab-dropdown__item"
                  title="把本文档同步到飞书云文档（可绑多个目标）"
                  onClick={() => {
                    const did = tabCtxMenu.docId;
                    setTabCtxMenu(null);
                    if (did) setFeishuSyncDocId(did);
                  }}
                >
                  <RefreshCw className="cowriter-doc-tab-context-menu__item-icon" size={14} strokeWidth={2} aria-hidden />
                  <span>同步管理…</span>
                </button>
              ) : null}
              <div className="cowriter-doc-tab-context-menu__sep" role="separator" />
              <button
                type="button"
                role="menuitem"
                className="webpage-header-subtab-dropdown__item"
                disabled={!FLOWDOC_WEB_ORIGIN}
                onClick={() => {
                  const did = tabCtxMenu.docId;
                  setTabCtxMenu(null);
                  if (!did || !FLOWDOC_WEB_ORIGIN) return;
                  openExternalUrl(`${FLOWDOC_WEB_ORIGIN}/${did}`);
                }}
              >
                <svg
                  className="cowriter-doc-tab-context-menu__item-icon"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden
                >
                  <path d="M12 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7" />
                  <path d="M8 13h5" />
                  <path d="M8 17h3" />
                  <path d="M16 8l6-6" />
                  <path d="M16 2h6v6" />
                </svg>
                <span>在 FlowDoc 里打开原文</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="webpage-header-subtab-dropdown__item"
                disabled={!FLOWDOC_WEB_ORIGIN}
                onClick={() => {
                  const did = tabCtxMenu.docId;
                  setTabCtxMenu(null);
                  if (!did || !FLOWDOC_WEB_ORIGIN) return;
                  const url = `${FLOWDOC_WEB_ORIGIN}/${did}`;
                  const ok = (msg) =>
                    setFlowdocToast({ isOpen: true, message: msg, type: 'success' });
                  const fail = () =>
                    setFlowdocToast({ isOpen: true, message: '复制失败', type: 'error' });
                  if (navigator.clipboard?.writeText) {
                    navigator.clipboard.writeText(url).then(() => ok('已复制 FlowDoc 链接'), fail);
                  } else {
                    fail();
                  }
                }}
              >
                <Link2 className="cowriter-doc-tab-context-menu__item-icon" size={14} strokeWidth={2} aria-hidden />
                <span>复制文档链接</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="webpage-header-subtab-dropdown__item"
                disabled={typeof onPickDocAsChatRef !== 'function'}
                onClick={() => {
                  const did = tabCtxMenu.docId;
                  const lbl = tabCtxMenu.label;
                  setTabCtxMenu(null);
                  if (!did || typeof onPickDocAsChatRef !== 'function') return;
                  onPickDocAsChatRef(did, { label: lbl });
                }}
              >
                <Quote className="cowriter-doc-tab-context-menu__item-icon" size={14} strokeWidth={2} aria-hidden />
                <span>引用全文到对话</span>
              </button>
            </div>,
            document.body,
          )
        : null}
      {webPageConfig
        ? createPortal(
            <div
              className="cowriter-webpage-config-backdrop"
              {...backdropDismiss(() => setWebPageConfig(null))}
              onContextMenu={(e) => e.stopPropagation()}
            >
              <div
                className="cowriter-webpage-config-modal"
                role="dialog"
                aria-modal="true"
                aria-label="配置网页"
                data-aux-modal-kind="webpage_config"
                data-aux-owner-conv={conversationId || undefined}
                data-aux-owner-doc={webPageConfig.docId || undefined}
                onClick={(e) => e.stopPropagation()}
              >
                <div className="cowriter-webpage-config-header">
                  <span className="cowriter-webpage-config-title">配置网页</span>
                  <button
                    type="button"
                    className="cowriter-webpage-config-close"
                    onClick={() => setWebPageConfig(null)}
                    aria-label="关闭"
                  >
                    <X size={16} aria-hidden />
                  </button>
                </div>
                <label className="cowriter-webpage-config-label" htmlFor="cowriter-webpage-config-url">
                  URL
                </label>
                <input
                  id="cowriter-webpage-config-url"
                  className="cowriter-webpage-config-input"
                  type="text"
                  value={webPageConfig.url}
                  placeholder="https://example.com"
                  autoFocus
                  onChange={(e) => setWebPageConfig((c) => (c ? { ...c, url: e.target.value } : c))}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void handleSaveWebPageConfig();
                    }
                  }}
                />
                <span className="cowriter-webpage-config-label">显示模式</span>
                <div className="cowriter-webpage-config-modes">
                  {WEBPAGE_MODE_OPTIONS.map((m) => (
                    <label key={m.value} className="cowriter-webpage-config-mode">
                      <input
                        type="radio"
                        name="cowriter-webpage-mode"
                        value={m.value}
                        checked={webPageConfig.mode === m.value}
                        onChange={() =>
                          setWebPageConfig((c) => (c ? { ...c, mode: m.value } : c))
                        }
                      />
                      <span className="cowriter-webpage-config-mode-label">{m.label}</span>
                      <span className="cowriter-webpage-config-mode-hint">{m.hint}</span>
                    </label>
                  ))}
                </div>
                <div className="cowriter-webpage-config-actions">
                  <button
                    type="button"
                    className="cowriter-webpage-config-cancel"
                    onClick={() => setWebPageConfig(null)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="cowriter-webpage-config-confirm"
                    onClick={() => void handleSaveWebPageConfig()}
                  >
                    保存
                  </button>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
      {feishuSyncDocId
        ? createPortal(
            <FeishuSyncModal
              isOpen
              docId={feishuSyncDocId}
              parentDocId={feishuSyncParentDocId || null}
              ownerConversationId={conversationId || ''}
              api={feishuSyncApi}
              onOpenExternal={openExternalUrl}
              onClose={() => setFeishuSyncDocId('')}
            />,
            document.body,
          )
        : null}
    </aside>
  );
}
