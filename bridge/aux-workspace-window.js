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

  // Hard security & cross-window drop layer: ALWAYS prevent default browser drop
  // navigation across the entire document, and accept active cross-window tab drops!
  document.addEventListener("dragover", (e) => {
    e.preventDefault();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = externalDragSession ? "move" : "none";
    }
  });

  document.addEventListener("drop", (e) => {
    e.preventDefault();
    if (externalDragSession) {
      const dragId = externalDragSession.dragId;
      externalDragSession = null;
      dropBannerEl.classList.add("is-hidden");
      dropOverlayEl.classList.add("is-hidden");
      void aux.acceptExternalDrop(dragId).then((res) => {
        if (res?.blocked && res?.userMessage) showNavNotice(res.userMessage);
      });
    }
  });

  // Escape cancels an in-flight drag initiated from this aux window.
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape" && (activeDragItemKey || activeDragId)) {
        dragCancelledInSelf = true;
        const p = activeDragStartPromise;
        const knownId = activeDragId;
        void Promise.resolve(p)
          .then((res) => aux.dragCancel(res?.dragSession?.dragId || knownId || ""))
          .catch(() => {});
      }
    },
    true,
  );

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
      tabEl.setAttribute("draggable", "true");
      tabEl.dataset.itemKey = item.itemKey;
      tabEl.title = item.url ? `${item.title || item.url}\n${item.url}` : (item.title || item.itemId);

      const labelEl = document.createElement("span");
      labelEl.className = "aux-inner-tab-label";
      labelEl.textContent = item.title || item.url || "未命名页面";

      const returnBtn = document.createElement("button");
      returnBtn.type = "button";
      returnBtn.className = "aux-inner-tab-return";
      returnBtn.textContent = "↩";
      returnBtn.title = "收回主窗口（不关闭页面）";
      returnBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        void aux.reclaimItem(item.itemKey, true);
      });

      tabEl.append(labelEl, returnBtn);
      tabEl.addEventListener("click", () => void aux.selectInnerTab(item.itemKey));

      tabEl.addEventListener("dragstart", (e) => {
        dropSettledInSelf = false;
        dragCancelledInSelf = false;
        activeDragItemKey = item.itemKey;
        activeDragId = "";
        const token = ++activeDragToken;
        tabEl.classList.add("is-dragging");
        try {
          e.dataTransfer.setData("application/x-flops-aux-tab", item.itemKey);
          e.dataTransfer.effectAllowed = "move";
        } catch (_err) {}
        activeDragStartPromise = aux
          .dragStart({
            kind: item.kind,
            itemId: item.itemId,
            ownerConversationId: item.ownerConversationId,
            title: item.title,
            url: item.url,
          })
          .then((res) => {
            if (token === activeDragToken && res?.ok && res.dragSession) {
              activeDragId = res.dragSession.dragId;
            }
            return res;
          })
          .catch(() => null);
      });

      tabEl.addEventListener("dragover", (e) => {
        if (!activeDragItemKey || activeDragItemKey === item.itemKey) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      });

      tabEl.addEventListener("drop", (e) => {
        if (!activeDragItemKey || activeDragItemKey === item.itemKey) return;
        e.preventDefault();
        e.stopPropagation();
        dropSettledInSelf = true;
        void aux.reorderInnerTab(item.ownerConversationId, activeDragItemKey, idx);
      });

      tabEl.addEventListener("dragend", (e) => {
        tabEl.classList.remove("is-dragging");
        const startPromise = activeDragStartPromise;
        const knownId = activeDragId;
        const settled = dropSettledInSelf;
        const cancelled = dragCancelledInSelf;
        const dropEffect = e?.dataTransfer?.dropEffect || "none";
        const screenPoint =
          e && Number.isFinite(e.screenX) && Number.isFinite(e.screenY) && (e.screenX !== 0 || e.screenY !== 0)
            ? { x: Math.round(e.screenX), y: Math.round(e.screenY) }
            : null;

        activeDragStartPromise = null;
        activeDragId = "";
        activeDragItemKey = "";
        dropSettledInSelf = false;
        dragCancelledInSelf = false;

        void Promise.resolve(startPromise).then((res) => {
          const dragId = res?.dragSession?.dragId || knownId || "";
          if (!dragId) return;
          if (cancelled || settled) {
            void aux.dragCancel(dragId, { reason: "immediate" });
            return;
          }
          if (dropEffect !== "none") {
            void aux.dragCancel(dragId, { reason: "accepted-drop" });
            return;
          }
          void aux.dragComplete({
            dragId,
            screenPoint,
            settledInSource: false,
            cancelled: false,
          });
        });
      });

      innerTabsEl.appendChild(tabEl);
    }

    btnReclaimActive.classList.toggle("is-hidden", !activeItem);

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

    requestAnimationFrame(syncViewportBounds);
  }

  btnReclaimActive.addEventListener("click", () => {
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

  const ro = new ResizeObserver(() => syncViewportBounds());
  ro.observe(viewportEl);
  window.addEventListener("resize", syncViewportBounds);

  aux.onState((nextState) => render(nextState));
  aux.onThemeChanged?.((data) => {
    if (data?.theme) document.documentElement.dataset.theme = data.theme;
  });
  aux.onDragState((payload) => {
    const draggingFromOther = Boolean(
      payload?.active && payload.drag && payload.drag.sourceWindowId !== currentState?.auxWindowId,
    );
    externalDragSession = draggingFromOther ? payload.drag : null;
    dropBannerEl.classList.toggle("is-hidden", !draggingFromOther);
    dropOverlayEl.classList.toggle("is-hidden", !draggingFromOther);
    syncViewportBounds();
  });

  // aux:ready pushes initial aux:state synchronously from main; no redundant second fetch.
  void aux.ready();
})();
