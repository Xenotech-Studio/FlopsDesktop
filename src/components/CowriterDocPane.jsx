import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link2, Quote, X } from 'lucide-react';
import * as Y from 'yjs';
import RichEditor from '../flowdoc-editor-core/Editor.jsx';
import TranscriptionEditor from '../flowdoc-editor-core/TranscriptionEditor.jsx';
import PaperEditor from '../flowdoc-editor-core/PaperEditor.jsx';
import WebPageEditor from '../flowdoc-editor-core/WebPageEditor.jsx';
import DocumentBlockEditor from '../flowdoc-editor-core/DocumentBlockEditor.jsx';
import { FastapiWSProvider } from '../flowdoc-editor-core/SyncProvider.js';
import { DocTreeManager } from '../tree/DocTreeManager.js';
import { formatFlowDocCardHeaderTitle, useFlowDocItemTitle } from '../flops-chat-ui';
import { FlowBaseView, setFlowBaseAuthProvider, setFlowBaseApiBaseUrl } from '../flowdoc-editor-core/flowbase';
import CowriterFlowDocTreeSidebar from './CowriterFlowDocTreeSidebar.jsx';
import LeftPaneLeadControls from './LeftPaneLeadControls.jsx';
import FlowDocToast from './FlowDocToast.jsx';
import { normalizeCowriterChromeTextPreset } from '../utils/cowriterEditorChromePreset.js';
import { isCowriterCreateDraftDocId } from '../utils/cowriterCreateDocDraft.js';
import { normalizeSubdocRefs } from '../utils/subdocsMeta.js';

/** FlowDoc 网页访问域（与 FlopsWeb VITE_FLOWDOC_WEB_ORIGIN 默认值一致），用于 tab 右键菜单外链 */
const FLOWDOC_WEB_ORIGIN = 'https://doc.xenotech.studio';

/**
 * 论文图片全屏预览顶部避让偏移（px）：让开 macOS hiddenInset 标题栏可拖区（红绿灯）。
 * 与 app.css 中 .window-macos-drag-strip 的 28px 高度对齐。Web 端不需要，保持默认 0。
 */
const PAPER_IMAGE_PREVIEW_TOP_OFFSET = 28;

const PROMOTE_SUBDOC_CONFIRM_MSG =
  '将把此内嵌文档移入侧栏文档树，与当前宿主文档同级，并紧挨在宿主之后。该操作目前不可恢复（无法自动变回内嵌关系）。确定继续吗？';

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

