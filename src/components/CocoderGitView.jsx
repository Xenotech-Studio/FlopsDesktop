import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Monitor } from "lucide-react";
import { emitHostEvent } from "../git-util-ui-core/hostEvents.js";
import { App as GitApp } from "../git-util-ui-core/App.jsx";
import { createCocoderGitProvider, readGitPayloadCache } from "../lib/cocoderGitAdapter/cocoderGitProvider.js";
import { createCocoderGitHostBridge } from "../lib/cocoderGitAdapter/cocoderGitHostBridge.js";
import { ensureGitCoreStylesInjected, GIT_SCOPE_CLASS } from "../lib/cocoderGitAdapter/scopedCss.js";
import { registerGitView } from "../lib/cocoderGitAdapter/gitViewRegistry.js";
import "../cocoder-git-desktop.css";

/**
 * 把 core <App> 渲染期抛出的异常截在 git 窗口内部，转成友好错误卡片——避免冒泡成
 * webpack dev 全屏 error overlay（那层会连宿主 tab 栏 / 关闭按钮一起盖掉，用户被困无法退出）。
 * 异步异常（provider 命令 reject）不经此边界——已在 provider 内收敛为 resolve(null) + onFatal
 * 上报，本边界只兜底 core 渲染期的同步抛错，双保险。
 * resetKey 变化（重试 / 切换仓库）时清空错误、重新挂载 children。
 */
class GitViewErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error) {
    return { error };
  }
  componentDidCatch(error, info) {
    // eslint-disable-next-line no-console
    console.error("[CocoderGit] 渲染异常，已被错误边界截获", error, info);
  }
  componentDidUpdate(prevProps) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }
  render() {
    if (this.state.error) {
      return this.props.renderFallback(this.state.error.message || String(this.state.error));
    }
    return this.props.children;
  }
}

/** 友好错误面板：占满 core 作用域、居中卡片。宿主 tab 栏 / 关闭按钮在本组件之外、不受影响。 */
function GitFatalError({ title, message, path, onRetry }) {
  return (
    <div className="cocoder-git-view__error" role="alert">
      <div className="cocoder-git-view__error-icon" aria-hidden="true">
        !
      </div>
      <div className="cocoder-git-view__error-title">{title}</div>
      {message ? <div className="cocoder-git-view__error-msg">{message}</div> : null}
      {path ? (
        <div className="cocoder-git-view__error-path" title={path}>
          {path}
        </div>
      ) : null}
      <div className="cocoder-git-view__error-hint">可切换到其它标签，或关闭此 Git 窗口。</div>
      {onRetry ? (
        <button type="button" className="cocoder-git-view__error-retry" onClick={onRetry}>
          重试
        </button>
      ) : null}
    </div>
  );
}

/**
 * 把已持久化的 layoutState 同步落到 DOM，镜像 core 三处布局 useEffect 的属性映射：
 *   - .sidebar               width  ← sidebarWidth               （App.jsx）
 *   - #commitDetailWrap      height ← commitDetailHeight         （CommitGraphView.jsx）
 *   - .local-changes-left    width  ← localChangesLeftWidth      （LocalChangesView.jsx）
 *   - .local-changes-commit-form height ← localChangesCommitFormHeight
 *   - .unstaged/.staged-section flex ← localChangesUnstagedRatio
 * 存的值在 save 时已 clamp，且每个目标元素在对应轴上都有 CSS min/max 兜底，故此处按原值直接落，
 * 不复制 core 的 clamp 常量（真 panelData 到达时 core 会用相同值再规范一次）。
 */
