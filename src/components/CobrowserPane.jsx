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
  /** 本对话已声明的默认执行端 device_id（server 的 session_default_device_id 等，
   *  见 ChatConversationPanel.readConvDefaultDeviceId）。跨机判定的第一优先级。 */
  boundDeviceId = "",
}) {
  const api = typeof window !== "undefined" ? window.flopsCore : null;
  const browser = api && api.browser ? api.browser : null;
  const myGroupKey = groupKeyOf(conversationId);
  const localDeviceId = String(session?.device_id || "").trim();

  // 跨机判定（UI≠executor）：浏览器是 executor 上的本地资源。判据是**该对话的浏览器会落到哪台
  // 执行端**，而不是「本机有没有浏览器能力」——镜像后端 local_* 路由优先级
  // （backend/tools/executor_routing.py::_bound_executor_id_from_conversation + server.py 的
  // active_device_id 解析）：显式绑定（session_default_device_id…）> 唯一在线 > 唯一注册 > 不明确。
  //
  // 旧实现按「本机是不是 browser executor」判定：两台桌面端都上报 executor.browser 时双方都自认
  // 同机，各自驱动各自本机的 WebContentsView，谁也看不到对方的窗口，且连提示都不出（架构文档
  // §13 遗留项 #3 的「本机也是浏览器执行端但绑到远端」漏判）。
  const [routing, setRouting] = useState(null);
  useEffect(() => {
    if (!session) return undefined;
    let alive = true;
    (async () => {
      let list = [];
      try {
        list = (await cocoderListDevices({ session })) || [];
      } catch {
        if (alive) setRouting(null);
        return;
      }
      if (!alive) return;
      const hasBrowser = (d) => Array.isArray(d?.capabilities) && d.capabilities.includes("executor.browser");
      const online = list.filter((d) => d.online);
      const bound = String(boundDeviceId || "").trim();

      let target = bound ? list.find((d) => d.deviceId === bound) || null : null;
      if (!target && online.length === 1) target = online[0];
      if (!target && list.length === 1) target = list[0];

      if (target) {
        setRouting({
          targetId: target.deviceId,
          targetName: target.name || target.deviceId,
          targetOnline: !!target.online,
          targetHasBrowser: hasBrowser(target),
          ambiguous: false,
        });
        return;
      }

      // 不明确（多台在线、本对话未绑定）：agent 侧此时也会要求先 select_default_executor，
      // 不会静默选一台。UI 同样不猜：本机有浏览器能力就留在同机（用户仍可手动浏览）；
      // 本机没有、而恰好只有一台远端浏览器执行端在线时才指向它。
      const browserDevs = online.filter(hasBrowser);
      const localIsBrowser = !!localDeviceId && browserDevs.some((d) => d.deviceId === localDeviceId);
      if (localIsBrowser || browserDevs.length !== 1) {
        setRouting({
          targetId: localDeviceId,
          targetName: "",
          targetOnline: true,
          targetHasBrowser: localIsBrowser,
          ambiguous: true,
        });
        return;
      }
      setRouting({
        targetId: browserDevs[0].deviceId,
        targetName: browserDevs[0].name || browserDevs[0].deviceId,
        targetOnline: true,
        targetHasBrowser: true,
        ambiguous: true,
      });
    })();
    return () => {
      alive = false;
    };
  }, [session, localDeviceId, boundDeviceId]);

  const targetDeviceId = routing?.targetId || "";
  // 跨机 = 目标执行端存在、不是本机、且它确实具备浏览器能力（否则中继无对端，退回本机手动浏览）。
  const isCross = !!targetDeviceId && !!localDeviceId && targetDeviceId !== localDeviceId && !!routing?.targetHasBrowser;
  const crossDeviceId = isCross ? targetDeviceId : "";
  const crossDeviceName = routing?.targetName || targetDeviceId;
  const crossOffline = isCross && !routing?.targetOnline;
  const anchorRef = useRef(null);
  const canvasRef = useRef(null);
  const relayBusyRef = useRef(false);
  const lastFrameRef = useRef({ cssW: 0, cssH: 0, imgW: 0, imgH: 0 });

  // 跨机中继 RPC：POST /api/cobrowser/exec，经 server 转发到远端 executor 的浏览器（非 LLM 路径）。
  const relay = useCallback(
    async (command, cmdArgs = {}) => {
      const base = String(session?.server_base_url || "").replace(/\/+$/, "");
      const tok = String(session?.access_token || "").trim();
      if (!base || !crossDeviceId) return null;
      try {
        const res = await fetch(`${base}/api/cobrowser/exec`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...(tok ? { Authorization: `Bearer ${tok}` } : {}) },
          body: JSON.stringify({ device_id: crossDeviceId, conversation_id: conversationId, command, args: cmdArgs }),
        });
        if (!res.ok) return null;
        return await res.json();
      } catch {
        return null;
      }
    },
    [session, crossDeviceId, conversationId],
  );

  // 统一命令出口：跨机走 relay，同机走本机 IPC。
  const sendCmd = useCallback(
    (command, cmdArgs = {}) => {
      if (isCross) return relay(command, cmdArgs);
      if (browser) return browser.command(command, cmdArgs, conversationId);
      return null;
    },
    [isCross, relay, browser, conversationId],
  );

  // ── 服务端窗口记录（跨设备可见 + 重启可恢复）────────────────────────────────
  // 主进程注册表是本机内存，重启即失忆、跨设备互不可见。服务器上那份是**元数据**镜像：
  // 这个对话在哪些执行端上开过哪些窗口。它与实时标签条合并展示，但二者性质不同：
  //   实时标签（IPC/中继拿到）  = 真活着的 WebContentsView，可驱动；
  //   服务端记录里没有对应实时项 = 「未恢复」（本执行端重启后遗留）或「在别的设备上」。
  // WebContentsView 物理上只能在其 executor 机器上重建，所以「看得到」不等于「驱动得了」。
  const [serverWindows, setServerWindows] = useState([]);
  const fetchServerWindows = useCallback(async () => {
    const base = String(session?.server_base_url || "").replace(/\/+$/, "");
    const tok = String(session?.access_token || "").trim();
    const cid = String(conversationId || "").trim();
    if (!base || !tok || !cid) return;
    try {
      const res = await fetch(`${base}/api/cobrowser/windows?conversation_id=${encodeURIComponent(cid)}`, {
        headers: { Authorization: `Bearer ${tok}` },
      });
      if (!res.ok) return;
      const data = await res.json();
      setServerWindows(Array.isArray(data?.windows) ? data.windows : []);
    } catch {
      /* 离线/抖动：保留上一次结果，下一拍再刷 */
    }
  }, [session?.server_base_url, session?.access_token, conversationId]);

  useEffect(() => {
    if (!paneActive) return undefined;
    void fetchServerWindows();
    // 另一端开窗口不会推送到这里，低频轮询即可（标签条不是高频信息）。
    const t = setInterval(() => void fetchServerWindows(), 15000);
    return () => clearInterval(t);
  }, [paneActive, fetchServerWindows]);

  const [tabs, setTabs] = useState([]);
  const [activeId, setActiveId] = useState(null);
  const [address, setAddress] = useState("");
  const [editingAddress, setEditingAddress] = useState(false);
  const [navState, setNavState] = useState({ canGoBack: false, canGoForward: false, loading: false });
  const [controlHolder, setControlHolder] = useState("idle");
  const [activityLog, setActivityLog] = useState([]);
  const [agentBusy, setAgentBusy] = useState(false);

  const activeTab = tabs.find((t) => t.id === activeId) || null;

  // 实时标签的全局 id：主进程内是 per-process 的 win-N，服务端记录统一带执行端前缀。
  const liveGlobalIds = useMemo(
    () => new Set(tabs.map((t) => `${targetDeviceId}:${t.id}`)),
    [tabs, targetDeviceId],
  );

  /** 「影子标签」＝服务端有记录、但当前没有对应的活窗口。两种成因，处理方式不同：
   *   - restorable：记录属于本对话绑定的执行端 → 那台机器重启后没了，点一下就地重开（惰性恢复）。
   *   - remote：记录属于另一台执行端 → 只可见，不可驱动（WebContentsView 只能在它自己的机器上活着）。
   *  惰性而非自动恢复：启动即自动重开 N 个页面会静默发起一堆网络请求、触发登录/弹窗，不该是默认。 */
  const ghostTabs = useMemo(
    () =>
      (serverWindows || [])
        .filter((w) => w && w.window_id && !liveGlobalIds.has(w.window_id))
        .map((w) => ({
          id: w.window_id,
          url: w.url || "",
          title: w.title || "",
          executorId: w.executor_id || "",
          remote: String(w.executor_id || "") !== String(targetDeviceId || ""),
        })),
    [serverWindows, liveGlobalIds, targetDeviceId],
  );

  /** 点影子标签：本执行端的就地重开；别的设备上的只提示（切换本对话默认执行端才能操作）。 */
  const onGhostClick = useCallback(
    async (g) => {
      if (g.remote) return;
      if (!g.url) return;
      await sendCmd("tab.new", { url: g.url });
      void fetchServerWindows();
    },
    [sendCmd, fetchServerWindows],
  );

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

  // 订阅主进程状态广播（导航 / 标签 / 接管态），按本会话 groupKey 过滤。跨机时以 relay 帧为准，不订本机。
  useEffect(() => {
    if (!browser || isCross) return undefined;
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

  // 客观归属：注入本机 executor id（供窗口标注 executorId）+ 服务端同步凭据（主进程据此把
  // 窗口注册表元数据镜像到服务器，实现跨设备可见/重启恢复）。token 变化时会重注入。
  useEffect(() => {
    if (!browser || typeof browser.identify !== "function" || !localDeviceId) return;
    try {
      browser.identify(localDeviceId, String(session?.server_base_url || ""), String(session?.access_token || ""));
    } catch (_e) {}
  }, [browser, localDeviceId, session?.server_base_url, session?.access_token]);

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

  // 跨机中继：轮询抓帧渲染到 canvas（~5fps，in-flight 守卫），并从帧结果同步标签条/接管态。
  useEffect(() => {
    // 目标执行端离线时不空转轮询（server 会直接 400，徒增噪声）。
    if (!isCross || !paneActive || !crossDeviceId || crossOffline) return undefined;
    let stopped = false;
    let timer = null;
    const tick = async () => {
      if (stopped) return;
      if (!relayBusyRef.current) {
        relayBusyRef.current = true;
        try {
          const r = await relay("frame.grab", { quality: 50 });
          if (r && r.ok) {
            if (r.base64 && canvasRef.current) {
              const canvas = canvasRef.current;
              const img = new Image();
              img.onload = () => {
                try {
                  const ctx = canvas.getContext("2d");
                  if (canvas.width !== img.width) canvas.width = img.width;
                  if (canvas.height !== img.height) canvas.height = img.height;
                  ctx.drawImage(img, 0, 0);
                  lastFrameRef.current = { cssW: r.cssW || img.width, cssH: r.cssH || img.height, imgW: img.width, imgH: img.height };
                } catch (_e) {}
              };
              img.src = `data:image/jpeg;base64,${r.base64}`;
            }
            if (typeof r.controlHolder === "string") setControlHolder(r.controlHolder);
            if (Array.isArray(r.tabs)) {
              setTabs(r.tabs);
              setActiveId(r.activeId || null);
            }
          }
        } catch (_e) {} finally {
          relayBusyRef.current = false;
        }
      }
      timer = setTimeout(tick, 180);
    };
    tick();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [isCross, paneActive, crossDeviceId, crossOffline, relay]);

  // 跨机：把 canvas 上的鼠标/滚轮/键盘映射成远端窗口 CSS 像素坐标，经 relay 转 CDP input。
  const canvasToPage = useCallback((e) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const f = lastFrameRef.current;
    const w = rect.width || 1;
    const h = rect.height || 1;
    const cssW = f.cssW || f.imgW || w;
    const cssH = f.cssH || f.imgH || h;
    return { x: Math.round(((e.clientX - rect.left) / w) * cssW), y: Math.round(((e.clientY - rect.top) / h) * cssH) };
  }, []);
  const onCanvasClick = useCallback(
    (e) => {
      const { x, y } = canvasToPage(e);
      relay("input.click", { x, y, clickCount: e.detail || 1, button: e.button === 2 ? "right" : e.button === 1 ? "middle" : "left" });
    },
    [relay, canvasToPage],
  );
  const onCanvasWheel = useCallback(
    (e) => {
      const { x, y } = canvasToPage(e);
      relay("input.scroll", { x, y, dx: e.deltaX, dy: e.deltaY });
    },
    [relay, canvasToPage],
  );
  const onCanvasKeyDown = useCallback(
    (e) => {
      e.preventDefault();
      if (e.key && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        relay("input.type", { text: e.key });
      } else {
        relay("input.key", { type: "rawKeyDown", key: e.key, code: e.code, keyCode: e.keyCode });
        relay("input.key", { type: "keyUp", key: e.key, code: e.code, keyCode: e.keyCode });
      }
    },
    [relay],
  );

  // 地址栏跟随当前 tab（非编辑态时）。
  useEffect(() => {
    if (!editingAddress) setAddress(activeTab ? activeTab.url || "" : "");
  }, [activeTab, editingAddress]);

  const go = useCallback(
    (url) => {
      sendCmd("navigate", { url, wait: false });
      setEditingAddress(false);
    },
    [sendCmd],
  );

  const navAction = useCallback(
    (action) => {
      sendCmd("navigate", { action, wait: false });
    },
    [sendCmd],
  );

  const onTakeover = useCallback(() => {
    if (isCross) return void relay("control.takeover", {});
    if (browser && typeof browser.takeover === "function") browser.takeover(conversationId);
  }, [isCross, relay, browser, conversationId]);
  const onResume = useCallback(() => {
    if (isCross) return void relay("control.resume", {});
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
                  onClick={() => sendCmd("tab.activate", { id: t.id })}
                  title={t.url || t.title || ""}
                >
                  <Globe size={13} className="browser-tab-icon" aria-hidden />
                  <span className="browser-tab-label">{t.title || t.url || "新标签页"}</span>
                  <button
                    type="button"
                    className="browser-tab-close"
                    onClick={(e) => {
                      e.stopPropagation();
                      sendCmd("tab.close", { id: t.id });
                    }}
                    aria-label="关闭标签页"
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}
              {/* 影子标签：服务端有记录但当前没有活窗口。restorable 点开即重建；remote 只可见。 */}
              {ghostTabs.map((g) => (
                <div
                  key={g.id}
                  className={`browser-tab browser-tab--ghost${g.remote ? " browser-tab--remote" : ""}`}
                  onClick={() => onGhostClick(g)}
                  title={
                    g.remote
                      ? `该窗口在执行端 ${g.executorId} 上，本对话未绑定到它——只能看到，不能操作。\n${g.url || ""}`
                      : `未恢复（执行端重启后遗留），点击重新打开\n${g.url || ""}`
                  }
                >
                  {g.remote ? (
                    <MonitorOff size={13} className="browser-tab-icon" aria-hidden />
                  ) : (
                    <RotateCw size={13} className="browser-tab-icon" aria-hidden />
                  )}
                  <span className="browser-tab-label">{g.title || g.url || "未命名窗口"}</span>
                </div>
              ))}
              <button
                type="button"
                className="browser-tab-new"
                onClick={() => sendCmd("tab.new", { url: HOME_URL })}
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

      {/* 视口：同机 = 原生 WebContentsView 覆盖锚点；跨机 = server 中继帧渲染到 canvas + 输入回传 */}
      <div className="cobrowser-viewport-wrap">
        {isCross ? (
          <>
            <div
              className={`cobrowser-remote-badge${crossOffline ? " is-offline" : ""}`}
              title={
                crossOffline
                  ? `浏览器所在执行端 ${crossDeviceName} 当前离线，画面无法中继`
                  : `浏览器运行在执行端 ${crossDeviceName}（画面经中继）`
              }
            >
              <MonitorOff size={12} strokeWidth={2} aria-hidden />
              <span>
                远端 · {crossDeviceName}
                {crossOffline ? "（离线）" : ""}
              </span>
            </div>
            <canvas
              ref={canvasRef}
              className="cobrowser-remote-canvas"
              tabIndex={0}
              onMouseDown={onCanvasClick}
              onContextMenu={(e) => e.preventDefault()}
              onWheel={onCanvasWheel}
              onKeyDown={onCanvasKeyDown}
            />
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
