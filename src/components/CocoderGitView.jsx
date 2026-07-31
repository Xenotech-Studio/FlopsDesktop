import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Monitor } from "lucide-react";
import { setGitProvider, setHostBridge } from "../git-util-ui-core/hostContext.js";
import { emitHostEvent } from "../git-util-ui-core/hostEvents.js";
import { App as GitApp } from "../git-util-ui-core/App.jsx";
import { createCocoderGitProvider, readGitPayloadCache } from "../lib/cocoderGitAdapter/cocoderGitProvider.js";
import { createCocoderGitHostBridge } from "../lib/cocoderGitAdapter/cocoderGitHostBridge.js";
import { ensureGitCoreStylesInjected, GIT_SCOPE_CLASS } from "../lib/cocoderGitAdapter/scopedCss.js";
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

/**
 * Cocoder 的 Git Graph 视图：挂载 git-util-ui-core 的 <App>，注入 Cocoder 适配器
 * （CocoderGitProvider / CocoderGitHostBridge），以浮层形式盖满 CocoderPane。
 *
 * 单例约束：core 的 setGitProvider/setHostBridge 与 hostEvents 都是模块级单例，
 * 同一时刻只能有一个 <GitApp> 实例存活。宿主（ChatConversationPanel）用 isActive
 * 门控挂载——面板切走即卸载，切回重挂全量刷新，保证单例始终绑定可见实例。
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
  onOpenFileAtLine = null,
  onOpenTerminal = null,
  onOpenSubmoduleRepo = null,
}) {
  ensureGitCoreStylesInjected();

  // 当前仓库目录 = 本 tab 的 rootPath。子模块不再在 tab 内导航，而是另开一条 git tab
  // （见 openSubmoduleRepo），每条 git tab 一个 rootPath、由 CocoderPane 按 key 重挂本组件。
  const repoPath = String(rootPath || "");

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

  // 致命错误（当前主要是「目标目录不是 Git 仓库」）：provider 经 onFatal 上报，这里换成
  // 持久友好面板（替代 core <App>），而不是让 rejection 冒泡成全屏 overlay 把用户困住。
  // reloadNonce：重试时递增 → 换 key 重建 provider（fresh ctx）+ 重挂 GitApp，重跑 rev-parse。
  const [fatalError, setFatalError] = useState(null); // string | null
  const [reloadNonce, setReloadNonce] = useState(0);
  const onFatal = useCallback((msg) => setFatalError(String(msg || "不是 Git 仓库")), []);
  const retry = useCallback(() => {
    setFatalError(null);
    setReloadNonce((n) => n + 1);
  }, []);
  // 切换仓库（子模块导航）或手动重载时清掉上一处的致命错误
  useEffect(() => {
    setFatalError(null);
  }, [deviceId, repoPath, reloadNonce]);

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

  // 打开文件：上报给宿主，宿主把文件 tab 激活，git 视图让位但保留在 tab 栏。
  const openFileFromGit = useCallback(
    (p) => {
      if (typeof onOpenFileAtLine === "function") onOpenFileAtLine(p);
    },
    [onOpenFileAtLine],
  );

  // 双击子模块：向宿主请求以子模块绝对路径另开一条 git tab（key=git:{deviceId}:{absPath}），
  // 由宿主 openCocoderGitGraph 去重/切换。bridge 已把 core 给的相对路径拼成绝对路径。
  const openSubmoduleRepo = useCallback(
    (absPath) => {
      const p = String(absPath || "").trim();
      if (!p || typeof onOpenSubmoduleRepo !== "function") return;
      onOpenSubmoduleRepo(deviceId, p);
    },
    [deviceId, onOpenSubmoduleRepo],
  );

  // provider/bridge 身份对 repoPath「稳定」——repoPath 刻意不入依赖：切到同设备另一个仓库时
  // 不重建 provider（重建=换单例=core useGit() 拿到旧引用直到重渲染），而是保留同一实例、经下方
  // repo 热切效应调 provider.setRepo(repoPath) 改指新仓库。首次创建 / 换设备 / 重试时才重建，
  // 那几种情况本组件的 key（deviceId+reloadNonce）也会变→整体重挂，天然对齐。
  const { provider, bridge } = useMemo(() => {
    const p = createCocoderGitProvider({ session, deviceId, rootPath: repoPath, notify, pickResetMode, onFatal });
    const b = createCocoderGitHostBridge({
      deviceId,
      getRepoRoot: () => p._getResolvedRoot(),
      onOpenFileAtLine: openFileFromGit,
      onOpenTerminal,
      onOpenRepo: openSubmoduleRepo,
    });
    return { provider: p, bridge: b };
    // reloadNonce 入依赖：重试时强制重建 provider（清掉旧 ctx.fatal，重跑 rev-parse）。
    // repoPath 用于创建时的初值但不入依赖（见上），故加 eslint-disable。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, deviceId, notify, pickResetMode, onFatal, openFileFromGit, onOpenTerminal, openSubmoduleRepo, reloadNonce]);

  // 每次渲染重申单例：children（GitApp）在本组件 render 之后才渲染，注入先于消费；
  // 幂等赋值，也兜底「其它实例曾覆盖单例」的场景。
  setGitProvider(provider);
  setHostBridge(bridge);

  // 布局恢复提速：core 的 layoutState 走异步 panelData 下发（跟 git log 同批次），
  // 要等整批 git 命令跑完才落 DOM——视觉上先闪默认布局、过一会儿才跳到上次布局。
  // 这里在 mount（及子模块切换重挂 GitApp，key=deviceId:repoPath）时同步读本地 pref 抢先落 DOM。
  //
  // 必须是 passive useEffect 而非 useLayoutEffect：core 的 useEffect([panel.layoutState])
  // 在 mount 会以初始 null 跑一遍、写入「默认」尺寸；passive 阶段子先父后，本效应作为 GitApp
  // 的父级在其后执行才能盖过默认值（useLayoutEffect 会先于 core 的 passive 效应、反被默认值覆盖）。
  // 稍后真 panelData 到达时 core 用相同 saved 值重写，不冲突。
  const scopeRef = useRef(null);
  useEffect(() => {
    applyLayoutStateToDom(scopeRef.current, bridge.getLayoutState?.());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deviceId, repoPath]);

  // ── Repo 热切换：同设备切到另一条 git tab 时，本组件与 <GitApp> 均不重挂（key 只含 deviceId），
  // 而是就地把稳定 provider 改指新仓库并主动重推数据。core 自身只在 mount 拉一次（App.jsx
  // useEffect([])），切仓库不触发它自刷——故这里驱动整个刷新：
  //   1) 先用 provider 的跨挂载缓存瞬时铺满（命中=秒显该仓库上次数据；未命中=推最小空骨架 +
  //      正确仓库名）——两者都避免「上一个仓库数据残留 / 全白空窗」的可见闪。
  //   2) 再拉真数据 revalidate，完成即经事件覆盖（panelData 驱动图/侧栏；localChangesData 驱动
  //      本地改动视图，仅当其挂载时有订阅者，未挂载则无害丢弃）。
  // 首次挂载跳过：core 的 mount 效应已按初始 repoPath 拉过一遍，避免双拉。
  const didSwitchMountRef = useRef(false);
  useEffect(() => {
    if (!didSwitchMountRef.current) {
      didSwitchMountRef.current = true;
      return undefined;
    }
    provider.setRepo(repoPath);

    const cached = readGitPayloadCache(deviceId, repoPath);
    if (cached?.panel) {
      emitHostEvent("panelData", cached.panel);
    } else {
      const base = repoPath.replace(/\/+$/, "");
      const name = base.slice(base.lastIndexOf("/") + 1) || base || repoPath;
      emitHostEvent("panelData", {
        type: "panelData",
        commits: [], currentBranch: "", branches: [], remotes: [], tags: [], submodules: [],
        localChangesCount: 0, refsForGraph: null,
        repoName: name,
        repoTabLabel: repoPath.length > 40 ? `${repoPath.slice(0, 37)}...` : repoPath,
      });
    }
    if (cached?.local) emitHostEvent("localChangesData", cached.local);

    let cancelled = false;
    (async () => {
      const panel = await provider.getPanelData();
      if (!cancelled && panel) emitHostEvent("panelData", panel);
      const local = await provider.getLocalChanges();
      if (!cancelled && local) emitHostEvent("localChangesData", local);
    })();
    return () => {
      cancelled = true;
    };
    // provider 对 repoPath 稳定；换设备/重试才换 provider，那时 key 也变→整体重挂→ref 复位跳过。
  }, [deviceId, repoPath, provider]);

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

      <div className={GIT_SCOPE_CLASS} ref={scopeRef}>
        <GitViewErrorBoundary
          resetKey={`${deviceId}:${repoPath}:${reloadNonce}`}
          renderFallback={(msg) => <GitFatalError title="Git 窗口出错" message={msg} onRetry={retry} />}
        >
          {fatalError ? (
            <GitFatalError
              title="不是 Git 仓库"
              message="无法在此目录打开 Git 窗口 —— 它不是一个 Git 仓库。"
              path={repoPath}
              onRetry={retry}
            />
          ) : (
            <GitApp key={`${deviceId}:${reloadNonce}`} beforeRepoTab={beforeRepoTab} />
          )}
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
