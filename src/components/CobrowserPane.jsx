import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, RotateCw, Plus, X, Globe, Maximize2, Hand, Play, MonitorOff } from "lucide-react";
import LeftPaneLeadControls from "./LeftPaneLeadControls.jsx";
import { cocoderListDevices } from "../lib/cocoderFs.js";

const HOME_URL = "https://www.bing.com";
const GLOBAL_GROUP = "__global__";

function groupKeyOf(conversationId) {
  const s = String(conversationId == null ? "" : conversationId).trim();
  return s || GLOBAL_GROUP;
}

/**
 * Cobrowser 左栏（协同浏览）：把内建浏览器嵌进对话区左侧一列，与 Cowriter/Coplanner/Cocoder 复用
 * 同一分栏外壳（.cowriter-doc-pane）。用户和 agent 共用同一浏览器实例（同一会话标签组）：
 *  - 用户可直接在其中浏览/点击/输入（原生 WebContentsView 覆盖在锚点上）。
 *  - agent 经 local_browser_* 操作同一组标签，操作实时可见（页内高亮 + 顶栏「Agent 正在操作」徽标 + 操作日志）。
 *  - 「接管」后 agent 调用被拒（user has taken over），「交还」后恢复。
 *
 * 标签按会话隔离（Phase 3）：所有 browser.command 都带 conversationId；主进程据此命中本会话标签组。
 * 主进程广播 browser:state / browser:agent-activity 带 groupKey，此组件按本会话 groupKey 过滤。
 */