function applyLayoutStateToDom(root, ls) {
  if (!root || !ls || typeof ls !== "object") return;
  const px = (v) => (typeof v === "number" && isFinite(v) ? `${v}px` : null);
  const setSize = (sel, prop, v) => {
    const el = root.querySelector(sel);
    const val = px(v);
    if (el && val) el.style[prop] = val;
  };
  setSize(".sidebar", "width", ls.sidebarWidth);
  setSize("#commitDetailWrap", "height", ls.commitDetailHeight);
  setSize(".local-changes-left", "width", ls.localChangesLeftWidth);
  setSize(".local-changes-commit-form", "height", ls.localChangesCommitFormHeight);
  const r = ls.localChangesUnstagedRatio;
  if (typeof r === "number" && isFinite(r)) {
    const scope = root.querySelector(".main-view-local-changes") || root;
    const un = scope.querySelector(".unstaged-section");
    const st = scope.querySelector(".staged-section");
    if (un) un.style.flex = `${r} 1 0`;
    if (st) st.style.flex = `${1 - r} 1 0`;
  }
}

// 实例频道序号：core 的 hostEvents 默认是全局广播，池里每条 git tab 各挂一份 <GitApp>，
// 必须各自领一个频道，否则 A 仓库的 panelData 会灌进 B 仓库的面板。用自增序号而非
// `deviceId:repoPath`——同一个仓库可能在两个对话里各开一条 tab，路径不足以区分实例。
let _channelSeq = 0;

/**
 * Cocoder 的 Git Graph 视图：挂载 git-util-ui-core 的 <App>，注入 Cocoder 适配器
 * （CocoderGitProvider / CocoderGitHostBridge），以浮层形式盖满 CocoderPane。
 *
 * 【一条 git tab 一个实例】本组件绑定的 (deviceId, rootPath) 终生不变，宿主（CocoderPane）
 * 按 tab key 维护一个实例池，切 tab 只翻 display（见其 git 池注释）。于是每个仓库各自保留
 * commit 草稿 / 选中文件 / 滚动位置 / Local Changes-All Commits 视图 / diff，切回零延迟。
 * 支撑它的 core 侧隔离（1cab587）：
 *   · gitUtilCtx 注入本实例专属的 provider/bridge/channel，不再走模块级单例；
 *   · visible=false 时 core 停掉 document 级键盘监听，隐藏实例不会接住 Enter 去 stage 文件；
 *   · core 用自己的 sidebarRef 而非 document.querySelector('.sidebar') 做布局。
 *
 * 子模块导航：core 的 openSubmodule 经 bridge 回到这里，向宿主请求「以子模块绝对路径另开
 * 一条 git tab」（onOpenSubmoduleRepo），镜像 VS Code 双击 submodule 开新 webview——而非在
 * 当前 tab 内换 repoPath（旧行为：tab key/标题不变、只偷换仓库，视觉上父仓库名对不上）。
 */
