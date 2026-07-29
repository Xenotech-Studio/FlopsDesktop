import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { setGitProvider, setHostBridge } from "../git-util-ui-core/hostContext.js";
import { App as GitApp } from "../git-util-ui-core/App.jsx";
import { createCocoderGitProvider } from "../lib/cocoderGitAdapter/cocoderGitProvider.js";
import { createCocoderGitHostBridge } from "../lib/cocoderGitAdapter/cocoderGitHostBridge.js";
import { ensureGitCoreStylesInjected, GIT_SCOPE_CLASS } from "../lib/cocoderGitAdapter/scopedCss.js";
import "../cocoder-git-desktop.css";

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
 * 子模块导航：core 的 openSubmodule 经 bridge 回到这里，把子模块路径压进 repoStack
 * 并换 key 重挂 <GitApp>；头部提供返回上级。
 */
export default function CocoderGitView({
  session,
  deviceId,
  rootPath,
  onOpenFileAtLine = null,
  onOpenTerminal = null,
}) {
  ensureGitCoreStylesInjected();

  // 子模块导航栈：栈顶 = 当前仓库目录
  const [repoStack, setRepoStack] = useState(() => [String(rootPath || "")]);
  const repoPath = repoStack[repoStack.length - 1];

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

  const openSubmodule = useCallback((absPath) => {
    setRepoStack((stack) => [...stack, String(absPath || "")]);
  }, []);

  const { provider, bridge } = useMemo(() => {
    const p = createCocoderGitProvider({ session, deviceId, rootPath: repoPath, notify, pickResetMode });
    const b = createCocoderGitHostBridge({
      deviceId,
      getRepoRoot: () => p._getResolvedRoot(),
      onOpenFileAtLine: openFileFromGit,
      onOpenTerminal,
      onOpenRepo: openSubmodule,
    });
    return { provider: p, bridge: b };
  }, [session, deviceId, repoPath, notify, pickResetMode, openFileFromGit, onOpenTerminal, openSubmodule]);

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

  return (
    <div className="cocoder-git-view" role="region" aria-label="Git Graph">
      {banner ? (
        <div
          className={`cocoder-git-view__banner${banner.level === "error" ? " cocoder-git-view__banner--error" : ""}`}
          role="status"
        >
          {banner.text}
        </div>
      ) : null}

      <div className={GIT_SCOPE_CLASS} ref={scopeRef}>
        <GitApp key={`${deviceId}:${repoPath}`} />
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
