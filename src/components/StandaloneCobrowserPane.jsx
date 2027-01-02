import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Globe, KeyRound, Plus, RotateCw, X } from "lucide-react";
import CobrowserDialog from "./CobrowserDialog.jsx";
import { useIsBrowserOccluded } from "../lib/browserOcclusionRegistry.js";
import { isItemHostedInAux } from "./auxTabDisplayFilter.mjs";
import { serializeClientRect } from "../lib/cobrowserPointerTabDrag.mjs";
import "./StandaloneCobrowserPane.css";

const GLOBAL_CONVERSATION_ID = "__global__";
const VISIBILITY_OWNER = "standalone-browser";

function formatDisplayUrl(raw) {
  const s = String(raw || "").trim();
  if (!s || s === "about:blank" || s === "flops://newtab") return "";
  return s;
}

function isStandaloneActiveTabToggleClick(e) {
  if (!e || e.defaultPrevented) return false;
  if (typeof e.button === "number" && e.button !== 0) return false;
  if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return false;
  const rawTarget = e.target;
  const el = rawTarget && rawTarget.nodeType === 3 ? rawTarget.parentElement : rawTarget;
  const interactive = el && typeof el.closest === "function"
    ? el.closest("button, a, input, select, textarea, [data-no-tab-toggle]")
    : null;
  return !(interactive && interactive !== e.currentTarget);
}

function isStandaloneTabActivationKey(e) {
  if (!e || e.defaultPrevented || e.repeat || e.isComposing) return false;
  if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return false;
  if (e.key !== "Enter" && e.key !== " " && e.key !== "Spacebar") return false;
  const rawTarget = e.target;
  const el = rawTarget && rawTarget.nodeType === 3 ? rawTarget.parentElement : rawTarget;
  if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName || ""))) return false;
  const interactive = el && typeof el.closest === "function"
    ? el.closest("button, a, input, select, textarea, [data-no-tab-toggle]")
    : null;
  return !(interactive && interactive !== e.currentTarget);
}

/**
 * Local-only standalone CoBrowser surface bound strictly to `GLOBAL_GROUP` ("__global__")
 * with `localOnly: true`.
 *
 * Reuses the existing `browserView.js` WebContentsView, `persist:flopsbrowser` partition,
 * address/search normalization, JS dialogs, permissions, passwords & system WebAuthn hooks.
 * Never turns URLs into AI prompts, never attaches to any chat conversation, never uploads
 * tabs to server or other devices, and never bypasses Flops account authentication.
 */
