"use strict";

(function initAuxWorkspaceWindow() {
  const aux = window.flopsAuxWindow;
  if (!aux) return;

  const params = new URLSearchParams(window.location.search);
  const platform = params.get("platform") || aux.platform || "";
  const theme = params.get("theme") || "light";
  document.documentElement.dataset.platform = platform;
  document.documentElement.dataset.theme = theme;

  const convBarEl = document.getElementById("conv-bar");
  const convTabsEl = document.getElementById("conv-tabs");
  const innerBarEl = document.getElementById("inner-bar");
  const singleConvBadgeEl = document.getElementById("single-conv-badge");
  const innerTabsEl = document.getElementById("inner-tabs");
  const btnReclaimActive = document.getElementById("btn-reclaim-active");
  const winControlsL1 = document.getElementById("win-controls-layer1");
  const winControlsL2 = document.getElementById("win-controls-layer2");
  const browserToolbarEl = document.getElementById("browser-toolbar");
  const btnBack = document.getElementById("btn-back");
  const btnForward = document.getElementById("btn-forward");
  const btnReload = document.getElementById("btn-reload");
  const addressForm = document.getElementById("address-form");
  const addressInput = document.getElementById("address-input");
  const btnDevtools = document.getElementById("btn-devtools");
  const dropBannerEl = document.getElementById("drop-banner");
  const navNoticeEl = document.getElementById("nav-notice");
  const viewportEl = document.getElementById("viewport");
  const dropOverlayEl = document.getElementById("drop-overlay");
  const emptyStateEl = document.getElementById("empty-state");
  const emptyTitleEl = document.getElementById("empty-title");
  const emptyConvLinksEl = document.getElementById("empty-conv-links");
  const errorStateEl = document.getElementById("error-state");
  const errorTitleEl = document.getElementById("error-title");
  const errorDescEl = document.getElementById("error-desc");
  const errorRetryBtn = document.getElementById("error-retry-btn");
  const dialogLayerEl = document.getElementById("dialog-layer");
  const dialogTitleEl = document.getElementById("dialog-title");
  const dialogMessageEl = document.getElementById("dialog-message");
  const dialogPromptInput = document.getElementById("dialog-prompt-input");
  const dialogCancelBtn = document.getElementById("dialog-cancel");
  const dialogOkBtn = document.getElementById("dialog-ok");

  let currentState = null;
  let editingAddress = false;
  let activeDragStartPromise = null;
  let activeDragId = "";
  let activeDragItemKey = "";
  let activeDragToken = 0;
  let dropSettledInSelf = false;
  let dragCancelledInSelf = false;
  let externalDragSession = null;
  let currentDialog = null;
  let navNoticeTimer = null;
  const maxButtons = [];

  function showNavNotice(msg) {
    if (!navNoticeEl) return;
    if (navNoticeTimer) clearTimeout(navNoticeTimer);
    navNoticeEl.textContent = String(msg || "");
    navNoticeEl.classList.toggle("is-hidden", !msg);
    if (msg) {
      navNoticeTimer = setTimeout(() => {
        navNoticeTimer = null;
        navNoticeEl.classList.add("is-hidden");
      }, 3500);
    }
  }

  function updateMaximizeIcons(isMaximized) {
    const label = isMaximized ? "❐" : "□";
    for (const btn of maxButtons) {
      btn.textContent = label;
      btn.title = isMaximized ? "还原窗口" : "最大化窗口";
    }
  }

  function buildWinControls(container) {
    if (platform !== "win32") return;
    container.innerHTML = "";
    const minBtn = document.createElement("button");
    minBtn.type = "button";
    minBtn.className = "aux-win-btn";
    minBtn.textContent = "—";
    minBtn.title = "最小化";
    minBtn.addEventListener("click", () => void aux.windowMinimize());

    const maxBtn = document.createElement("button");
    maxBtn.type = "button";
    maxBtn.className = "aux-win-btn";
    maxBtn.textContent = "□";
    maxBtn.title = "最大化窗口";
    maxBtn.addEventListener("click", () => {
      void aux.windowToggleMaximize().then((res) => {
        if (res && typeof res.isMaximized === "boolean") updateMaximizeIcons(res.isMaximized);
      });
    });
    maxButtons.push(maxBtn);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "aux-win-btn aux-win-btn--close";
    closeBtn.textContent = "×";
    closeBtn.title = "关闭辅助窗口（页面将安全收回主窗口）";
    closeBtn.addEventListener("click", () => void aux.windowClose());

    container.append(minBtn, maxBtn, closeBtn);
  }
  buildWinControls(winControlsL1);
  buildWinControls(winControlsL2);
  if (platform === "win32") {
    void aux.windowGetMaximized?.().then((res) => {
      if (res && typeof res.isMaximized === "boolean") updateMaximizeIcons(res.isMaximized);
    });
    aux.onMaximizedState?.((data) => {
      if (data && typeof data.isMaximized === "boolean") updateMaximizeIcons(data.isMaximized);
    });
  }

  // Hard security layer: ALWAYS prevent default browser drop navigation across the document.
  document.addEventListener("dragover", (e) => {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
  });
  document.addEventListener("drop", (e) => {
    e.preventDefault();
  });

  function readClientRect(el) {
    if (!el || typeof el.getBoundingClientRect !== "function") return null;
    const r = el.getBoundingClientRect();
    if (!r || !Number.isFinite(r.width) || !Number.isFinite(r.height) || r.width <= 0 || r.height <= 0) {
      return null;
    }
    return {
      x: Math.round(r.left),
      y: Math.round(r.top),
      width: Math.round(r.width),
      height: Math.round(r.height),
    };
  }

  function syncTabStripSurface() {
    if (!aux.updateDropSurfaces) return;
    const rect = readClientRect(innerBarEl || innerTabsEl);
    void aux.updateDropSurfaces({ tabStripRect: rect }).catch(() => {});
  }

  let activePtrSession = null;
  let suppressClickUntil = 0;
  let activeHandoffSlide = {
    dragId: "",
    itemKey: "",
    deltaX: 0,
    reducedMotion: false,
    durationMs: 180,
    played: false,
    tabEl: null,
    timer: null,
    onEnd: null,
  };

  function prefersReducedMotionNow() {
    try {
      return Boolean(typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
    } catch (_e) {
      return false;
    }
  }

  function clearStaticHandoffSlide() {
    const h = activeHandoffSlide;
    if (h.timer) {
      clearTimeout(h.timer);
      h.timer = null;
    }
    if (h.tabEl) {
      if (h.onEnd) {
        try { h.tabEl.removeEventListener("transitionend", h.onEnd); } catch (_e) {}
      }
      try {
        h.tabEl.style.transform = "";
        delete h.tabEl.dataset.handoffSlide;
      } catch (_e) {}
      h.tabEl = null;
    }
    h.onEnd = null;
    h.played = false;
    if (innerTabsEl) delete innerTabsEl.dataset.handoffSettling;
  }

  function clearStaticTabSlide(s, { detached = false } = {}) {
    if (!s) return;
    s.appliedTranslateX = 0;
    s.inStripSliding = false;
    if (!s.tabEl) return;
    try {
      s.tabEl.style.transform = "";
      delete s.tabEl.dataset.ptrDragTx;
      if (detached) {
        s.tabEl.dataset.tabDragMode = "detached";
      } else {
        delete s.tabEl.dataset.tabDragMode;
      }
    } catch (_e) {}
  }

  function applyStaticTabSlide(s, clientX) {
    if (!s || s.completed || s.cancelled || !s.tabEl || !Number.isFinite(clientX)) return;
    let nextTx = Math.round(clientX - s.startX);
    try {
      const rect = s.tabEl.getBoundingClientRect();
      if (rect && Number.isFinite(rect.left) && Number.isFinite(rect.width) && rect.width > 0) {
        const layoutLeft = rect.left - (s.appliedTranslateX || 0);
        const grabX = Number.isFinite(s.grabOffset?.x) ? s.grabOffset.x : s.startX - layoutLeft;
        nextTx = Math.round(clientX - grabX - layoutLeft);
      }
      s.appliedTranslateX = nextTx;
      s.inStripSliding = true;
      s.tabEl.dataset.tabDragMode = "in-strip";
      s.tabEl.dataset.ptrDragTx = String(nextTx);
      s.tabEl.style.transform = `translate3d(${nextTx}px, 0, 0)`;
    } catch (_e) {}
  }

  function cleanupPtrSession(s) {
    if (!s) return;
    clearStaticTabSlide(s, { detached: false });
    if (s.tabEl && s.onLostCapture) {
      try { s.tabEl.removeEventListener("lostpointercapture", s.onLostCapture); } catch (_e) {}
    }
    if (s.tabEl && s.pointerId != null) {
      try {
        if (s.tabEl.hasPointerCapture?.(s.pointerId)) s.tabEl.releasePointerCapture(s.pointerId);
      } catch (_e) {}
    }
    window.removeEventListener("pointermove", s.onMove, true);
    window.removeEventListener("pointerup", s.onUp, true);
    window.removeEventListener("pointercancel", s.onCancelEv, true);
    window.removeEventListener("keydown", s.onKeyDown, true);
    window.removeEventListener("blur", s.onBlur, false);
    window.removeEventListener("contextmenu", s.onContextMenu, true);
    if (s.tabEl) s.tabEl.classList.remove("is-dragging");
  }

  function cancelPtrSession(reason, { notifyMain = true } = {}) {
    const s = activePtrSession;
    if (!s || s.completed || s.cancelled) return;
    s.cancelled = true;
    activePtrSession = null;
    cleanupPtrSession(s);
    if (s.started) {
      suppressClickUntil = Date.now() + 200;
      if (notifyMain && typeof aux.ptrDragCancel === "function") {
        void Promise.resolve(s.startPromise)
          .then((res) => {
            const id = res?.dragId || s.dragId || "";
            return id ? aux.ptrDragCancel(id, reason) : null;
          })
          .catch(() => {});
      }
    }
  }

  function beginStaticPointerTabDrag(e, item) {
    if (!aux.ptrDragStart || e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.target && typeof e.target.closest === "function" && e.target.closest("button, a, input")) return;
    if (activePtrSession) cancelPtrSession("superseded");

    const tabEl = e.currentTarget;
    let rawTabRect = null;
    try {
      const r = tabEl?.getBoundingClientRect?.();
      if (r && Number.isFinite(r.width) && Number.isFinite(r.height) && r.width > 0 && r.height > 0) {
        rawTabRect = r;
      }
    } catch (_e) {}
    const startX = Number(e.clientX) || 0;
    const startY = Number(e.clientY) || 0;
    const innerBarRect = readClientRect(innerBarEl);
    const convBarRect =
      convBarEl && !convBarEl.classList.contains("is-hidden")
        ? readClientRect(convBarEl)
        : null;
    const containerLeft = innerBarRect ? innerBarRect.x : 0;
    const containerTop = innerBarRect
      ? innerBarRect.y
      : convBarRect
        ? convBarRect.y + convBarRect.height
        : 0;
    const sourceContainerSize = {
      width: Math.max(1, Math.round((window.innerWidth || 920) - containerLeft)),
      height: Math.max(1, Math.round((window.innerHeight || 660) - containerTop)),
    };
    const s = {
      pointerId: e.pointerId ?? null,
      tabEl,
      item,
      startX,
      startY,
      sourceTabSize: rawTabRect
        ? { width: Math.round(rawTabRect.width), height: Math.round(rawTabRect.height) }
        : null,
      sourceTabOffset: rawTabRect
        ? {
            x: Math.round(rawTabRect.left - containerLeft),
            y: Math.round(rawTabRect.top - containerTop),
          }
        : null,
      sourceContainerSize,
      grabOffset: rawTabRect
        ? {
            x: Math.round(Math.max(0, Math.min(rawTabRect.width, startX - rawTabRect.left))),
            y: Math.round(Math.max(0, Math.min(rawTabRect.height, startY - rawTabRect.top))),
          }
        : null,
      started: false,
      completed: false,
      cancelled: false,
      dragId: "",
      lastPhase: "tab-strip",
      lastClientX: startX,
      appliedTranslateX: 0,
      inStripSliding: false,
      moveSeq: 0,
      startPromise: null,
      onMove: null,
      onUp: null,
      onCancelEv: null,
      onLostCapture: null,
      onKeyDown: null,
      onBlur: null,
      onContextMenu: null,
    };

    const isLocallyInStrip = (clientX, clientY, stripRect) => {
      if (!stripRect || !Number.isFinite(clientX) || !Number.isFinite(clientY)) return s.lastPhase === "tab-strip";
      const padX = s.lastPhase === "tab-strip" ? 12 : 6;
      const padY = s.lastPhase === "tab-strip" ? 10 : 5;
      return (
        clientX >= stripRect.x - padX &&
        clientX <= stripRect.x + stripRect.width + padX &&
        clientY >= stripRect.y - padY &&
        clientY <= stripRect.y + stripRect.height + padY
      );
    };

    const computeReorderIndex = (clientX) => {
      const els = Array.from(innerTabsEl.querySelectorAll(".aux-inner-tab"));
      if (els.length <= 1) return -1;
      const fromIdx = els.findIndex((el) => el.dataset.itemKey === item.itemKey);
      let insertIdx = els.length;
      for (let i = 0; i < els.length; i += 1) {
        const raw = els[i].getBoundingClientRect();
        const tx = Number(els[i].dataset?.ptrDragTx) || 0;
        const left = raw.left - tx;
        if (clientX < left + raw.width / 2) {
          insertIdx = i;
          break;
        }
      }
      if (fromIdx >= 0 && (insertIdx === fromIdx || insertIdx === fromIdx + 1)) return -1;
      return fromIdx >= 0 && insertIdx > fromIdx ? insertIdx - 1 : insertIdx;
    };

    s.onMove = (mv) => {
      if (s.completed || s.cancelled) return;
      if (s.pointerId != null && mv.pointerId != null && mv.pointerId !== s.pointerId) return;
      if (typeof mv.buttons === "number" && (mv.buttons & 1) === 0) {
        cancelPtrSession("button-released-outside");
        return;
      }
      if (!s.started) {
        if (Math.hypot((Number(mv.clientX) || 0) - s.startX, (Number(mv.clientY) || 0) - s.startY) < 5) return;
        s.started = true;
        clearStaticHandoffSlide();
        tabEl.classList.add("is-dragging");
        s.startPromise = Promise.resolve(
          aux.ptrDragStart({
            kind: item.kind,
            itemId: item.itemId,
            ownerConversationId: item.ownerConversationId,
            title: item.title,
            url: item.url,
            canLosslessTransfer: true,
            sourceTabStripRect: readClientRect(innerBarEl || innerTabsEl),
            previewSize: s.sourceContainerSize,
            grabOffset: s.grabOffset,
            sourceTabSize: s.sourceTabSize,
            sourceTabOffset: s.sourceTabOffset,
            sourceContainerSize: s.sourceContainerSize,
            prefersReducedMotion: prefersReducedMotionNow(),
            screenPoint: { x: Math.round(mv.screenX), y: Math.round(mv.screenY) },
          }),
        )
          .then((res) => {
            if (res?.ok && res.dragId) s.dragId = res.dragId;
            if (s.cancelled && s.dragId && aux.ptrDragCancel) {
              void Promise.resolve(aux.ptrDragCancel(s.dragId, "cancelled-before-start")).catch(() => {});
            }
            return res;
          })
          .catch(() => null);
      }
      const stripRect = readClientRect(innerBarEl || innerTabsEl);
      const clientX = Number(mv.clientX);
      const clientY = Number(mv.clientY);
      if (Number.isFinite(clientX)) s.lastClientX = clientX;
      if (isLocallyInStrip(clientX, clientY, stripRect) && Number.isFinite(clientX)) {
        applyStaticTabSlide(s, clientX);
      } else {
        clearStaticTabSlide(s, { detached: true });
      }
      const pt = { x: Math.round(mv.screenX), y: Math.round(mv.screenY) };
      const reqMoveSeq = ++s.moveSeq;
      void Promise.resolve(s.startPromise)
        .then((res) => {
          if (s.completed || s.cancelled) return null;
          const id = res?.dragId || s.dragId || "";
          if (!id) return null;
          s.dragId = id;
          return aux.ptrDragMove({
            dragId: id,
            screenPoint: pt,
            sourceTabStripRect: stripRect,
            hasSourceReorderSlot: computeReorderIndex(mv.clientX) >= 0,
          });
        })
        .then((moveRes) => {
          if (s.completed || s.cancelled || !moveRes || !moveRes.ok) return;
          if (reqMoveSeq !== s.moveSeq) return;
          const nextPhase = String(moveRes.phase || "tab-strip");
          s.lastPhase = nextPhase;
          if (nextPhase !== "tab-strip") {
            clearStaticTabSlide(s, { detached: true });
          } else if (!s.inStripSliding && Number.isFinite(s.lastClientX)) {
            applyStaticTabSlide(s, s.lastClientX);
          }
        })
        .catch(() => {});
    };

    s.onUp = (up) => {
      if (s.completed || s.cancelled) return;
      if (s.pointerId != null && up.pointerId != null && up.pointerId !== s.pointerId) return;
      s.completed = true;
      if (activePtrSession === s) activePtrSession = null;
      const toIndex = s.started ? computeReorderIndex(up.clientX) : -1;
      const stripRect = readClientRect(innerBarEl || innerTabsEl);
      cleanupPtrSession(s);
      if (!s.started) return;
      suppressClickUntil = Date.now() + 200;
      const pt = { x: Math.round(up.screenX), y: Math.round(up.screenY) };
      void Promise.resolve(s.startPromise)
        .then((res) => {
          if (s.cancelled) return null;
          const id = res?.dragId || s.dragId || "";
          if (!id) return null;
          return aux.ptrDragEnd({
            dragId: id,
            screenPoint: pt,
            sourceTabStripRect: stripRect,
            hasSourceReorderSlot: toIndex >= 0,
            prefersReducedMotion: prefersReducedMotionNow(),
          });
        })
        .then((endRes) => {
          if (endRes?.action === "commit-source-reorder" && toIndex >= 0) {
            void aux.reorderInnerTab(item.ownerConversationId, item.itemKey, toIndex);
          } else if (endRes?.blocked && endRes?.userMessage) {
            showNavNotice(endRes.userMessage);
          }
        })
        .catch(() => {});
    };

    s.onCancelEv = () => cancelPtrSession("pointer-cancel");
    s.onLostCapture = () => {
      if (s.completed || s.cancelled) return;
      if (s.started) cancelPtrSession("lost-pointer-capture");
      else {
        s.cancelled = true;
        if (activePtrSession === s) activePtrSession = null;
        cleanupPtrSession(s);
      }
    };
    s.onBlur = () => cancelPtrSession("window-blur");
    s.onContextMenu = (ev) => {
      if (s.started) {
        try { ev.preventDefault(); } catch (_e) {}
        cancelPtrSession("context-menu");
      }
    };
    s.onKeyDown = (ev) => {
      if (ev && ev.key === "Escape") {
        if (s.started) {
          try { ev.preventDefault(); ev.stopPropagation(); } catch (_e) {}
        }
        cancelPtrSession("escape");
      }
    };

    activePtrSession = s;
    try {
      if (s.pointerId != null) tabEl.setPointerCapture?.(s.pointerId);
      tabEl.addEventListener("lostpointercapture", s.onLostCapture);
    } catch (_e) {}
    window.addEventListener("pointermove", s.onMove, true);
    window.addEventListener("pointerup", s.onUp, true);
    window.addEventListener("pointercancel", s.onCancelEv, true);
    window.addEventListener("keydown", s.onKeyDown, true);
    window.addEventListener("blur", s.onBlur, false);
    window.addEventListener("contextmenu", s.onContextMenu, true);
  }

  function getActiveItem(state) {
    if (!state || state.displayMode !== "active") return null;
    const items = Array.isArray(state.items) ? state.items : [];
    return items.find((i) => i.itemKey === state.activeItemKey) || items[0] || null;
  }

  function syncViewportBounds() {
    if (!currentState) return;
    const activeItem = getActiveItem(currentState);
    // Yield native WebContentsView during cross-window drop overlay, JS dialog, or nav error!
    const hasNativePage = Boolean(
      !externalDragSession &&
      activeItem &&
      activeItem.kind === "cobrowser" &&
      currentState.displayMode === "active" &&
      !activeItem.meta?.pendingDialog &&
      !activeItem.meta?.navigationError,
    );
    if (!hasNativePage) {
      void aux.setViewportBounds(null);
      return;
    }
    const r = viewportEl.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) {
      void aux.setViewportBounds(null);
      return;
    }
    void aux.setViewportBounds({
      x: Math.round(r.left),
      y: Math.round(r.top),
      width: Math.round(r.width),
      height: Math.round(r.height),
    });
  }

  function renderDialog(item) {
    const dlg = item?.meta?.pendingDialog || null;
    currentDialog = dlg ? { itemId: item.itemId, ...dlg } : null;
    if (!currentDialog) {
      dialogLayerEl.classList.add("is-hidden");
      return;
    }
    dialogLayerEl.classList.remove("is-hidden");
    const kind = String(currentDialog.type || "alert");
    dialogTitleEl.textContent =
      kind === "confirm" ? "网页确认" : kind === "prompt" ? "网页输入" : "网页提示";
    dialogMessageEl.textContent = String(currentDialog.message || "");
    if (kind === "prompt") {
      dialogPromptInput.classList.remove("is-hidden");
      dialogPromptInput.value = String(currentDialog.defaultPrompt || "");
    } else {
      dialogPromptInput.classList.add("is-hidden");
    }
    dialogCancelBtn.classList.toggle("is-hidden", kind === "alert");
  }

  function render(state) {
    currentState = state;
    if (!state) return;

    const showConvBar = Boolean(state.showConversationBar);
    convBarEl.classList.toggle("is-hidden", !showConvBar);
    innerBarEl.classList.toggle("is-top-row", !showConvBar);

    if (platform === "win32") {
      winControlsL1.classList.toggle("is-hidden", !showConvBar);
      winControlsL2.classList.toggle("is-hidden", showConvBar);
    }

    if (showConvBar) {
      convTabsEl.innerHTML = "";
      for (const conv of state.conversations || []) {
        const btn = document.createElement("button");
        btn.type = "button";
        const isCurrent = conv.conversationId === state.activeConversationId;
        btn.className = `aux-conv-tab${isCurrent ? " is-active" : ""}`;
        btn.setAttribute("role", "tab");
        btn.setAttribute("aria-selected", String(isCurrent));
        btn.dataset.conversationId = conv.conversationId;
        btn.title = `${conv.title}（点击与主窗口双向同步切换对话）`;

        const titleSpan = document.createElement("span");
        titleSpan.className = "aux-conv-tab-title";
        titleSpan.textContent = conv.title || conv.conversationId;
        const countSpan = document.createElement("span");
        countSpan.className = "aux-conv-tab-count";
        countSpan.textContent = String(conv.itemCount || 0);
        btn.append(titleSpan, countSpan);

        btn.addEventListener("click", () => {
          void aux.syncConversation(conv.conversationId);
        });
        convTabsEl.appendChild(btn);
      }
      singleConvBadgeEl.classList.add("is-hidden");
    } else {
      const onlyConv = (state.conversations || [])[0];
      if (onlyConv) {
        singleConvBadgeEl.textContent = onlyConv.title || onlyConv.conversationId;
        singleConvBadgeEl.title = `所属对话：${onlyConv.title || onlyConv.conversationId}`;
        singleConvBadgeEl.classList.remove("is-hidden");
      } else {
        singleConvBadgeEl.classList.add("is-hidden");
      }
    }

    innerTabsEl.innerHTML = "";
    const activeItem = getActiveItem(state);
    const items = state.displayMode === "active" ? state.items || [] : [];

    for (let idx = 0; idx < items.length; idx += 1) {
      const item = items[idx];
      const isSelected = activeItem && item.itemKey === activeItem.itemKey;
      const tabEl = document.createElement("div");
      tabEl.className = `aux-inner-tab${isSelected ? " is-active" : ""}`;
      tabEl.setAttribute("role", "tab");
      tabEl.setAttribute("aria-selected", String(Boolean(isSelected)));
      tabEl.setAttribute("draggable", "false");
      tabEl.dataset.itemKey = item.itemKey;
      tabEl.title = item.url ? `${item.title || item.url}\n${item.url}` : (item.title || item.itemId);

      const labelEl = document.createElement("span");
      labelEl.className = "aux-inner-tab-label";
      labelEl.textContent = item.title || item.url || "未命名页面";

      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "aux-inner-tab-return";
      closeBtn.textContent = "×";
      closeBtn.title = "关闭标签页";
      closeBtn.setAttribute("aria-label", "关闭标签页");
      closeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (typeof aux.closeItem === "function") {
          void aux.closeItem(item.itemKey).then((res) => {
            if (res?.blocked && res?.userMessage) showNavNotice(res.userMessage);
          });
        } else {
          void aux.reclaimItem(item.itemKey, true);
        }
      });

      tabEl.append(labelEl, closeBtn);
      tabEl.addEventListener("click", () => {
        if (Date.now() < suppressClickUntil) return;
        void aux.selectInnerTab(item.itemKey);
      });
      tabEl.addEventListener("pointerdown", (e) => beginStaticPointerTabDrag(e, item));

      innerTabsEl.appendChild(tabEl);
    }
    syncTabStripSurface();

    const hasAnyHosted = Boolean(
      activeItem ||
      (Array.isArray(state?.items) && state.items.length > 0) ||
      (Array.isArray(state?.allHostedItemKeys) && state.allHostedItemKeys.length > 0),
    );
    btnReclaimActive.classList.toggle("is-hidden", !hasAnyHosted);

    if (state.displayMode === "empty-for-active-conversation") {
      browserToolbarEl.classList.add("is-hidden");
      errorStateEl.classList.add("is-hidden");
      emptyStateEl.classList.remove("is-hidden");
      const convLabel = state.activeConversationTitle || state.activeConversationId || "当前对话";
      emptyTitleEl.textContent = `当前主对话「${convLabel}」在此辅助窗口暂无页面`;
      emptyConvLinksEl.innerHTML = "";
      for (const conv of state.conversations || []) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "aux-empty-link-btn";
        b.textContent = `切回「${conv.title || conv.conversationId}」(${conv.itemCount})`;
        b.addEventListener("click", () => void aux.syncConversation(conv.conversationId));
        emptyConvLinksEl.appendChild(b);
      }
      renderDialog(null);
      document.title = `Flops 辅助窗口 · ${convLabel}`;
    } else if (activeItem && activeItem.kind === "cobrowser") {
      emptyStateEl.classList.add("is-hidden");
      browserToolbarEl.classList.remove("is-hidden");
      btnBack.disabled = !activeItem.meta?.canGoBack;
      btnForward.disabled = !activeItem.meta?.canGoForward;
      btnReload.textContent = activeItem.meta?.loading ? "×" : "↻";
      btnReload.title = activeItem.meta?.loading ? "停止加载" : "刷新";
      if (!editingAddress) {
        const rawUrl = String(activeItem.url || "");
        addressInput.value = rawUrl === "about:blank" || rawUrl === "flops://newtab" ? "" : rawUrl;
      }
      const navErr = activeItem.meta?.navigationError || null;
      if (navErr) {
        errorStateEl.classList.remove("is-hidden");
        errorTitleEl.textContent = navErr.crashed ? "网页渲染进程已崩溃" : "页面加载失败";
        errorDescEl.textContent = `${navErr.errorDescription || "无法加载该网页"}${navErr.url ? ` (${navErr.url})` : ""}`;
      } else {
        errorStateEl.classList.add("is-hidden");
      }
      renderDialog(activeItem);
      document.title = `${activeItem.title || activeItem.url || "CoBrowser"} — Flops 辅助窗口`;
    } else {
      browserToolbarEl.classList.add("is-hidden");
      errorStateEl.classList.add("is-hidden");
      emptyStateEl.classList.remove("is-hidden");
      renderDialog(null);
    }

    requestAnimationFrame(() => {
      syncViewportBounds();
      const handoff = state?.handoff;
      if (!handoff || !handoff.dragId || activeHandoffSlide.dragId === handoff.dragId) return;
      clearStaticHandoffSlide();
      const targetKey = String(handoff.itemKey || "");
      const tabEl = targetKey
        ? Array.from(innerTabsEl.querySelectorAll(".aux-inner-tab")).find((el) => el.dataset.itemKey === targetKey) || null
        : null;
      const reduced = Boolean(handoff.reducedMotion || prefersReducedMotionNow());
      let deltaX = 0;
      if (!reduced && tabEl && Number.isFinite(Number(handoff.sourceTabInsetX))) {
        try {
          const resting = tabEl.getBoundingClientRect();
          if (resting && Number.isFinite(resting.left) && resting.width > 0) {
            const winW = Math.round(window.innerWidth || 0);
            let targetStartX = Math.round(Number(handoff.sourceTabInsetX));
            if (winW > 0) {
              const maxStartX = Math.max(1, Math.round(winW - resting.width - 8));
              targetStartX = Math.max(1, Math.min(maxStartX, targetStartX));
            }
            const rawDelta = Math.round(targetStartX - resting.left);
            deltaX = Math.abs(rawDelta) <= 1 ? 0 : rawDelta;
          }
        } catch (_e) {}
      }
      activeHandoffSlide = {
        dragId: handoff.dragId,
        itemKey: targetKey,
        deltaX,
        reducedMotion: reduced,
        durationMs: Number(handoff.durationMs) || 180,
        played: false,
        tabEl: Math.abs(deltaX) > 1 ? tabEl : null,
        timer: null,
        onEnd: null,
      };
      if (!reduced && tabEl && Math.abs(deltaX) > 1) {
        try {
          innerTabsEl.dataset.handoffSettling = "true";
          tabEl.dataset.handoffSlide = "pinned";
          tabEl.style.transform = `translate3d(${deltaX}px, 0, 0)`;
        } catch (_e) {}
      }
      void aux.notifyHandoffReady?.({
        dragId: handoff.dragId,
        itemKey: targetKey,
        deltaX,
        reducedMotion: reduced,
      }).catch(() => {});
    });
  }

  let reclaimingWindow = false;
  btnReclaimActive.addEventListener("mousedown", (e) => {
    // M2: Prevent mousedown from stealing focus and blurring active inputs before reclaim runs.
    e.preventDefault();
  });
  btnReclaimActive.addEventListener("click", () => {
    if (reclaimingWindow) return;
    if (typeof aux.reclaimWindow === "function") {
      reclaimingWindow = true;
      btnReclaimActive.disabled = true;
      void Promise.resolve(aux.reclaimWindow(true))
        .then((res) => {
          if (res?.blocked && res?.userMessage) showNavNotice(res.userMessage);
        })
        .catch(() => {
          showNavNotice("收回全部页面失败");
        })
        .finally(() => {
          reclaimingWindow = false;
          btnReclaimActive.disabled = false;
        });
      return;
    }
    const activeItem = getActiveItem(currentState);
    if (activeItem) void aux.reclaimItem(activeItem.itemKey, true);
  });
  errorRetryBtn.addEventListener("click", () => {
    const activeItem = getActiveItem(currentState);
    if (activeItem) void aux.browserAction(activeItem.itemId, "reload", { hard: true });
  });
  btnBack.addEventListener("click", () => {
    const activeItem = getActiveItem(currentState);
    if (activeItem) void aux.browserAction(activeItem.itemId, "back");
  });
  btnForward.addEventListener("click", () => {
    const activeItem = getActiveItem(currentState);
    if (activeItem) void aux.browserAction(activeItem.itemId, "forward");
  });
  btnReload.addEventListener("click", () => {
    const activeItem = getActiveItem(currentState);
    if (!activeItem) return;
    void aux.browserAction(activeItem.itemId, activeItem.meta?.loading ? "stop" : "reload");
  });
  btnDevtools.addEventListener("click", () => {
    const activeItem = getActiveItem(currentState);
    if (activeItem) void aux.browserAction(activeItem.itemId, "devtools");
  });

  addressInput.addEventListener("focus", () => {
    editingAddress = true;
    addressInput.select();
  });
  addressInput.addEventListener("blur", () => {
    editingAddress = false;
  });
  addressForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const activeItem = getActiveItem(currentState);
    const val = addressInput.value.trim();
    if (!activeItem || !val) return;
    editingAddress = false;
    addressInput.blur();
    void aux.browserAction(activeItem.itemId, "navigate", { url: val }).then((res) => {
      if (res && res.ok === false) {
        showNavNotice(
          res.error === "disallowed_protocol" || res.error === "internal_management_url_disallowed"
            ? "已拦截不安全或内部协议地址（辅助窗口仅允许 http/https 网页或搜索词）。"
            : `导航失败：${res.error || "未知错误"}`,
        );
      }
    });
  });

  dialogCancelBtn.addEventListener("click", () => {
    if (!currentDialog) return;
    void aux.browserAction(currentDialog.itemId, "dialog.answer", {
      requestId: currentDialog.requestId,
      accept: false,
    });
  });
  dialogOkBtn.addEventListener("click", () => {
    if (!currentDialog) return;
    void aux.browserAction(currentDialog.itemId, "dialog.answer", {
      requestId: currentDialog.requestId,
      accept: true,
      ...(currentDialog.type === "prompt" ? { promptText: dialogPromptInput.value } : {}),
    });
  });

  const ro = new ResizeObserver(() => {
    syncViewportBounds();
    syncTabStripSurface();
  });
  ro.observe(viewportEl);
  if (innerBarEl) ro.observe(innerBarEl);
  window.addEventListener("resize", () => {
    syncViewportBounds();
    syncTabStripSurface();
  });

  aux.onState((nextState) => render(nextState));
  aux.onThemeChanged?.((data) => {
    if (data?.theme) document.documentElement.dataset.theme = data.theme;
  });
  // Never pop full-viewport "drop into me" overlays on other windows during webpage tab drag.
  aux.onDragState(() => {
    externalDragSession = null;
    dropBannerEl.classList.add("is-hidden");
    dropOverlayEl.classList.add("is-hidden");
  });
  aux.onPtrDragFeedback?.((payload) => {
    const curAuxId = currentState?.auxWindowId || "";
    const targeted = Boolean(
      payload &&
      payload.active &&
      payload.phase === "target-tab-strip" &&
      curAuxId &&
      payload.targetWindowId === curAuxId,
    );
    innerTabsEl.classList.toggle("is-ptr-drop-target", targeted);
  });
  aux.onPtrDragCancelled?.((payload) => {
    if (activePtrSession && (!payload?.dragId || !activePtrSession.dragId || activePtrSession.dragId === payload.dragId)) {
      cancelPtrSession(payload?.reason || "main-cancelled", { notifyMain: false });
    }
  });
  aux.onHandoffPlay?.((payload) => {
    if (!payload || typeof payload !== "object") return;
    const h = activeHandoffSlide;
    if (!h.dragId || (payload.dragId && payload.dragId !== h.dragId)) return;
    if (h.played) return;
    h.played = true;
    const reduced = Boolean(payload.reducedMotion || h.reducedMotion || prefersReducedMotionNow());
    const tabEl = h.tabEl;
    if (reduced || !tabEl || Math.abs(h.deltaX) <= 1) {
      clearStaticHandoffSlide();
      return;
    }
    const durationMs = Math.max(40, Math.round(Number(payload.durationMs) || h.durationMs || 180));
    try {
      void tabEl.offsetWidth;
      tabEl.dataset.handoffSlide = "animating";
      tabEl.style.transform = "translate3d(0px, 0, 0)";
    } catch (_e) {
      clearStaticHandoffSlide();
      return;
    }
    const finish = (ev) => {
      if (ev && ev.propertyName && ev.propertyName !== "transform") return;
      clearStaticHandoffSlide();
    };
    h.onEnd = finish;
    try { tabEl.addEventListener("transitionend", finish); } catch (_e) {}
    h.timer = setTimeout(() => finish(null), durationMs + 70);
  });

  // aux:ready pushes initial aux:state synchronously from main; no redundant second fetch.
  void aux.ready();
})();
