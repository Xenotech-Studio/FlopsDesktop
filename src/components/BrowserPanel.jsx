import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  RotateCw,
  Plus,
  X,
  Globe,
} from "lucide-react";

const HOME_URL = "https://www.bing.com";

/**
 * 内建浏览器面板：地址栏 + 标签条 + 锚点区。
 *
 * 真正的网页由主进程的原生 WebContentsView 渲染，覆盖在 anchorRef 这块占位区之上；
 * 本组件只负责“外壳 chrome”（地址栏/标签条）+ 用 ResizeObserver 把锚点矩形回报给主进程
 * 做 setBounds 跟随。hidden 时通知主进程 setVisible(false)，原生层随之隐藏但保活。
 */
export default function BrowserPanel({ hidden, conversationId = "" }) {
  const api = typeof window !== "undefined" ? window.flopsCore : null;
  const browser = api && api.browser ? api.browser : null;
  // 会话组（Phase 3）：全屏浏览器 tab 默认全局组（"__global__"，与主进程 groupKeyOf("") 归一一致）；
  // 从左栏「最大化」进入时带 conversationId，从而与该对话的 cobrowser 左栏共用同一组标签（同一实例）。
  // 该键既作命令参数（主进程 groupKeyOf 幂等），又用于过滤主进程按 groupKey 广播的状态/活动事件。
  const groupKey = String(conversationId || "") || "__global__";
  const anchorRef = useRef(null);
  const [tabs, setTabs] = useState([]);
  const [activeId, setActiveId] = useState(null);
  const [address, setAddress] = useState("");
  const [editingAddress, setEditingAddress] = useState(false);
  const [navState, setNavState] = useState({ canGoBack: false, canGoForward: false, loading: false });

  const activeTab = tabs.find((t) => t.id === activeId) || null;

  const sendBounds = useCallback(() => {
    if (!browser || !anchorRef.current) return;
    const r = anchorRef.current.getBoundingClientRect();
    // 隐藏时 rect 为 0：不发 0 锚点（显隐由 setVisible 控制），避免清掉共享组（最大化）的有效 bounds。
    if (!(r.width > 0 && r.height > 0)) return;
    browser.setBounds({ x: r.x, y: r.y, width: r.width, height: r.height }, groupKey);
  }, [browser, groupKey]);

  const refreshState = useCallback(async () => {
    if (!browser) return;
    try {
      const res = await browser.command("get_state", {}, groupKey);
      if (res && res.ok && res.result) {
        const r = res.result;
        setTabs(r.tabs || []);
        setActiveId(r.activeId || null);
        if (r.tab) {
          setNavState({
            canGoBack: !!r.tab.canGoBack,
            canGoForward: !!r.tab.canGoForward,
            loading: !!r.tab.loading,
          });
        }
      }
    } catch (_e) {}
  }, [browser, groupKey]);

  // 订阅主进程状态广播（导航 / 标签变化），按本组 groupKey 过滤。
  useEffect(() => {
    if (!browser) return undefined;
    const off = browser.onState((data) => {
      if (!data || String(data.groupKey || "") !== groupKey) return;
      setTabs(data.tabs || []);
      setActiveId(data.activeId || null);
    });
    return off;
  }, [browser, groupKey]);

  // 首次显示时确保至少有一个标签页。
  useEffect(() => {
    if (!browser || hidden) return;
    (async () => {
      try {
        const res = await browser.command("tab.list", {}, groupKey);
        const list = res && res.ok && res.result ? res.result.tabs || [] : [];
        if (list.length === 0) {
          await browser.command("tab.new", { url: HOME_URL }, groupKey);
        }
      } catch (_e) {}
      refreshState();
    })();
  }, [browser, hidden, groupKey, refreshState]);

  // 显隐切换：通知主进程原生层显隐，并在显示时立即对齐锚点。
  useEffect(() => {
    if (!browser) return;
    browser.setVisible(!hidden, groupKey, "panel");
    if (!hidden) {
      // 等布局稳定后测量。
      requestAnimationFrame(() => {
        sendBounds();
        refreshState();
      });
    } else if (groupKey) {
      // 从「最大化」某会话组返回时，全屏面板隐藏后要让该对话的 cobrowser 左栏重新抢回可见与锚点，
      // 否则该组会停留在隐藏态（visibleGroupKey/panelVisible 是主进程单例，最后写者生效）。
      try {
        window.dispatchEvent(new CustomEvent("flops:cobrowser-reclaim", { detail: { groupKey } }));
      } catch (_e) {}
    }
  }, [browser, hidden, groupKey, sendBounds, refreshState]);

  // 卸载/切组时隐藏原生层（如登出导致面板整体卸载，或最大化切到别的会话组）。
  useEffect(() => {
    return () => {
      try {
        if (browser) browser.setVisible(false, groupKey, "panel");
      } catch (_e) {}
    };
  }, [browser, groupKey]);

  // UI 消费者引用计数（GC 判据）：该组有全屏浏览器 UI 挂载时不被回收。
  useEffect(() => {
    if (!browser || typeof browser.attachUI !== "function") return undefined;
    try {
      browser.attachUI(groupKey);
    } catch (_e) {}
    return () => {
      try {
        browser.detachUI(groupKey);
      } catch (_e) {}
    };
  }, [browser, groupKey]);

  // 锚点尺寸/位置变化 → 重新 setBounds。
  useEffect(() => {
    if (!browser || !anchorRef.current) return undefined;
    const ro = new ResizeObserver(() => {
      if (!hidden) sendBounds();
    });
    ro.observe(anchorRef.current);
    const onWinResize = () => {
      if (!hidden) sendBounds();
    };
    window.addEventListener("resize", onWinResize);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", onWinResize);
    };
  }, [browser, hidden, sendBounds]);

  // 地址栏跟随当前 tab（非编辑态时）。
  useEffect(() => {
    if (!editingAddress) setAddress(activeTab ? activeTab.url || "" : "");
  }, [activeTab, editingAddress]);

  const go = useCallback(
    (url) => {
      if (!browser) return;
      browser.command("navigate", { url, wait: false }, groupKey);
      setEditingAddress(false);
    },
    [browser, groupKey],
  );

  const navAction = useCallback(
    (action) => {
      if (!browser) return;
      browser.command("navigate", { action, wait: false }, groupKey);
    },
    [browser, groupKey],
  );

  if (!browser) {
    return (
      <div className="browser-panel browser-panel--unsupported" hidden={hidden}>
        <p style={{ margin: "auto", color: "var(--color-text-muted)" }}>
          当前环境不支持内建浏览器（需在 FlopsDesktop 应用内运行）。
        </p>
      </div>
    );
  }

  return (
    <div className="browser-panel" hidden={hidden}>
      {/* 标签条 */}
      <div className="browser-tabstrip">
        {tabs.map((t) => (
          <div
            key={t.id}
            className={`browser-tab${t.id === activeId ? " is-active" : ""}`}
            onClick={() => browser.command("tab.activate", { id: t.id }, groupKey)}
            title={t.url || t.title || ""}
          >
            <Globe size={13} className="browser-tab-icon" aria-hidden />
            <span className="browser-tab-label">{t.title || t.url || "新标签页"}</span>
            <button
              type="button"
              className="browser-tab-close"
              onClick={(e) => {
                e.stopPropagation();
                browser.command("tab.close", { id: t.id }, groupKey);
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
          onClick={() => browser.command("tab.new", { url: HOME_URL }, groupKey)}
          title="新建标签页"
          aria-label="新建标签页"
        >
          <Plus size={15} />
        </button>
      </div>

      {/* 地址栏 */}
      <div className="browser-addressbar">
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
      </div>

      {/* 网页占位锚点：主进程 WebContentsView 覆盖在此矩形上 */}
      <div className="browser-viewport-anchor" ref={anchorRef} />
    </div>
  );
}