export default function StandaloneCobrowserPane({
  active = false,
  pendingUrls = [],
  onConsumePendingUrls = null,
  onBackToLogin = null,
  showBackToLogin = false,
}) {
  const browser = typeof window !== "undefined" ? window.browser : null;
  const auxWorkspace = typeof window !== "undefined" ? window.flopsCore?.auxWorkspace || null : null;
  const viewportRef = useRef(null);
  const tabsBarRef = useRef(null);
  const [tabs, setTabs] = useState([]);
  const [auxPlacements, setAuxPlacements] = useState({});
  const [activeId, setActiveId] = useState(null);
  const [pendingDialog, setPendingDialog] = useState(null);
  const [webauthnWaiting, setWebauthnWaiting] = useState(null);
  const [address, setAddress] = useState("");
  const [addressBarHidden, setAddressBarHidden] = useState(false);
  const editingAddressRef = useRef(false);
  const openingInitialRef = useRef(false);
  const occluded = useIsBrowserOccluded();

  // Display-layer filter: hide standalone tabs that are currently hosted in an aux window.
  const visibleTabs = useMemo(
    () => tabs.filter((t) => !(t?.id && isItemHostedInAux(auxPlacements, "cobrowser", t.id))),
    [tabs, auxPlacements],
  );
  const activeTab = visibleTabs.find((t) => t.id === activeId) || visibleTabs[0] || null;

  useEffect(() => {
    if (!auxWorkspace) return undefined;
    let alive = true;
    void auxWorkspace.getState?.().then((res) => {
      if (alive && res?.ok && res.state?.placements) setAuxPlacements(res.state.placements);
    }).catch(() => {});
    const off = auxWorkspace.onGlobalState?.((st) => {
      if (!alive || !st) return;
      if (st.placements) setAuxPlacements(st.placements);
      // H3: Activate reclaimed standalone (`__global__`) CoBrowser tab in main standalone pane.
      if (st.activateInMain && Array.isArray(st.reclaimedItems) && st.reclaimedItems.length > 0) {
        const mineGlobal = st.reclaimedItems.filter(
          (it) => it && it.kind === "cobrowser" && it.ownerConversationId === GLOBAL_CONVERSATION_ID && it.itemId,
        );
        if (mineGlobal.length > 0) {
          const prefKey = String(
            st.preferredActiveItemByConv?.[GLOBAL_CONVERSATION_ID] || st.preferredActiveItemKey || "",
          ).trim();
          const hit = (prefKey && mineGlobal.find((it) => it.itemKey === prefKey)) || mineGlobal[0];
          if (hit?.itemId) {
            setActiveId(hit.itemId);
            void browser?.command?.("tab.activate", { id: hit.itemId }, GLOBAL_CONVERSATION_ID).catch(() => {});
          }
        }
      }
    });
    return () => {
      alive = false;
      off?.();
    };
  }, [auxWorkspace, browser]);

  // If the currently active standalone tab moved into an aux window, switch locally to another visible standalone tab.
  useEffect(() => {
    if (!browser || typeof browser.command !== "function") return;
    if (activeId && isItemHostedInAux(auxPlacements, "cobrowser", activeId) && visibleTabs.length > 0) {
      const next = visibleTabs[0];
      setActiveId(next.id);
      void browser.command("tab.activate", { id: next.id }, GLOBAL_CONVERSATION_ID).catch(() => {});
    }
  }, [browser, activeId, auxPlacements, visibleTabs]);

  const syncStatePayload = useCallback((payload) => {
    if (!payload) return;
    if (Array.isArray(payload.tabs)) setTabs(payload.tabs);
    if (payload.activeId !== undefined) setActiveId(payload.activeId || null);
    setPendingDialog(payload.pendingDialog || null);
  }, []);

  // Attach UI refcount & subscribe to browser:state for GLOBAL_GROUP only.
  useEffect(() => {
    if (!browser || typeof browser.command !== "function") return undefined;
    let alive = true;
    void browser.attachUI?.(GLOBAL_CONVERSATION_ID).catch(() => {});
    void browser
      .command("tab.list", {}, GLOBAL_CONVERSATION_ID)
      .then((res) => {
        if (alive && res?.ok && res.result) syncStatePayload(res.result);
      })
      .catch(() => {});
    const offState = browser.onState?.((payload) => {
      if (!alive || !payload || payload.groupKey !== GLOBAL_CONVERSATION_ID) return;
      syncStatePayload(payload);
    });
    const offWaiting = browser.onWebAuthnWaiting?.((payload) => {
      if (alive) setWebauthnWaiting(payload || null);
    });
    void browser.getWebAuthnWaiting?.().then((res) => {
      if (alive && res?.ok) setWebauthnWaiting(res.waiting || null);
    }).catch(() => {});
    return () => {
      alive = false;
      offState?.();
      offWaiting?.();
      void browser.setVisible?.(false, GLOBAL_CONVERSATION_ID, VISIBILITY_OWNER, "unmount").catch(() => {});
      void browser.detachUI?.(GLOBAL_CONVERSATION_ID).catch(() => {});
    };
  }, [browser, syncStatePayload]);

  // Keep address input synchronized with active tab URL when user is not typing.
  useEffect(() => {
    if (!editingAddressRef.current) {
      setAddress(formatDisplayUrl(activeTab?.url));
    }
  }, [activeTab?.id, activeTab?.url]);

  // Drain any queued macOS open-url or launch-time URLs into local-only tabs.
  useEffect(() => {
    if (!active || !browser || typeof browser.command !== "function") return;
    if (!Array.isArray(pendingUrls) || pendingUrls.length === 0) return;
    const batch = [...pendingUrls];
    onConsumePendingUrls?.(batch.length);
    void (async () => {
      for (const raw of batch) {
        const u = String(raw || "").trim();
        if (!u) continue;
        try {
          const res = await browser.command(
            "tab.new",
            { url: u, localOnly: true },
            GLOBAL_CONVERSATION_ID,
          );
          if (res?.ok && res.result) syncStatePayload(res.result);
        } catch {}
      }
    })();
  }, [active, browser, pendingUrls, onConsumePendingUrls, syncStatePayload]);

  // Sync native WebContentsView bounds and visibility to the viewport anchor.
  const sendBounds = useCallback(() => {
    if (!browser || !viewportRef.current) return;
    const rect = viewportRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    void browser
      .setBounds(
        {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          radius: 0,
        },
        GLOBAL_CONVERSATION_ID,
      )
      .catch(() => {});
  }, [browser]);

  useEffect(() => {
    if (!browser) return undefined;
    const shouldShow = active && visibleTabs.length > 0 && !pendingDialog && !occluded;
    if (shouldShow) {
      sendBounds();
      void browser.setVisible?.(true, GLOBAL_CONVERSATION_ID, VISIBILITY_OWNER, "active").catch(() => {});
    } else {
      void browser
        .setVisible?.(
          false,
          GLOBAL_CONVERSATION_ID,
          VISIBILITY_OWNER,
          occluded ? "occluded" : pendingDialog ? "dialog" : "inactive",
        )
        .catch(() => {});
    }
    return undefined;
  }, [active, browser, visibleTabs.length, pendingDialog, occluded, sendBounds]);

  const toggleAddressBar = useCallback(() => {
    setAddressBarHidden((prev) => !prev);
  }, []);

  useEffect(() => {
    if (addressBarHidden) {
      editingAddressRef.current = false;
    }
  }, [addressBarHidden]);

  const showToolbar = !addressBarHidden || visibleTabs.length === 0;

  useLayoutEffect(() => {
    if (!active) return undefined;
    sendBounds();
    const rafId = typeof requestAnimationFrame === "function" ? requestAnimationFrame(() => sendBounds()) : 0;
    return () => {
      if (rafId && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
    };
  }, [active, showToolbar, sendBounds]);

  useEffect(() => {
    if (!active || !viewportRef.current || typeof ResizeObserver === "undefined") return undefined;
    const ro = new ResizeObserver(() => sendBounds());
    ro.observe(viewportRef.current);
    window.addEventListener("resize", sendBounds);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", sendBounds);
    };
  }, [active, sendBounds]);

  const navigateInput = useCallback(
    async (rawInput, { newTab = false } = {}) => {
      const q = String(rawInput || "").trim();
      if (!q || !browser || typeof browser.command !== "function") return;
      editingAddressRef.current = false;
      try {
        const res = newTab || tabs.length === 0
          ? await browser.command("tab.new", { url: q, localOnly: true }, GLOBAL_CONVERSATION_ID)
          : await browser.command("navigate", { url: q, localOnly: true }, GLOBAL_CONVERSATION_ID);
        if (res?.ok && res.result) syncStatePayload(res.result);
      } catch {}
    },
    [browser, tabs.length, syncStatePayload],
  );

  const openBlankOrHomeTab = useCallback(async () => {
    if (!browser || typeof browser.command !== "function" || openingInitialRef.current) return;
    openingInitialRef.current = true;
    try {
      const res = await browser.command("tab.new", { url: "flops://newtab", localOnly: true }, GLOBAL_CONVERSATION_ID);
      if (res?.ok && res.result) syncStatePayload(res.result);
    } catch {} finally {
      openingInitialRef.current = false;
    }
  }, [browser, syncStatePayload]);

  const navAction = useCallback(
    async (action) => {
      if (!browser || typeof browser.command !== "function" || !activeTab) return;
      try {
        await browser.command("navigate", { action }, GLOBAL_CONVERSATION_ID);
      } catch {}
    },
    [browser, activeTab],
  );

  const selectTab = useCallback(
    async (id) => {
      if (!browser || typeof browser.command !== "function") return;
      try {
        const res = await browser.command("tab.activate", { id }, GLOBAL_CONVERSATION_ID);
        if (res?.ok && res.result) syncStatePayload(res.result);
      } catch {}
    },
    [browser, syncStatePayload],
  );

  const closeTab = useCallback(
    async (id) => {
      if (!browser || typeof browser.command !== "function") return;
      try {
        const res = await browser.command("tab.close", { id }, GLOBAL_CONVERSATION_ID);
        if (res?.ok && res.result) syncStatePayload(res.result);
      } catch {}
    },
    [browser, syncStatePayload],
  );

  const answerDialog = useCallback(
    async (accept, promptText) => {
      if (!browser || !pendingDialog) return;
      try {
        await browser.command(
          "dialog.answer",
          { requestId: pendingDialog.requestId, accept: Boolean(accept), ...(promptText !== undefined ? { promptText } : {}) },
          GLOBAL_CONVERSATION_ID,
        );
      } catch {}
    },
    [browser, pendingDialog],
  );

  useEffect(() => {
    if (!active || !auxWorkspace?.updateDropSurfaces) return undefined;
    const pushStrip = () => {
      const rect = serializeClientRect(tabsBarRef.current);
      void auxWorkspace.updateDropSurfaces({ tabStripRect: rect }).catch(() => {});
    };
    pushStrip();
    const rafId = typeof requestAnimationFrame === "function" ? requestAnimationFrame(pushStrip) : 0;
    const el = tabsBarRef.current;
    const ro = el && typeof ResizeObserver !== "undefined" ? new ResizeObserver(pushStrip) : null;
    if (ro && el) ro.observe(el);
    window.addEventListener("resize", pushStrip);
    return () => {
      if (rafId && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
      ro?.disconnect();
      window.removeEventListener("resize", pushStrip);
      void auxWorkspace.updateDropSurfaces({ tabStripRect: null }).catch(() => {});
    };
  }, [active, auxWorkspace, visibleTabs.length]);

  if (!active) return null;

  return (
    <div
      className="standalone-cobrowser"
      data-testid="standalone-cobrowser"
      data-addressbar-hidden={showToolbar ? "false" : "true"}
    >
      <div ref={tabsBarRef} className="standalone-cobrowser__tabs" role="tablist" aria-label="浏览器标签页">
        {visibleTabs.map((tab) => {
          const isCurrent = tab.id === activeTab?.id;
          return (
            <div
              key={tab.id}
              role="tab"
              tabIndex={0}
              aria-selected={isCurrent}
              className={`standalone-cobrowser__tab${isCurrent ? " is-active" : ""}`}
              onClick={(e) => {
                if (isCurrent) {
                  if (isStandaloneActiveTabToggleClick(e)) toggleAddressBar();
                  return;
                }
                if (e && typeof e.button === "number" && e.button !== 0) return;
                void selectTab(tab.id);
              }}
              onKeyDown={(e) => {
                if (!isStandaloneTabActivationKey(e)) return;
                e.preventDefault();
                if (isCurrent) {
                  toggleAddressBar();
                  return;
                }
                void selectTab(tab.id);
              }}
              title={tab.title || tab.url || "新标签页"}
            >
              <Globe size={13} aria-hidden="true" />
              <span className="standalone-cobrowser__tab-title">
                {tab.title || formatDisplayUrl(tab.url) || "新标签页"}
              </span>
              <button
                type="button"
                className="standalone-cobrowser__tab-close"
                aria-label="关闭标签页"
                onClick={(e) => {
                  e.stopPropagation();
                  void closeTab(tab.id);
                }}
              >
                ×
              </button>
            </div>
          );
        })}
        <button
          type="button"
          className="standalone-cobrowser__icon-btn"
          title="新建标签页"
          aria-label="新建标签页"
          onClick={() => void openBlankOrHomeTab()}
        >
          <Plus size={15} />
        </button>
        {showBackToLogin && typeof onBackToLogin === "function" ? (
          <button
            type="button"
            className="standalone-cobrowser__icon-btn standalone-cobrowser__back-login"
            onClick={onBackToLogin}
          >
            返回登录
          </button>
        ) : null}
      </div>

      {showToolbar ? (
      <div className="standalone-cobrowser__toolbar">
        <button
          type="button"
          className="standalone-cobrowser__icon-btn"
          disabled={!activeTab?.canGoBack}
          onClick={() => void navAction("back")}
          title="后退"
          aria-label="后退"
        >
          <ArrowLeft size={15} />
        </button>
        <button
          type="button"
          className="standalone-cobrowser__icon-btn"
          disabled={!activeTab?.canGoForward}
          onClick={() => void navAction("forward")}
          title="前进"
          aria-label="前进"
        >
          <ArrowRight size={15} />
        </button>
        <button
          type="button"
          className="standalone-cobrowser__icon-btn"
          disabled={!activeTab}
          onClick={() => void navAction(activeTab?.loading ? "stop" : "reload")}
          title={activeTab?.loading ? "停止加载" : "刷新"}
          aria-label={activeTab?.loading ? "停止加载" : "刷新"}
        >
          {activeTab?.loading ? <X size={15} /> : <RotateCw size={15} />}
        </button>
        <form
          className="standalone-cobrowser__address-form"
          onSubmit={(e) => {
            e.preventDefault();
            void navigateInput(address);
          }}
        >
          <input
            className="standalone-cobrowser__address-input"
            value={address}
            placeholder="输入网址或搜索内容"
            aria-label="地址栏或搜索"
            onChange={(e) => {
              editingAddressRef.current = true;
              setAddress(e.target.value);
            }}
            onFocus={(e) => {
              editingAddressRef.current = true;
              e.target.select();
            }}
            onBlur={() => {
              editingAddressRef.current = false;
            }}
            spellCheck={false}
          />
        </form>
        {typeof browser?.openPasswords === "function" ? (
          <button
            type="button"
            className="standalone-cobrowser__icon-btn"
            title="密码与通行密钥管理"
            aria-label="密码与通行密钥管理"
            onClick={() => void browser.openPasswords(activeTab?.id || null)}
          >
            <KeyRound size={15} />
          </button>
        ) : null}
      </div>
      ) : null}

      {webauthnWaiting?.active && (!webauthnWaiting.windowId || webauthnWaiting.windowId === activeTab?.id) ? (
        <div className="standalone-cobrowser__notice" role="status">
          {webauthnWaiting.message || `正在等待本机本人确认通行密钥（${webauthnWaiting.relyingPartyId || ""}）…`} 请在可信本机确认窗口中操作。
        </div>
      ) : null}

      <div className="standalone-cobrowser__viewport" ref={viewportRef}>
        {tabs.length === 0 ? (
          <div className="standalone-cobrowser__empty">
            <Globe size={28} aria-hidden="true" />
            <div>在上方地址栏输入网址（如 https://example.com）或搜索内容即可直接浏览。</div>
            <div style={{ fontSize: 12, opacity: 0.75 }}>本机独立浏览模式：不发送给 AI、不写入对话，也不同步到其它设备。</div>
          </div>
        ) : null}
        {pendingDialog ? (
          <CobrowserDialog dialog={pendingDialog} onAnswer={answerDialog} active={active} blocked={false} />
        ) : null}
      </div>
    </div>
  );
}