export default function CobrowserPane({
  conversationId,
  layoutMode,
  onSelectLayoutMode,
  onClosePane,
  onMaximize,
  hideModeSwitcher = false,
  activeLayoutModes = undefined,
  paneActive = true,
  /** 分栏宽度/模式切换的重排信号（父级拖拽分隔条或切 mode 时自增），驱动锚点重新 setBounds 跟手 */
  reflowSignal = 0,
  /** 会话（用于跨机检测：session.device_id = 本机 executor id；并拉取在线执行端能力） */
  session = null,
}) {
  const api = typeof window !== "undefined" ? window.flopsCore : null;
  const browser = api && api.browser ? api.browser : null;
  const myGroupKey = groupKeyOf(conversationId);
  const localDeviceId = String(session?.device_id || "").trim();

  // 跨机检测（UI≠executor）：浏览器是 executor 上的本地资源，UI 只走本机 IPC。若该对话的浏览器
  // 会路由到别的执行端（本机不是浏览器执行端、而有远端浏览器执行端在线），本机 UI 直连的是无关的
  // 本机浏览器 → 灰化并提示，不做静默错误。完整跨机中继（screencast+input 回传）为后续项。
  const [crossMachine, setCrossMachine] = useState(null); // null=未知/同机；{deviceName}=跨机
  useEffect(() => {
    if (!session) return undefined;
    let alive = true;
    (async () => {
      try {
        const list = await cocoderListDevices({ session });
        if (!alive) return;
        const browserDevs = (list || []).filter(
          (d) => d.online && Array.isArray(d.capabilities) && d.capabilities.includes("executor.browser"),
        );
        if (browserDevs.length === 0) {
          setCrossMachine(null); // 无浏览器执行端：本机浏览器仍可供用户手动用，不算跨机
          return;
        }
        if (localDeviceId && browserDevs.some((d) => d.deviceId === localDeviceId)) {
          setCrossMachine(null); // 本机就是浏览器执行端：同机后门可用
          return;
        }
        // 本机非浏览器执行端、而有远端浏览器执行端在线 → 跨机
        setCrossMachine({ deviceName: browserDevs[0].name || browserDevs[0].deviceId });
      } catch {
        if (alive) setCrossMachine(null);
      }
    })();
    return () => {
      alive = false;
    };
  }, [session, localDeviceId]);
  const isCross = !!crossMachine;
  const anchorRef = useRef(null);
  const [tabs, setTabs] = useState([]);
  const [activeId, setActiveId] = useState(null);
  const [address, setAddress] = useState("");
  const [editingAddress, setEditingAddress] = useState(false);
  const [navState, setNavState] = useState({ canGoBack: false, canGoForward: false, loading: false });
  const [controlHolder, setControlHolder] = useState("idle");
  const [activityLog, setActivityLog] = useState([]);
  const [agentBusy, setAgentBusy] = useState(false);

  const activeTab = tabs.find((t) => t.id === activeId) || null;

  const sendBounds = useCallback(() => {
    if (!browser || !anchorRef.current) return;
    const r = anchorRef.current.getBoundingClientRect();
    // 离屏/收起时 rect 为 0：不发送 0 锚点（显隐由 setVisible 控制）。否则会把该组 bounds 清成 0，
    // 在「最大化」共享同一组的场景下会把全屏视图也挤成 0 → 黑屏。
    if (!(r.width > 0 && r.height > 0)) return;
    browser.setBounds({ x: r.x, y: r.y, width: r.width, height: r.height }, conversationId);
  }, [browser, conversationId]);

  const refreshState = useCallback(async () => {
    if (!browser) return;
    try {
      const res = await browser.command("get_state", {}, conversationId);
      if (res && res.ok && res.result) {
        const r = res.result;
        setTabs(r.tabs || []);
        setActiveId(r.activeId || null);
        if (typeof r.controlHolder === "string") setControlHolder(r.controlHolder);
        if (r.tab) {
          setNavState({
            canGoBack: !!r.tab.canGoBack,
            canGoForward: !!r.tab.canGoForward,
            loading: !!r.tab.loading,
          });
        }
      }
    } catch (_e) {}
  }, [browser, conversationId]);

  // 订阅主进程状态广播（导航 / 标签 / 接管态），按本会话 groupKey 过滤。
  useEffect(() => {
    if (!browser) return undefined;
    const off = browser.onState((data) => {
      if (!data || data.groupKey !== myGroupKey) return;
      setTabs(data.tabs || []);
      setActiveId(data.activeId || null);
      if (typeof data.controlHolder === "string") setControlHolder(data.controlHolder);
    });
    return off;
  }, [browser, myGroupKey]);

  // 订阅 agent 操作事件（协同可视化）：更新「Agent 正在操作」徽标 + 追加操作日志。
  useEffect(() => {
    if (!browser || typeof browser.onActivity !== "function") return undefined;
    const off = browser.onActivity((ev) => {
      if (!ev || ev.groupKey !== myGroupKey) return;
      if (ev.phase === "start") setAgentBusy(true);
      else if (ev.phase === "end") setAgentBusy(false);
      setActivityLog((prev) => {
        const next = [
          { command: ev.command, label: ev.label || ev.command, phase: ev.phase, ref: ev.ref ?? null, ok: ev.ok, ts: Date.now() },
          ...prev,
        ];
        return next.slice(0, 30);
      });
    });
    return off;
  }, [browser, myGroupKey]);

  // 客观归属：注入本机 executor id（供窗口标注 executorId）。
  useEffect(() => {
    if (!browser || typeof browser.identify !== "function" || !localDeviceId) return;
    try {
      browser.identify(localDeviceId);
    } catch (_e) {}
  }, [browser, localDeviceId]);

  // UI 消费者引用计数：挂载 +1、卸载 -1，供主进程 GC 判定不回收有 UI 的对话。
  useEffect(() => {
    if (!browser || typeof browser.attachUI !== "function") return undefined;
    try {
      browser.attachUI(conversationId);
    } catch (_e) {}
    return () => {
      try {
        browser.detachUI(conversationId);
      } catch (_e) {}
    };
  }, [browser, conversationId]);

  // 首次显示时确保至少有一个标签页。跨机时不驱动本机浏览器（本机浏览器与 agent 用的远端无关）。
  useEffect(() => {
    if (!browser || isCross) return;
    (async () => {
      try {
        const res = await browser.command("tab.list", {}, conversationId);
        const list = res && res.ok && res.result ? res.result.tabs || [] : [];
        if (list.length === 0) {
          await browser.command("tab.new", { url: HOME_URL }, conversationId);
        }
      } catch (_e) {}
      refreshState();
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [browser, conversationId, isCross]);

  // 显隐：pane 挂载即显示本会话组，卸载/切走时隐藏（不销毁组，切回即恢复）。跨机时恒隐藏本机浏览器。
  useEffect(() => {
    if (!browser) return undefined;
    const wantVisible = !!paneActive && !isCross;
    browser.setVisible(wantVisible, conversationId);
    if (wantVisible) {
      requestAnimationFrame(() => {
        sendBounds();
        refreshState();
      });
    }
    return () => {
      try {
        browser.setVisible(false, conversationId);
      } catch (_e) {}
    };
  }, [browser, conversationId, paneActive, isCross, sendBounds, refreshState]);

  // 锚点尺寸/位置变化（含分隔条拖拽引起的 shell 宽度变化）→ 重新 setBounds。
  useEffect(() => {
    if (!browser || !anchorRef.current) return undefined;
    const ro = new ResizeObserver(() => {
      if (paneActive) sendBounds();
    });
    ro.observe(anchorRef.current);
    const onWinResize = () => {
      if (paneActive) sendBounds();
    };
    window.addEventListener("resize", onWinResize);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", onWinResize);
    };
  }, [browser, paneActive, sendBounds]);

  // 父级重排信号（拖拽分隔条 / 切 mode）：ResizeObserver 有批处理延迟，这里额外强制跟手一帧。
  useEffect(() => {
    if (paneActive) requestAnimationFrame(sendBounds);
  }, [reflowSignal, paneActive, sendBounds]);

  // 从全屏浏览器「最大化」返回本会话组时，重新抢回可见与锚点（visibleGroupKey 是主进程单例）。
  useEffect(() => {
    if (!browser) return undefined;
    const onReclaim = (e) => {
      const gk = String((e && e.detail && e.detail.groupKey) || "");
      if (gk !== myGroupKey || !paneActive) return;
      browser.setVisible(true, conversationId);
      requestAnimationFrame(() => {
        sendBounds();
        refreshState();
      });
    };
    window.addEventListener("flops:cobrowser-reclaim", onReclaim);
    return () => window.removeEventListener("flops:cobrowser-reclaim", onReclaim);
  }, [browser, myGroupKey, conversationId, paneActive, sendBounds, refreshState]);

  // 地址栏跟随当前 tab（非编辑态时）。
  useEffect(() => {
    if (!editingAddress) setAddress(activeTab ? activeTab.url || "" : "");
  }, [activeTab, editingAddress]);

  const go = useCallback(
    (url) => {
      if (!browser) return;
      browser.command("navigate", { url, wait: false }, conversationId);
      setEditingAddress(false);
    },
    [browser, conversationId],
  );

  const navAction = useCallback(
    (action) => {
      if (!browser) return;
      browser.command("navigate", { action, wait: false }, conversationId);
    },
    [browser, conversationId],
  );

  const onTakeover = useCallback(() => {
    if (browser && typeof browser.takeover === "function") browser.takeover(conversationId);
  }, [browser, conversationId]);
  const onResume = useCallback(() => {
    if (browser && typeof browser.resume === "function") browser.resume(conversationId);
  }, [browser, conversationId]);

  const lastActivity = activityLog[0] || null;
  const statusText = useMemo(() => {
    if (controlHolder === "user") return "你已接管——Agent 暂停操作";
    if (agentBusy || controlHolder === "agent") {
      return lastActivity ? `Agent 正在${lastActivity.label}…` : "Agent 正在操作…";
    }
    return "";
  }, [controlHolder, agentBusy, lastActivity]);

  if (!browser) {
    return (
      <aside className="cowriter-doc-pane left-pane-placeholder left-pane-placeholder--cobrowser" aria-label="浏览器工作区">
        <div className="left-pane-placeholder__body">
          <p style={{ margin: "auto", color: "var(--color-text-muted)" }}>
            当前环境不支持内建浏览器（需在 FlopsDesktop 应用内运行）。
          </p>
        </div>
      </aside>
    );
  }

  return (
    <aside className="cowriter-doc-pane left-pane-placeholder left-pane-placeholder--cobrowser" aria-label="浏览器工作区">
      {/* 顶栏：模式切换器 + 标签条 + 最大化/收起 */}
      <div className="cowriter-doc-floating-bar cobrowser-bar">
        <div className="cowriter-doc-tabs" role="tablist" aria-label="浏览器标签页">
          <div className="cowriter-doc-tabs-scroll">
            <div className="cowriter-doc-tabs-track cobrowser-tabs-track">
              {!hideModeSwitcher ? (
                <LeftPaneLeadControls
                  mode={layoutMode}
                  onSelectMode={onSelectLayoutMode}
                  activeModes={activeLayoutModes}
                  catalogMode="menu"
                />
              ) : null}
              {tabs.map((t) => (
                <div
                  key={t.id}
                  className={`browser-tab${t.id === activeId ? " is-active" : ""}`}
                  onClick={() => browser.command("tab.activate", { id: t.id }, conversationId)}
                  title={t.url || t.title || ""}
                >
                  <Globe size={13} className="browser-tab-icon" aria-hidden />
                  <span className="browser-tab-label">{t.title || t.url || "新标签页"}</span>
                  <button
                    type="button"
                    className="browser-tab-close"
                    onClick={(e) => {
                      e.stopPropagation();
                      browser.command("tab.close", { id: t.id }, conversationId);
                    }}
                    aria-label="关闭标签页"
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}
              <button
                type="button"
                className="browser-tab-new"
                onClick={() => browser.command("tab.new", { url: HOME_URL }, conversationId)}
                title="新建标签页"
                aria-label="新建标签页"
              >
                <Plus size={15} />
              </button>
            </div>
          </div>
        </div>
        <div className="cowriter-doc-close-slot cobrowser-actions">
          {typeof onMaximize === "function" ? (
            <button
              type="button"
              className="cowriter-doc-pane-close"
              onClick={() => onMaximize(conversationId)}
              title="在全屏浏览器中打开（同一实例）"
              aria-label="最大化浏览器"
            >
              <Maximize2 size={15} strokeWidth={2} aria-hidden />
            </button>
          ) : null}
          <button
            type="button"
            className="cowriter-doc-pane-close"
            onClick={onClosePane}
            title="收起浏览器工作区（恢复单列聊天）"
            aria-label="收起浏览器工作区"
          >
            <X size={16} strokeWidth={2} aria-hidden />
          </button>
        </div>
      </div>

      {/* 地址栏 + 接管状态 */}
      <div className="browser-addressbar cobrowser-addressbar">
        <button
          type="button"
          className="browser-nav-btn"
          disabled={!navState.canGoBack}
          onClick={() => navAction("back")}
          title="后退"
          aria-label="后退"
        >
          <ArrowLeft size={16} />
        </button>
        <button
          type="button"
          className="browser-nav-btn"
          disabled={!navState.canGoForward}
          onClick={() => navAction("forward")}
          title="前进"
          aria-label="前进"
        >
          <ArrowRight size={16} />
        </button>
        <button
          type="button"
          className="browser-nav-btn"
          onClick={() => navAction("reload")}
          title="刷新"
          aria-label="刷新"
        >
          <RotateCw size={15} />
        </button>
        <form
          className="browser-address-form"
          onSubmit={(e) => {
            e.preventDefault();
            go(address);
          }}
        >
          <input
            className="browser-address-input"
            value={address}
            placeholder="输入网址或搜索内容"
            onChange={(e) => setAddress(e.target.value)}
            onFocus={(e) => {
              setEditingAddress(true);
              e.target.select();
            }}
            onBlur={() => setEditingAddress(false)}
            spellCheck={false}
          />
        </form>
        {controlHolder === "user" ? (
          <button type="button" className="cobrowser-control-btn cobrowser-control-btn--resume" onClick={onResume} title="把控制交还给 Agent">
            <Play size={13} strokeWidth={2} aria-hidden />
            <span>交还 Agent</span>
          </button>
        ) : (
          <button type="button" className="cobrowser-control-btn cobrowser-control-btn--takeover" onClick={onTakeover} title="我来接管，暂停 Agent 操作">
            <Hand size={13} strokeWidth={2} aria-hidden />
            <span>接管</span>
          </button>
        )}
      </div>

      {/* 网页占位锚点：主进程 WebContentsView 覆盖在此矩形上 */}
      <div className="cobrowser-viewport-wrap">
        {isCross ? (
          // 跨机降级：浏览器资源在别的执行端上，本机 UI 只走 IPC，直连不到那台的浏览器。
          // 灰化并说明，不静默显示无关的本机浏览器。完整跨机中继（screencast+input）为后续项。
          <div className="cobrowser-cross-machine" role="status">
            <MonitorOff size={30} strokeWidth={1.5} aria-hidden />
            <div className="cobrowser-cross-title">浏览器运行在执行端「{crossMachine.deviceName}」</div>
            <div className="cobrowser-cross-desc">
              此界面与该执行端不在同一台设备，暂无法直连显示其浏览器画面。Agent 仍在那台设备上正常操作浏览器；
              跨设备实时呈现（画面中继 + 远程操作）为后续能力。
            </div>
          </div>
        ) : (
          <>
            <div className="browser-viewport-anchor cobrowser-viewport-anchor" ref={anchorRef} />
            {statusText ? (
              <div
                className={`cobrowser-status${controlHolder === "user" ? " cobrowser-status--user" : " cobrowser-status--agent"}`}
                role="status"
              >
                <span className="cobrowser-status-dot" aria-hidden />
                {statusText}
              </div>
            ) : null}
          </>
        )}
      </div>

      {/* 操作日志（协同可视化）：最近若干条 agent 操作 */}
      {activityLog.length > 0 ? (
        <div className="cobrowser-activity-log" aria-label="Agent 操作日志">
          {activityLog.slice(0, 6).map((it, i) => (
            <div key={`${it.ts}-${i}`} className={`cobrowser-activity-item${it.phase === "start" ? " is-start" : ""}`}>
              <span className="cobrowser-activity-label">{it.label}</span>
              {it.ref != null ? <span className="cobrowser-activity-ref">#{it.ref}</span> : null}
              <span className="cobrowser-activity-phase">{it.phase === "start" ? "开始" : it.ok === false ? "失败" : "完成"}</span>
            </div>
          ))}
        </div>
      ) : null}
    </aside>
  );
}
