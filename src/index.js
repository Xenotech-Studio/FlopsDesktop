import React, { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Copy, RefreshCw, ChevronDown, ChevronRight } from "lucide-react";
import { markdownToYDocSnapshot } from "./flowdoc-editor-core/markdownToYDocSnapshot.js";
import DocumentBlockEditor from "./flowdoc-editor-core/DocumentBlockEditor.jsx";
import "./app.css";
import changelogData from "./changelog.json";

const DEFAULT_SERVER_URL = "http://flops.xenotech.studio/";
const LAST_LAUNCHED_VERSION_KEY = "flops-desktop-last-launched-version";

/** 比较版本号 a、b（x.y.z），返回 1 表示 a > b，-1 表示 a < b，0 表示相等 */
function compareVersions(a, b) {
  const parts = (v) => String(v || "").split(".").map((n) => parseInt(n, 10) || 0);
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const na = pa[i] ?? 0;
    const nb = pb[i] ?? 0;
    if (na > nb) return 1;
    if (na < nb) return -1;
  }
  return 0;
}

/** 从模型 ID 推断供应商（用于 allowlist 分组折叠） */
function getProviderFromModelId(modelId) {
  if (!modelId || typeof modelId !== "string") return "其他";
  const id = String(modelId).trim();
  if (id.startsWith("openrouter/")) return "OpenRouter";
  if (id.startsWith("minimax/")) return "MiniMax";
  if (id.startsWith("dashscope/")) return "DashScope（Qwen 直连）";
  if (id.startsWith("boundlessai/")) return "BoundlessAI";
  return "其他";
}
const ALLOWLIST_PROVIDER_ORDER = ["OpenRouter", "MiniMax", "DashScope（Qwen 直连）", "BoundlessAI", "其他"];

function groupModelsByProvider(allModels) {
  const groups = {};
  for (const [label, modelId] of Object.entries(allModels || {})) {
    const p = getProviderFromModelId(modelId);
    if (!groups[p]) groups[p] = [];
    groups[p].push([label, modelId]);
  }
  return groups;
}

/** 执行端 capability 与友好名称（与 runtime 上报一致） */
const EXECUTOR_CAPABILITY_LABELS = {
  "executor.command.exec": "执行命令",
  "executor.files.list": "列出文件",
  "executor.files.read": "读取文件",
  "executor.project.run_summary": "项目运行摘要",
  "executor.cursor.agent": "Cursor Agent",
};
function getExecutorCapabilityLabel(cap) {
  return EXECUTOR_CAPABILITY_LABELS[cap] || cap;
}

function ExpandableResult({ text, maxLines = 3, forceExpanded = false, suppressToggle = false }) {
  const [expanded, setExpanded] = useState(false);
  const lineCount = String(text || "").split("\n").length;
  const shouldCollapse = !forceExpanded && (lineCount > maxLines || String(text || "").length > 220);
  const isCollapsed = shouldCollapse && !expanded;
  const showToggle = shouldCollapse && !suppressToggle;

  return (
    <div className="expandable-result">
      <div className={`expandable-result-text${isCollapsed ? " is-collapsed" : ""}`}>
        {text}
      </div>
      {showToggle ? (
        <button type="button" onClick={() => setExpanded((v) => !v)} className="expandable-toggle">
          {expanded ? "收起" : "展开"}
        </button>
      ) : null}
    </div>
  );
}

function DocumentBlockWrap({ block }) {
  const [editable, setEditable] = useState(false);
  const [copied, setCopied] = useState(false);
  const [hasEditSinceSave, setHasEditSinceSave] = useState(false);
  const markdownSource = String(block.content || "");

  async function handleCopyMarkdown(e) {
    e.preventDefault();
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(markdownSource);
      } else {
        const textarea = document.createElement("textarea");
        textarea.value = markdownSource;
        textarea.setAttribute("readonly", "");
        textarea.style.position = "absolute";
        textarea.style.left = "-9999px";
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand("copy");
        document.body.removeChild(textarea);
      }
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch (_e) {}
  }

  return (
    <div className="document-block-wrap">
      <div className="document-block-label">
        {block.in_progress ? "FlowDoc 文档块（生成中…）" : "FlowDoc 文档块"}
        {block.doc_id ? ` · ${block.doc_id}` : ""}
        <label className="document-block-editable-toggle">
          <input
            type="checkbox"
            checked={editable}
            onChange={(e) => setEditable(e.target.checked)}
            disabled={!!block.in_progress}
          />
          可编辑
        </label>
      </div>
      <div className="document-block-content">
        <DocumentBlockEditor
          content={block.content || ""}
          docId={block.doc_id}
          editable={editable && !block.in_progress}
          onEdit={() => setHasEditSinceSave(true)}
        />
      </div>
      <div className="document-block-status">
        <span>
          {block.in_progress
            ? "文档生成中。。。"
            : block.saved_snapshot_id && hasEditSinceSave
              ? "文档已编辑"
              : "文档已保存"}
        </span>
        <button
          type="button"
          className={`document-block-copy-btn ${copied ? "copied" : ""}`}
          onClick={handleCopyMarkdown}
          title="复制 Markdown 源码"
          aria-label="复制 Markdown 源码"
        >
          <Copy size={14} />
          {copied ? <span className="document-block-copy-feedback">已复制</span> : null}
        </button>
      </div>
    </div>
  );
}