/** 与 FlowTask ProjectViewToggle 一致：灰色轨道 + 选中项白色浮片；多文档时可关单页 */
function CowriterDocTabSegment({ docId, conversationId, isActive, onSelect, onCloseTab, allowClose, labelOverride, onContextMenu }) {
  const resolvedName = useFlowDocItemTitle(docId, conversationId);
  const label = useMemo(() => {
    const o = typeof labelOverride === 'string' ? labelOverride.trim() : '';
    if (o) return o;
    return formatFlowDocCardHeaderTitle(resolvedName, docId) || docId || '—';
  }, [labelOverride, resolvedName, docId]);

  const handleContextMenu = useCallback(
    (e) => {
      if (typeof onContextMenu !== 'function') return;
      e.preventDefault();
      e.stopPropagation();
      const rect = e.currentTarget.getBoundingClientRect();
      onContextMenu(docId, { rect, label });
    },
    [onContextMenu, docId, label],
  );

  return (
    <div
      className={`cowriter-doc-tab-segment${isActive ? ' cowriter-doc-tab-segment--active' : ''}`}
      role="none"
      onContextMenu={handleContextMenu}
    >
      <button
        type="button"
        className="cowriter-doc-tab-segment-main"
        role="tab"
        aria-selected={isActive}
        id={`cowriter-tab-${docId}`}
        onClick={() => onSelect(docId)}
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
  openDocCount = 1,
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

  const [docKind, setDocKind] = useState('loading');
  const [paperPdfUrl, setPaperPdfUrl] = useState('');
  const [paperMeta, setPaperMeta] = useState(null);
  const [docLoadError, setDocLoadError] = useState('');
  /** flowbase 节点在树 meta 里指向的 base_id（原生渲染多维表格用） */
  const [flowbaseBaseId, setFlowbaseBaseId] = useState('');
  /** 树 API 已解析的富文本书名，传入 RichEditor 避免与 getItem(id) 重复请求 */
  const [richDocTreeTitle, setRichDocTreeTitle] = useState(null);
  /** Paper 锚点 meta.subdocs（与 FlowDoc 一致；Cowriter 侧栏不列出 subdoc，但在 Paper 顶栏胶囊展示） */
  const [anchorSubdocs, setAnchorSubdocs] = useState([]);
  const [subdocActiveTab, setSubdocActiveTab] = useState('main');
  const [subdocNamesById, setSubdocNamesById] = useState({});
  const [nestedPaperPdfUrl, setNestedPaperPdfUrl] = useState('');
  const [nestedPaperMeta, setNestedPaperMeta] = useState(null);
  const [subdocWebPageUrl, setSubdocWebPageUrl] = useState('');
  const [subdocWebPageMode, setSubdocWebPageMode] = useState('iframe');
  const [paperSubdocProvider, setPaperSubdocProvider] = useState(null);
  const [subdocTabMenuOpenId, setSubdocTabMenuOpenId] = useState(null);
  const [subdocTabMenuPlacement, setSubdocTabMenuPlacement] = useState(null);
  const subdocTabMenuDropdownRef = useRef(null);

  const authReady = typeof getAuthHeaders === 'function';
  const tokenOk = typeof token === 'string' && token.trim().length > 0;
  const missingTokenMsg = id && authReady && !tokenOk ? '未登录，无法建立文档协同连接' : '';

  const httpRoot = flowdocHttpApiRoot(serverBaseUrl);
  const wsServerUrl = flowdocWsServerUrl(serverBaseUrl);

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
    setDocKind('loading');
    setDocLoadError('');
    setRichDocTreeTitle(null);
    (async () => {
      try {
        const item = await treeManager.getItem(id);
        if (cancelled) return;
        const t = item?.type;
        if (t === 'paper') {
          setRichDocTreeTitle(null);
          const meta = item.meta && typeof item.meta === 'object' ? item.meta : {};
          setPaperPdfUrl(typeof meta.pdf_url === 'string' ? meta.pdf_url : '');
          setPaperMeta({ ...meta });
          setAnchorSubdocs(normalizeSubdocRefs(meta));
          setDocKind('paper');
        } else if (t === 'flowbase') {
          setRichDocTreeTitle(null);
          setPaperMeta(null);
          setPaperPdfUrl('');
          setAnchorSubdocs([]);
          const meta = item?.meta && typeof item.meta === 'object' ? item.meta : {};
          setFlowbaseBaseId(typeof meta.base_id === 'string' ? meta.base_id : '');
          setDocKind('flowbase');
        } else if (t === 'document') {
          const nm = item?.name;
          setRichDocTreeTitle(nm != null && String(nm).trim() ? String(nm).trim() : null);
          setPaperMeta(null);
          setPaperPdfUrl('');
          setAnchorSubdocs([]);
          setDocKind('rich');
        } else if (t === 'transcription') {
          // 顶层 transcription：与富文本同走 Yjs（snapshot + WS provider），但挂 TranscriptionEditor。
          setRichDocTreeTitle(null);
          setPaperMeta(null);
          setPaperPdfUrl('');
          setAnchorSubdocs([]);
          setDocKind('transcription');
        } else {
          setRichDocTreeTitle(null);
          setPaperMeta(null);
          setPaperPdfUrl('');
          setAnchorSubdocs([]);
          setDocKind('unsupported');
        }
      } catch (e) {
        if (!cancelled) {
          setRichDocTreeTitle(null);
          setDocLoadError(e?.message || '加载文档信息失败');
          setAnchorSubdocs([]);
          setDocKind('error');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [id, treeManager, authReady, tokenOk]);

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
      if (!aid || aid !== id || docKind !== 'paper') return;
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
  }, [id, docKind, treeManager]);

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
        const parent = await treeManager.getItem(id);
        const meta = { ...(parent.meta || {}) };
        const subs = normalizeSubdocRefs(meta).filter((x) => x.id !== subdocId);
        meta.subdocs = subs;
        await treeManager.updateItem(id, { meta });
        await treeManager.deleteItem(subdocId);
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
    if (docKind !== 'paper') {
      onConsumedPendingSubdocTab();
      return;
    }
    // 新建 NOTE 等：meta.subdocs 可能尚未刷新；等 flowdocAnchorSubdocsRefresh 后再切换，勿提前 consume
    if (!anchorSubdocs.some((s) => s.id === sid)) {
      return;
    }
    setSubdocActiveTab(sid);
    onConsumedPendingSubdocTab();
  }, [pendingSubdocTabId, docKind, anchorSubdocs, onConsumedPendingSubdocTab]);

  // eslint-disable-next-line react-hooks/exhaustive-deps -- 按 docId 换新文档
  const ydoc = useMemo(() => new Y.Doc(), [id]);

  const [provider, setProvider] = useState(null);

  useEffect(() => {
    if ((docKind !== 'rich' && docKind !== 'transcription') || !id || !authReady || !tokenOk || !httpRoot)
      return undefined;
    const ac = new AbortController();
    const cid = String(conversationId || '').trim();
    const q = cid ? `?conversation_id=${encodeURIComponent(cid)}` : '';
    (async () => {
      try {
        const res = await fetch(`${httpRoot}/doc/${encodeURIComponent(id)}/snapshot${q}`, {
          headers: getAuthHeaders(),
          signal: ac.signal,
        });
        if (!res.ok) return;
        const buf = new Uint8Array(await res.arrayBuffer());
        if (buf.byteLength > 0) {
          Y.applyUpdate(ydoc, buf);
        }
      } catch {
        /* 忽略 */
      }
    })();
    return () => ac.abort();
  }, [docKind, id, conversationId, ydoc, getAuthHeaders, authReady, tokenOk, httpRoot]);

  useEffect(() => {
    if ((docKind !== 'rich' && docKind !== 'transcription') || !id || !authReady || !tokenOk || !wsServerUrl) {
      return undefined;
    }

    const cid = String(conversationId || '').trim();
    const snapshotSearch = cid ? `?conversation_id=${encodeURIComponent(cid)}` : '';

    const p = new FastapiWSProvider({
      serverUrl: wsServerUrl,
      docId: id,
      ydoc,
      debug: false,
      accessToken: token.trim(),
      snapshotSearch,
      getSnapshotHeaders: () => getAuthHeaders(),
      collabUser:
        collabUser && collabUser.id
          ? {
              id: String(collabUser.id),
              nickname: typeof collabUser.nickname === 'string' ? collabUser.nickname : '',
            }
          : null,
    });

    let cancelled = false;
    const t0 = window.setTimeout(() => {
      if (!cancelled) setProvider(p);
    }, 0);

    return () => {
      cancelled = true;
      window.clearTimeout(t0);
      try {
        p.destroy?.();
      } catch {
        /* ignore */
      }
      window.setTimeout(() => setProvider(null), 0);
    };
  }, [docKind, id, conversationId, ydoc, getAuthHeaders, token, authReady, tokenOk, wsServerUrl]);

  useEffect(() => {
    if (!provider || !collabUser?.id) return;
    provider.setUser({
      id: String(collabUser.id),
      nickname: typeof collabUser.nickname === 'string' ? collabUser.nickname : '',
    });
  }, [provider, collabUser?.id, collabUser?.nickname]);

  const paperSubdocEffectiveId = useMemo(() => {
    if (docKind !== 'paper' || subdocActiveTab === 'main') return null;
    return subdocActiveTab;
  }, [docKind, subdocActiveTab]);

  const paperSubdocEffectiveType = useMemo(() => {
    if (docKind !== 'paper' || subdocActiveTab === 'main') return null;
    return anchorSubdocs.find((s) => s.id === subdocActiveTab)?.type || null;
  }, [docKind, subdocActiveTab, anchorSubdocs]);

  const richFocusAnchorRequest =
    focusAnchorRequest && focusAnchorRequest.docId === id ? focusAnchorRequest : null;
  const paperEmbedRichFocusRequest =
    focusAnchorRequest && focusAnchorRequest.docId === paperSubdocEffectiveId ? focusAnchorRequest : null;

  /** Cowriter 内仅对富文本 subdoc 建 Yjs（与主文档会话一致）；听写 subdoc 见下方占位 */
  const paperSubdocYjsId = useMemo(() => {
    if (!paperSubdocEffectiveId || paperSubdocEffectiveType !== 'document') {
      return null;
    }
    return paperSubdocEffectiveId;
  }, [paperSubdocEffectiveId, paperSubdocEffectiveType]);

  const paperSubdocYdoc = useMemo(() => new Y.Doc(), [paperSubdocYjsId || '']);

  useEffect(() => {
    if (docKind !== 'paper' || subdocActiveTab === 'main') {
      setNestedPaperPdfUrl('');
      setNestedPaperMeta(null);
      return undefined;
    }
    if (paperSubdocEffectiveType !== 'paper' || !paperSubdocEffectiveId) {
      setNestedPaperPdfUrl('');
      setNestedPaperMeta(null);
      return undefined;
    }
    let cancelled = false;
    (async () => {
      try {
        const item = await treeManager.getItem(paperSubdocEffectiveId);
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
  }, [docKind, subdocActiveTab, paperSubdocEffectiveType, paperSubdocEffectiveId, treeManager]);

  useEffect(() => {
    if (paperSubdocEffectiveType !== 'webpage' || !paperSubdocEffectiveId) {
      setSubdocWebPageUrl('');
      setSubdocWebPageMode('iframe');
      return undefined;
    }
    let cancelled = false;
    (async () => {
      try {
        const item = await treeManager.getItem(paperSubdocEffectiveId);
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
  }, [paperSubdocEffectiveType, paperSubdocEffectiveId, treeManager]);

  useEffect(() => {
    if (!paperSubdocYjsId || !authReady || !tokenOk || !httpRoot) return undefined;
    const ac = new AbortController();
    const cid = String(conversationId || '').trim();
    const q = cid ? `?conversation_id=${encodeURIComponent(cid)}` : '';
    (async () => {
      try {
        const res = await fetch(`${httpRoot}/doc/${encodeURIComponent(paperSubdocYjsId)}/snapshot${q}`, {
          headers: getAuthHeaders(),
          signal: ac.signal,
        });
        if (!res.ok) return;
        const buf = new Uint8Array(await res.arrayBuffer());
        if (buf.byteLength > 0) {
          Y.applyUpdate(paperSubdocYdoc, buf);
        }
      } catch {
        /* ignore */
      }
    })();
    return () => ac.abort();
  }, [paperSubdocYjsId, paperSubdocYdoc, conversationId, getAuthHeaders, authReady, tokenOk, httpRoot]);

  useEffect(() => {
    if (!paperSubdocYjsId || !authReady || !tokenOk || !wsServerUrl) {
      return undefined;
    }

    const cid = String(conversationId || '').trim();
    const snapshotSearch = cid ? `?conversation_id=${encodeURIComponent(cid)}` : '';

    const p = new FastapiWSProvider({
      serverUrl: wsServerUrl,
      docId: paperSubdocYjsId,
      ydoc: paperSubdocYdoc,
      debug: false,
      accessToken: token.trim(),
      snapshotSearch,
      getSnapshotHeaders: () => getAuthHeaders(),
      collabUser:
        collabUser && collabUser.id
          ? {
              id: String(collabUser.id),
              nickname: typeof collabUser.nickname === 'string' ? collabUser.nickname : '',
            }
          : null,
    });

    let cancelled = false;
    const t0 = window.setTimeout(() => {
      if (!cancelled) setPaperSubdocProvider(p);
    }, 0);

    return () => {
      cancelled = true;
      window.clearTimeout(t0);
      try {
        p.destroy?.();
      } catch {
        /* ignore */
      }
      window.setTimeout(() => setPaperSubdocProvider(null), 0);
    };
  }, [paperSubdocYjsId, paperSubdocYdoc, conversationId, getAuthHeaders, token, authReady, tokenOk, wsServerUrl, collabUser?.id, collabUser?.nickname]);

  useEffect(() => {
    if (!paperSubdocProvider || !collabUser?.id) return;
    paperSubdocProvider.setUser({
      id: String(collabUser.id),
      nickname: typeof collabUser.nickname === 'string' ? collabUser.nickname : '',
    });
  }, [paperSubdocProvider, collabUser?.id, collabUser?.nickname]);

  const paperSubdocYjsData = useMemo(() => {
    if (!paperSubdocYjsId || !paperSubdocProvider || paperSubdocEffectiveType !== 'document') {
      return null;
    }
    return { ydoc: paperSubdocYdoc, provider: paperSubdocProvider };
  }, [
    paperSubdocYjsId,
    paperSubdocProvider,
    paperSubdocEffectiveType,
    paperSubdocYdoc,
  ]);

  const paperSubdocEmbed = useMemo(() => {
    if (docKind !== 'paper' || subdocActiveTab === 'main') return null;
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
    if (!paperSubdocEffectiveType) return loading;
    if (paperSubdocEffectiveType === 'transcription') {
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
    if (paperSubdocEffectiveType === 'document') {
      if (!paperSubdocYjsData) return loading;
      /*
       * 内嵌 doc 的选区引用：在转发给 Chat 之前注入宿主 paper 的 id 与标题（与 FlopsWeb 一致）。
       * 内嵌 doc 不在 Cowriter 侧栏树里，单凭 subdoc id 让 agent 回溯宿主 paper 查不到；
       * 带上 host_doc_id 后 agent 既能 read 选区原文走 subdoc id，又能从 host_doc_id 拉宿主上下文。
       */
      const subdocTitleHint = subdocNamesById[paperSubdocEffectiveId] || '';
      const wrappedPickSelectionForEmbed =
        typeof onPickSelectionAsChatRef === 'function'
          ? (payload) =>
              onPickSelectionAsChatRef({
                ...payload,
                hostDocId: id,
                hostTitle: richDocTreeTitle || '',
              })
          : null;
      return (
        <RichEditor
          ydoc={paperSubdocYjsData.ydoc}
          provider={paperSubdocYjsData.provider}
          docId={paperSubdocEffectiveId}
          treeManager={treeManager}
          initialDocTitle={subdocTitleHint || undefined}
          focusAnchorRequest={paperEmbedRichFocusRequest}
          onFocusAnchorHandled={onFocusAnchorHandled}
          chromeTextPreset={chromeTextPreset}
          viewerUserId={collabUser?.id ? String(collabUser.id) : null}
          onPickSelectionAsChatRef={wrappedPickSelectionForEmbed}
        />
      );
    }
    if (paperSubdocEffectiveType === 'webpage') {
      return (
        <WebPageEditor url={subdocWebPageUrl} mode={subdocWebPageMode} docId={paperSubdocEffectiveId} />
      );
    }
    if (paperSubdocEffectiveType === 'paper') {
      return (
        <PaperEditor
          docId={paperSubdocEffectiveId}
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
    paperSubdocEffectiveType,
    paperSubdocEffectiveId,
    paperSubdocYjsData,
    chromeTextPreset,
    collabUser?.id,
    subdocWebPageUrl,
    subdocWebPageMode,
    nestedPaperPdfUrl,
    nestedPaperMeta,
    getAuthHeaders,
    serverBaseUrl,
    id,
    paperEmbedRichFocusRequest,
    onFocusAnchorHandled,
    coreApi,
    onDocWideChange,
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
          <p className="cowriter-doc-pane-empty">此文档类型暂不能在 Cowriter 中打开（当前支持富文本与 Paper）。</p>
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
            paperSubdocEmbed={paperSubdocEmbed}
            flowdocAnchorSubdocs={anchorSubdocs}
            flowdocSubdocNamesById={subdocNamesById}
            flowdocSubdocActiveTab={subdocActiveTab}
            onFlowdocSubdocTab={setSubdocActiveTab}
            flowdocGuestRead={false}
            flowdocSubdocMenuOpenId={subdocTabMenuOpenId}
            flowdocSetSubdocMenuId={setSubdocTabMenuOpenId}
            imagePreviewTopOffset={PAPER_IMAGE_PREVIEW_TOP_OFFSET}
            htmlTopPadding={hidden || paperViewModeTogglePlacement !== 'header' ? 0 : openDocCount > 1 ? 108 : 52}
            onBilingualModeChange={(wide) => onDocWideChange?.(id, wide)}
          />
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
          />
        </div>
      );
    } else if (docKind === 'transcription') {
      // 顶层 transcription：只读播放（TranscriptionEditor 无 readOnly prop，播放态由组件内部提供）；
      // 与富文本共用 ydoc / WS provider。内嵌 transcription 子文档仍走上方占位（分栏内无法编辑）。
      body = (
        <div className="cowriter-doc-pane-body cowriter-doc-pane-body--rich cowriter-doc-session-body">
          {!provider ? (
            <div className="cowriter-doc-pane-placeholder" aria-busy="true">
              <p>正在连接协同编辑…</p>
            </div>
          ) : (
            <div className="cowriter-rich-editor-wrap">
              <TranscriptionEditor ydoc={ydoc} provider={provider} docId={id} treeManager={treeManager} chromeTextPreset={chromeTextPreset} />
            </div>
          )}
        </div>
      );
    } else if (docKind === 'rich') {
      body = (
        <div className="cowriter-doc-pane-body cowriter-doc-pane-body--rich cowriter-doc-session-body">
          {!provider ? (
            <div className="cowriter-doc-pane-placeholder" aria-busy="true">
              <p>正在连接协同编辑…</p>
            </div>
          ) : (
            <div className="cowriter-rich-editor-wrap">
              <RichEditor
                ydoc={ydoc}
                provider={provider}
                docId={id}
                treeManager={treeManager}
                initialDocTitle={richDocTreeTitle != null ? richDocTreeTitle : undefined}
                focusAnchorRequest={richFocusAnchorRequest}
                onFocusAnchorHandled={onFocusAnchorHandled}
                editorPaneHidden={hidden}
                chromeTextPreset={chromeTextPreset}
                viewerUserId={collabUser?.id ? String(collabUser.id) : null}
                onPickSelectionAsChatRef={onPickSelectionAsChatRef}
              />
            </div>
          )}
        </div>
      );
    }
  }

  return (
    <>
      <div
        className="cowriter-doc-session-layer"
        role="tabpanel"
        aria-labelledby={`cowriter-tab-${id}`}
        hidden={hidden}
      >
        {missingTokenMsg ? (
          <div className="cowriter-doc-pane-body cowriter-doc-pane-body--rich cowriter-doc-session-body">
            <div className="cowriter-doc-pane-placeholder cowriter-doc-pane-error">
              <p>{missingTokenMsg}</p>
            </div>
          </div>
        ) : (
          body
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
  serverBaseUrl = '',
  getAuthHeaders,
  token,
  onSelectDoc,
  onOpenDoc,
  onCloseDoc,
  onClosePane,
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
  /** Paper 双语阅读模式切换时上抛（用于宿主放宽文档区宽度）；签名 (wide: boolean) => void */
  onDocWideChange = null,
}) {
  const ids = useMemo(() => (Array.isArray(openDocIds) ? openDocIds : []), [openDocIds]);
  // #2 文档面板懒挂载：只挂载「当前活动 + 曾经被切到过」的文档 session，避免一次性
  // 把所有打开文档都挂起来（每个都拉 snapshot + 开 Yjs websocket）。切到某 tab 才挂载，
  // 之后保持挂载（再切回即时，不重拉）。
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
  const [treeSidebarOpen, setTreeSidebarOpen] = useState(false);
  const [tabsScrollOverflowing, setTabsScrollOverflowing] = useState(false);
  /** 文档区内向下滚 → tab 收矮；向上滚 → 还原。切会话/换文档时回正常状态。 */
  const [tabsCollapsed, setTabsCollapsed] = useState(false);
  /** collapsed 状态下 paper 胶囊左对齐 active tab 左边的像素偏移；null = 未测量/不适用 */
  const [paperHeaderLeftPx, setPaperHeaderLeftPx] = useState(null);
  const [flowdocToast, setFlowdocToast] = useState({ isOpen: false, message: '', type: 'info' });
  const [textPresetMenuPos, setTextPresetMenuPos] = useState(null);
  const textPresetMenuRef = useRef(null);
  /** 顶部 tab 右键菜单：null 或 {docId, label, x, y}（视口坐标，已 clamp） */
  const [tabCtxMenu, setTabCtxMenu] = useState(null);
  const tabCtxMenuRef = useRef(null);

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
    if (!tabsCollapsed || ids.length <= 1) {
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
  }, [tabsCollapsed, activeDocId, ids, tabsScrollOverflowing]);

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

  const handleDocStackContextMenu = useCallback((e) => {
    if (e.target.closest('.cowriter-doc-pane-footer')) return;
    e.preventDefault();
    const { x, y } = clampCowriterTextPresetMenuPos(e.clientX, e.clientY);
    setTextPresetMenuPos({ x, y });
  }, []);

  const handleTabContextMenu = useCallback((docId, payload) => {
    if (!docId) return;
    const rect = payload?.rect;
    if (!rect) return;
    const label = String(payload?.label || '').trim() || docId;
    const pad = 8;
    const menuW = 200;
    const menuH = 132;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 800;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 600;
    /** 菜单贴着 tab 左缘向右错开 18px、底缘下方 4px 开口；溢出视口时往里 clamp */
    const x = Math.min(Math.max(pad, rect.left + 18), vw - menuW - pad);
    const y = Math.min(Math.max(pad, rect.bottom + 4), vh - menuH - pad);
    setTabCtxMenu({ docId, label, x, y });
  }, []);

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

  useEffect(() => {
    const handleFlowdocToast = (event) => {
      const detail = event?.detail || {};
      const message = typeof detail.message === 'string' ? detail.message : '';
      if (!message) return;
      const type = typeof detail.type === 'string' ? detail.type : 'info';
      setFlowdocToast({ isOpen: true, message, type });
    };
    window.addEventListener('flowdoc-toast', handleFlowdocToast);
    return () => window.removeEventListener('flowdoc-toast', handleFlowdocToast);
  }, []);

  const dismissFlowdocToast = useCallback(() => {
    setFlowdocToast((t) => ({ ...t, isOpen: false }));
  }, []);

  const treeBase = flowdocTxBase(serverBaseUrl);
  const paneTreeManager = useMemo(
    () =>
      new DocTreeManager({
        getAuthHeaders,
        getConversationId: () => String(conversationId || '').trim(),
        baseUrl: treeBase,
      }),
    [getAuthHeaders, conversationId, treeBase],
  );

  const openDocFromTree = useCallback(
    (docId, e) => {
      const doc = typeof docId === 'string' ? docId.trim() : '';
      if (!doc) return;
      const keepTreeOpen = flowDocTreeClickKeepsSidebarOpen(e);
      if (typeof onOpenDoc === 'function') {
        onOpenDoc(doc);
      } else if (ids.includes(doc)) {
        onSelectDoc?.(doc);
      } else {
        return;
      }
      if (!keepTreeOpen) setTreeSidebarOpen(false);
    },
    [onOpenDoc, onSelectDoc, ids],
  );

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

  const docTabsTrack = (
    <div className="cowriter-doc-tabs-track" ref={tabsTrackRef}>
      {!hideInlineTreeUI ? (
        <LeftPaneLeadControls
          mode={layoutMode}
          onSelectMode={onSelectLayoutMode}
          activeModes={activeLayoutModes}
          catalogMode="tree"
          onToggleTree={() => setTreeSidebarOpen((v) => !v)}
          treeOpen={treeSidebarOpen}
          treeAriaControls="cowriter-flowdoc-tree-panel"
        />
      ) : null}
      {ids.length > 1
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
            />
          ))
        : null}
    </div>
  );

  return (
    <aside
      ref={paneRef}
      className={`cowriter-doc-pane${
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
    >
      {!hideInlineTreeUI ? (
        <CowriterFlowDocTreeSidebar
          open={treeSidebarOpen}
          onClose={() => setTreeSidebarOpen(false)}
          treeManager={paneTreeManager}
          activeDocId={activeDocId}
          openDocIds={ids}
          onOpenDocument={openDocFromTree}
        />
      ) : null}
      <div className="cowriter-doc-floating-bar">
        <div
          className={`cowriter-doc-paper-header-center${
            ids.length > 1 ? ' cowriter-doc-paper-header-center--with-tabs' : ''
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
            className="cowriter-doc-pane-close"
            onClick={onClosePane}
            title="收起文档面板（恢复单列聊天）"
            aria-label="收起文档面板"
          >
            <X size={16} strokeWidth={2} aria-hidden />
          </button>
        </div>
      </div>
      <div className="cowriter-doc-pane-stack" onContextMenu={handleDocStackContextMenu}>
        {ids.map((docId) => {
          // 懒挂载：未被切到过的文档先占位不挂载（不拉 snapshot/不开 websocket）
          if (docId !== activeDocId && !activatedDocIds.has(docId)) {
            return (
              <div
                key={docId}
                className="cowriter-doc-session-layer"
                role="tabpanel"
                aria-labelledby={`cowriter-tab-${docId}`}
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
              pendingSubdocTab &&
              String(pendingSubdocTab.anchorId || '').trim() === String(docId).trim()
                ? String(pendingSubdocTab.subdocId || '').trim()
                : null
            }
            onConsumedPendingSubdocTab={onConsumePendingSubdocTab}
            onCowriterOpenDoc={onOpenDoc}
            chromeTextPreset={chromeTextPreset}
            openDocCount={ids.length}
            paperViewModeTogglePlacement={paperViewModeTogglePlacement}
            paperHeaderSlotId={cowriterPaperHeaderSlotId}
            localDraftMarkdown={localDraftMarkdownByDocId[docId] ?? ''}
            collabUser={collabUser}
            coreApi={coreApi}
            onPickSelectionAsChatRef={onPickSelectionAsChatRef}
            onDocWideChange={handleDocWide}
          />
          );
        })}
      </div>
      <FlowDocToast
        isOpen={flowdocToast.isOpen}
        message={flowdocToast.message}
        type={flowdocToast.type}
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
                disabled={!FLOWDOC_WEB_ORIGIN}
                onClick={() => {
                  const did = tabCtxMenu.docId;
                  setTabCtxMenu(null);
                  if (!did || !FLOWDOC_WEB_ORIGIN) return;
                  const url = `${FLOWDOC_WEB_ORIGIN}/${did}`;
                  if (coreApi && typeof coreApi.openExternal === 'function') {
                    void coreApi.openExternal(url);
                  } else {
                    window.open(url, '_blank', 'noopener,noreferrer');
                  }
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
    </aside>
  );
}