export default function CocoderGitView({
  session,
  deviceId,
  deviceName = null,
  rootPath,
  visible = true,
  onOpenFileAtLine = null,
  onOpenTerminal = null,
  onOpenSubmoduleRepo = null,
  // 「引用给 AI」出口：core 右键菜单 → bridge 现取 diff/stat 拼成一条 flops_refs 引用 → 这里上抛，
  // 宿主插进 composer（ChatConversationPanel.insertRefIntoComposer）。不给 = core 菜单里不出现该项。
  onInsertRef = null,
}) {
  ensureGitCoreStylesInjected();

  // 当前仓库目录 = 本 tab 的 rootPath。子模块不再在 tab 内导航，而是另开一条 git tab
  // （见 openSubmoduleRepo）。
  const repoPath = String(rootPath || "");

  // 本实例的 core 事件频道，随实例生灭。
  const channelRef = useRef(null);
  if (!channelRef.current) {
    _channelSeq += 1;
    channelRef.current = `cocoder-git-${_channelSeq}`;
  }
  const channel = channelRef.current;

  // 宿主回调走 ref：它们每次渲染换身份，直接入 provider/bridge 依赖会让整个 <GitApp> 重挂。
  const openFileAtLineRef = useRef(onOpenFileAtLine);
  const openTerminalRef = useRef(onOpenTerminal);
  const openSubmoduleRepoRef = useRef(onOpenSubmoduleRepo);
  const insertRefRef = useRef(onInsertRef);
  openFileAtLineRef.current = onOpenFileAtLine;
  openTerminalRef.current = onOpenTerminal;
  openSubmoduleRepoRef.current = onOpenSubmoduleRepo;
  insertRefRef.current = onInsertRef;
  // 「本宿主到底提不提供引用能力」是个静态事实（宿主要么有 composer 要么没有），只在 bridge 创建时
  // 判一次即可；进 deps 只为极端情况下（prop 从 null 变成函数）能重建。CocoderPane 传的是稳定
  // useCallback，实际不会触发重建 → 不会白跑一趟 git log。
  const canInsertRef = typeof onInsertRef === "function";

  // 外壳层可在仓库路径前注入自定义节点（设备图标+名称等），默认 null 无注入。
  const beforeRepoTab = useMemo(() => {
    if (!deviceName) return null;
    return (
      <span className="cocoder-git-device" title={deviceName}>
        <Monitor size={11} aria-hidden />
        <span>{deviceName}</span>
      </span>
    );
  }, [deviceName]);

  // 致命错误（当前主要是「目标目录不是 Git 仓库」）：provider 经 onFatal 上报，这里叠一层
  // 持久友好面板（core <App> 只藏不卸），而不是让 rejection 冒泡成全屏 overlay 把用户困住。
  // reloadNonce：重试时递增 → 重建 provider（fresh ctx，重跑 rev-parse）并给 <GitApp> 换 key
  // 强制重挂——core 只在 mount 拉一次数据，不重挂就只能干看着旧面板。重试是罕见的显式操作，
  // 全量重来正是想要的语义。
  const [fatalError, setFatalError] = useState(null); // string | null
  const [reloadNonce, setReloadNonce] = useState(0);
  const onFatal = useCallback((msg) => setFatalError(String(msg || "不是 Git 仓库")), []);
  const retry = useCallback(() => {
    setFatalError(null);
    setReloadNonce((n) => n + 1);
  }, []);

  // 通知横幅（provider 的错误/进度出口；error 停留久一些）
  const [banner, setBanner] = useState(null); // { text, level, nonce } | null
  const bannerNonceRef = useRef(0);
  const notify = useCallback((text, level = "error") => {
    bannerNonceRef.current += 1;
    setBanner({ text: String(text || ""), level, nonce: bannerNonceRef.current });
  }, []);
  useEffect(() => {
    if (!banner) return undefined;
    const t = setTimeout(() => setBanner(null), banner.level === "error" ? 6000 : 3500);
    return () => clearTimeout(t);
  }, [banner]);

  // reset 模式选择弹窗（Electron 无 window.prompt）：provider 经 pickResetMode 请求
  const [resetPick, setResetPick] = useState(null); // { ref, targetSha, defaultMode, resolve } | null
  const pickResetMode = useCallback(
    ({ ref, targetSha, defaultMode }) =>
      new Promise((resolve) => {
        setResetPick({ ref, targetSha, defaultMode, resolve });
      }),
    [],
  );
  const settleResetPick = useCallback(
    (mode) => {
      setResetPick((cur) => {
        cur?.resolve?.(mode);
        return null;
      });
    },
    [],
  );

  // provider/bridge 绑定本 tab 的目标，只在换 session / 重试（reloadNonce）时重建——重建 =
  // core 换 GitProvider 引用 = 全量重跑 git log。宿主回调走 ref 现读，不入依赖。
  const gitUtilCtx = useMemo(() => {
    const p = createCocoderGitProvider({
      session,
      deviceId,
      rootPath: repoPath,
      channel,
      notify,
      pickResetMode,
      onFatal,
    });
    const b = createCocoderGitHostBridge({
      deviceId,
      getRepoRoot: () => p._getResolvedRoot(),
      getGitProvider: () => p,
      // 只在宿主确实能收引用时挂——bridge 据此决定要不要暴露 referenceToAi，进而决定 core 菜单里
      // 出不出「引用给 AI」（见 core hostContext.referenceToAiMenuItem）。
      ...(canInsertRef ? { onInsertRef: (ref) => insertRefRef.current?.(ref) } : {}),
      // 打开文件：上报给宿主，宿主把文件 tab 激活，git 视图让位但保留在 tab 栏。
      onOpenFileAtLine: (payload) => openFileAtLineRef.current?.(payload),
      onOpenTerminal: (...args) => openTerminalRef.current?.(...args),
      // 双击子模块：向宿主请求以子模块绝对路径另开一条 git tab（key=git:{deviceId}:{absPath}），
      // 由宿主 openCocoderGitGraph 去重/切换。bridge 已把 core 给的相对路径拼成绝对路径。
      onOpenRepo: (absPath) => {
        const p2 = String(absPath || "").trim();
        if (p2) openSubmoduleRepoRef.current?.(deviceId, p2);
      },
    });
    return { git: p, host: b, channel };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, deviceId, repoPath, channel, notify, pickResetMode, onFatal, reloadNonce, canInsertRef]);
  const { git: provider, host: bridge } = gitUtilCtx;

  // 布局恢复提速：core 的 layoutState 走异步 panelData 下发（跟 git log 同批次），
  // 要等整批 git 命令跑完才落 DOM——视觉上先闪默认布局、过一会儿才跳到上次布局。
  // 这里在 mount 时同步读本地 pref 抢先落 DOM。仅 mount 一次：本实例活着期间 DOM 上的布局
  // 一直在（重复落还会盖掉「刚拖完、saveLayoutState 的 150ms debounce 未落盘」的新尺寸）。
  //
  // 必须是 passive useEffect 而非 useLayoutEffect：core 的 useEffect([panel.layoutState])
  // 在 mount 会以初始 null 跑一遍、写入「默认」尺寸；passive 阶段子先父后，本效应作为 GitApp
  // 的父级在其后执行才能盖过默认值（useLayoutEffect 会先于 core 的 passive 效应、反被默认值覆盖）。
  // 稍后真 panelData 到达时 core 用相同 saved 值重写，不冲突。
  const scopeRef = useRef(null);
  useEffect(() => {
    applyLayoutStateToDom(scopeRef.current, bridge.getLayoutState?.());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── mount 铺缓存：实例重建（对话切走再切回、重试）时 core 从空面板起步，要白等一整趟 git log。
  // 这里在 mount 的 passive 阶段把上次这个仓库的整包数据推给 core（正确仓库、只是稍旧），秒显；
  // core 自己的 mount 首刷（App/LocalChangesView 各一发，provider 侧已合成一批）随后整包覆盖。
  // 时机：passive 阶段子先父后，core 的订阅（useHostEvent）已在本效应之前挂好。
  // 切 tab 不再走这里——那时实例只是从 display:none 翻回来，数据原样还在。
  useEffect(() => {
    const cached = readGitPayloadCache(deviceId, repoPath);
    if (!cached?.panel) return;
    emitHostEvent("panelData", cached.panel, channel);
    if (cached.local) emitHostEvent("localChangesData", cached.local, channel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider]);

  // ── Agent git 写操作后自动刷新 ────────────────────────────────────────────
  // 执行端识别到 Agent 跑了 commit/push/checkout… → 服务端 inbox 广播 → index.js 派发
  // flopsGitWrite → 注册表按 (deviceId, repoPath) 找到本实例 → 这里重拉并推给 core。
  //
  // 用宿主主动推送而不是让 core 自己重拉：core 没有「外部触发刷新」的入口，但它本来就订阅
  // 'panelData' / 'localChangesData'（宿主主动推送通道，见 hostEvents 契约），与 mount 铺缓存
  // 走的是同一条路。
  //
  // 隐藏的 tab 也刷：切回来就是最新的，代价是一趟 git log；不刷的话切回去看到的是旧图，
  // 而「切 tab 不重挂」正是池化的前提（见组件头注释）。
  const refreshFromGitWrite = useCallback(() => {
    let cancelled = false;
    void (async () => {
      try {
        const panel = await provider.getPanelData();
        if (!cancelled && panel) emitHostEvent("panelData", panel, channel);
      } catch (_e) {
        /* 仓库被删/权限变化等：保持面板现状，用户手动刷新时会看到真实报错 */
      }
      try {
        const local = await provider.getLocalChanges();
        if (!cancelled && local) emitHostEvent("localChangesData", local, channel);
      } catch (_e) {
        /* 同上 */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [provider, channel]);

  useEffect(() => {
    if (!deviceId || !repoPath) return undefined;
    // 合并连发：一条命令里 `git add && git commit && git push` 只推一次，但 Agent 常常连着
    // 跑好几条工具调用（commit 一条、push 一条），债合并成一次重拉。
    let timer = null;
    const unregister = registerGitView({
      deviceId,
      repoPath,
      refresh: () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          refreshFromGitWrite();
        }, 250);
      },
    });
    return () => {
      if (timer) clearTimeout(timer);
      unregister();
    };
  }, [deviceId, repoPath, refreshFromGitWrite]);

  return (
    <div
      className="cocoder-git-view"
      role="region"
      aria-label="Git Graph"
    >
      {banner ? (
        <div
          className={`cocoder-git-view__banner${banner.level === "error" ? " cocoder-git-view__banner--error" : ""}`}
          role="status"
        >
          {banner.text}
        </div>
      ) : null}

      {/* 切 tab 无任何加载指示（对齐对话 tab）：进度条/骨架都已移除，刷新全程静默。 */}
      <div className={GIT_SCOPE_CLASS} ref={scopeRef}>
        <GitViewErrorBoundary
          resetKey={`${deviceId}:${repoPath}:${reloadNonce}`}
          renderFallback={(msg) => <GitFatalError title="Git 窗口出错" message={msg} onRetry={retry} />}
        >
          {/* <GitApp> 不因 fatal 卸载——重挂 = core 重跑全量 git log + 丢掉已恢复的布局/滚动位置。
              致命错误（目标不是 Git 仓库）时只把它 display:none 藏起来、叠上错误面板。 */}
          <div style={{ display: fatalError ? "none" : "contents" }}>
            <GitApp key={reloadNonce} beforeRepoTab={beforeRepoTab} visible={visible} gitUtilCtx={gitUtilCtx} />
          </div>
          {fatalError ? (
            <GitFatalError
              title="不是 Git 仓库"
              message="无法在此目录打开 Git 窗口 —— 它不是一个 Git 仓库。"
              path={repoPath}
              onRetry={retry}
            />
          ) : null}
        </GitViewErrorBoundary>
      </div>

      {resetPick ? (
        <div className="cocoder-git-view__modal-backdrop" onClick={() => settleResetPick(null)}>
          <div className="cocoder-git-view__modal" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div className="cocoder-git-view__modal-title">
              Reset {resetPick.ref} → {String(resetPick.targetSha || "").slice(0, 7)}
            </div>
            {[
              ["soft", "仅移动 HEAD，保留暂存区和工作区"],
              ["mixed", "移动 HEAD、重置暂存区，保留工作区"],
              ["hard", "移动 HEAD、暂存区和工作区"],
            ].map(([mode, desc]) => (
              <button
                key={mode}
                type="button"
                className={`cocoder-git-view__modal-option${
                  mode === resetPick.defaultMode ? " cocoder-git-view__modal-option--default" : ""
                }`}
                onClick={() => settleResetPick(mode)}
              >
                <b>{mode}</b>
                <span>{desc}</span>
              </button>
            ))}
            <button type="button" className="cocoder-git-view__modal-cancel" onClick={() => settleResetPick(null)}>
              取消
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