function MarkdownContent({ text, showCopyButton = false, showRegenerateButton = false, onRegenerate, regenerateDisabled = false }) {
  const [copied, setCopied] = useState(false);
  const markdownSource = String(text || "");

  async function handleCopyMarkdown() {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(markdownSource);
      } else {
        const textarea = document.createElement("textarea");
        textarea.value = markdownSource;
        textarea.setAttribute("readonly", "");
        textarea.style.position = "absolute";
        textarea.style.left = "-9999px";
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand("copy");
        document.body.removeChild(textarea);
      }
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch (_e) {
      // Keep UI silent if copy fails.
    }
  }

  const showToolbar = showCopyButton || (showRegenerateButton && typeof onRegenerate === "function");

  return (
    <div className={`markdown-content-wrap${showToolbar ? " has-copy-at-end" : ""}`}>
      <div className="markdown-content">
        <ReactMarkdown remarkPlugins={[remarkGfm]}>{markdownSource}</ReactMarkdown>
      </div>
      {showToolbar ? (
        <div className="markdown-content-toolbar markdown-content-toolbar-end">
          {showRegenerateButton && typeof onRegenerate === "function" ? (
            <button
              type="button"
              className="markdown-regenerate-btn"
              onClick={onRegenerate}
              disabled={regenerateDisabled}
              title="重新回答"
              aria-label="重新回答"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/>
                <path d="M3 3v5h5"/>
              </svg>
            </button>
          ) : null}
          {showCopyButton ? (
            <button
              type="button"
              className="markdown-copy-btn"
              onClick={handleCopyMarkdown}
              title={copied ? "已复制" : "复制"}
              aria-label={copied ? "已复制" : "复制"}
            >
              {copied ? (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <polyline points="20 6 9 17 4 12"/>
                </svg>
              ) : (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <rect x="9" y="9" width="13" height="13" rx="2" ry="2"/>
                  <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
                </svg>
              )}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function App() {
  const coreApi = window.flopsCore;
  const [activeTab, setActiveTab] = useState("chat");
  const [serverBaseUrl, setServerBaseUrl] = useState(DEFAULT_SERVER_URL);
  const [userId, setUserId] = useState("");
  const [password, setPassword] = useState("");
  const [session, setSession] = useState(null);
  const [conversationId, setConversationId] = useState("");
  const [messageInput, setMessageInput] = useState("");
  const [messages, setMessages] = useState([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [streamingText, setStreamingText] = useState("");
  const [currentAssistantBlocks, setCurrentAssistantBlocks] = useState([]);
  const [streamStatus, setStreamStatus] = useState("");
  const [runtimeInfo, setRuntimeInfo] = useState(null);
  const [runtimeCtlLoading, setRuntimeCtlLoading] = useState(false);
  const [startupSetting, setStartupSetting] = useState({ supported: false, enabled: false });
  const [startupCtlLoading, setStartupCtlLoading] = useState(false);
  const [windowCloseBehavior, setWindowCloseBehavior] = useState({ destroyWindowOnClose: true });
  const [windowCloseCtlLoading, setWindowCloseCtlLoading] = useState(false);
  const [appIcon, setAppIcon] = useState({ appIcon: "tray-icon" });
  const [appIconOptions, setAppIconOptions] = useState([]);
  const [appIconCtlLoading, setAppIconCtlLoading] = useState(false);
  const [pendingAttachments, setPendingAttachments] = useState([]);
  const [availableModels, setAvailableModels] = useState({});
  const [modelPriceReference, setModelPriceReference] = useState({});
  const [selectedModel, setSelectedModel] = useState("");
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [showModelPriceInDropdown, setShowModelPriceInDropdown] = useState(true);
  const [submittingSafetyReviewId, setSubmittingSafetyReviewId] = useState("");
  /** 工具卡片展示状态：key -> 'collapsed' | 'preview' | 'full' */
  const [toolCardViewMode, setToolCardViewMode] = useState({});
  /** 当底部展开行滚出视口时，在可见区底部显示粘性折叠按钮：key -> true */
  const [stickyExpandVisibleByKey, setStickyExpandVisibleByKey] = useState({});
  /** 本次窗口内已打开的对话（tab 行）；会持久化，下次启动后首次出现新 tab 时合并到右侧 */
  const [conversationList, setConversationList] = useState([]);
  /** 历史对话下拉的完整列表（打开下拉时从服务端拉取） */
  const [historyList, setHistoryList] = useState([]);
  /** 上次持久化的「已打开」对话（打开历史时从主进程读取，用于显示灰色 is-open） */
  const [persistedOpenConversations, setPersistedOpenConversations] = useState([]);
  const [historyDropdownOpen, setHistoryDropdownOpen] = useState(false);
  /** 聊天区 header tab 右键菜单：{ id, x, y } 或 null */
  const [tabContextMenu, setTabContextMenu] = useState(null);
  /** 设置页：模型 allowlist 全量数据（all_models, allowlist_ids, model_price_reference） */
  const [modelConfigForSettings, setModelConfigForSettings] = useState(null);
  /** 设置页：当前勾选的模型 ID 列表（本地编辑态） */
  const [allowlistSelectedIds, setAllowlistSelectedIds] = useState([]);
  const [allowlistSaveError, setAllowlistSaveError] = useState("");
  const [allowlistProvidersExpanded, setAllowlistProvidersExpanded] = useState(() => ({
    OpenRouter: true,
    MiniMax: true,
    "DashScope（Qwen 直连）": true,
    BoundlessAI: false,
    "其他": true,
  }));
  const [activeSettingsSection, setActiveSettingsSection] = useState("models");
  /** Executor 配置：默认工作区、允许工作区外路径 */
  const [executorConfigState, setExecutorConfigState] = useState(null);
  const [executorConfigLoading, setExecutorConfigLoading] = useState(false);
  const [executorWorkspaceRoot, setExecutorWorkspaceRoot] = useState("");
  const [executorAllowOutside, setExecutorAllowOutside] = useState(false);
  const [executorConfigSaveLoading, setExecutorConfigSaveLoading] = useState(false);
  const [executorConfigSaveError, setExecutorConfigSaveError] = useState("");
  /** 应用更新：当前版本、检查状态、新版本号、下载进度、是否已下载完成、错误信息 */
  const [appVersion, setAppVersion] = useState("");
  const [updateStatus, setUpdateStatus] = useState("idle"); // idle | checking | available | downloading | downloaded | error
  const [updateNewVersion, setUpdateNewVersion] = useState("");
  const [updateProgress, setUpdateProgress] = useState(0);
  const [updateError, setUpdateError] = useState("");
  const [versionHistory, setVersionHistory] = useState([]);
  const [versionHistoryLoading, setVersionHistoryLoading] = useState(false);
  const [versionHistoryError, setVersionHistoryError] = useState("");
  const [downloadingVersion, setDownloadingVersion] = useState("");
  const [downloadingPercent, setDownloadingPercent] = useState(0);
  const [versionHistoryExpanded, setVersionHistoryExpanded] = useState(false);
  /** 展开更新说明的版本号，null 表示都折叠 */
  const [expandedChangelogVersion, setExpandedChangelogVersion] = useState(null);
  /** 欢迎弹窗：检测到版本变化（升级/降级）时展示；或从历史版本双击更新说明打开 */
  const [welcomeDialogOpen, setWelcomeDialogOpen] = useState(false);
  const [welcomeDialogKind, setWelcomeDialogKind] = useState("upgrade"); // 'upgrade' | 'downgrade'
  const [welcomeDialogPrevVersion, setWelcomeDialogPrevVersion] = useState("");
  const [welcomeDialogDisplayVersion, setWelcomeDialogDisplayVersion] = useState(""); // 弹窗中展示的版本（changelog）
  const [welcomeDialogFromDoubleClick, setWelcomeDialogFromDoubleClick] = useState(false);
  const currentStreamAbortRef = useRef(null);
  const manualStopRef = useRef(false);
  const attachmentInputRef = useRef(null);
  const modelMenuRef = useRef(null);
  const historyDropdownRef = useRef(null);
  const tabContextMenuRef = useRef(null);
  const hasMergedPersistedOpenRef = useRef(false);
  const chatBottomRef = useRef(null);
  /** 默认工作区防抖保存：用 ref 存最新输入，避免闭包拿到旧值 */
  const executorWorkspaceRootRef = useRef("");
  const executorConfigStateRef = useRef(null);
  const executorConfigSaveLoadingRef = useRef(false);
  const executorSaveDebounceRef = useRef(null);

  const canSend = useMemo(
    () => Boolean(session && messageInput.trim() && !loading),
    [session, messageInput, loading],
  );

  // 说话（流式）时自动滚动到底部；新消息时也滚到底部
  useEffect(() => {
    chatBottomRef.current?.scrollIntoView({ behavior: "auto", block: "end" });
  }, [loading, streamingText, currentAssistantBlocks, messages.length]);

  const fallbackModelName = useMemo(() => {
    const candidates = [
      runtimeInfo?.chat?.model,
      runtimeInfo?.chat?.model_name,
      runtimeInfo?.model,
      runtimeInfo?.model_name,
      runtimeInfo?.executor?.model,
      runtimeInfo?.executor?.model_name,
      runtimeInfo?.runtime?.model,
      runtimeInfo?.runtime?.model_name,
    ];
    const found = candidates.find((value) => typeof value === "string" && value.trim());
    return found ? found.trim() : "current-backend-model";
  }, [runtimeInfo]);

  const effectiveModelOptions = useMemo(() => {
    const entries = Object.entries(availableModels);
    if (entries.length > 0) {
      return entries
        .filter(([, modelId]) => typeof modelId === "string" && modelId.trim())
        .map(([label, modelId]) => ({
          label: label || modelId,
          value: modelId.trim(),
        }));
    }
    return [{ label: fallbackModelName, value: fallbackModelName }];
  }, [availableModels, fallbackModelName]);

  const selectedModelLabel = useMemo(() => {
    const matched = effectiveModelOptions.find((item) => item.value === selectedModel);
    if (matched) {
      return matched.label;
    }
    return selectedModel || fallbackModelName;
  }, [effectiveModelOptions, selectedModel, fallbackModelName]);

  const runtimeUp = useMemo(() => {
    if (!runtimeInfo) {
      return false;
    }
    if (typeof runtimeInfo.runtime_up === "boolean") {
      return runtimeInfo.runtime_up;
    }
    // Backward compatibility: older runtime info payloads may only expose `ok`.
    if (typeof runtimeInfo.ok === "boolean") {
      return runtimeInfo.ok;
    }
    return false;
  }, [runtimeInfo]);

  const changelogByVersion = useMemo(() => {
    const map = {};
    if (Array.isArray(changelogData)) {
      for (const entry of changelogData) {
        if (entry && entry.version) map[String(entry.version)] = entry;
      }
    }
    return map;
  }, [changelogData]);

  useEffect(() => {
    function handleDocumentPointerDown(event) {
      if (modelMenuRef.current && !modelMenuRef.current.contains(event.target)) {
        setModelMenuOpen(false);
      }
      if (historyDropdownRef.current && !historyDropdownRef.current.contains(event.target)) {
        setHistoryDropdownOpen(false);
      }
      if (tabContextMenuRef.current && !tabContextMenuRef.current.contains(event.target)) {
        setTabContextMenu(null);
      }
    }
    document.addEventListener("mousedown", handleDocumentPointerDown);
    return () => {
      document.removeEventListener("mousedown", handleDocumentPointerDown);
    };
  }, []);

  useEffect(() => {
    if (!session || !coreApi || typeof coreApi.getModelConfig !== "function") {
      setAvailableModels({});
      setSelectedModel("");
      setModelMenuOpen(false);
      return;
    }

    coreApi
      .getModelConfig()
      .then((res) => {
        const rawMap = res?.available_models;
        const normalizedMap =
          rawMap && typeof rawMap === "object" && !Array.isArray(rawMap)
            ? Object.fromEntries(
                Object.entries(rawMap)
                  .filter(([label, modelId]) => typeof label === "string" && typeof modelId === "string")
                  .map(([label, modelId]) => [label.trim(), modelId.trim()])
                  .filter(([label, modelId]) => label && modelId),
              )
            : {};
        const firstModel = Object.values(normalizedMap)[0] || fallbackModelName;
        setAvailableModels(normalizedMap);
        setModelPriceReference(res?.model_price_reference && typeof res.model_price_reference === "object" ? res.model_price_reference : {});
        setSelectedModel(
          (typeof res?.selected_model === "string" && res.selected_model.trim()) ||
            firstModel,
        );
      })
      .catch((e) => setError(e.message || String(e)));
  }, [session, coreApi, fallbackModelName]);

  /** 从主进程 settings.json 加载「是否在模型下拉框显示价格」 */
  useEffect(() => {
    if (!coreApi || typeof coreApi.getShowModelPriceInDropdown !== "function") return;
    coreApi
      .getShowModelPriceInDropdown()
      .then((res) => {
        if (res && typeof res.showModelPriceInDropdown === "boolean") {
          setShowModelPriceInDropdown(res.showModelPriceInDropdown);
        }
      })
      .catch(() => {});
  }, [coreApi]);

  /** 设置页：进入时拉取 allowlist 全量数据 */
  useEffect(() => {
    if (activeTab !== "settings" || !session || !coreApi || typeof coreApi.getModelConfig !== "function") {
      return;
    }
    setAllowlistSaveError("");
    coreApi
      .getModelConfig()
      .then((res) => {
        const allModels = res?.all_models && typeof res.all_models === "object" ? res.all_models : {};
        const ids = Array.isArray(res?.allowlist_ids) ? res.allowlist_ids : [];
        setModelConfigForSettings({
          all_models: allModels,
          allowlist_ids: ids,
          model_price_reference: res?.model_price_reference || {},
        });
        setAllowlistSelectedIds(ids);
      })
      .catch((e) => {
        setModelConfigForSettings(null);
        setAllowlistSelectedIds([]);
        setAllowlistSaveError(e?.message || String(e));
      });
  }, [activeTab, session, coreApi]);

  /** 仅在下拉打开时拉取，用于「历史对话」下拉列表，不参与 tab 行 */
  async function loadHistoryList() {
    if (!coreApi || typeof coreApi.listConversations !== "function" || !session) return;
    try {
      const res = await coreApi.listConversations();
      const list = res?.conversations && Array.isArray(res.conversations) ? res.conversations : [];
      setHistoryList(
        list.map((c) => ({
          id: c.id,
          title: c.title || "新对话",
          updated_at: c.updated_at,
        })),
      );
    } catch (_e) {
      setHistoryList([]);
    }
  }

  /** 从服务器删除对话（对话对象及全部记录），并刷新历史与已打开列表 */
  async function handleDeleteConversation(id) {
    if (!id || !coreApi || typeof coreApi.deleteConversation !== "function") return;
    try {
      await coreApi.deleteConversation(id);
      setHistoryList((prev) => prev.filter((c) => c.id !== id));
      setConversationList((prev) => prev.filter((c) => c.id !== id));
      if (conversationId === id) {
        const remaining = conversationList.filter((c) => c.id !== id);
        if (remaining.length > 0) {
          switchToConversation(remaining[0].id);
        } else {
          setConversationId("");
          setMessages([]);
          setStreamingText("");
          setCurrentAssistantBlocks([]);
          setStreamStatus("");
        }
      }
    } catch (e) {
      setError(e.message || String(e));
    }
  }

  useEffect(() => {
    if (historyDropdownOpen && session) {
      loadHistoryList();
      if (coreApi && typeof coreApi.getOpenConversations === "function") {
        coreApi.getOpenConversations().then(setPersistedOpenConversations).catch(() => setPersistedOpenConversations([]));
      } else {
        setPersistedOpenConversations([]);
      }
    }
  }, [historyDropdownOpen]);

  /** 持久化已打开对话列表到主进程 userData（关窗口后下次可合并到新 tab 右侧） */
  useEffect(() => {
    if (!session || conversationList.length === 0 || !coreApi || typeof coreApi.setOpenConversations !== "function")
      return;
    if (conversationList.length === 1 && !hasMergedPersistedOpenRef.current) return;
    coreApi.setOpenConversations(conversationList).catch(() => {});
  }, [session, conversationList, coreApi]);

  /** 首次出现「本窗口内的新 tab」后，把上次持久化的已打开对话合并到当前列表右侧 */
  useEffect(() => {
    if (conversationList.length < 1 || hasMergedPersistedOpenRef.current) return;
    hasMergedPersistedOpenRef.current = true;
    if (!coreApi || typeof coreApi.getOpenConversations !== "function") return;
    coreApi
      .getOpenConversations()
      .then((stored) => {
        if (!Array.isArray(stored) || stored.length === 0) return;
        setConversationList((prev) => {
          const ids = new Set(prev.map((c) => c.id));
          const toAppend = stored.filter((p) => p && p.id && !ids.has(p.id));
          if (toAppend.length === 0) return prev;
          return [...prev, ...toAppend];
        });
      })
      .catch(() => {});
  }, [conversationList.length, coreApi]);

  /** 当工具卡片底部展开行滚出视口时，显示粘性折叠按钮 */
  useEffect(() => {
    const els = document.querySelectorAll(".tool-card-expand-row[data-card-key]");
    if (els.length === 0) return;
    const observer = new IntersectionObserver(
      (entries) => {
        setStickyExpandVisibleByKey((prev) => {
          const next = { ...prev };
          entries.forEach((entry) => {
            const k = entry.target.dataset.cardKey;
            if (k != null) next[k] = !entry.isIntersecting;
          });
          return next;
        });
      },
      { root: null, rootMargin: "0px", threshold: 0 }
    );
    els.forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [messages, currentAssistantBlocks, toolCardViewMode]);

  /** 从服务端存的 "Message metadata (not user speech): sent_at=...; ..." 系统消息里解析出 metadata，供下一条 user 使用 */
  function parseMessageMetadataFromSystemContent(content) {
    if (!content || typeof content !== "string") return null;
    const sentAtMatch = content.match(/sent_at=([^;\s]+)/);
    if (!sentAtMatch) return null;
    const meta = { timestamp: sentAtMatch[1] };
    const deviceIdMatch = content.match(/device_id=([^;\s]+)/);
    if (deviceIdMatch && deviceIdMatch[1] !== "null" && deviceIdMatch[1] !== "undefined")
      meta.device_id = deviceIdMatch[1];
    return meta;
  }

  function serverMessageToLocal(msg, inheritedMetadata) {
    if (!msg || typeof msg.role !== "string") return null;
    const role = msg.role;
    const content = typeof msg.content === "string" ? msg.content : "";
    if (role === "system") return null;
    if (role === "user") {
      const metadata = inheritedMetadata || msg.metadata || null;
      return { role: "user", content, metadata };
    }
    if (role === "assistant") {
      return { role: "assistant", content, blocks: [{ type: "text", content }] };
    }
    return null;
  }

  /** 从单条 tool 消息解析 result（content 常为 JSON 字符串） */
  function parseToolMessageResult(msg) {
    if (!msg || msg.role !== "tool") return null;
    const raw = typeof msg.content === "string" ? msg.content : "";
    if (!raw.trim()) return null;
    try {
      return JSON.parse(raw);
    } catch (_) {
      return raw;
    }
  }

  /** 将 [start_doc_recording, text..., stop_doc_recording] 合并为一个 document_block；未结束时也合并为一条（in_progress） */
  function mergeDocumentBlocks(blocks) {
    if (!blocks || blocks.length === 0) return blocks;
    const out = [];
    let i = 0;
    while (i < blocks.length) {
      const b = blocks[i];
      if (b.type === "tool" && b.tool_name === "start_doc_recording") {
        const startBlock = b;
        let docId = null;
        try {
          const res = startBlock.result && typeof startBlock.result === "object" ? startBlock.result : {};
          docId = res.doc_id || null;
        } catch (_) {}
        const textParts = [];
        let j = i + 1;
        let endBlock = null;
        while (j < blocks.length) {
          const next = blocks[j];
          if (next.type === "text") {
            textParts.push(next.content || "");
            j++;
          } else if (next.type === "tool" && next.tool_name === "stop_doc_recording") {
            endBlock = next;
            j++;
            break;
          } else {
            break;
          }
        }
        const content = textParts.join("\n\n").trim();
        const savedSnapshotId = endBlock?.result && typeof endBlock.result === "object" ? endBlock.result.snapshot_id : null;
        out.push({
          type: "document_block",
          doc_id: docId,
          content,
          in_progress: !endBlock,
          start_result: startBlock.result,
          saved_snapshot_id: savedSnapshotId ?? null,
        });
        i = j;
        continue;
      }
      out.push(b);
      i++;
    }
    return out;
  }

  /** 将 Markdown 转为 Y.Doc 快照并 POST 到 FlowDoc（经 runtime 代理）。返回 { snapshot_id } 供前端检测增量修改。 */
  async function saveDocumentToFlowdoc(runtimeBaseUrl, docId, markdownContent) {
    if (!runtimeBaseUrl || !docId) return null;
    const snapshot = markdownToYDocSnapshot(markdownContent || "");
    const url = `${runtimeBaseUrl.replace(/\/$/, "")}/v1/flowdoc/doc/${encodeURIComponent(docId)}/snapshot`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: snapshot,
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`FlowDoc 落盘失败 ${res.status}: ${errText}`);
    }
    const data = await res.json();
    return data?.snapshot_id ?? null;
  }

  /** 将服务端的一轮 assistant/tool 序列合并成一条本地 assistant（含 blocks：按顺序 text + tool 卡片） */
  function coalesceAssistantTurn(messages) {
    if (!messages || messages.length === 0) return null;
    const blocks = [];
    let fullContent = "";
    let i = 0;
    while (i < messages.length) {
      const msg = messages[i];
      if (msg.role === "assistant") {
        const raw = (msg.content != null ? String(msg.content) : "").trim();
        const text = raw || "";
        if (text) {
          blocks.push({ type: "text", content: text });
          fullContent += (fullContent ? "\n\n" : "") + text;
        }
        const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
        if (toolCalls.length > 0) {
          for (let j = 0; j < toolCalls.length; j++) {
            const tc = toolCalls[j];
            const fn = typeof tc === "object" && tc && tc.function ? tc.function : {};
            const name = (fn.name != null && fn.name !== "") ? fn.name : "unknown";
            const args = typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments != null ? fn.arguments : {});
            const toolMsg = messages[i + 1 + j];
            const result = toolMsg && toolMsg.role === "tool" ? parseToolMessageResult(toolMsg) : null;
            blocks.push({
              type: "tool",
              tool_name: name,
              status: "completed",
              arguments: args,
              result,
            });
          }
          i += 1 + toolCalls.length;
          continue;
        }
        i++;
      } else if (msg.role === "tool") {
        i++;
      } else {
        i++;
      }
    }
    if (blocks.length === 0) return null;
    const mergedBlocks = mergeDocumentBlocks(blocks);
    return {
      role: "assistant",
      content: fullContent || "(empty)",
      blocks: mergedBlocks,
    };
  }

  /** 把服务端消息列表转为本地列表：过滤 system；把 metadata 挂到 user 上；将 assistant+tool*+assistant 合并成一条带 blocks 的 assistant */
  function rawMessagesToLocal(rawMessages) {
    let pendingMetadata = null;
    const out = [];
    let assistantGroup = [];
    function flushAssistantGroup() {
      const one = coalesceAssistantTurn(assistantGroup);
      if (one) out.push(one);
      assistantGroup = [];
    }
    for (const msg of rawMessages || []) {
      if (!msg || typeof msg.role !== "string") continue;
      if (msg.role === "system") {
        const parsed = parseMessageMetadataFromSystemContent(msg.content);
        if (parsed) pendingMetadata = parsed;
        continue;
      }
      if (msg.role === "user") {
        flushAssistantGroup();
        const inherited = pendingMetadata;
        pendingMetadata = null;
        const local = serverMessageToLocal(msg, inherited);
        if (local) out.push(local);
        continue;
      }
      if (msg.role === "assistant" || msg.role === "tool") {
        assistantGroup.push(msg);
        continue;
      }
    }
    flushAssistantGroup();
    return out;
  }

  function formatMessageTime(isoString) {
    if (!isoString || typeof isoString !== "string") return "";
    try {
      const d = new Date(isoString);
      if (Number.isNaN(d.getTime())) return "";
      return d.toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" });
    } catch {
      return "";
    }
  }

  async function switchToConversation(id) {
    if (!id || !coreApi || typeof coreApi.getConversation !== "function") return;
    setHistoryDropdownOpen(false);
    setLoading(true);
    setError("");
    try {
      const res = await coreApi.getConversation(id);
      const conv = res?.conversation;
      const rawMessages = conv?.messages && Array.isArray(conv.messages) ? conv.messages : [];
      const localMessages = rawMessagesToLocal(rawMessages);
      setConversationId(id);
      setMessages(localMessages);
      setStreamingText("");
      setCurrentAssistantBlocks([]);
      setStreamStatus("");
      if (!conversationList.some((c) => c.id === id)) {
        setConversationList((prev) => {
          const has = prev.some((c) => c.id === id);
          if (has) return prev;
          return [{ id, title: conv?.title || "新对话", updated_at: conv?.updated_at || "" }, ...prev];
        });
      }
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setLoading(false);
    }
  }

  function closeConversationTab(id) {
    const nextList = conversationList.filter((c) => c.id !== id);
    setConversationList(nextList);
    if (conversationId === id && nextList.length > 0) {
      const currentIdx = conversationList.findIndex((c) => c.id === id);
      const newActive = nextList[Math.min(currentIdx, nextList.length - 1)] ?? nextList[0];
      switchToConversation(newActive.id);
    } else if (conversationId === id && nextList.length === 0) {
      setConversationId("");
      setMessages([]);
      setStreamingText("");
      setCurrentAssistantBlocks([]);
      setStreamStatus("");
    }
  }

  function withTimeout(promise, ms, message) {
    let timerId;
    const timeoutPromise = new Promise((_, reject) => {
      timerId = setTimeout(() => reject(new Error(message)), ms);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => {
      clearTimeout(timerId);
    });
  }

  async function streamChatMessage(payload, onEvent, signal) {
    if (!coreApi || !coreApi.runtimeBaseUrl) {
      throw new Error("Core bridge is not available");
    }
    const response = await fetch(`${coreApi.runtimeBaseUrl}/v1/chat/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal,
    });
    if (!response.ok) {
      let detail = `Runtime stream failed: ${response.status}`;
      try {
        const errorPayload = await response.json();
        if (errorPayload && errorPayload.error) {
          detail = errorPayload.error;
        }
      } catch (_e) {
        // Ignore parse error and use fallback message.
      }
      throw new Error(detail);
    }
    if (!response.body) {
      throw new Error("Runtime stream response has no body");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let shouldStop = false;
      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);

        const dataLine = frame
          .split("\n")
          .map((line) => line.trim())
          .find((line) => line.startsWith("data:"));
        if (dataLine) {
          const raw = dataLine.slice(5).trim();
          if (raw) {
            let parsed = null;
            try {
              parsed = JSON.parse(raw);
            } catch (_e) {
              // Ignore malformed frame only.
              parsed = null;
            }
            if (parsed) {
              // Do not swallow onEvent errors; let caller handle and render them.
              onEvent(parsed);
              if (parsed.done === true) {
                shouldStop = true;
                break;
              }
            }
          }
        }
        boundary = buffer.indexOf("\n\n");
      }
      if (shouldStop) {
        try {
          reader.cancel();
        } catch (_e) {
          // ignore cancel errors
        }
        break;
      }
    }
  }

  useEffect(() => {
    if (!coreApi || typeof coreApi.session !== "function") {
      setError("Core bridge is not available. Please restart Electron app.");
      return;
    }
    coreApi
      .session()
      .then((res) => {
        if (res && res.session) {
          setSession(res.session);
          setUserId(res.session.user_id || "");
          setServerBaseUrl(res.session.server_base_url || DEFAULT_SERVER_URL);
        }
      })
      .catch((e) => setError(e.message || String(e)));

    if (typeof coreApi.runtimeInfo === "function") {
      coreApi
        .runtimeInfo()
        .then((res) => setRuntimeInfo(res))
        .catch((e) => setError(e.message || String(e)));
      const timer = setInterval(() => {
        coreApi.runtimeInfo().then((res) => setRuntimeInfo(res)).catch(() => {});
      }, 8000);
      return () => clearInterval(timer);
    }
    return undefined;
  }, [coreApi]);

  useEffect(() => {
    if (!coreApi || typeof coreApi.startupGet !== "function") {
      return;
    }
    coreApi
      .startupGet()
      .then((res) => {
        setStartupSetting({
          supported: Boolean(res?.supported),
          enabled: Boolean(res?.enabled),
        });
      })
      .catch(() => {});
  }, [coreApi]);

  useEffect(() => {
    if (!coreApi || typeof coreApi.getWindowCloseBehavior !== "function") {
      return;
    }
    coreApi
      .getWindowCloseBehavior()
      .then((res) => {
        setWindowCloseBehavior({
          destroyWindowOnClose: typeof res?.destroyWindowOnClose === "boolean" ? res.destroyWindowOnClose : true,
        });
      })
      .catch(() => {});
  }, [coreApi]);

  useEffect(() => {
    if (!coreApi || typeof coreApi.getAppIcon !== "function" || typeof coreApi.getAppIconOptions !== "function") {
      return;
    }
    Promise.all([coreApi.getAppIcon(), coreApi.getAppIconOptions()])
      .then(([iconRes, optionsRes]) => {
        setAppIcon({ appIcon: typeof iconRes?.appIcon === "string" ? iconRes.appIcon : "tray-icon" });
        setAppIconOptions(Array.isArray(optionsRes) ? optionsRes : []);
      })
      .catch(() => {});
  }, [coreApi]);

  useEffect(() => {
    if (!coreApi || typeof coreApi.getAppVersion !== "function") return;
    coreApi.getAppVersion().then((v) => setAppVersion(String(v || ""))).catch(() => {});
  }, [coreApi]);

  useEffect(() => {
    if (!appVersion) return;
    try {
      const last = (typeof localStorage !== "undefined" && localStorage.getItem(LAST_LAUNCHED_VERSION_KEY)) || "";
      if (last !== appVersion) {
        const cmp = last ? compareVersions(last, appVersion) : -1; // 无上次记录视为「首次」，按升级展示欢迎 + changelog
        setWelcomeDialogPrevVersion(last || "");
        setWelcomeDialogKind(cmp > 0 ? "downgrade" : "upgrade");
        setWelcomeDialogDisplayVersion(appVersion);
        setWelcomeDialogFromDoubleClick(false);
        setWelcomeDialogOpen(true);
      }
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(LAST_LAUNCHED_VERSION_KEY, appVersion);
      }
    } catch (_e) {
      /* ignore */
    }
  }, [appVersion]);

  useEffect(() => {
    if (!coreApi?.onUpdateAvailable || typeof coreApi.onUpdateAvailable !== "function") return;
    const unAvail = coreApi.onUpdateAvailable((data) => {
      setUpdateNewVersion(data?.version || "");
      setUpdateStatus("available");
      setUpdateError("");
    });
    const unNotAvail = coreApi.onUpdateNotAvailable(() => {
      setUpdateStatus("up-to-date");
      setUpdateNewVersion("");
      setUpdateError("");
    });
    const unProgress = coreApi.onUpdateDownloadProgress((data) => {
      setUpdateStatus("downloading");
      const p = data?.percent ?? 0;
      setUpdateProgress(typeof p === "number" ? p : 0);
    });
    const unDownloaded = coreApi.onUpdateDownloaded(() => {
      setUpdateStatus("downloaded");
      setUpdateProgress(100);
    });
    const unError = coreApi.onUpdateError((data) => {
      setUpdateStatus("error");
      setUpdateError(data?.message || "检查更新失败");
    });
    return () => {
      [unAvail, unNotAvail, unProgress, unDownloaded, unError].forEach((fn) => typeof fn === "function" && fn());
    };
  }, [coreApi]);

  useEffect(() => {
    if (!coreApi?.onVersionDownloadProgress) return;
    const unsub = coreApi.onVersionDownloadProgress((data) => {
      if (data?.version) setDownloadingVersion(data.version);
      setDownloadingPercent(data?.percent ?? 0);
    });
    return () => typeof unsub === "function" && unsub();
  }, [coreApi]);

  useEffect(() => {
    if (!runtimeUp || !coreApi || typeof coreApi.getExecutorConfig !== "function") {
      return;
    }
    setExecutorConfigLoading(true);
    coreApi
      .getExecutorConfig()
      .then((res) => {
        setExecutorConfigState(res);
        const cfg = res?.config;
        if (cfg) {
          const ws = typeof cfg.workspace_root === "string" ? cfg.workspace_root : "";
          setExecutorWorkspaceRoot(ws);
          executorWorkspaceRootRef.current = ws;
          setExecutorAllowOutside(Boolean(cfg.allow_paths_outside_workspace));
        }
      })
      .catch(() => setExecutorConfigState(null))
      .finally(() => setExecutorConfigLoading(false));
  }, [coreApi, runtimeUp]);

  useEffect(() => {
    executorConfigStateRef.current = executorConfigState;
  }, [executorConfigState]);
  useEffect(() => {
    executorConfigSaveLoadingRef.current = executorConfigSaveLoading;
  }, [executorConfigSaveLoading]);

  async function handleLogin(event) {
    event.preventDefault();
    setError("");
    setLoading(true);
    try {
      if (!coreApi || typeof coreApi.login !== "function") {
        throw new Error("Core bridge is not available");
      }
      const result = await coreApi.login({
        user_id: userId,
        password,
        server_base_url: serverBaseUrl,
        device_name: "FlopsDesktopGUI",
      });
      setSession(result.session);
      setPassword("");
      setMessages([]);
      setConversationId("");
      if (typeof coreApi.runtimeInfo === "function") {
        const info = await coreApi.runtimeInfo();
        setRuntimeInfo(info);
      }
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setLoading(false);
    }
  }

  async function handleStartConversation() {
    setError("");
    setLoading(true);
    try {
      if (!coreApi || typeof coreApi.startConversation !== "function") {
        throw new Error("Core bridge is not available");
      }
      const result = await coreApi.startConversation();
      const newId = result?.conversation?.id;
      if (newId) {
        setConversationId(newId);
        setMessages([]);
        setConversationList((prev) => {
          if (prev.some((c) => c.id === newId)) return prev;
          return [{ id: newId, title: "新对话", updated_at: new Date().toISOString() }, ...prev];
        });
      }
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setLoading(false);
    }
  }

  async function handleSendMessage(event) {
    event.preventDefault();
    if (!canSend) {
      return;
    }
    const nextMessage = messageInput.trim();
    setMessageInput("");
    setError("");
    setLoading(true);
    setStreamingText("");
    setCurrentAssistantBlocks([]);
    setStreamStatus("thinking");
    setMessages((prev) => [
      ...prev,
      { role: "user", content: nextMessage, metadata: { timestamp: new Date().toISOString() } },
    ]);

    try {
      const abortController = new AbortController();
      currentStreamAbortRef.current = abortController;
      let finalText = "";
      let streamDone = false;
      let localAssistantBlocks = [];
      let saveDocDebounceTimer = null;
      let stopDocSavePromise = null;

      const syncBlocks = () => {
        setCurrentAssistantBlocks([...localAssistantBlocks]);
        finalText = localAssistantBlocks
          .filter((b) => b.type === "text")
          .map((b) => b.content)
          .join("");
        setStreamingText(finalText);
        // 流式阶段：有 document_block 且 in_progress 时，debounced 同步到 FlowDoc
        const merged = mergeDocumentBlocks(localAssistantBlocks);
        const docBlock = merged.find((b) => b.type === "document_block" && b.in_progress && b.doc_id);
        if (docBlock && docBlock.content !== undefined && coreApi?.runtimeBaseUrl) {
          if (saveDocDebounceTimer) clearTimeout(saveDocDebounceTimer);
          saveDocDebounceTimer = setTimeout(() => {
            saveDocDebounceTimer = null;
            saveDocumentToFlowdoc(coreApi.runtimeBaseUrl, docBlock.doc_id, docBlock.content).catch((err) =>
              console.warn("[FlowDoc] 流式同步失败:", err),
            );
          }, 600);
        }
      };

      const appendTextChunk = (chunk) => {
        if (!chunk) {
          return;
        }
        const last = localAssistantBlocks[localAssistantBlocks.length - 1];
        if (last && last.type === "text") {
          last.content += chunk;
        } else {
          localAssistantBlocks = [...localAssistantBlocks, { type: "text", content: chunk }];
        }
        syncBlocks();
      };

      const upsertToolBlock = (toolName, patch) => {
        const normalizedName = String(toolName || "unknown_tool");
        let updated = false;
        localAssistantBlocks = localAssistantBlocks.map((item) => {
          if (
            !updated &&
            item.type === "tool" &&
            item.tool_name === normalizedName &&
            item.status !== "completed"
          ) {
            updated = true;
            return { ...item, ...patch };
          }
          return item;
        });
        if (!updated) {
          localAssistantBlocks = [
            ...localAssistantBlocks,
            {
              type: "tool",
              tool_name: normalizedName,
              status: patch.status || "running",
              arguments: patch.arguments ?? "",
              result: patch.result ?? null,
            },
          ];
        }
        syncBlocks();
      };

      const findLastToolBlockByIndex = (index) => {
        for (let i = localAssistantBlocks.length - 1; i >= 0; i--) {
          if (localAssistantBlocks[i].type === "tool" && localAssistantBlocks[i].index === index) return i;
        }
        return -1;
      };

      const upsertToolBlockByIndex = (idx, name, patch) => {
        const i = findLastToolBlockByIndex(idx);
        const existingCompleted = i >= 0 && localAssistantBlocks[i].status === "completed";
        if (i >= 0 && !existingCompleted) {
          localAssistantBlocks[i] = { ...localAssistantBlocks[i], ...patch };
        } else {
          localAssistantBlocks = [
            ...localAssistantBlocks,
            { type: "tool", index: idx, tool_name: name || "", status: "pending", arguments: "", result: null, ...patch },
          ];
        }
        syncBlocks();
      };

      await withTimeout(
        streamChatMessage(
          {
            conversation_id: conversationId || undefined,
            message: nextMessage,
          },
          (eventPayload) => {
            if (eventPayload.conversation_id && !conversationId) {
              const cid = eventPayload.conversation_id;
              setConversationId(cid);
              setConversationList((prev) => {
                if (prev.some((c) => c.id === cid)) return prev;
                return [{ id: cid, title: "新对话", updated_at: new Date().toISOString() }, ...prev];
              });
            }
            if (eventPayload.type === "conversation_title" && typeof eventPayload.title === "string") {
              const cid = eventPayload.conversation_id || conversationId;
              if (cid) {
                setConversationList((prev) =>
                  prev.map((c) => (c.id === cid ? { ...c, title: eventPayload.title } : c))
                );
              }
            }
            if (eventPayload.error) {
              throw new Error(eventPayload.error);
            }
            if (eventPayload.type === "thinking") {
              setStreamStatus("thinking");
            }
            if (eventPayload.type === "checking_tools") {
              setStreamStatus("checking_tools");
            }
            if (eventPayload.type === "tool_call_start") {
              const idx = eventPayload.index ?? 0;
              upsertToolBlockByIndex(idx, eventPayload.name, { tool_name: eventPayload.name || "", status: "pending", arguments: "", streaming_content: "" });
            }
            if (eventPayload.type === "tool_call_delta") {
              const idx = eventPayload.index ?? 0;
              const i = findLastToolBlockByIndex(idx);
              if (i >= 0) {
                localAssistantBlocks[i] = { ...localAssistantBlocks[i], arguments: (localAssistantBlocks[i].arguments || "") + (eventPayload.arguments_delta || "") };
                syncBlocks();
              }
            }
            if (eventPayload.type === "tool_call_ready") {
              const idx = eventPayload.index ?? 0;
              upsertToolBlockByIndex(idx, eventPayload.name, { tool_name: eventPayload.name || "", arguments: eventPayload.arguments ?? "{}", status: "waiting" });
            }
            if (eventPayload.type === "tool_call_executing") {
              const idx = eventPayload.index ?? 0;
              const i = findLastToolBlockByIndex(idx);
              if (i >= 0) {
                localAssistantBlocks[i] = { ...localAssistantBlocks[i], status: "running" };
                setStreamStatus("tool_running");
                syncBlocks();
              }
            }
            if (eventPayload.type === "tool_call_done") {
              const idx = eventPayload.index ?? 0;
              const i = findLastToolBlockByIndex(idx);
              if (i >= 0) {
                localAssistantBlocks[i] = { ...localAssistantBlocks[i], status: "completed" };
                setStreamStatus("tool_result");
                syncBlocks();
              }
            }
            if (eventPayload.type === "tool_start") {
              setStreamStatus("tool_running");
              if (typeof eventPayload.index === "number") {
                upsertToolBlockByIndex(eventPayload.index, eventPayload.tool_name, {
                  status: "running",
                  arguments: eventPayload.arguments ?? "",
                  streaming_content: "",
                });
              } else {
                upsertToolBlock(eventPayload.tool_name, {
                  status: "running",
                  arguments: eventPayload.arguments ?? "",
                  streaming_content: "",
                });
              }
            }
            if (eventPayload.type === "tool_stream") {
              const chunk = typeof eventPayload.chunk === "string" ? eventPayload.chunk : "";
              if (chunk) {
                setCurrentAssistantBlocks((prev) => {
                  const list = [...prev];
                  const toolName = eventPayload.tool_name || "local_cursor_agent";
                  for (let i = list.length - 1; i >= 0; i--) {
                    if (list[i].type === "tool" && list[i].tool_name === toolName && list[i].status === "running") {
                      const cur = list[i].streaming_content || "";
                      let next;
                      if (chunk.startsWith(cur)) {
                        next = chunk;
                      } else if (cur.endsWith(chunk) || chunk === cur) {
                        next = cur;
                      } else {
                        next = cur + chunk;
                      }
                      list[i] = { ...list[i], streaming_content: next };
                      break;
                    }
                  }
                  return list;
                });
              }
            }
            if (eventPayload.type === "safety_confirmation_required") {
              setStreamStatus("awaiting_safety_confirmation");
              upsertToolBlock(eventPayload.tool_name, {
                status: "awaiting_confirmation",
                arguments: eventPayload.command || eventPayload.arguments || "",
                review_id: eventPayload.review_id || "",
                conversation_id: eventPayload.conversation_id || conversationId || "",
                review: eventPayload.review || {},
                command: eventPayload.command || "",
                cwd: eventPayload.cwd || "",
              });
            }
            if (eventPayload.type === "tool_result_chunk") {
              const idx = eventPayload.index ?? 0;
              const stdoutAppend = eventPayload.stdout_append;
              const setObj = eventPayload.set;
              const i = findLastToolBlockByIndex(idx);
              if (i >= 0) {
                let result = localAssistantBlocks[i].result && typeof localAssistantBlocks[i].result === "object"
                  ? { ...localAssistantBlocks[i].result }
                  : {};
                if (typeof stdoutAppend === "string") {
                  result.stdout = (result.stdout || "") + stdoutAppend;
                }
                if (setObj != null && typeof setObj === "object") {
                  result = { ...result, ...setObj };
                }
                localAssistantBlocks[i] = { ...localAssistantBlocks[i], result };
                syncBlocks();
              }
            }
            if (eventPayload.type === "tool_result") {
              setStreamStatus("tool_result");
              if (typeof eventPayload.index === "number") {
                const i = findLastToolBlockByIndex(eventPayload.index);
                if (i >= 0) {
                  localAssistantBlocks[i] = { ...localAssistantBlocks[i], status: "completed", result: eventPayload.result };
                  syncBlocks();
                }
              } else {
                upsertToolBlock(eventPayload.tool_name, { status: "completed", result: eventPayload.result });
              }
              if (eventPayload.tool_name === "stop_doc_recording") {
                const docId = eventPayload.result?.doc_id;
                const startIdx = localAssistantBlocks.findIndex(
                  (b) => b.type === "tool" && b.tool_name === "start_doc_recording",
                );
                const textParts =
                  startIdx >= 0
                    ? localAssistantBlocks
                        .slice(startIdx + 1)
                        .filter((b) => b.type === "text")
                        .map((b) => b.content || "")
                    : [];
                const content = textParts.join("\n\n").trim();
                if (docId && coreApi?.runtimeBaseUrl) {
                  stopDocSavePromise = saveDocumentToFlowdoc(coreApi.runtimeBaseUrl, docId, content).catch((err) => {
                    console.warn("[FlowDoc] 文档落盘失败:", err);
                    return null;
                  });
                }
              }
            }
            if (typeof eventPayload.content === "string" && eventPayload.content.length > 0) {
              setStreamStatus("streaming_text");
              appendTextChunk(eventPayload.content);
            }
            if (eventPayload.done === true) {
              streamDone = true;
            }
          },
          abortController.signal,
        ),
        900000,
        "响应超时：已自动结束本轮请求，请重试。（含 Cursor 分析时建议留足 15 分钟）",
      );

      if (stopDocSavePromise) {
        const snapshotId = await stopDocSavePromise;
        if (snapshotId != null) {
          localAssistantBlocks = localAssistantBlocks.map((item) => {
            if (item.type === "tool" && item.tool_name === "stop_doc_recording") {
              return { ...item, result: { ...(item.result || {}), snapshot_id: snapshotId } };
            }
            return item;
          });
        }
      }

      if (streamDone || finalText.trim()) {
        setMessages((prev) => [
          ...prev,
          {
            role: "assistant",
            content: (finalText && finalText.trim()) || "(empty response)",
            blocks: mergeDocumentBlocks(localAssistantBlocks),
          },
        ]);
      }
      setStreamingText("");
      setCurrentAssistantBlocks([]);
      setStreamStatus("");
    } catch (e) {
      if (e?.name === "AbortError" && manualStopRef.current) {
        // Stop 按钮触发的中断：由 stop handler 接管 UI 收尾。
      } else {
        const message = e?.name === "AbortError" ? "已手动停止本轮执行。" : e.message || String(e);
        setError("");
        setMessages((prev) => [...prev, { role: "error", content: message }]);
        setStreamingText("");
        setCurrentAssistantBlocks([]);
        setStreamStatus("");
      }
    } finally {
      currentStreamAbortRef.current = null;
      manualStopRef.current = false;
      setSubmittingSafetyReviewId("");
      setLoading(false);
    }
  }

  /** 回退到第 (afterUserIndex+1) 条 user 消息处并重新生成该条 AI 回复 */
  async function handleRegenerate(afterUserIndex) {
    if (!conversationId || loading || !coreApi?.runtimeBaseUrl || afterUserIndex == null) {
      return;
    }
    setMessages((prev) => {
      let userCount = 0;
      let keepThroughIdx = -1;
      for (let i = 0; i < prev.length; i++) {
        if (prev[i].role === "user") {
          userCount++;
          if (userCount === afterUserIndex + 1) {
            keepThroughIdx = i;
            break;
          }
        }
      }
      if (keepThroughIdx < 0) return prev;
      return prev.slice(0, keepThroughIdx + 1);
    });
    setError("");
    setLoading(true);
    setStreamingText("");
    setCurrentAssistantBlocks([]);
    setStreamStatus("thinking");

    try {
      const abortController = new AbortController();
      currentStreamAbortRef.current = abortController;
      let finalText = "";
      let streamDone = false;
      let localAssistantBlocks = [];
      let saveDocDebounceTimer = null;
      let stopDocSavePromise = null;

      const syncBlocks = () => {
        setCurrentAssistantBlocks([...localAssistantBlocks]);
        finalText = localAssistantBlocks
          .filter((b) => b.type === "text")
          .map((b) => b.content)
          .join("");
        setStreamingText(finalText);
        const merged = mergeDocumentBlocks(localAssistantBlocks);
        const docBlock = merged.find((b) => b.type === "document_block" && b.in_progress && b.doc_id);
        if (docBlock && docBlock.content !== undefined && coreApi?.runtimeBaseUrl) {
          if (saveDocDebounceTimer) clearTimeout(saveDocDebounceTimer);
          saveDocDebounceTimer = setTimeout(() => {
            saveDocDebounceTimer = null;
            saveDocumentToFlowdoc(coreApi.runtimeBaseUrl, docBlock.doc_id, docBlock.content).catch((err) =>
              console.warn("[FlowDoc] 流式同步失败:", err),
            );
          }, 600);
        }
      };

      const appendTextChunk = (chunk) => {
        if (!chunk) return;
        const last = localAssistantBlocks[localAssistantBlocks.length - 1];
        if (last && last.type === "text") {
          last.content += chunk;
        } else {
          localAssistantBlocks = [...localAssistantBlocks, { type: "text", content: chunk }];
        }
        syncBlocks();
      };

      const upsertToolBlock = (toolName, patch) => {
        const normalizedName = String(toolName || "unknown_tool");
        let updated = false;
        localAssistantBlocks = localAssistantBlocks.map((item) => {
          if (
            !updated &&
            item.type === "tool" &&
            item.tool_name === normalizedName &&
            item.status !== "completed"
          ) {
            updated = true;
            return { ...item, ...patch };
          }
          return item;
        });
        if (!updated) {
          localAssistantBlocks = [
            ...localAssistantBlocks,
            {
              type: "tool",
              tool_name: normalizedName,
              status: patch.status || "running",
              arguments: patch.arguments ?? "",
              result: patch.result ?? null,
            },
          ];
        }
        syncBlocks();
      };

      const findLastToolBlockByIndex = (index) => {
        for (let i = localAssistantBlocks.length - 1; i >= 0; i--) {
          if (localAssistantBlocks[i].type === "tool" && localAssistantBlocks[i].index === index) return i;
        }
        return -1;
      };

      const upsertToolBlockByIndex = (idx, name, patch) => {
        const i = findLastToolBlockByIndex(idx);
        const existingCompleted = i >= 0 && localAssistantBlocks[i].status === "completed";
        if (i >= 0 && !existingCompleted) {
          localAssistantBlocks[i] = { ...localAssistantBlocks[i], ...patch };
        } else {
          localAssistantBlocks = [
            ...localAssistantBlocks,
            { type: "tool", index: idx, tool_name: name || "", status: "pending", arguments: "", result: null, ...patch },
          ];
        }
        syncBlocks();
      };

      await withTimeout(
        streamChatMessage(
          { conversation_id: conversationId, regenerate: true, after_user_index: afterUserIndex },
          (eventPayload) => {
            if (eventPayload.error) {
              throw new Error(eventPayload.error);
            }
            if (eventPayload.type === "thinking") {
              setStreamStatus("thinking");
            }
            if (eventPayload.type === "checking_tools") {
              setStreamStatus("checking_tools");
            }
            if (eventPayload.type === "tool_call_start") {
              const idx = eventPayload.index ?? 0;
              upsertToolBlockByIndex(idx, eventPayload.name, { tool_name: eventPayload.name || "", status: "pending", arguments: "", streaming_content: "" });
            }
            if (eventPayload.type === "tool_call_delta") {
              const idx = eventPayload.index ?? 0;
              const i = findLastToolBlockByIndex(idx);
              if (i >= 0) {
                localAssistantBlocks[i] = { ...localAssistantBlocks[i], arguments: (localAssistantBlocks[i].arguments || "") + (eventPayload.arguments_delta || "") };
                syncBlocks();
              }
            }
            if (eventPayload.type === "tool_call_ready") {
              const idx = eventPayload.index ?? 0;
              upsertToolBlockByIndex(idx, eventPayload.name, { tool_name: eventPayload.name || "", arguments: eventPayload.arguments ?? "{}", status: "waiting" });
            }
            if (eventPayload.type === "tool_call_executing") {
              const idx = eventPayload.index ?? 0;
              const i = findLastToolBlockByIndex(idx);
              if (i >= 0) {
                localAssistantBlocks[i] = { ...localAssistantBlocks[i], status: "running" };
                setStreamStatus("tool_running");
                syncBlocks();
              }
            }
            if (eventPayload.type === "tool_call_done") {
              const idx = eventPayload.index ?? 0;
              const i = findLastToolBlockByIndex(idx);
              if (i >= 0) {
                localAssistantBlocks[i] = { ...localAssistantBlocks[i], status: "completed" };
                setStreamStatus("tool_result");
                syncBlocks();
              }
            }
            if (eventPayload.type === "tool_start") {
              setStreamStatus("tool_running");
              if (typeof eventPayload.index === "number") {
                upsertToolBlockByIndex(eventPayload.index, eventPayload.tool_name, {
                  status: "running",
                  arguments: eventPayload.arguments ?? "",
                  streaming_content: "",
                });
              } else {
                upsertToolBlock(eventPayload.tool_name, {
                  status: "running",
                  arguments: eventPayload.arguments ?? "",
                  streaming_content: "",
                });
              }
            }
            if (eventPayload.type === "tool_stream") {
              const chunk = typeof eventPayload.chunk === "string" ? eventPayload.chunk : "";
              if (chunk) {
                setCurrentAssistantBlocks((prev) => {
                  const list = [...prev];
                  const toolName = eventPayload.tool_name || "local_cursor_agent";
                  for (let i = list.length - 1; i >= 0; i--) {
                    if (list[i].type === "tool" && list[i].tool_name === toolName && list[i].status === "running") {
                      const cur = list[i].streaming_content || "";
                      const next = chunk.startsWith(cur) ? chunk : cur.endsWith(chunk) || chunk === cur ? cur : cur + chunk;
                      list[i] = { ...list[i], streaming_content: next };
                      break;
                    }
                  }
                  return list;
                });
              }
            }
            if (eventPayload.type === "safety_confirmation_required") {
              setStreamStatus("awaiting_safety_confirmation");
              upsertToolBlock(eventPayload.tool_name, {
                status: "awaiting_confirmation",
                arguments: eventPayload.command || eventPayload.arguments || "",
                review_id: eventPayload.review_id || "",
                conversation_id: eventPayload.conversation_id || conversationId || "",
                review: eventPayload.review || {},
                command: eventPayload.command || "",
                cwd: eventPayload.cwd || "",
              });
            }
            if (eventPayload.type === "tool_result_chunk") {
              const idx = eventPayload.index ?? 0;
              const stdoutAppend = eventPayload.stdout_append;
              const setObj = eventPayload.set;
              const i = findLastToolBlockByIndex(idx);
              if (i >= 0) {
                let result = localAssistantBlocks[i].result && typeof localAssistantBlocks[i].result === "object"
                  ? { ...localAssistantBlocks[i].result }
                  : {};
                if (typeof stdoutAppend === "string") {
                  result.stdout = (result.stdout || "") + stdoutAppend;
                }
                if (setObj != null && typeof setObj === "object") {
                  result = { ...result, ...setObj };
                }
                localAssistantBlocks[i] = { ...localAssistantBlocks[i], result };
                syncBlocks();
              }
            }
            if (eventPayload.type === "tool_result") {
              setStreamStatus("tool_result");
              if (typeof eventPayload.index === "number") {
                const i = findLastToolBlockByIndex(eventPayload.index);
                if (i >= 0) {
                  localAssistantBlocks[i] = { ...localAssistantBlocks[i], status: "completed", result: eventPayload.result };
                  syncBlocks();
                }
              } else {
                upsertToolBlock(eventPayload.tool_name, { status: "completed", result: eventPayload.result });
              }
              if (eventPayload.tool_name === "stop_doc_recording") {
                const docId = eventPayload.result?.doc_id;
                const startIdx = localAssistantBlocks.findIndex(
                  (b) => b.type === "tool" && b.tool_name === "start_doc_recording",
                );
                const textParts =
                  startIdx >= 0
                    ? localAssistantBlocks
                        .slice(startIdx + 1)
                        .filter((b) => b.type === "text")
                        .map((b) => b.content || "")
                    : [];
                const content = textParts.join("\n\n").trim();
                if (docId && coreApi?.runtimeBaseUrl) {
                  stopDocSavePromise = saveDocumentToFlowdoc(coreApi.runtimeBaseUrl, docId, content).catch((err) => {
                    console.warn("[FlowDoc] 文档落盘失败:", err);
                    return null;
                  });
                }
              }
            }
            if (typeof eventPayload.content === "string" && eventPayload.content.length > 0) {
              setStreamStatus("streaming_text");
              appendTextChunk(eventPayload.content);
            }
            if (eventPayload.done === true) {
              streamDone = true;
            }
          },
          abortController.signal,
        ),
        900000,
        "响应超时：已自动结束本轮请求，请重试。（含 Cursor 分析时建议留足 15 分钟）",
      );

      if (stopDocSavePromise) {
        const snapshotId = await stopDocSavePromise;
        if (snapshotId != null) {
          localAssistantBlocks = localAssistantBlocks.map((item) => {
            if (item.type === "tool" && item.tool_name === "stop_doc_recording") {
              return { ...item, result: { ...(item.result || {}), snapshot_id: snapshotId } };
            }
            return item;
          });
        }
      }

      if (streamDone || finalText.trim()) {
        setMessages((prev) => [
          ...prev,
          {
            role: "assistant",
            content: (finalText && finalText.trim()) || "(empty response)",
            blocks: mergeDocumentBlocks(localAssistantBlocks),
          },
        ]);
      }
      setStreamingText("");
      setCurrentAssistantBlocks([]);
      setStreamStatus("");
    } catch (e) {
      if (e?.name === "AbortError" && manualStopRef.current) {
        // 由 stop 按钮接管
      } else {
        const errMsg = e?.name === "AbortError" ? "已手动停止本轮执行。" : e.message || String(e);
        setError("");
        setMessages((prev) => [...prev, { role: "error", content: errMsg }]);
        setStreamingText("");
        setCurrentAssistantBlocks([]);
        setStreamStatus("");
      }
    } finally {
      currentStreamAbortRef.current = null;
      manualStopRef.current = false;
      setSubmittingSafetyReviewId("");
      setLoading(false);
    }
  }

  async function handleStopCurrentRun() {
    setError("");
    try {
      manualStopRef.current = true;
      const snapshotBlocks = currentAssistantBlocks;
      const snapshotText = streamingText;

      // 先把已显示内容固化到消息历史，避免 Stop 后消失。
      if ((snapshotBlocks && snapshotBlocks.length > 0) || (snapshotText && snapshotText.trim())) {
        const stoppedPrefix = "[已停止]\n";
        const normalizedText = (snapshotText || "").trim();
        const stoppedText = normalizedText ? `${stoppedPrefix}${normalizedText}` : "[已停止]";
        const rawStoppedBlocks =
          snapshotBlocks && snapshotBlocks.length > 0
            ? [
                { type: "text", content: stoppedPrefix },
                ...snapshotBlocks,
              ]
            : [{ type: "text", content: stoppedText }];
        const stoppedBlocks = mergeDocumentBlocks(rawStoppedBlocks);
        setMessages((prev) => [
          ...prev,
          {
            role: "assistant",
            content: stoppedText,
            blocks: stoppedBlocks,
          },
        ]);
      }

      if (currentStreamAbortRef.current) {
        currentStreamAbortRef.current.abort();
      }
      if (coreApi && typeof coreApi.cancelMessage === "function" && conversationId) {
        await coreApi.cancelMessage({ conversation_id: conversationId });
      }
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setLoading(false);
      setStreamStatus("");
      setStreamingText("");
      setCurrentAssistantBlocks([]);
    }
  }

  async function handleLogout() {
    setLoading(true);
    setError("");
    try {
      if (!coreApi || typeof coreApi.logout !== "function") {
        throw new Error("Core bridge is not available");
      }
      await coreApi.logout();
      setSession(null);
      setConversationId("");
      setMessages([]);
      setStreamingText("");
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setLoading(false);
    }
  }

  async function refreshRuntimeInfo() {
    if (!coreApi || typeof coreApi.runtimeInfo !== "function") {
      return;
    }
    const info = await coreApi.runtimeInfo();
    setRuntimeInfo(info);
  }

  /** 可选 overrides 用于失焦/开关时用当前值保存，而不依赖 state 尚未更新的情况 */
  async function handleSaveExecutorConfig(overrides = {}) {
    if (!coreApi || typeof coreApi.setExecutorConfig !== "function") {
      return;
    }
    const workspaceRoot = (overrides.workspace_root ?? executorWorkspaceRoot ?? "").trim();
    const allowOutside = overrides.allow_paths_outside_workspace ?? executorAllowOutside;
    if (!workspaceRoot) {
      setExecutorConfigSaveError("默认工作区路径不能为空");
      return;
    }
    setExecutorConfigSaveError("");
    setExecutorConfigSaveLoading(true);
    try {
      const res = await coreApi.setExecutorConfig({
        workspace_root: workspaceRoot,
        allow_paths_outside_workspace: allowOutside,
      });
      setExecutorConfigState(res);
      if (typeof coreApi.runtimeInfo === "function") {
        const info = await coreApi.runtimeInfo();
        setRuntimeInfo(info);
      }
    } catch (e) {
      setExecutorConfigSaveError(e?.message || String(e));
    } finally {
      setExecutorConfigSaveLoading(false);
    }
  }

  async function handleRuntimeStart() {
    setRuntimeCtlLoading(true);
    setError("");
    try {
      if (!coreApi || typeof coreApi.runtimeStart !== "function") {
        throw new Error("Core bridge is not available");
      }
      await coreApi.runtimeStart();
      await refreshRuntimeInfo();
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setRuntimeCtlLoading(false);
    }
  }

  async function handleRuntimeRestart() {
    setRuntimeCtlLoading(true);
    setError("");
    try {
      if (
        !coreApi ||
        typeof coreApi.runtimeStart !== "function" ||
        typeof coreApi.runtimeStop !== "function"
      ) {
        throw new Error("Core bridge is not available");
      }
      await coreApi.runtimeStop();
      await coreApi.runtimeStart();
      await refreshRuntimeInfo();
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setRuntimeCtlLoading(false);
    }
  }

  async function handleRuntimeStop() {
    setRuntimeCtlLoading(true);
    setError("");
    try {
      if (!coreApi || typeof coreApi.runtimeStop !== "function") {
        throw new Error("Core bridge is not available");
      }
      await coreApi.runtimeStop();
      await refreshRuntimeInfo();
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setRuntimeCtlLoading(false);
    }
  }

  async function handleToggleStartup() {
    setStartupCtlLoading(true);
    setError("");
    try {
      if (
        !coreApi ||
        typeof coreApi.startupGet !== "function" ||
        typeof coreApi.startupSet !== "function"
      ) {
        throw new Error("Core bridge is not available");
      }
      const current = await coreApi.startupGet();
      const nextEnabled = !Boolean(current?.enabled);
      const updated = await coreApi.startupSet({ enabled: nextEnabled });
      setStartupSetting({
        supported: Boolean(updated?.supported),
        enabled: Boolean(updated?.enabled),
      });
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setStartupCtlLoading(false);
    }
  }

  async function handleToggleWindowCloseBehavior() {
    setWindowCloseCtlLoading(true);
    setError("");
    try {
      if (
        !coreApi ||
        typeof coreApi.getWindowCloseBehavior !== "function" ||
        typeof coreApi.setWindowCloseBehavior !== "function"
      ) {
        throw new Error("Core bridge is not available");
      }
      const current = await coreApi.getWindowCloseBehavior();
      const nextDestroy = !Boolean(current?.destroyWindowOnClose);
      const updated = await coreApi.setWindowCloseBehavior({ destroyWindowOnClose: nextDestroy });
      setWindowCloseBehavior({
        destroyWindowOnClose: Boolean(updated?.destroyWindowOnClose),
      });
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setWindowCloseCtlLoading(false);
    }
  }

  async function handleSelectAppIcon(iconId) {
    const id = String(iconId || "").trim();
    if (!id || id === appIcon.appIcon) return;
    if (!coreApi || typeof coreApi.setAppIcon !== "function") return;
    setAppIconCtlLoading(true);
    setError("");
    try {
      const updated = await coreApi.setAppIcon({ appIcon: id });
      setAppIcon({ appIcon: typeof updated?.appIcon === "string" ? updated.appIcon : id });
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setAppIconCtlLoading(false);
    }
  }

  function handleCheckForUpdates() {
    if (!coreApi || typeof coreApi.checkForUpdates !== "function") return;
    setUpdateStatus("checking");
    setUpdateError("");
    setUpdateNewVersion("");
    coreApi.checkForUpdates();
  }

  function handleQuitAndInstall() {
    if (!coreApi || typeof coreApi.quitAndInstall !== "function") return;
    coreApi.quitAndInstall();
  }

  async function handleLoadVersionHistory() {
    if (!coreApi || typeof coreApi.getVersionHistory !== "function") return;
    setVersionHistoryLoading(true);
    setVersionHistoryError("");
    try {
      const res = await coreApi.getVersionHistory();
      if (res?.ok) {
        setVersionHistory(res.releases || []);
      } else {
        setVersionHistoryError(res?.error || "获取失败");
      }
    } catch (e) {
      setVersionHistoryError(e?.message || "获取失败");
    } finally {
      setVersionHistoryLoading(false);
    }
  }

  async function handleDownloadVersion(version, filename) {
    if (!coreApi || typeof coreApi.downloadVersion !== "function") return;
    setDownloadingVersion(version);
    setDownloadingPercent(0);
    try {
      const res = await coreApi.downloadVersion({ version, filename });
      if (!res?.ok) {
        setVersionHistoryError(res?.error || "下载失败");
      }
    } catch (e) {
      setVersionHistoryError(e?.message || "下载失败");
    } finally {
      setDownloadingVersion("");
      setDownloadingPercent(0);
    }
  }

  function handlePickAttachments() {
    if (attachmentInputRef.current) {
      attachmentInputRef.current.click();
    }
  }

  function handleAttachmentSelected(event) {
    const files = Array.from(event.target.files || []);
    setPendingAttachments(files);
    event.target.value = "";
  }

  function handleRemoveAttachment(indexToRemove) {
    setPendingAttachments((prev) => prev.filter((_, index) => index !== indexToRemove));
  }

  async function handleSelectModel(modelName) {
    const model = String(modelName || "").trim();
    if (!model) {
      return;
    }
    setModelMenuOpen(false);
    if (model === selectedModel) {
      return;
    }

    const previous = selectedModel;
    setSelectedModel(model);
    try {
      if (!coreApi || typeof coreApi.setModel !== "function") {
        return;
      }
      const res = await coreApi.setModel({ model });
      if (res?.available_models && typeof res.available_models === "object" && !Array.isArray(res.available_models)) {
        const normalizedMap = Object.fromEntries(
          Object.entries(res.available_models)
            .filter(([label, modelId]) => typeof label === "string" && typeof modelId === "string")
            .map(([label, modelId]) => [label.trim(), modelId.trim()])
            .filter(([label, modelId]) => label && modelId),
        );
        setAvailableModels(normalizedMap);
      }
      if (typeof res?.selected_model === "string" && res.selected_model.trim()) {
        setSelectedModel(res.selected_model.trim());
      }
    } catch (e) {
      setSelectedModel(previous);
      setError(e.message || String(e));
    }
  }

  function patchToolBlocksByReviewId(reviewId, patch) {
    if (!reviewId) {
      return;
    }
    setCurrentAssistantBlocks((prev) =>
      prev.map((block) => (block?.type === "tool" && block.review_id === reviewId ? { ...block, ...patch } : block)),
    );
    setMessages((prev) =>
      prev.map((msg) => {
        if (!msg?.blocks || !Array.isArray(msg.blocks)) {
          return msg;
        }
        return {
          ...msg,
          blocks: msg.blocks.map((block) =>
            block?.type === "tool" && block.review_id === reviewId ? { ...block, ...patch } : block,
          ),
        };
      }),
    );
  }

  async function handleSafetyDecision(payload) {
    const reviewId = String(payload?.review_id || "").trim();
    const decision = String(payload?.decision || "").trim();
    const reviewConversationId = String(payload?.conversation_id || conversationId || "").trim();
    if (!reviewId || !decision || !reviewConversationId) {
      return;
    }
    if (!coreApi || typeof coreApi.submitSafetyDecision !== "function") {
      setError("Core bridge is not available for safety decision");
      return;
    }
    try {
      setSubmittingSafetyReviewId(reviewId);
      patchToolBlocksByReviewId(reviewId, {
        status: decision === "approve" ? "confirming" : "rejected_by_user",
      });
      await coreApi.submitSafetyDecision({
        conversation_id: reviewConversationId,
        review_id: reviewId,
        decision,
      });
      if (decision === "approve") {
        setStreamStatus("tool_running");
      }
    } catch (e) {
      patchToolBlocksByReviewId(reviewId, { status: "awaiting_confirmation" });
      setError(e.message || String(e));
    } finally {
      setSubmittingSafetyReviewId("");
    }
  }

  function parseCursorAgentArgs(block) {
    const raw = block.arguments;
    if (raw == null || raw === "") return { prompt: "", cwd: "", isResumed: false };
    try {
      const obj = typeof raw === "string" ? JSON.parse(raw) : raw;
      const resumeId = String(obj.resume_session_id ?? "").trim();
      return {
        prompt: String(obj.prompt ?? "").trim(),
        cwd: String(obj.cwd ?? "").trim(),
        isResumed: Boolean(resumeId),
      };
    } catch (_e) {
      return { prompt: String(raw).slice(0, 500), cwd: "", isResumed: false };
    }
  }

  function renderCursorAgentBlock(block, key) {
    const { prompt, cwd, isResumed } = parseCursorAgentArgs(block);
    const isAwaitingConfirmation = block.status === "awaiting_confirmation" && Boolean(block.review_id);
    const isSubmittingThisReview = submittingSafetyReviewId && submittingSafetyReviewId === block.review_id;

    if (isAwaitingConfirmation) {
      return (
        <div key={key} className="tool-card">
          <div className="tool-card-header">
            <span>Cursor Agent</span>
            <span className="tool-card-badge">{block.status === "completed" ? "成功" : block.status === "pending" ? "参数生成中" : block.status === "waiting" ? "等待执行" : block.status === "running" ? "执行中" : block.status}</span>
          </div>
          <div className="tool-card-body tool-card-safety">
            {block.cwd ? <div className="tool-card-safety-meta">cwd: {block.cwd}</div> : null}
            {block.review?.reason ? <div className="tool-card-safety-reason">{block.review.reason}</div> : null}
            {block.review?.advice ? (
              <div
                className={`tool-card-safety-advice${
                  block.review?.decision === "need_confirm_after_warning" ? " is-danger" : ""
                }`}
              >
                {block.review.advice}
              </div>
            ) : null}
            <div className="tool-card-safety-actions">
              <button
                type="button"
                className="btn btn-secondary tool-card-safety-btn"
                onClick={() =>
                  handleSafetyDecision({
                    review_id: block.review_id,
                    conversation_id: block.conversation_id || conversationId,
                    decision: "reject",
                  })
                }
                disabled={Boolean(isSubmittingThisReview)}
              >
                拒绝
              </button>
              <button
                type="button"
                className="btn btn-primary tool-card-safety-btn"
                onClick={() =>
                  handleSafetyDecision({
                    review_id: block.review_id,
                    conversation_id: block.conversation_id || conversationId,
                    decision: "approve",
                  })
                }
                disabled={Boolean(isSubmittingThisReview)}
              >
                {isSubmittingThisReview ? "提交中..." : "确认执行"}
              </button>
            </div>
          </div>
        </div>
      );
    }

    const replyText =
      block.streaming_content ||
      (block.result && typeof block.result.stdout === "string" ? block.result.stdout : null) ||
      "";
    const errorMsg =
      block.result && typeof block.result.error === "string" ? block.result.error : null;
    const hasError = Boolean(
      errorMsg || (block.result && block.result.success === false)
    );
    const isRunning = block.status === "running";

    return (
      <div key={key} className="cursor-agent-wrap">
        <div className="cursor-agent-prompt-card">
          <div className="cursor-agent-prompt-head">
            <span className="cursor-agent-prompt-label">提问</span>
            <span className="cursor-agent-session-badge" title={isResumed ? "本次在已有 Cursor 会话中继续" : "本次新开一轮 Cursor 会话"}>
              {isResumed ? "恢复会话" : "新建会话"}
            </span>
          </div>
          <div className="cursor-agent-prompt-text">{prompt || "(无 prompt)"}</div>
          {cwd ? <div className="cursor-agent-prompt-meta">cwd: {cwd}</div> : null}
        </div>
        <div className="cursor-agent-reply">
          <span className="cursor-agent-reply-label">回答</span>
          {hasError && errorMsg ? (
            <div className="cursor-agent-reply-error">{errorMsg}</div>
          ) : replyText ? (
            <div className="cursor-agent-reply-body">
              <MarkdownContent text={replyText} showCopyButton />
            </div>
          ) : isRunning ? (
            <div className="cursor-agent-reply-loading">Cursor 正在分析并输出…</div>
          ) : (
            <div className="cursor-agent-reply-empty">暂无输出</div>
          )}
        </div>
      </div>
    );
  }

  function setToolCardMode(cardKey, mode) {
    setToolCardViewMode((prev) => ({ ...prev, [cardKey]: mode }));
  }

  function getToolPackageNavLabel(name, argsStr) {
    let paths = [];
    try {
      const obj = typeof argsStr === "string" ? JSON.parse(argsStr || "{}") : argsStr || {};
      paths = Array.isArray(obj.package_paths) ? obj.package_paths : [];
    } catch (_) {}
    const list = paths.map((p) => (typeof p === "string" ? p : String(p))).filter(Boolean);
    const isOpen = name === "open_tool_packages";
    if (list.length === 0) return isOpen ? "工具包已激活" : "工具包已关闭";
    if (list.length === 1) return `${list[0]} 工具包已${isOpen ? "激活" : "关闭"}`;
    return `${list[0]} 等 ${list.length} 个工具包已${isOpen ? "激活" : "关闭"}`;
  }

  function renderToolBlock(block, key) {
    if (block.tool_name === "local_cursor_agent") {
      return renderCursorAgentBlock(block, key);
    }
    if (block.tool_name === "open_tool_packages" || block.tool_name === "close_tool_packages") {
      return (
        <div key={key} className="tool-package-nav-line">
          {getToolPackageNavLabel(block.tool_name, block.arguments)}
        </div>
      );
    }
    const viewMode = toolCardViewMode[key] ?? "collapsed";
    const isAwaitingConfirmation = block.status === "awaiting_confirmation" && Boolean(block.review_id);
    const isSubmittingThisReview = submittingSafetyReviewId && submittingSafetyReviewId === block.review_id;

    if (viewMode === "collapsed") {
      return (
        <div
          key={key}
          className="tool-card tool-card-collapsed"
          role="button"
          tabIndex={0}
          onClick={() => setToolCardMode(key, "preview")}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setToolCardMode(key, "preview");
            }
          }}
          aria-label="点击展开"
        >
          <span className="tool-card-collapsed-name">{block.tool_name}</span>
          <span className={`tool-card-badge tool-card-badge-${block.status === "completed" ? "ok" : "status"}`}>
            {block.status === "completed" ? "成功" : block.status === "pending" ? "参数生成中" : block.status === "waiting" ? "等待执行" : block.status === "running" ? "执行中" : block.status}
          </span>
        </div>
      );
    }

    const isFull = viewMode === "full";
    const showStickyExpand = Boolean(stickyExpandVisibleByKey[key]);
    return (
      <div
        key={key}
        className={`tool-card${isFull ? " tool-card-full" : ""}`}
        onClick={() => {
          if (!isFull) setToolCardMode(key, "collapsed");
        }}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (!isFull && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            setToolCardMode(key, "collapsed");
          }
        }}
        aria-label={isFull ? undefined : "点击收起"}
      >
        <div className="tool-card-header">
          <span>{block.tool_name}</span>
          <span className="tool-card-badge">{block.status === "completed" ? "成功" : block.status === "pending" ? "参数生成中" : block.status === "waiting" ? "等待执行" : block.status === "running" ? "执行中" : block.status}</span>
        </div>
        {block.arguments ? <div className="tool-card-body">args: {String(block.arguments)}</div> : null}
        {isAwaitingConfirmation ? (
          <div className="tool-card-body tool-card-safety" onClick={(e) => e.stopPropagation()}>
            {block.cwd ? <div className="tool-card-safety-meta">cwd: {block.cwd}</div> : null}
            {block.review?.reason ? <div className="tool-card-safety-reason">{block.review.reason}</div> : null}
            {block.review?.advice ? (
              <div
                className={`tool-card-safety-advice${
                  block.review?.decision === "need_confirm_after_warning" ? " is-danger" : ""
                }`}
              >
                {block.review.advice}
              </div>
            ) : null}
            <div className="tool-card-safety-actions">
              <button
                type="button"
                className="btn btn-secondary tool-card-safety-btn"
                onClick={() =>
                  handleSafetyDecision({
                    review_id: block.review_id,
                    conversation_id: block.conversation_id || conversationId,
                    decision: "reject",
                  })
                }
                disabled={Boolean(isSubmittingThisReview)}
              >
                拒绝
              </button>
              <button
                type="button"
                className="btn btn-primary tool-card-safety-btn"
                onClick={() =>
                  handleSafetyDecision({
                    review_id: block.review_id,
                    conversation_id: block.conversation_id || conversationId,
                    decision: "approve",
                  })
                }
                disabled={Boolean(isSubmittingThisReview)}
              >
                {isSubmittingThisReview ? "提交中..." : "确认执行"}
              </button>
            </div>
          </div>
        ) : null}
        {block.streaming_content ? (
          <div className="tool-card-body tool-card-streaming">
            <pre className="tool-streaming-pre">{block.streaming_content}</pre>
          </div>
        ) : null}
        {block.result ? (
          <div className="tool-card-body">
            <ExpandableResult
              text={`result: ${JSON.stringify(block.result, null, 2)}`}
              forceExpanded={isFull}
              suppressToggle={!isFull}
            />
          </div>
        ) : null}
        <button
          type="button"
          className="tool-card-expand-row"
          data-card-key={key}
          onClick={(e) => {
            e.stopPropagation();
            setToolCardMode(key, isFull ? "preview" : "full");
          }}
          aria-label={isFull ? "收起" : "完全展开"}
        >
          <svg
            className={`tool-card-expand-chevron${isFull ? " is-up" : ""}`}
            viewBox="0 0 12 12"
            width="14"
            height="14"
            aria-hidden="true"
          >
            <path d={isFull ? "M2.25 7.75L6 4L9.75 7.75" : "M2.25 4.25L6 8L9.75 4.25"} stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" fill="none" />
          </svg>
        </button>
        {showStickyExpand ? (
          <button
            type="button"
            className="tool-card-expand-row tool-card-expand-row-sticky"
            onClick={(e) => {
              e.stopPropagation();
              setToolCardMode(key, isFull ? "preview" : "full");
            }}
            aria-label={isFull ? "收起" : "完全展开"}
          >
            <svg
              className={`tool-card-expand-chevron${isFull ? " is-up" : ""}`}
              viewBox="0 0 12 12"
              width="14"
              height="14"
              aria-hidden="true"
            >
              <path d={isFull ? "M2.25 7.75L6 4L9.75 7.75" : "M2.25 4.25L6 8L9.75 4.25"} stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" fill="none" />
            </svg>
          </button>
        ) : null}
      </div>
    );
  }

  function renderModelPicker(extraClassName = "") {
    const rowClassName = `model-row${extraClassName ? ` ${extraClassName}` : ""}`;
    return (
      <div className={rowClassName}>
        <div className="model-select-wrap" ref={modelMenuRef}>
          <button
            type="button"
            className="model-trigger"
            onClick={() => setModelMenuOpen((prev) => !prev)}
            aria-haspopup="listbox"
            aria-expanded={modelMenuOpen}
          >
            <span className="model-value">{selectedModelLabel}</span>
            <svg viewBox="0 0 12 12" className={`model-chevron${modelMenuOpen ? " is-open" : ""}`} aria-hidden="true">
              <path d="M2.25 4.25L6 8L9.75 4.25" />
            </svg>
          </button>
          {modelMenuOpen ? (
            <div className="model-menu" role="listbox" aria-label="选择模型">
              {effectiveModelOptions.map((model) => {
                const priceRef = modelPriceReference[model.value];
                const priceLine =
                  showModelPriceInDropdown && priceRef !== undefined
                    ? priceRef === 0
                      ? "免费"
                      : typeof priceRef === "object" && priceRef != null
                        ? `入 $${priceRef.input} · 出 $${priceRef.output} /M`
                        : null
                    : null;
                return (
                  <button
                    key={model.value}
                    type="button"
                    className={`model-option${selectedModel === model.value ? " is-selected" : ""}${priceLine ? " has-price" : ""}`}
                    onClick={() => handleSelectModel(model.value)}
                  >
                    <span className="model-option-label">{model.label}</span>
                    {priceLine ? <span className="model-option-price">{priceLine}</span> : null}
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="app-page">
      <div className="app-shell">
        <div className="app-content">
          {session ? (
            <div className="tabs">
              <button
                type="button"
                onClick={() => setActiveTab("chat")}
                className={`tab-button${activeTab === "chat" ? " is-active" : ""}`}
              >
                Chat
              </button>
              <button
                type="button"
                onClick={() => setActiveTab("executer")}
                className={`tab-button${activeTab === "executer" ? " is-active" : ""}`}
              >
                Executer
              </button>
              <button
                type="button"
                onClick={() => setActiveTab("settings")}
                className={`tab-button${activeTab === "settings" ? " is-active" : ""}`}
              >
                设置
              </button>
            </div>
          ) : null}

          {error ? <p className="error-message">{error}</p> : null}

          {!session ? (
            <div className="card">
              <div className="section-head">
                <h3 className="section-title">登录</h3>
                <code className="code-chip">{serverBaseUrl}</code>
              </div>
              <form onSubmit={handleLogin} className="form-grid">
                <input
                  className="field"
                  placeholder="Server URL"
                  value={serverBaseUrl}
                  onChange={(e) => setServerBaseUrl(e.target.value)}
                  disabled={loading}
                />
                <input
                  className="field"
                  placeholder="User ID"
                  value={userId}
                  onChange={(e) => setUserId(e.target.value)}
                  disabled={loading}
                />
                <input
                  className="field"
                  placeholder="Password"
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={loading}
                />
                <div className="actions-row">
                  <button type="submit" disabled={loading || !userId || !password} className="btn btn-primary">
                    {loading ? "Logging in..." : "Login"}
                  </button>
                </div>
              </form>
            </div>
          ) : null}

          {session && activeTab === "chat" ? (
            <>
              {historyDropdownOpen ? (
                    <div className="conversation-history-view" ref={historyDropdownRef}>
                      <div className="conversation-history-view-inner">
                        <div className="conversation-history-head">
                          <h2 className="conversation-history-panel-title">历史对话</h2>
                        </div>
                        {historyList.length === 0 ? (
                          <div className="conversation-history-empty">暂无历史对话</div>
                        ) : (
                          <div className="conversation-history-list">
                            {historyList.map((c) => (
                              <div
                                key={c.id}
                                className={`conversation-history-row${conversationId === c.id ? " is-active" : ""}${(conversationList.some((x) => x.id === c.id) || persistedOpenConversations.some((x) => x.id === c.id)) ? " is-open" : ""}`}
                              >
                                <button
                                  type="button"
                                  className="conversation-history-item"
                                  onClick={() => switchToConversation(c.id)}
                                >
                                  <span className="conversation-history-title">{c.title}</span>
                                </button>
                                <button
                                  type="button"
                                  className="conversation-history-delete"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleDeleteConversation(c.id);
                                  }}
                                  title="删除对话（不可恢复）"
                                  aria-label="删除此对话"
                                >
                                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                    <polyline points="3 6 5 6 21 6" />
                                    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                                    <line x1="10" y1="11" x2="10" y2="17" />
                                    <line x1="14" y1="11" x2="14" y2="17" />
                                  </svg>
                                </button>
                              </div>
                            ))}
                          </div>
                        )}
                        <div className="conversation-history-footer">
                          <button
                            type="button"
                            className="conversation-history-close"
                            onClick={() => setHistoryDropdownOpen(false)}
                            title="关闭"
                            aria-label="关闭"
                          >
                            <svg className="conversation-history-close-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <line x1="18" y1="6" x2="6" y2="18" />
                              <line x1="6" y1="6" x2="18" y2="18" />
                            </svg>
                          </button>
                        </div>
                      </div>
                    </div>
                  ) : conversationList.length === 0 ? (
                <div className="chat-empty-stage">
                  <h1 className="welcome-title">Hi, {session.user_id}</h1>
                  <p className="welcome-subtitle">欢迎来到 Flops。输入第一句话开始对话。</p>
                  {pendingAttachments.length > 0 ? (
                    <div className="attachment-row attachment-row-empty">
                      {pendingAttachments.map((file, index) => (
                        <span key={`${file.name}-${index}`} className="attachment-chip">
                          {file.name}
                          <button
                            type="button"
                            onClick={() => handleRemoveAttachment(index)}
                            className="attachment-chip-remove"
                            aria-label={`移除 ${file.name}`}
                          >
                            ×
                          </button>
                        </span>
                      ))}
                    </div>
                  ) : null}
                  <div className="composer-empty-row">
                    <form onSubmit={handleSendMessage} className="composer-centered">
                      <div className="composer-pill">
                        <input
                          ref={attachmentInputRef}
                          type="file"
                          multiple
                          className="hidden-file-input"
                          onChange={handleAttachmentSelected}
                        />
                        <button type="button" onClick={handlePickAttachments} className="attach-button" aria-label="Attach">
                          <svg viewBox="0 0 24 24" fill="none" className="attach-icon" aria-hidden="true">
                            <path d="M12 5V19" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                            <path d="M5 12H19" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                          </svg>
                        </button>
                        <input
                          className="composer-field"
                          value={messageInput}
                          onChange={(e) => setMessageInput(e.target.value)}
                          placeholder="输入你的第一句话..."
                          disabled={loading}
                        />
                        <button type="submit" disabled={!canSend} className="send-button" aria-label="Send">
                          ↑
                        </button>
                      </div>
                    </form>
                    <button
                      type="button"
                      className="composer-empty-history-btn"
                      onClick={() => setHistoryDropdownOpen(true)}
                      title="历史对话"
                      aria-label="历史对话"
                    >
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M8 6h13" />
                        <path d="M8 12h13" />
                        <path d="M8 18h13" />
                        <path d="M3 6h.01" />
                        <path d="M3 12h.01" />
                        <path d="M3 18h.01" />
                      </svg>
                    </button>
                  </div>
                  {renderModelPicker("model-row-empty")}
                </div>
              ) : (
                  <>
                  <div className="conversation-bar" ref={historyDropdownRef}>
                    <div className="conversation-tabs-wrap">
                      <div className="conversation-tabs">
                        {conversationList.map((c) => (
                          <button
                            key={c.id}
                            type="button"
                            className={`conversation-tab${conversationId === c.id ? " is-active" : ""}`}
                            onClick={() => switchToConversation(c.id)}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              setTabContextMenu({ id: c.id, x: e.clientX, y: e.clientY });
                            }}
                            title={c.title}
                          >
                            <span className="conversation-tab-label">{c.title}</span>
                            <span className="conversation-tab-close" aria-hidden="true">
                              <span
                                className="conversation-tab-close-hit"
                                role="button"
                                tabIndex={-1}
                                aria-label="关闭此对话"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  closeConversationTab(c.id);
                                }}
                              >
                                <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                  <line x1="18" y1="6" x2="6" y2="18" />
                                  <line x1="6" y1="6" x2="18" y2="18" />
                                </svg>
                              </span>
                              <span className="conversation-tab-close-gradient" />
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                    {tabContextMenu && (
                      <div
                        ref={tabContextMenuRef}
                        className="conversation-tab-context-menu"
                        style={{ left: tabContextMenu.x, top: tabContextMenu.y }}
                        role="menu"
                        aria-label="对话 tab 菜单"
                      >
                        <button
                          type="button"
                          role="menuitem"
                          className="conversation-tab-context-menu-item"
                          onClick={() => {
                            closeConversationTab(tabContextMenu.id);
                            setTabContextMenu(null);
                          }}
                        >
                          关闭
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className="conversation-tab-context-menu-item"
                          onClick={() => {
                            handleDeleteConversation(tabContextMenu.id);
                            setTabContextMenu(null);
                          }}
                        >
                          删除
                        </button>
                      </div>
                    )}
                    <div className="conversation-bar-actions">
                      <button
                        type="button"
                        className="conversation-icon-btn"
                        onClick={handleStartConversation}
                        title="新建对话"
                        aria-label="新建对话"
                      >
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <line x1="12" y1="5" x2="12" y2="19" />
                          <line x1="5" y1="12" x2="19" y2="12" />
                        </svg>
                      </button>
                      <button
                        type="button"
                        className="conversation-icon-btn"
                        onClick={() => setHistoryDropdownOpen(true)}
                        title="历史对话"
                        aria-label="历史对话"
                      >
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M8 6h13" />
                          <path d="M8 12h13" />
                          <path d="M8 18h13" />
                          <path d="M3 6h.01" />
                          <path d="M3 12h.01" />
                          <path d="M3 18h.01" />
                        </svg>
                      </button>
                    </div>
                  </div>

                  <div className="chat-area">
                    {messages.length === 0 ? (
                      <div className="empty">No messages yet. Start with a greeting.</div>
                    ) : (() => {
                      let lastAssistantIdx = -1;
                      for (let i = messages.length - 1; i >= 0; i--) {
                        if (messages[i].role === "assistant") {
                          lastAssistantIdx = i;
                          break;
                        }
                      }
                      return messages.map((msg, idx) => {
                        if (msg.role === "error") {
                          const afterUserIndexErr = messages.slice(0, idx).filter((m) => m.role === "user").length - 1;
                          return (
                            <div key={`${msg.role}-${idx}`} className="chat-error-item">
                              <p className="error-message">{msg.content}</p>
                              {afterUserIndexErr >= 0 ? (
                                <div className="markdown-content-toolbar markdown-content-toolbar-end">
                                  <button
                                    type="button"
                                    className="markdown-regenerate-btn"
                                    onClick={() => handleRegenerate(afterUserIndexErr)}
                                    disabled={!conversationId || loading}
                                    title="重新回答"
                                    aria-label="重新回答"
                                  >
                                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                      <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/>
                                      <path d="M3 3v5h5"/>
                                    </svg>
                                  </button>
                                </div>
                              ) : null}
                            </div>
                          );
                        }
                        const isUser = msg.role === "user";
                        const isLastAssistant = !isUser && idx === lastAssistantIdx;
                        const afterUserIndex =
                          !isUser && msg.role === "assistant"
                            ? messages.slice(0, idx).filter((m) => m.role === "user").length - 1
                            : -1;
                        const lastTextBlockIdx =
                          !isUser && msg.role === "assistant" && msg.blocks?.length
                            ? (() => {
                                let last = -1;
                                msg.blocks.forEach((b, i) => {
                                  if (b.type === "text") last = i;
                                });
                                return last;
                              })()
                            : -1;
                        return (
                          <div key={`${msg.role}-${idx}`} className={isUser ? "user-bubble-wrap" : "assistant-bubble-wrap"}>
                            {isUser && msg.metadata?.timestamp ? (
                              <div className="user-message-time">{formatMessageTime(msg.metadata.timestamp)}</div>
                            ) : null}
                            <div className={`bubble ${isUser ? "user-bubble" : "assistant-bubble"}`}>
                              {!isUser ? <span className="bubble-role">Flops</span> : null}
                              {!isUser && msg.blocks && msg.blocks.length > 0 ? (
                                <>
                                  <div className="tool-cards-wrap">
                                    {msg.blocks.map((block, blockIdx) =>
                                      block.type === "text" ? (
                                        <div key={`msg-text-${idx}-${blockIdx}`} className="assistant-text-block">
                                          <MarkdownContent
                                            text={block.content}
                                            showCopyButton={isLastAssistant && blockIdx === lastTextBlockIdx}
                                            showRegenerateButton={blockIdx === lastTextBlockIdx}
                                            onRegenerate={afterUserIndex >= 0 ? () => handleRegenerate(afterUserIndex) : undefined}
                                            regenerateDisabled={!conversationId || loading}
                                          />
                                        </div>
                                      ) : block.type === "document_block" ? (
                                        <DocumentBlockWrap key={`msg-doc-${idx}-${blockIdx}`} block={block} />
                                      ) : (
                                        renderToolBlock(block, `msg-tool-${idx}-${blockIdx}`)
                                      ),
                                    )}
                                  </div>
                                  {lastTextBlockIdx === -1 && afterUserIndex >= 0 ? (
                                    <div className="markdown-content-toolbar markdown-content-toolbar-end">
                                      <button
                                        type="button"
                                        className="markdown-regenerate-btn"
                                        onClick={() => handleRegenerate(afterUserIndex)}
                                        disabled={!conversationId || loading}
                                        title="重新回答"
                                        aria-label="重新回答"
                                      >
                                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                          <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/>
                                          <path d="M3 3v5h5"/>
                                        </svg>
                                      </button>
                                    </div>
                                  ) : null}
                                </>
                              ) : (
                                isUser ? msg.content : (
                                <MarkdownContent
                                  text={msg.content}
                                  showCopyButton={isLastAssistant}
                                  showRegenerateButton
                                  onRegenerate={afterUserIndex >= 0 ? () => handleRegenerate(afterUserIndex) : undefined}
                                  regenerateDisabled={!conversationId || loading}
                                />
                              )
                              )}
                            </div>
                          </div>
                        );
                      });
                    })()}
                    {loading ? (
                      <div className="assistant-bubble-wrap">
                        <div className="bubble assistant-bubble">
                          <span className="bubble-role">
                            Flops (
                            {streamStatus === "thinking"
                              ? "thinking"
                              : streamStatus === "checking_tools"
                                ? "checking tools"
                                : streamStatus === "tool_running" || streamStatus === "tool_result"
                                  ? "calling tools"
                                  : streamStatus === "awaiting_safety_confirmation"
                                    ? "awaiting confirmation"
                                    : "talking"}
                            )
                          </span>
                          {(() => {
                            // 只取其一：currentAssistantBlocks 已含累积文本，不要再并上 streamingText 否则会重复显示
                            const streamBlocks =
                              currentAssistantBlocks.length > 0
                                ? mergeDocumentBlocks(currentAssistantBlocks)
                                : streamingText
                                  ? mergeDocumentBlocks([{ type: "text", content: streamingText }])
                                  : [];
                            if (streamBlocks.length === 0) {
                              return (
                                <div className="tool-cards-wrap">
                                  <div className="assistant-text-block">
                                    <MarkdownContent text={streamingText || "Thinking..."} />
                                  </div>
                                </div>
                              );
                            }
                            return (
                              <div className="tool-cards-wrap">
                                {streamBlocks.map((block, idx) =>
                                  block.type === "text" ? (
                                    <div key={`stream-text-${idx}`} className="assistant-text-block">
                                      <MarkdownContent text={block.content} />
                                    </div>
                                  ) : block.type === "document_block" ? (
                                    <DocumentBlockWrap key={`stream-doc-${idx}`} block={block} />
                                  ) : (
                                    renderToolBlock(block, `stream-tool-${idx}`)
                                  ),
                                )}
                              </div>
                            );
                          })()}
                        </div>
                      </div>
                    ) : null}
                    <div ref={chatBottomRef} aria-hidden="true" style={{ height: 0 }} />
                  </div>

                  {pendingAttachments.length > 0 ? (
                    <div className="attachment-row">
                      {pendingAttachments.map((file, index) => (
                        <span key={`${file.name}-${index}`} className="attachment-chip">
                          {file.name}
                          <button
                            type="button"
                            onClick={() => handleRemoveAttachment(index)}
                            className="attachment-chip-remove"
                            aria-label={`移除 ${file.name}`}
                          >
                            ×
                          </button>
                        </span>
                      ))}
                    </div>
                  ) : null}

                  <form onSubmit={handleSendMessage} className="composer">
                    <div className="composer-pill">
                      <input
                        ref={attachmentInputRef}
                        type="file"
                        multiple
                        className="hidden-file-input"
                        onChange={handleAttachmentSelected}
                      />
                      <button type="button" onClick={handlePickAttachments} className="attach-button" aria-label="Attach">
                        <svg viewBox="0 0 24 24" fill="none" className="attach-icon" aria-hidden="true">
                          <path d="M12 5V19" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                          <path d="M5 12H19" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                        </svg>
                      </button>
                      <input
                        className="composer-field"
                        value={messageInput}
                        onChange={(e) => setMessageInput(e.target.value)}
                        placeholder="Type a message"
                        disabled={loading}
                      />
                      <button
                        type={loading ? "button" : "submit"}
                        onClick={loading ? handleStopCurrentRun : undefined}
                        disabled={loading ? false : !canSend}
                        className={`send-button${loading ? " is-stop" : ""}`}
                        aria-label={loading ? "Stop" : "Send"}
                      >
                        {loading ? "■" : "↑"}
                      </button>
                    </div>
                  </form>
                  {renderModelPicker()}
                </>
              )}
                </>
          ) : null}

          {session && activeTab === "executer" ? (
            <div className="card">
              <div className="section-head">
                <h3 className="section-title">Executer</h3>
                <div className="status-row">
                  <code className="code-chip">{session.server_base_url}</code>
                </div>
              </div>
              <div className="tool-cards-wrap">
                {runtimeInfo?.device?.device_id ? (
                  <div className="conversation-meta">Device: {runtimeInfo.device.device_id}</div>
                ) : null}
                <div className="conversation-meta">
                  Executor: {runtimeInfo?.executor?.registered ? "registered" : "pending"}
                </div>
                <div className="conversation-meta">
                  Core Service: {runtimeUp ? "running" : "stopped"}
                  {runtimeInfo?.core_version ? ` · 版本 ${runtimeInfo.core_version}` : null}
                </div>
              </div>
              {Array.isArray(runtimeInfo?.executor_capabilities) && runtimeInfo.executor_capabilities.length > 0 ? (
                <div className="executor-capabilities-section">
                  <div className="executor-capabilities-title">本机支持的能力（已上报给云端的本地工具）</div>
                  <div className="executor-capabilities-list">
                    {runtimeInfo.executor_capabilities.map((cap) => (
                      <span
                        key={cap}
                        className={`executor-capability-chip${cap === "executor.cursor.agent" ? " is-cursor" : ""}`}
                        title={cap}
                      >
                        {getExecutorCapabilityLabel(cap)}
                      </span>
                    ))}
                  </div>
                  {runtimeInfo.executor_capabilities.includes("executor.cursor.agent") ? (
                    <div className="executor-cursor-status">✅ 支持 Cursor Agent（可使用 local_cursor_agent）</div>
                  ) : (
                    <div className="executor-cursor-status executor-cursor-status-no">❌ 未安装 Cursor CLI，安装后本机将自动上报 Cursor Agent 能力</div>
                  )}
                </div>
              ) : runtimeUp ? (
                <div className="conversation-meta">能力列表加载中…</div>
              ) : null}
              {runtimeUp ? (
                <div className="executor-config-section">
                  <div className="executor-config-title">默认工作区与路径权限</div>
                  {executorConfigLoading ? (
                    <div className="conversation-meta">加载中…</div>
                  ) : (
                    <>
                      <div className="executor-config-row">
                        <label className="executor-config-label">默认工作区目录</label>
                        <input
                          type="text"
                          className="executor-config-input"
                          value={executorWorkspaceRoot}
                          onChange={(e) => {
                            const v = e.target.value;
                            setExecutorWorkspaceRoot(v);
                            executorWorkspaceRootRef.current = v;
                            if (executorSaveDebounceRef.current) clearTimeout(executorSaveDebounceRef.current);
                            executorSaveDebounceRef.current = setTimeout(() => {
                              executorSaveDebounceRef.current = null;
                              const trimmed = (executorWorkspaceRootRef.current || "").trim();
                              if (!trimmed || executorConfigSaveLoadingRef.current) return;
                              const saved = (executorConfigStateRef.current?.config?.workspace_root ?? "").trim();
                              if (trimmed === saved) return;
                              handleSaveExecutorConfig({ workspace_root: trimmed });
                            }, 1000);
                          }}
                          onBlur={() => {
                            if (executorSaveDebounceRef.current) {
                              clearTimeout(executorSaveDebounceRef.current);
                              executorSaveDebounceRef.current = null;
                            }
                            const trimmed = (executorWorkspaceRoot || "").trim();
                            if (!trimmed || executorConfigSaveLoading) return;
                            if (trimmed === (executorConfigState?.config?.workspace_root ?? "").trim()) return;
                            handleSaveExecutorConfig({ workspace_root: trimmed });
                          }}
                          placeholder={runtimeInfo?.device?.workspace_root || "例如 D:\\Projects"}
                        />
                      </div>
                      <div className="startup-toggle-row">
                        <span className="startup-toggle-label">允许 AI 访问工作区外路径</span>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={executorAllowOutside}
                          onClick={() => {
                            const next = !executorAllowOutside;
                            setExecutorAllowOutside(next);
                            const trimmed = (executorWorkspaceRoot || "").trim();
                            if (trimmed && !executorConfigSaveLoading) {
                              handleSaveExecutorConfig({ allow_paths_outside_workspace: next });
                            }
                          }}
                          className={`startup-toggle${executorAllowOutside ? " is-on" : ""}`}
                          title={executorAllowOutside ? "已允许：AI 可操作工作区外的目录（如父目录）" : "关闭时仅允许工作区内的路径"}
                        >
                          <span className="startup-toggle-thumb" />
                        </button>
                        <span className="conversation-meta startup-toggle-status">
                          {executorAllowOutside ? "已允许" : "仅工作区内"}
                        </span>
                      </div>
                      {executorConfigSaveError ? (
                        <div className="conversation-meta executor-config-error">{executorConfigSaveError}</div>
                      ) : null}
                    </>
                  )}
                </div>
              ) : null}
              <div className="actions-row runtime-actions">
                <button onClick={handleRuntimeStart} disabled={runtimeCtlLoading} className="btn btn-secondary">
                  Start Core Service
                </button>
                <button onClick={handleRuntimeRestart} disabled={runtimeCtlLoading} className="btn btn-secondary">
                  Restart Core Service
                </button>
                <button onClick={handleRuntimeStop} disabled={runtimeCtlLoading} className="btn btn-secondary">
                  Stop Core Service
                </button>
                <button onClick={handleLogout} disabled={loading} className="btn btn-secondary">
                  Logout
                </button>
              </div>
            </div>
          ) : null}

          {session && activeTab === "settings" ? (
            <div className="settings-page">
              <nav className="settings-sidebar">
                <h3 className="settings-sidebar-title">设置</h3>
                <ul className="settings-sidebar-list">
                  {[
                    { id: "models", label: "模型" },
                    { id: "general", label: "常规" },
                    { id: "updates", label: "应用更新" },
                  ].map((item) => (
                    <li key={item.id}>
                      <button
                        className={`settings-sidebar-item${activeSettingsSection === item.id ? " is-active" : ""}`}
                        onClick={() => setActiveSettingsSection(item.id)}
                      >
                        {item.label}
                      </button>
                    </li>
                  ))}
                </ul>
              </nav>
              <div className="settings-main">
                <div className="settings-sections">
                  {activeSettingsSection === "models" ? (
                  <section className="settings-section">
                    <h4 className="settings-section-title">模型 allowlist</h4>
                    <p className="settings-section-desc">勾选的模型会出现在聊天页的模型下拉框中，未勾选则不会显示。</p>
                    <div className="settings-checkbox-row">
                      <label className="settings-checkbox-label">
                        <input
                          type="checkbox"
                          checked={showModelPriceInDropdown}
                          onChange={async (e) => {
                            const v = e.target.checked;
                            setShowModelPriceInDropdown(v);
                            if (coreApi && typeof coreApi.setShowModelPriceInDropdown === "function") {
                              try {
                                await coreApi.setShowModelPriceInDropdown({ showModelPriceInDropdown: v });
                              } catch (_) {}
                            }
                          }}
                        />
                        <span>在聊天页模型下拉框中显示价格</span>
                      </label>
                    </div>
                    {allowlistSaveError ? (
                      <p className="error-message settings-error">{allowlistSaveError}</p>
                    ) : null}
                    {modelConfigForSettings == null ? (
                      <p className="settings-section-desc">加载中…</p>
                    ) : (
                      <>
                        {(() => {
                          const allModels = modelConfigForSettings.all_models || {};
                          const groups = groupModelsByProvider(allModels);
                          const priceRefMap = modelConfigForSettings.model_price_reference || {};
                          const renderRow = (label, modelId) => {
                            const checked = allowlistSelectedIds.includes(modelId);
                            const priceRef = priceRefMap[modelId];
                            const isFree = priceRef === 0;
                            const priceObj = typeof priceRef === "object" && priceRef != null ? priceRef : null;
                            return (
                              <label
                                key={modelId}
                                className={`allowlist-checkbox-row${checked ? " is-checked" : ""}`}
                              >
                                <span className="allowlist-checkbox-wrap">
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={async () => {
                                      const prevIds = allowlistSelectedIds;
                                      const nextIds = checked
                                        ? prevIds.filter((id) => id !== modelId)
                                        : [...prevIds, modelId];
                                      if (nextIds.length === 0) return;
                                      setAllowlistSelectedIds(nextIds);
                                      setAllowlistSaveError("");
                                      if (!coreApi?.setModelAllowlist) return;
                                      try {
                                        const res = await coreApi.setModelAllowlist({ model_ids: nextIds });
                                        setModelConfigForSettings((prev) =>
                                          prev
                                            ? {
                                                ...prev,
                                                allowlist_ids: res?.allowlist_ids ?? nextIds,
                                                all_models: res?.all_models ?? prev.all_models,
                                                model_price_reference: res?.model_price_reference ?? prev.model_price_reference,
                                              }
                                            : prev,
                                        );
                                        if (res?.available_models && typeof res.available_models === "object") {
                                          setAvailableModels(res.available_models);
                                        }
                                        if (res?.model_price_reference && typeof res.model_price_reference === "object") {
                                          setModelPriceReference(res.model_price_reference);
                                        }
                                        if (typeof res?.selected_model === "string") {
                                          setSelectedModel(res.selected_model.trim());
                                        }
                                      } catch (e) {
                                        setAllowlistSelectedIds(prevIds);
                                        const msg = e?.message || String(e);
                                        setAllowlistSaveError(
                                          msg.includes("Not found") || msg.includes("404")
                                            ? "当前 Core 未支持 allowlist 接口，请更新 Core 并实现 POST /v1/models/allowlist（参见 FlopsDesktop/docs/core-api.md）"
                                            : msg,
                                        );
                                      }
                                    }}
                                  />
                                </span>
                                <span className="allowlist-checkbox-label">{label}</span>
                                <span className="allowlist-price-wrap">
                                  {isFree ? (
                                    <span className="allowlist-price-badge is-free">免费</span>
                                  ) : priceObj ? (
                                    <span className="allowlist-price-badge">
                                      入 ${priceObj.input} · 出 ${priceObj.output} /M
                                    </span>
                                  ) : null}
                                </span>
                              </label>
                            );
                          };
                          return ALLOWLIST_PROVIDER_ORDER.map((provider) => {
                            const entries = groups[provider];
                            if (!entries || entries.length === 0) return null;
                            const isExpanded = allowlistProvidersExpanded[provider] !== false;
                            return (
                              <div key={provider} className="allowlist-provider-section">
                                <button
                                  type="button"
                                  className="allowlist-provider-header"
                                  onClick={() =>
                                    setAllowlistProvidersExpanded((prev) => ({ ...prev, [provider]: !prev[provider] }))
                                  }
                                >
                                  <span className="allowlist-provider-chevron">
                                    {isExpanded ? <ChevronDown size={18} /> : <ChevronRight size={18} />}
                                  </span>
                                  <span className="allowlist-provider-name">{provider}</span>
                                  <span className="allowlist-provider-count">{entries.length}</span>
                                </button>
                                {isExpanded ? (
                                  <div className="allowlist-checkbox-list allowlist-provider-body">
                                    {entries.map(([label, modelId]) => renderRow(label, modelId))}
                                  </div>
                                ) : null}
                              </div>
                            );
                          });
                        })()}
                      </>
                    )}
                  </section>
                  ) : null}
                  {activeSettingsSection === "general" ? (
                  <section className="settings-section">
                    <h4 className="settings-section-title">常规</h4>
                    <div className="startup-toggle-row">
                      <span className="startup-toggle-label">开机自动启动 Core Service</span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={startupSetting.enabled}
                        onClick={handleToggleStartup}
                        disabled={startupCtlLoading || !startupSetting.supported}
                        className={`startup-toggle${startupSetting.enabled ? " is-on" : ""}`}
                        title={
                          !startupSetting.supported
                            ? "当前模式不支持"
                            : startupSetting.enabled
                              ? "点击关闭开机自动启动"
                              : "点击开启开机自动启动"
                        }
                      >
                        <span className="startup-toggle-thumb" />
                      </button>
                      <span className="conversation-meta startup-toggle-status">
                        {!startupSetting.supported
                          ? "not supported in dev"
                          : startupCtlLoading
                            ? "updating..."
                            : startupSetting.enabled
                              ? "enabled"
                              : "disabled"}
                      </span>
                    </div>
                    <div className="startup-toggle-row">
                      <span className="startup-toggle-label">关闭窗口时</span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={!windowCloseBehavior.destroyWindowOnClose}
                        onClick={handleToggleWindowCloseBehavior}
                        disabled={windowCloseCtlLoading}
                        className={`startup-toggle${!windowCloseBehavior.destroyWindowOnClose ? " is-on" : ""}`}
                        title={
                          windowCloseBehavior.destroyWindowOnClose
                            ? "当前：关闭即销毁，再次打开为新建窗口。点击改为保留窗口。"
                            : "当前：关闭仅隐藏，再次打开为恢复。点击改为关闭即销毁。"
                        }
                      >
                        <span className="startup-toggle-thumb" />
                      </button>
                      <span className="conversation-meta startup-toggle-status">
                        {windowCloseCtlLoading
                          ? "updating..."
                          : windowCloseBehavior.destroyWindowOnClose
                            ? "关闭即销毁（再次打开为新建）"
                            : "关闭仅隐藏（再次打开为恢复）"}
                      </span>
                    </div>
                    <div className="startup-toggle-row">
                      <span className="startup-toggle-label">应用图标</span>
                      <select
                        className="app-icon-select"
                        value={appIcon.appIcon}
                        onChange={(e) => handleSelectAppIcon(e.target.value)}
                        disabled={appIconCtlLoading || appIconOptions.length === 0}
                        title="切换任务栏/托盘与窗口上显示的图标"
                      >
                        {appIconOptions.map((opt) => (
                          <option key={opt.id} value={opt.id}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                      <span className="conversation-meta startup-toggle-status">
                        {appIconCtlLoading ? "updating..." : ""}
                      </span>
                    </div>
                  </section>
                  ) : null}
                  {activeSettingsSection === "updates" ? (
                  <section className="settings-section">
                    <h4 className="settings-section-title">应用更新</h4>
                    <div className="startup-toggle-row app-update-row">
                      <span className="startup-toggle-label">当前版本</span>
                      <span className="conversation-meta app-update-version">
                        {appVersion ? appVersion : "—"}
                      </span>
                      <button
                        type="button"
                        className="app-update-check-btn"
                        onClick={handleCheckForUpdates}
                        disabled={updateStatus === "checking" || updateStatus === "downloading"}
                        title="检查是否有新版本"
                      >
                        {updateStatus === "checking" ? "检查中…" : "检查更新"}
                      </button>
                      {updateStatus !== "idle" || updateError ? (
                        <span className="conversation-meta startup-toggle-status app-update-status">
                          {updateStatus === "checking" ? "正在检查…" : null}
                          {updateStatus === "up-to-date" ? "已是最新版" : null}
                          {updateStatus === "available" ? `发现新版本 ${updateNewVersion}，正在下载…` : null}
                          {updateStatus === "downloading" ? `下载中 ${Math.round(updateProgress)}%` : null}
                          {updateStatus === "downloaded" ? "新版本已就绪" : null}
                          {updateStatus === "error" && updateError ? updateError : null}
                        </span>
                      ) : null}
                      {updateStatus === "downloaded" ? (
                        <button
                          type="button"
                          className="app-update-install-btn"
                          onClick={handleQuitAndInstall}
                          title="立即重启并安装新版本"
                        >
                          安装并重启
                        </button>
                      ) : null}
                    </div>
                    <div className="version-history-section">
                      <div className="version-history-header">
                        <button
                          type="button"
                          className="version-history-toggle"
                          onClick={() => {
                            const next = !versionHistoryExpanded;
                            setVersionHistoryExpanded(next);
                            if (next && versionHistory.length === 0 && coreApi?.getVersionHistory) {
                              handleLoadVersionHistory();
                            }
                          }}
                          title={versionHistoryExpanded ? "点击收起" : "点击展开"}
                        >
                          <span className={`version-history-chevron${!versionHistoryExpanded ? " is-expanded" : ""}`} />
                          <h5 className="version-history-title">
                            历史版本
                            {versionHistory.length > 0 ? ` (${versionHistory.length})` : ""}
                          </h5>
                        </button>
                        {versionHistoryExpanded ? (
                          <button
                            type="button"
                            className="version-history-refresh-btn"
                            onClick={handleLoadVersionHistory}
                            disabled={versionHistoryLoading}
                            title="刷新列表"
                          >
                            <RefreshCw size={16} className={versionHistoryLoading ? "version-history-refresh-icon spinning" : "version-history-refresh-icon"} />
                          </button>
                        ) : null}
                      </div>
                      {versionHistoryError ? (
                        <p className="error-message settings-error">{versionHistoryError}</p>
                      ) : null}
                      {versionHistoryExpanded ? (
                        <div className="version-history-list">
                          {/* 当前版本卡片（始终展示，默认折叠更新说明） */}
                          <div className="version-history-item is-current">
                            <div className="version-history-item-info">
                              <span className="version-history-version">
                                v{appVersion}
                                <span className="version-history-current-badge">当前</span>
                              </span>
                              <span className="version-history-meta">当前安装的版本</span>
                            </div>
                            <div className="version-history-item-actions" />
                            {changelogByVersion[appVersion] ? (
                              <div className="version-item-changelog">
                                <button
                                  type="button"
                                  className="version-changelog-toggle"
                                  onClick={() =>
                                    setExpandedChangelogVersion((prev) => (prev === appVersion ? null : appVersion))
                                  }
                                  title={expandedChangelogVersion === appVersion ? "点击收起" : "点击展开"}
                                >
                                  <span className="version-changelog-chevron">
                                    {expandedChangelogVersion === appVersion ? (
                                      <ChevronDown size={16} />
                                    ) : (
                                      <ChevronRight size={16} />
                                    )}
                                  </span>
                                  更新说明
                                </button>
                                {expandedChangelogVersion === appVersion ? (
                                  <ul
                                    className="changelog-changes"
                                    onDoubleClick={() => {
                                      setWelcomeDialogDisplayVersion(appVersion);
                                      setWelcomeDialogFromDoubleClick(true);
                                      setWelcomeDialogOpen(true);
                                    }}
                                    title="双击弹出更新说明弹窗"
                                  >
                                    {(changelogByVersion[appVersion].changes || []).map((line, i) => (
                                      <li key={i} className="changelog-change-item">
                                        {line}
                                      </li>
                                    ))}
                                  </ul>
                                ) : null}
                              </div>
                            ) : null}
                          </div>
                          {versionHistoryLoading && versionHistory.length === 0 ? (
                            <p className="settings-section-desc">加载中…</p>
                          ) : null}
                          {!versionHistoryLoading && versionHistory.length > 0
                            ? versionHistory
                                .filter((rel) => rel.version !== appVersion)
                                .map((rel) => {
                                  const isCurrent = false;
                                const isDownloading = downloadingVersion === rel.version;
                                const entry = changelogByVersion[rel.version];
                                return (
                                  <div
                                    key={`${rel.version}-${rel.platform}`}
                                    className={`version-history-item${isCurrent ? " is-current" : ""}`}
                                  >
                                    <div className="version-history-item-info">
                                      <span className="version-history-version">
                                        v{rel.version}
                                        {isCurrent ? (
                                          <span className="version-history-current-badge">当前</span>
                                        ) : null}
                                      </span>
                                      <span className="version-history-meta">
                                        {rel.platform_label || rel.platform}
                                        {rel.uploaded_at ? ` · ${rel.uploaded_at.slice(0, 10)}` : ""}
                                        {rel.size ? ` · ${(rel.size / 1024 / 1024).toFixed(1)} MB` : ""}
                                      </span>
                                    </div>
                                    <div className="version-history-item-actions">
                                      {isDownloading ? (
                                        <span className="version-history-downloading">
                                          下载中 {downloadingPercent}%
                                        </span>
                                      ) : isCurrent ? null : (
                                        <button
                                          type="button"
                                          className="version-history-install-btn"
                                          onClick={() =>
                                            handleDownloadVersion(rel.version, rel.filename)
                                          }
                                          disabled={!!downloadingVersion}
                                          title={`下载并安装 v${rel.version}`}
                                        >
                                          安装此版本
                                        </button>
                                      )}
                                    </div>
                                    {entry ? (
                                      <div className="version-item-changelog">
                                        <button
                                          type="button"
                                          className="version-changelog-toggle"
                                          onClick={() =>
                                            setExpandedChangelogVersion((prev) =>
                                              prev === rel.version ? null : rel.version,
                                            )
                                          }
                                          title={
                                            expandedChangelogVersion === rel.version ? "点击收起" : "点击展开"
                                          }
                                        >
                                          <span className="version-changelog-chevron">
                                            {expandedChangelogVersion === rel.version ? (
                                              <ChevronDown size={16} />
                                            ) : (
                                              <ChevronRight size={16} />
                                            )}
                                          </span>
                                          更新说明
                                        </button>
                                        {expandedChangelogVersion === rel.version ? (
                                          <ul
                                            className="changelog-changes"
                                            onDoubleClick={() => {
                                              setWelcomeDialogDisplayVersion(rel.version);
                                              setWelcomeDialogFromDoubleClick(true);
                                              setWelcomeDialogOpen(true);
                                            }}
                                            title="双击弹出更新说明弹窗"
                                          >
                                            {(entry.changes || []).map((line, i) => (
                                              <li key={i} className="changelog-change-item">
                                                {line}
                                              </li>
                                            ))}
                                          </ul>
                                        ) : null}
                                      </div>
                                    ) : null}
                                  </div>
                                );
                              })
                            : null}
                          {!versionHistoryLoading && versionHistory.length === 0 ? (
                            <p className="settings-section-desc">暂无已发布版本。</p>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  </section>
                  ) : null}
                </div>
              </div>
            </div>
          ) : null}
        </div>
      </div>
      {welcomeDialogOpen ? (
        <div
          className="welcome-dialog-overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby="welcome-dialog-title"
        >
          <div className="welcome-dialog-backdrop" onClick={() => setWelcomeDialogOpen(false)} />
          <div className="welcome-dialog-card">
            <h2 id="welcome-dialog-title" className="welcome-dialog-title">
              {welcomeDialogKind === "upgrade"
                ? welcomeDialogPrevVersion
                  ? "欢迎使用 Flops 新版本 !"
                  : "欢迎使用 Flops !"
                : "版本已切换"}
            </h2>
            <p className="welcome-dialog-message">
              {welcomeDialogFromDoubleClick
                ? `Flops Desktop v${welcomeDialogDisplayVersion || appVersion}`
                : welcomeDialogKind === "upgrade"
                  ? welcomeDialogPrevVersion
                    ? `已从 v${welcomeDialogPrevVersion} 升级至 v${appVersion}`
                    : `Flops Desktop v${appVersion}`
                  : `当前运行版本为 v${appVersion}（上次为 v${welcomeDialogPrevVersion}）`}
            </p>
            {(changelogByVersion[welcomeDialogDisplayVersion || appVersion] ||
              (welcomeDialogKind === "upgrade" && changelogByVersion[appVersion])) ? (
              <div className="welcome-dialog-changelog">
                <div className="welcome-dialog-changelog-title">
                  What&apos;s new in {welcomeDialogDisplayVersion || appVersion}
                </div>
                <ul className="changelog-changes">
                  {((changelogByVersion[welcomeDialogDisplayVersion || appVersion] || changelogByVersion[appVersion])
                    ?.changes || []).map((line, i) => (
                    <li key={i} className="changelog-change-item">
                      {line}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            <div className="welcome-dialog-actions">
              <button
                type="button"
                className="btn btn-primary welcome-dialog-btn"
                onClick={() => setWelcomeDialogOpen(false)}
              >
                确定
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

const root = createRoot(document.getElementById("root"));
root.render(<App />);
