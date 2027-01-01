const businessNetwork = require('./businessNetwork');
const { buildMainLoginDiagnostic } = require('./loginDiagnostics');
const fs = require("fs");
const http = require("http");
const https = require("https");
const path = require("path");
const { fileURLToPath } = require("url");
const { screen, dialog, BrowserWindow, nativeTheme } = require("electron");
const { createAgentReadRequests } = require("./agentReadRequests");
const quickOpenGlobal = require("./quickOpenGlobalShortcut");
const { createDownloadManager } = require("./downloadManager");
const portForwardControl = require("./portForwardControl");
const { uninstallLocalSkillViaTrash } = require("./localSkillUninstall");
const { createDesktopUpdaterController } = require("./desktopUpdater");

function registerIpcHandlers(opts) {
  const {
    ipcMain,
    app,
    getMainWindow,
    runtime,
    settings,
    launchAgent,
    getAppIconOptions,
    applyAppIconToWindowAndTray,
    setLastOpenConversations,
    getDestroyWindowOnClose,
    setDestroyWindowOnClose,
    autoUpdater,
    desktopUpdater: injectedDesktopUpdater,
    runQuitAndInstallUpdate,
    relaunchApp,
    updateBaseUrl,
    shell,
    reregisterGlobalQuickOpenShortcut,
    macosComputerUsePermissions,
    computerUse,
    onOpenExternalSelfLoopFallback = null,
    isAuxWindow = null,
    onAppearanceChanged = null,
    onMotionPreferenceChanged = null,
  } = opts;

  ipcMain.handle('core:network:restart', event => {
    const win = getMainWindow();
    if (!win || event.sender !== win.webContents || event.senderFrame !== event.sender.mainFrame) {
      throw new Error('只能从主程序设置页重启');
    }
    return opts.restartForNetwork();
  });
  ipcMain.handle('core:network:get', async () => {
    const state = await businessNetwork.initialize();
    opts.onTrayMenuStale?.();
    return state;
  });
  ipcMain.handle('core:network:set', async (_event, value) => {
    const state = await businessNetwork.save(value);
    opts.onTrayMenuStale?.();
    return state;
  });
  ipcMain.handle('core:network:continue', async () => {
    const state = await businessNetwork.initialize();
    opts.onTrayMenuStale?.();
    if (state.gui_effective === null) return state;
    const win = getMainWindow();
    if (win && win.webContents.getURL().includes('network-unavailable.html')) {
      if (app.isPackaged) await win.loadFile(path.join(__dirname, '../dist/index.html'));
      else await win.loadURL('http://localhost:4000');
    }
    return state;
  });
  const requestRuntimeWithAutoStart = runtime.requestRuntimeWithAutoStart.bind(runtime);
  const requestRuntimeStatusOnly = runtime.requestRuntimeStatusOnly.bind(runtime);
  const startCoreServiceFromUi = runtime.startCoreServiceFromUi.bind(runtime);
  const restartCoreServiceFromUi = runtime.restartCoreServiceFromUi.bind(runtime);
  const stopCoreServiceFromUi = runtime.stopCoreServiceFromUi.bind(runtime);

  const trustedMainFrame = event => {
    const win = getMainWindow();
    return Boolean(win && event.sender === win.webContents && event.senderFrame === event.sender.mainFrame);
  };
  const trustedAppPage = event => {
    if (!trustedMainFrame(event)) return false;
    try {
      const sender = new URL(event.senderFrame.url);
      const trustedPage = app.isPackaged
        ? sender.protocol === "file:" && fileURLToPath(sender) === path.resolve(__dirname, "../dist/index.html")
        : sender.origin === "http://localhost:4000";
      return trustedPage;
    } catch {
      return false;
    }
  };
  const codingAgentRequest = payload => portForwardControl.requestCodingAgent(payload, 26000, runtime.getRuntimeLaunchTarget());
  businessNetwork.configureGateway(async () => {
    const reply = await portForwardControl.requestCodingAgent(
      { op: "desktop_network.gateway" }, 5000, runtime.getRuntimeLaunchTarget(),
    );
    return reply.ok ? reply.result : null;
  });
  ipcMain.handle("core:desktop-network:gateway", (event, options) => {
    if (!trustedAppPage(event)) throw new Error("Desktop gateway requires the main app");
    const refresh = Boolean(options && typeof options === "object" && options.refresh === true);
    return businessNetwork.desktopGateway({ refresh });
  });
  const agyLogin = require("./agyLogin").createAgyLogin({
    request: codingAgentRequest, getHost: getMainWindow,
  });
  ipcMain.handle("core:coding-agents:control", (event, payload) => {
    if (!trustedAppPage(event) || !payload?.op?.startsWith?.("coding_agents.") ||
        payload.op.startsWith("coding_agents.login_")) {
      return { ok: false, error: "forbidden" };
    }
    return codingAgentRequest(payload);
  });
  ipcMain.handle("core:coding-agents:login", (event, action, payload) =>
    trustedAppPage(event) ? agyLogin(action, payload) : { ok: false, error: "forbidden" });

  // Core 端口转发操作可能经历直连主域名回退 (5s) + 中继/控制 WS 握手 + Core 内部等待 (10s)；
  // 20s 既覆盖完整回退与内部等待，也避免对话框 5s 轮询在卡死时占满 Core ControlServer MAX_HANDLERS=8。
  const PORT_CONTROL_TIMEOUT_MS = 20000;
  ipcMain.handle("core:ports:control", (event, payload) => {
    if (!trustedMainFrame(event)) return { ok: false, error: "forbidden" };
    return portForwardControl.request(payload, PORT_CONTROL_TIMEOUT_MS, runtime.getRuntimeLaunchTarget());
  });

  if (macosComputerUsePermissions?.registerIpcHandlers) {
    macosComputerUsePermissions.registerIpcHandlers(ipcMain, { trustedAppPage });
  }
  if (computerUse?.registerIpcHandlers) {
    computerUse.registerIpcHandlers(ipcMain, { trustedAppPage });
  }

  /** composer 性能诊断用：GPU 子进程本次运行里崩溃/异常退出过几次（main.js 顶部强制
   *  ignore-gpu-blocklist 后，机器本身驱动有问题时更容易撞上——崩溃后 Chromium 会话内自动
   *  永久回退软件渲染，这正是"只有这个 app 卡、其它软件不卡"的经典成因之一）。 */
  let gpuProcessGoneCount = 0;
  app.on("child-process-gone", (_event, details) => {
    if (details?.type === "GPU") gpuProcessGoneCount += 1;
  });

  ipcMain.handle("core:auth:login", async (_event, payload) => {
    try {
      return await requestRuntimeWithAutoStart("/core/auth/login", {
        method: "POST",
        body: JSON.stringify(payload || {}),
      });
    } catch (error) {
      let appVersion = null;
      try {
        appVersion = typeof app?.getVersion === "function" ? app.getVersion() : null;
      } catch (_e) {}
      const loginDiagnostic = buildMainLoginDiagnostic({
        error,
        serviceUrl: payload && typeof payload === "object" ? payload.server_base_url : null,
        networkStatus: businessNetwork.status(),
        appVersion,
      });
      return {
        __flopsLoginError: true,
        message: typeof error?.message === "string" ? error.message : String(error ?? ""),
        loginDiagnostic,
      };
    }
  });

  ipcMain.handle("core:auth:logout", async () =>
    requestRuntimeWithAutoStart("/core/auth/logout", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  );

  ipcMain.handle("core:oauth", async (_event, action, payload) => {
    if (!["start", "status", "cancel", "complete", "manage"].includes(action)) throw new Error("Unsupported OAuth action");
    return requestRuntimeWithAutoStart(`/core/oauth/${action}`, { method: "POST", body: JSON.stringify(payload || {}), timeoutMs: 40000 });
  });
  ipcMain.handle("core:auth:session", async () => requestRuntimeWithAutoStart("/core/auth/session"));
  ipcMain.handle("core:auth:validate", async () => requestRuntimeWithAutoStart("/core/auth/validate"));

  // ---- 改密 / 用户资料 / 会话管理（替代原 SDK 调用路径）----

  ipcMain.handle("core:auth:changePassword", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/auth/change_password", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );

  ipcMain.handle("core:auth:listSessions", async () =>
    requestRuntimeWithAutoStart("/core/auth/sessions"),
  );

  ipcMain.handle("core:auth:revokeSession", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/auth/revoke_session", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );

  ipcMain.handle("core:auth:logoutAll", async () =>
    requestRuntimeWithAutoStart("/core/auth/logout_all", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  );

  ipcMain.handle("core:auth:createManualToken", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/auth/manual_token", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );

  ipcMain.handle("core:user:get", async (_event, userId) =>
    requestRuntimeWithAutoStart(`/core/user/${encodeURIComponent(String(userId || ""))}`),
  );

  ipcMain.handle("core:user:update", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/user/update", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );

  ipcMain.handle("core:user:avatar", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/user/avatar", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:runtime:info", async () => requestRuntimeStatusOnly());
  ipcMain.handle("core:runtime:start", async () => startCoreServiceFromUi());
  ipcMain.handle("core:runtime:restart", async () => restartCoreServiceFromUi());
  ipcMain.handle("core:runtime:stop", async () => stopCoreServiceFromUi());
  ipcMain.handle("core:startup:get", async () => launchAgent.getCoreServiceStartupStatus());
  ipcMain.handle("core:startup:set", async (_event, payload) =>
    launchAgent.setCoreServiceStartupEnabled(Boolean(payload && payload.enabled)),
  );
  ipcMain.handle("core:settings:getWindowCloseBehavior", () => {
    const s = settings.readWindowCloseSetting();
    return { destroyWindowOnClose: s.destroyWindowOnClose };
  });
  ipcMain.handle("core:settings:setWindowCloseBehavior", (_event, payload) => {
    const v = Boolean(payload && payload.destroyWindowOnClose);
    setDestroyWindowOnClose(v);
    settings.writeWindowCloseSetting({ destroyWindowOnClose: v });
    return { destroyWindowOnClose: v };
  });
  ipcMain.handle("core:settings:getKeymap", () => ({ overrides: settings.readWindowCloseSetting().keymap || {} }));
  ipcMain.handle("core:settings:setKeymap", async (_event, payload) => {
    const { validateOverrides } = await import('./shortcuts.mjs');
    const overrides = validateOverrides(payload?.overrides);
    settings.writeWindowCloseSetting({ keymap: overrides });
    const persisted = settings.readWindowCloseSetting().keymap || {};
    if (JSON.stringify(persisted) !== JSON.stringify(overrides)) throw new Error('Keymap persistence failed');
    return { overrides: persisted };
  });
  ipcMain.handle("core:settings:getAppearance", () => {
    const s = settings.readWindowCloseSetting();
    return { appearance: settings.normalizeAppearanceMode(s.appearance) };
  });
  ipcMain.handle("core:settings:setAppearance", (_event, payload) => {
    const next = settings.normalizeAppearanceMode(payload && payload.appearance);
    settings.writeWindowCloseSetting({ appearance: next });
    // 外壳主题 → 进程级 nativeTheme.themeSource。Chromium 据此决定所有
    // WebContentsView（内嵌浏览器）网页的 prefers-color-scheme，实时生效，
    // 且自动覆盖之后新建/恢复的视图；'system'|'light'|'dark' 与 themeSource 取值一致。
    try {
      nativeTheme.themeSource = next;
    } catch (_e) {}
    try {
      onAppearanceChanged?.(next);
    } catch (_e) {}
    return { appearance: next };
  });
  ipcMain.on("core:settings:getMotionPreferenceSync", (event) => {
    try {
      const s = settings.readWindowCloseSetting();
      event.returnValue = { motionPreference: settings.normalizeMotionMode(s.motionPreference) };
    } catch (_e) {
      event.returnValue = { motionPreference: settings.MOTION_MODE_DEFAULT };
    }
  });
  ipcMain.handle("core:settings:getMotionPreference", () => {
    const s = settings.readWindowCloseSetting();
    return { motionPreference: settings.normalizeMotionMode(s.motionPreference) };
  });
  let motionWriteSeq = 0;
  let motionWriteQueue = Promise.resolve();
  ipcMain.handle("core:settings:setMotionPreference", async (_event, payload) => {
    const next = settings.normalizeMotionMode(payload && payload.motionPreference);
    const reqSeq = ++motionWriteSeq;
    const task = motionWriteQueue.then(async () => {
      if (reqSeq !== motionWriteSeq) {
        const latest = settings.normalizeMotionMode(settings.readWindowCloseSetting().motionPreference);
        return { ok: true, stale: true, seq: reqSeq, motionPreference: latest };
      }
      const previous = settings.normalizeMotionMode(settings.readWindowCloseSetting().motionPreference);
      try {
        if (typeof settings.writeWindowCloseSettingStrict === "function") {
          settings.writeWindowCloseSettingStrict({ motionPreference: next });
        } else {
          settings.writeWindowCloseSetting({ motionPreference: next });
        }
        const persisted = settings.normalizeMotionMode(settings.readWindowCloseSetting().motionPreference);
        if (persisted !== next) {
          throw new Error("Motion preference persistence readback mismatch");
        }
      } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        return {
          ok: false,
          seq: reqSeq,
          motionPreference: previous,
          error: `无法保存动画偏好设置：${msg}`,
        };
      }
      let applyRes = null;
      try {
        applyRes = (await onMotionPreferenceChanged?.(next)) || null;
      } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        return {
          ok: false,
          seq: reqSeq,
          persisted: true,
          motionPreference: next,
          error: `动画偏好已保存，但应用到部分窗口失败：${msg}`,
        };
      }
      if (applyRes && applyRes.ok === false) {
        return {
          ok: false,
          seq: reqSeq,
          persisted: true,
          motionPreference: next,
          failedCount: applyRes.failedCount || 0,
          error: `动画偏好已保存，但同步到 ${applyRes.failedCount || 1} 个窗口失败${applyRes.error ? `（${applyRes.error}）` : ""}`,
        };
      }
      return {
        ok: true,
        seq: reqSeq,
        motionPreference: next,
      };
    });
    motionWriteQueue = task.catch(() => {});
    return task;
  });
  // Cobrowser 网页显示比例（全局）。只读：写入 + 应用到各视图走 browserView 的 view.setZoom 命令
  //（那条路同时改全局缓存、落盘、应用到所有活窗口），这里只给渲染层拿初始值渲染菜单。
  ipcMain.handle("core:settings:getCobrowserZoom", () => {
    const s = settings.readWindowCloseSetting();
    return { zoom: settings.normalizeCobrowserZoom(s.cobrowserZoom) };
  });
  // 内建浏览器「安全上下文白名单」：交给 Chromium 的 --unsafely-treat-insecure-origin-as-secure。
  //
  // 返回值里 origins 与 applied 是**两件事**，UI 靠比对它们决定要不要提示重启：
  //   origins = 存盘的（改完立刻就变），applied = 本次进程启动时真正 append 进命令行的那一份。
  // 这个开关是启动参数，没有热切的可能，所以必须让用户看得见这个差。
  const readTrustedInsecureOrigins = () =>
    settings.normalizeTrustedInsecureOrigins(settings.readWindowCloseSetting().cobrowserTrustedInsecureOrigins);
  const sameOrigins = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

  ipcMain.handle("core:settings:getCobrowserTrustedInsecureOrigins", () => {
    const origins = readTrustedInsecureOrigins();
    const applied = settings.getAppliedTrustedInsecureOrigins();
    return { origins, applied, needsRestart: !sameOrigins(origins, applied) };
  });
  ipcMain.handle("core:settings:setCobrowserTrustedInsecureOrigins", (_event, payload) => {
    // 归一化在主进程再做一遍：渲染层那边的校验只为即时反馈，不能当作信任边界。
    const origins = settings.normalizeTrustedInsecureOrigins(payload && payload.origins);
    settings.writeWindowCloseSetting({ cobrowserTrustedInsecureOrigins: origins });
    const applied = settings.getAppliedTrustedInsecureOrigins();
    return { origins, applied, needsRestart: !sameOrigins(origins, applied) };
  });
  // 网页调用外壳 API（window.flops.showDocument）的永久授权表。纯存盘值，改完即生效，不用重启：
  // 判定发生在渲染层收到请求的那一刻，每次都重新读。
  const readWebApiGrants = () => settings.normalizeWebApiGrants(settings.readWindowCloseSetting().cobrowserWebApiGrants);
  ipcMain.handle("core:settings:getCobrowserWebApiGrants", () => ({ grants: readWebApiGrants() }));
  ipcMain.handle("core:settings:setCobrowserWebApiGrants", (_event, payload) => {
    const grants = settings.normalizeWebApiGrants(payload && payload.grants);
    settings.writeWindowCloseSetting({ cobrowserWebApiGrants: grants });
    return { grants };
  });
  /** 新 UI 传 { origin, scopes, grantSchemaVersion: 2 }；旧 scope="*" 仅代表 showDocument。 */
  ipcMain.handle("core:settings:grantCobrowserWebApi", (_event, payload) => {
    const origin = settings.normalizeWebApiOrigin(payload && payload.origin);
    const version = payload && payload.grantSchemaVersion;
    if (version != null && ![1, settings.WEB_API_GRANT_SCHEMA_VERSION].includes(version)) {
      return { grants: readWebApiGrants(), error: "invalid grant version" };
    }
    const scopes = settings.normalizeWebApiScopes(
      version === settings.WEB_API_GRANT_SCHEMA_VERSION
        ? (Array.isArray(payload.scopes) ? payload.scopes : [])
        : payload && payload.scope,
    );
    if (!origin || scopes.length === 0) return { grants: readWebApiGrants(), error: "invalid grant" };
    const grants = settings.normalizeWebApiGrants([...readWebApiGrants(), { origin, scopes, at: Date.now() }]);
    settings.writeWindowCloseSetting({ cobrowserWebApiGrants: grants });
    return { grants };
  });
  ipcMain.handle("core:settings:revokeCobrowserWebApi", (_event, payload) => {
    const origin = settings.normalizeWebApiOrigin(payload && payload.origin);
    const grants = readWebApiGrants().filter((g) => g.origin !== origin);
    settings.writeWindowCloseSetting({ cobrowserWebApiGrants: grants });
    return { grants };
  });
  ipcMain.handle("core:settings:getShowModelPriceInDropdown", () => {
    const s = settings.readWindowCloseSetting();
    return { showModelPriceInDropdown: s.showModelPriceInDropdown !== false };
  });
  ipcMain.handle("core:settings:setShowModelPriceInDropdown", (_event, payload) => {
    const v = payload && payload.showModelPriceInDropdown !== false;
    settings.writeWindowCloseSetting({ showModelPriceInDropdown: v });
    return { showModelPriceInDropdown: v };
  });
  ipcMain.handle("core:settings:getAppIcon", () => {
    const s = settings.readWindowCloseSetting();
    return { appIcon: s.appIcon };
  });
  ipcMain.handle("core:settings:getAppIconOptions", () => getAppIconOptions());
  ipcMain.handle("core:settings:setAppIcon", async (_event, payload) => {
    const id = payload && typeof payload.appIcon === "string" ? payload.appIcon.trim() : "";
    const options = getAppIconOptions();
    const valid = options.some((o) => o.id === id);
    const toSet = valid ? id : "tray-icon";
    settings.writeWindowCloseSetting({ appIcon: toSet });
    await applyAppIconToWindowAndTray();
    return { appIcon: toSet };
  });
  ipcMain.handle("core:settings:getQuickOpenGlobalShortcut", () => {
    const s = settings.readWindowCloseSetting();
    const sum = quickOpenGlobal.getRegistrationSummary();
    return {
      platform: process.platform,
      primary: quickOpenGlobal.resolvePrimaryFromSettings(s),
      primaryRegistered: sum.primaryRegistered,
      secondaryRegistered: sum.secondaryRegistered,
      secondaryAccelerator: sum.secondaryAccelerator,
    };
  });
  ipcMain.handle("core:settings:setQuickOpenGlobalShortcut", (_event, payload) => {
    const norm = quickOpenGlobal.normalizePrimaryInput(payload && payload.primary);
    if (!norm.ok) {
      return { ok: false, error: norm.error, platform: process.platform };
    }
    const prev = settings.readWindowCloseSetting();
    const prevStored =
      typeof prev.quickOpenGlobalPrimaryAccelerator === "string"
        ? prev.quickOpenGlobalPrimaryAccelerator
        : undefined;
    settings.writeWindowCloseSetting({ quickOpenGlobalPrimaryAccelerator: norm.value });
    if (typeof reregisterGlobalQuickOpenShortcut === "function") {
      reregisterGlobalQuickOpenShortcut();
    }
    const sum = quickOpenGlobal.getRegistrationSummary();
    if (!sum.primaryRegistered) {
      settings.writeWindowCloseSetting({
        quickOpenGlobalPrimaryAccelerator: prevStored,
      });
      if (typeof reregisterGlobalQuickOpenShortcut === "function") {
        reregisterGlobalQuickOpenShortcut();
      }
      return {
        ok: false,
        error: "主快捷键未能注册（格式无效或被系统占用），已恢复上一项。",
        primary: quickOpenGlobal.resolvePrimaryFromSettings(settings.readWindowCloseSetting()),
        platform: process.platform,
        ...quickOpenGlobal.getRegistrationSummary(),
      };
    }
    return {
      ok: true,
      primary: norm.value,
      platform: process.platform,
      ...quickOpenGlobal.getRegistrationSummary(),
    };
  });
  ipcMain.handle("core:openConversations:get", () => settings.readOpenConversations());
  ipcMain.handle("core:openConversations:set", (_event, list) => {
    if (typeof setLastOpenConversations === "function") setLastOpenConversations(list);
    return settings.writeOpenConversations(list);
  });

  ipcMain.handle("core:composerDraft:get", (_event, conversationId) => {
    const draft = settings.readComposerDraft(conversationId);
    console.log("[draft IPC] get called", { conversationId, len: typeof draft === "string" ? draft.length : -1 });
    return draft;
  });
  ipcMain.handle("core:composerDraft:getMeta", (_event, conversationId) => {
    return settings.readComposerDraftMeta(conversationId);
  });
  ipcMain.handle("core:composerDraft:set", (_event, payload) => {
    const cid = payload && typeof payload === "object" ? payload.conversationId : undefined;
    const draft = payload && typeof payload === "object" ? payload.draft : undefined;
    const updatedAt = payload && typeof payload === "object" ? payload.updatedAt : undefined;
    if (payload && typeof payload === "object" && payload.detailed === true) {
      return settings.writeComposerDraftDetailed(cid, draft, updatedAt);
    }
    return settings.writeComposerDraft(cid, draft, updatedAt);
  });
  ipcMain.handle("core:composerDraft:mutateConflictBackups", (_event, payload) => {
    return settings.mutateComposerDraftConflictBackups(payload);
  });

  // 项目视口(pan/zoom)持久化 —— flowtask-core ViewportStore 的 Desktop 落盘后端
  ipcMain.handle("core:viewportState:get", (_event, projectId) => {
    return settings.readViewportState(projectId);
  });
  ipcMain.handle("core:viewportState:set", (_event, payload) => {
    const pid = payload && typeof payload === "object" ? payload.projectId : undefined;
    const kind = payload && typeof payload === "object" ? payload.kind : undefined;
    const vp = payload && typeof payload === "object" ? payload.vp : undefined;
    return settings.writeViewportState(pid, kind, vp);
  });

  // ── 本地偏好统一门面（window.localSettings）落盘后端 ──────────────────
  // 把某个 patch 广播给「除发起窗口外」的所有窗口，令各自内存镜像同步（等价 localStorage 的 storage 事件）。
  const broadcastLocalSettings = (patch, senderWebContentsId) => {
    try {
      for (const win of BrowserWindow.getAllWindows()) {
        const wc = win.webContents;
        if (!wc || wc.isDestroyed()) continue;
        if (senderWebContentsId != null && wc.id === senderWebContentsId) continue;
        wc.send("localSettings:changed", patch);
      }
    } catch (_e) {
      // ignore
    }
  };

  // 启动水合：preload 通过 sendSync 同步取整份偏好，灌进渲染端内存镜像。必须是同步的。
  ipcMain.on("localSettings:hydrate", (event) => {
    event.returnValue = settings.readLocalSettings();
  });
  // 写入：fire-and-forget（渲染端已 debounce 批量）。payload = { [dotKey]: value }，value=null 表示删除。
  ipcMain.on("localSettings:set", (event, patch) => {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) return;
    settings.writeLocalSettings(patch);
    broadcastLocalSettings(patch, event.sender && event.sender.id);
  });
  // 清空某些命名空间（清空本地偏好按钮）：渲染端 await 结果后自行 reload。返回清除后的全量对象。
  ipcMain.handle("localSettings:clear", (event, namespaces) => {
    const nss = Array.isArray(namespaces) ? namespaces : [];
    const next = settings.clearLocalSettingsNamespaces(nss);
    // viewport 单独落 viewport-states.json，'viewport' 命名空间需一并清空。
    if (nss.includes("viewport")) settings.clearViewportStates();
    // 用 sentinel patch 通知其它窗口整体重读（简单起见让它们重新 hydrate 即可）。
    broadcastLocalSettings({ __cleared: true }, event.sender && event.sender.id);
    return next;
  });

  ipcMain.handle("app:openExternal", async (event, url) => {
    const s = typeof url === "string" ? url.trim() : "";
    const { isHttpUrl, isAppOwnUrl } = require('./externalUrlGuard');
    const { shouldRedirectOpenExternalToLocalBrowser } = require('./macosBrowserOpenUrl');
    if (event.senderFrame !== event.sender.mainFrame || !BrowserWindow.fromWebContents(event.sender)
      || !isAppOwnUrl(event.sender.getURL()) || !isHttpUrl(s)) {
      return { ok: false, error: "Only trusted application HTTP(S) links are supported" };
    }
    if (typeof onOpenExternalSelfLoopFallback === "function"
      && shouldRedirectOpenExternalToLocalBrowser({ app, url: s })) {
      onOpenExternalSelfLoopFallback(s);
      return { ok: true, localFallback: true };
    }
    await shell.openExternal(s);
    return { ok: true };
  });

  ipcMain.handle("app:window:minimize", (event) => {
    if (!event || event.senderFrame !== event.sender?.mainFrame) return { ok: false, error: "forbidden" };
    const w = BrowserWindow.fromWebContents(event.sender);
    const allowed = w && !w.isDestroyed() && (w === getMainWindow() || Boolean(isAuxWindow?.(w)));
    if (!allowed) return { ok: false, error: "forbidden" };
    try {
      w.minimize();
      return { ok: true };
    } catch (_e) {
      return { ok: false };
    }
  });
  ipcMain.handle("app:window:toggleMaximize", (event) => {
    if (!event || event.senderFrame !== event.sender?.mainFrame) return { ok: false, isMaximized: false, error: "forbidden" };
    const w = BrowserWindow.fromWebContents(event.sender);
    const allowed = w && !w.isDestroyed() && (w === getMainWindow() || Boolean(isAuxWindow?.(w)));
    if (!allowed) return { ok: false, isMaximized: false, error: "forbidden" };
    try {
      if (w.isMaximized()) w.unmaximize();
      else w.maximize();
      return { ok: true, isMaximized: w.isMaximized() };
    } catch (_e) {
      return { ok: false, isMaximized: false };
    }
  });
  ipcMain.handle("app:window:close", (event) => {
    if (!event || event.senderFrame !== event.sender?.mainFrame) return { ok: false, error: "forbidden" };
    const w = BrowserWindow.fromWebContents(event.sender);
    const allowed = w && !w.isDestroyed() && (w === getMainWindow() || Boolean(isAuxWindow?.(w)));
    if (!allowed) return { ok: false, error: "forbidden" };
    try {
      w.close();
      return { ok: true };
    } catch (_e) {
      return { ok: false };
    }
  });
  ipcMain.handle("app:window:getMaximized", (event) => {
    if (!event || event.senderFrame !== event.sender?.mainFrame) return { isMaximized: false, error: "forbidden" };
    const w = BrowserWindow.fromWebContents(event.sender);
    const allowed = w && !w.isDestroyed() && (w === getMainWindow() || Boolean(isAuxWindow?.(w)));
    if (!allowed) return { isMaximized: false, error: "forbidden" };
    try {
      return { isMaximized: w.isMaximized() };
    } catch (_e) {
      return { isMaximized: false };
    }
  });
  /** CoWriter：当前窗口小于工作区预设时放大；已更大则不变；最大化/全屏跳过 */
  ipcMain.handle("app:window:ensureCowriterLayoutSize", () => {
    const win = getMainWindow();
    if (!win || win.isDestroyed()) return { ok: false };
    try {
      if (win.isMaximized() || win.isFullScreen()) return { ok: true, skipped: true };
      const bounds = win.getBounds();
      const { workArea } = screen.getDisplayMatching(bounds);
      const margin = 20;
      const targetW = Math.min(1280, Math.max(815, workArea.width - margin * 2));
      const targetH = Math.min(840, Math.max(650, workArea.height - margin * 2));
      const [cw, ch] = win.getSize();
      const nextW = Math.max(cw, targetW);
      const nextH = Math.max(ch, targetH);
      if (nextW === cw && nextH === ch) return { ok: true, unchanged: true };
      win.setSize(nextW, nextH, false);
      const b2 = win.getBounds();
      let nx = b2.x;
      let ny = b2.y;
      if (nx < workArea.x) nx = workArea.x;
      if (ny < workArea.y) ny = workArea.y;
      if (nx + b2.width > workArea.x + workArea.width) nx = workArea.x + workArea.width - b2.width;
      if (ny + b2.height > workArea.y + workArea.height) ny = workArea.y + workArea.height - b2.height;
      if (nx !== b2.x || ny !== b2.y) win.setPosition(Math.round(nx), Math.round(ny));
      return { ok: true, width: nextW, height: nextH };
    } catch (_e) {
      return { ok: false };
    }
  });
  /** composer 性能诊断「复制诊断信息」用：GPU 硬件加速特性状态 + 窗口缩放/最大化/全屏，主进程独有信息。 */
  ipcMain.handle("app:diag:machineSnapshot", async () => {
    const win = getMainWindow();
    let gpuFeatureStatus = null;
    let gpuBasicInfo = null;
    let gpuCompleteInfo = null;
    let gpuInfoError = null;
    try {
      gpuFeatureStatus = app.getGPUFeatureStatus ? app.getGPUFeatureStatus() : null;
    } catch (_e) {
      gpuFeatureStatus = null;
    }
    try {
      gpuBasicInfo = app.getGPUInfo ? await app.getGPUInfo("basic") : null;
    } catch (_e) {
      gpuBasicInfo = null;
    }
    // basic 的 GL/Skia 字段可能是未初始化的默认值，不能据此判断软件渲染。
    try {
      gpuCompleteInfo = await app.getGPUInfo("complete");
    } catch (error) {
      gpuInfoError = String(error?.message || error);
    }
    let windowInfo = null;
    if (win && !win.isDestroyed()) {
      try {
        windowInfo = {
          isMaximized: win.isMaximized(),
          isFullScreen: win.isFullScreen(),
          zoomFactor: win.webContents.getZoomFactor(),
        };
      } catch (_e) {
        windowInfo = null;
      }
    }
    const forceDisableGpuAccel = Boolean(settings.readWindowCloseSetting().forceDisableGpuAccel);
    return { gpuFeatureStatus, gpuBasicInfo, gpuCompleteInfo, gpuInfoError, gpuProcessGoneCount, forceDisableGpuAccel, window: windowInfo };
  });
  /** composer 性能诊断：渲染/GPU/主进程的 CPU%、渲染进程内存，轻量轮询用（2s 一拍，见 composerPerfDebug.js）。 */
  ipcMain.handle("app:diag:appMetrics", async () => {
    try {
      return app.getAppMetrics ? app.getAppMetrics() : [];
    } catch (_e) {
      return [];
    }
  });
  /** composer 性能诊断的 GPU A/B 对比开关：只读当前状态，供设置页显示"当前是否处于禁用硬件加速模式"。 */
  ipcMain.handle("app:diag:getGpuAccelOverride", () => {
    return { forceDisableGpuAccel: Boolean(settings.readWindowCloseSetting().forceDisableGpuAccel) };
  });
  /** 持久化 GPU A/B 开关并立刻重启生效——必须在下次启动的 app.whenReady 之前读到这个标记位
   *  （main.js 顶部），所以这里直接同步写盘，不走渲染端那条 150ms 防抖的 localSettings 通道，
   *  避免"点了重启，标记位还没落盘"的竞态。 */
  ipcMain.handle("app:diag:setGpuAccelOverrideAndRelaunch", async (_event, payload) => {
    const next = Boolean(payload && payload.disabled);
    settings.writeWindowCloseSetting({ forceDisableGpuAccel: next });
    await relaunchApp();
    return { ok: true, forceDisableGpuAccel: next };
  });
  ipcMain.handle("core:chat:listConversations", async () => requestRuntimeWithAutoStart("/core/chat/conversations"));
  const formatCoreReadIpcError = (error) => {
    if (!error || !error.coreError || !Number.isInteger(error.status)) {
      return error;
    }
    const rawMsg = String(error.message || error || "").trim();
    if (/\[HTTP\s+\d{3}\]|\bHTTP\s+\d{3}\b|Runtime request failed:\s*\d{3}/i.test(rawMsg)) {
      return error;
    }
    const wrapped = new Error(`[HTTP ${error.status}] ${rawMsg || `Runtime request failed: ${error.status}`}`);
    wrapped.status = error.status;
    wrapped.coreError = true;
    return wrapped;
  };
  ipcMain.handle("core:chat:getConversation", async (_event, payload) => {
    const id =
      typeof payload === "string"
        ? payload
        : String(payload?.conversationId || payload?.conversation_id || "").trim();
    if (!id) throw new Error("conversationId is required");
    const ml = payload && typeof payload === "object" ? payload.messagesLimit ?? payload.messages_limit : null;
    // markRead 缺省 true；仅显式 false 时带 mark_read=false（后台/非前台聚焦加载不清未读，避免误灭未读绿点）。
    const markRead =
      payload && typeof payload === "object" ? payload.markRead ?? payload.mark_read : undefined;
    const rawTimeoutMs =
      payload && typeof payload === "object" ? Number(payload.timeoutMs ?? payload.timeout_ms) : NaN;
    const hasCustomTimeout = Number.isFinite(rawTimeoutMs) && rawTimeoutMs > 0;
    const boundedTimeoutMs = hasCustomTimeout
      ? Math.max(1000, Math.min(Math.round(rawTimeoutMs), 60000))
      : null;
    const params = [];
    if (ml != null && String(ml).trim() !== "") {
      params.push(`messages_limit=${encodeURIComponent(String(ml).trim())}`);
    }
    if (markRead === false) {
      params.push("mark_read=false");
    }
    if (boundedTimeoutMs != null) {
      // Upstream timeout slightly tighter than local loopback timeout so Core returns
      // a structured 504 before local fetch aborts with ETIMEDOUT.
      const upstreamTimeoutMs = boundedTimeoutMs > 2000
        ? boundedTimeoutMs - 1000
        : Math.max(500, boundedTimeoutMs - 250);
      params.push(`timeout_ms=${encodeURIComponent(String(upstreamTimeoutMs))}`);
    }
    const qs = params.length ? `?${params.join("&")}` : "";
    try {
      return await requestRuntimeWithAutoStart(
        `/core/chat/conversations/${encodeURIComponent(id)}${qs}`,
        boundedTimeoutMs != null ? { timeoutMs: boundedTimeoutMs } : undefined,
      );
    } catch (e) {
      const msg = String(e?.message || e || "").toLowerCase();
      if (msg.includes("conversation not found") || msg.includes("not found")) {
        return { notFound: true };
      }
      throw formatCoreReadIpcError(e);
    }
  });
  ipcMain.handle("core:chat:getConversationMeta", async (_event, payload) => {
    const id =
      typeof payload === "string"
        ? payload
        : String(payload?.conversationId || payload?.conversation_id || "").trim();
    if (!id) throw new Error("conversationId is required");
    try {
      return await requestRuntimeWithAutoStart(
        `/core/chat/conversations/${encodeURIComponent(id)}/meta`,
      );
    } catch (e) {
      const msg = String(e?.message || e || "").toLowerCase();
      if (msg.includes("conversation not found") || msg.includes("not found")) {
        return { notFound: true };
      }
      throw formatCoreReadIpcError(e);
    }
  });
  ipcMain.handle("core:chat:getConversationMessagesBefore", async (_event, payload) => {
    const cid = String(payload?.conversationId || payload?.conversation_id || "").trim();
    const before = payload?.before_index ?? payload?.beforeIndex;
    const limit = payload?.limit ?? 200;
    if (!cid) throw new Error("conversationId is required");
    if (before == null) throw new Error("before_index is required");
    const q = `?before_index=${encodeURIComponent(String(before))}&limit=${encodeURIComponent(String(limit))}`;
    return requestRuntimeWithAutoStart(
      `/core/chat/conversations/${encodeURIComponent(cid)}/messages/before${q}`,
    );
  });
  ipcMain.handle("core:chat:patchCowriterLayout", async (_event, payload) => {
    const cid = String(payload?.conversation_id || "").trim();
    if (!cid) throw new Error("conversation_id is required");
    const { conversation_id: _omit, ...body } = payload || {};
    return requestRuntimeWithAutoStart(
      `/core/chat/conversations/${encodeURIComponent(cid)}/cowriter-layout`,
      { method: "POST", body: JSON.stringify(body || {}) },
    );
  });
  ipcMain.handle("core:chat:setConversationFlowtaskProject", async (_event, payload) => {
    const cid = String(payload?.conversation_id || payload?.conversationId || "").trim();
    if (!cid) throw new Error("conversation_id is required");
    const raw = payload?.flowtask_project_id;
    const pid = raw == null ? null : String(raw).trim() || null;
    return requestRuntimeWithAutoStart(
      `/core/chat/conversations/${encodeURIComponent(cid)}/flowtask-project`,
      { method: "POST", body: JSON.stringify({ flowtask_project_id: pid }) },
    );
  });
  ipcMain.handle("core:chat:deleteConversation", async (_event, conversationId) =>
    requestRuntimeWithAutoStart(`/core/chat/conversations/${encodeURIComponent(conversationId)}`, { method: "DELETE" }));
  ipcMain.handle("core:chat:setConversationAgent", async (_event, payload) => {
    const cid = String(payload?.conversation_id || "").trim();
    const aid = String(payload?.bound_agent_id || "").trim();
    if (!cid || !aid) throw new Error("conversation_id and bound_agent_id are required");
    return requestRuntimeWithAutoStart(
      `/core/chat/conversations/${encodeURIComponent(cid)}/agent`,
      { method: "POST", body: JSON.stringify({ bound_agent_id: aid }) },
    );
  });
  ipcMain.handle("core:chat:setConversationTitle", async (_event, payload) => {
    const cid = String(payload?.conversation_id || payload?.conversationId || "").trim();
    if (!cid) throw new Error("conversation_id is required");
    const title = String(payload?.title || "").trim();
    return requestRuntimeWithAutoStart(
      `/core/chat/conversations/${encodeURIComponent(cid)}/title`,
      { method: "POST", body: JSON.stringify({ title }) },
    );
  });
  ipcMain.handle("core:chat:setConversationUnread", async (_event, payload) => {
    const cid = String(payload?.conversation_id || payload?.conversationId || "").trim();
    if (!cid) throw new Error("conversation_id is required");
    if (typeof payload?.unread !== "boolean") throw new Error("unread must be boolean");
    return requestRuntimeWithAutoStart(
      `/core/chat/conversations/${encodeURIComponent(cid)}/unread`,
      { method: "POST", body: JSON.stringify({ unread: payload.unread }) },
    );
  });
  ipcMain.handle("core:chat:compactConversation", async (_event, payload) => {
    const cid = String(payload?.conversation_id || payload?.conversationId || "").trim();
    if (!cid) throw new Error("conversation_id is required");
    const body = {};
    const mode = String(payload?.mode || "").trim();
    const clientRequestId = String(payload?.client_request_id || "").trim();
    if (mode) body.mode = mode;
    if (clientRequestId) body.client_request_id = clientRequestId;
    return requestRuntimeWithAutoStart(
      `/core/chat/conversations/${encodeURIComponent(cid)}/compact`,
      { method: "POST", body: JSON.stringify(body) },
    );
  });
  ipcMain.handle("core:chat:getCompactionStatus", async (_event, payload) => {
    const cid = String(payload?.conversation_id || payload?.conversationId || "").trim();
    if (!cid) throw new Error("conversation_id is required");
    const requestId = String(payload?.request_id || "").trim();
    const query = requestId ? `?request_id=${encodeURIComponent(requestId)}` : "";
    return requestRuntimeWithAutoStart(
      `/core/chat/conversations/${encodeURIComponent(cid)}/compact${query}`,
      { responseHeaders: ["X-Flops-Compaction-Modes", "X-Flops-Compaction-Request-Status"] },
    );
  });
  // P2 待发队列：渲染端传明文 message，加密对话的 k_conv_wire 由 Core 现场算（明文不出本机）
  ipcMain.handle("core:chat:resolveConversationRef", async (_event, payload) => {
    const cid = String(payload?.conversation_id || "").trim();
    if (!cid) throw new Error("conversation_id is required");
    return requestRuntimeWithAutoStart(`/core/chat/conversations/${encodeURIComponent(cid)}/refs/resolve`, {
      method: "POST", body: JSON.stringify({ ref: payload.ref }),
    });
  });
  ipcMain.handle("core:chat:enqueueSendQueue", async (_event, payload) => {
    const cid = String(payload?.conversation_id || payload?.conversationId || "").trim();
    if (!cid) throw new Error("conversation_id is required");
    const { conversation_id: _o1, conversationId: _o2, ...body } = payload || {};
    return requestRuntimeWithAutoStart(
      `/core/chat/conversations/${encodeURIComponent(cid)}/send_queue`,
      { method: "POST", body: JSON.stringify(body || {}) },
    );
  });
  ipcMain.handle("core:chat:getSendQueue", async (_event, conversationId) => {
    const cid = String(conversationId || "").trim();
    if (!cid) throw new Error("conversationId is required");
    return requestRuntimeWithAutoStart(
      `/core/chat/conversations/${encodeURIComponent(cid)}/send_queue`,
    );
  });
  ipcMain.handle("core:chat:deleteSendQueueItem", async (_event, payload) => {
    const cid = String(payload?.conversationId || payload?.conversation_id || "").trim();
    const iid = String(payload?.itemId || payload?.item_id || "").trim();
    if (!cid || !iid) throw new Error("conversationId and itemId are required");
    return requestRuntimeWithAutoStart(
      `/core/chat/conversations/${encodeURIComponent(cid)}/send_queue/${encodeURIComponent(iid)}`,
      { method: "DELETE" },
    );
  });
  ipcMain.handle("core:chat:injectSendQueueItem", async (_event, payload) => {
    const cid = String(payload?.conversationId || payload?.conversation_id || "").trim();
    const iid = String(payload?.itemId || payload?.item_id || "").trim();
    if (!cid || !iid) throw new Error("conversationId and itemId are required");
    return requestRuntimeWithAutoStart(
      `/core/chat/conversations/${encodeURIComponent(cid)}/send_queue/${encodeURIComponent(iid)}/inject`,
      { method: "POST", body: "{}" },
    );
  });
  ipcMain.handle("core:chat:uninjectSendQueueItem", async (_event, payload) => {
    const cid = String(payload?.conversationId || payload?.conversation_id || "").trim();
    const iid = String(payload?.itemId || payload?.item_id || "").trim();
    if (!cid || !iid) throw new Error("conversationId and itemId are required");
    return requestRuntimeWithAutoStart(
      `/core/chat/conversations/${encodeURIComponent(cid)}/send_queue/${encodeURIComponent(iid)}/uninject`,
      { method: "POST", body: "{}" },
    );
  });
  ipcMain.handle("core:flowdoc:treeItem", async (_event, payload) => {
    const docId = payload && String(payload.doc_id || payload.docId || "").trim();
    if (!docId) {
      return { success: false, id: "", reason: "missing doc_id" };
    }
    const conversationId = payload && String(payload.conversation_id || "").trim();
    const q = conversationId ? `?conversation_id=${encodeURIComponent(conversationId)}` : "";
    try {
      return await requestRuntimeWithAutoStart(`/core/flowdoc/tree/item/${encodeURIComponent(docId)}${q}`);
    } catch (e) {
      const msg = String(e?.message || e || "runtime_request_failed");
      return { success: false, id: docId, reason: msg };
    }
  });
  ipcMain.handle("core:chat:startConversation", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/chat/start", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:chat:continueConversation", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/chat/continue", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );

  ipcMain.handle("core:chat:send", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/chat/send", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:chat:cancel", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/chat/cancel", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:chat:safetyDecision", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/chat/safety/decision", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:chat:askAnswer", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/chat/ask/answer", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:chat:openAgentWaitNotification", async (event, payload) => {
    if (!trustedAppPage(event)) return {};
    return requestRuntimeWithAutoStart("/core/chat/wait_notification/open", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    });
  });
  ipcMain.handle("core:chat:protectedReply", async (event, payload) => {
    if (!trustedAppPage(event)) return {};
    return requestRuntimeWithAutoStart("/core/chat/protected_reply", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    });
  });
  ipcMain.handle("core:chat:replyContinuation", async (event, payload) => {
    if (!trustedAppPage(event)) return { options: [] };
    return requestRuntimeWithAutoStart("/core/chat/reply_continuation", {
      method: "POST",
      body: JSON.stringify(payload || {}),
      timeoutMs: 25000,
    });
  });
  ipcMain.handle("core:chat:getConversationKConv", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/chat/kconv", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  // 查看 flops 型子对话内容（工具卡「点开查看子对话」弹窗）：子对话 K_conv 只在 Core 缓存，
  // 由 Core 经父对话绕出、本机解密后返回明文；renderer 永不见密钥。
  ipcMain.handle("core:chat:getSubagentView", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/chat/subagent_view", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  // 查看 claude / cursor 型 CLI 子对话内容：这些 session 活在执行端设备上，Core 经远端 server
  // 派发到执行端拉取（非本机解密），故走独立的 executor_subagent_view Core 代理路由。
  ipcMain.handle("core:chat:getExecutorSubagentView", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/chat/executor_subagent_view", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:model:getConfig", async () => requestRuntimeWithAutoStart("/core/models/config"));
  ipcMain.handle("core:model:set", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/models/select", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:model:setAllowlist", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/models/allowlist", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:model:setProviderAllowlist", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/models/provider_allowlist", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:model:setProviderKey", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/models/provider_key", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:model:setSpecialistConfig", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/models/specialist_config", { method: "POST", body: JSON.stringify(payload || {}) }),
  );
  ipcMain.handle("core:model:testProviderKey", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/models/provider_key/test", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:model:refreshProviderModels", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/models/provider_models/refresh", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );

  ipcMain.handle("core:user:usageSummary", async (_event, payload) => {
    const days =
      payload && typeof payload.days === "number" && Number.isFinite(payload.days)
        ? Math.min(366, Math.max(1, Math.floor(payload.days)))
        : 90;
    return requestRuntimeWithAutoStart(`/core/user/usage-summary?days=${days}`);
  });
  ipcMain.handle("core:user:layoutPreferencesGet", async () =>
    requestRuntimeWithAutoStart("/core/user/layout-preferences"),
  );
  ipcMain.handle("core:user:layoutPreferencesSet", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/user/layout-preferences", {
      method: "POST",
      body: JSON.stringify(payload && typeof payload === "object" ? payload : {}),
    }),
  );
  const agentReads = createAgentReadRequests(requestRuntimeWithAutoStart);
  ipcMain.handle("core:agent:read:cancel", (event, payload) => agentReads.cancel(event, payload));
  ipcMain.handle("core:agentf:get", async (_event, payload) => {
    const file =
      payload && typeof payload.file === "string" && payload.file.trim()
        ? payload.file.trim()
        : "default/SOUL.md";
    const q = new URLSearchParams({ file, meta: "1" });
    return agentReads.read(_event, payload, `/core/agentf?${q.toString()}`);
  });
  ipcMain.handle("core:agentf:set", async (_event, payload) => {
    const file =
      payload && typeof payload.file === "string" && payload.file.trim()
        ? payload.file.trim()
        : "default/SOUL.md";
    const content = payload && typeof payload.content === "string" ? payload.content : "";
    const q = new URLSearchParams({ file });
    return requestRuntimeWithAutoStart(`/core/agentf?${q.toString()}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content }),
    });
  });
  ipcMain.handle("core:agentf:agentIds", async () =>
    requestRuntimeWithAutoStart("/core/agentf/agent-ids"),
  );
  ipcMain.handle("core:agentf:agentOrder:set", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/agentf/agent-order", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload && typeof payload === "object" ? payload : {}),
    }),
  );
  ipcMain.handle("core:agent:profile:get", async (_event, payload) => {
    const agentId =
      payload && typeof payload.agent_id === "string" && payload.agent_id.trim()
        ? payload.agent_id.trim()
        : "";
    if (!agentId) {
      throw new Error("agent_id is required");
    }
    const q = new URLSearchParams({ agent_id: agentId });
    return agentReads.read(_event, payload, `/core/agent/profile?${q.toString()}`);
  });
  ipcMain.handle("core:agent:profile:set", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/agent/profile", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload || {}),
    }),
  );

  ipcMain.handle("core:executor:getConfig", async () => requestRuntimeWithAutoStart("/core/executor/config"));
  ipcMain.handle("core:executor:bgTasks", async (_event, opts) => {
    const params = new URLSearchParams();
    const did = String((opts && opts.device_id) || "").trim();
    if (did) params.set("device_id", did);
    if (opts && opts.running_only) params.set("running_only", "true");
    const qs = params.toString();
    return requestRuntimeWithAutoStart(`/core/executor/bg_tasks${qs ? `?${qs}` : ""}`);
  });
  ipcMain.handle("core:executor:skillsShow", async () =>
    requestRuntimeWithAutoStart("/core/executor/skills/show"),
  );
  ipcMain.handle("core:executor:skillsUninstall", async (_event, payload) =>
    uninstallLocalSkillViaTrash({
      payload,
      resolveSkill: (body) =>
        requestRuntimeWithAutoStart("/core/executor/skills/resolve-uninstall", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body || {}),
        }),
      trashItem: (absPath) => shell.trashItem(absPath),
      syncWorkspaceSkills: () =>
        requestRuntimeWithAutoStart("/core/executor/skills/sync", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        }),
    }),
  );

  function skillRegistryQueryPath(basePath, queryObj) {
    const params = new URLSearchParams();
    if (queryObj && typeof queryObj === "object") {
      for (const [k, v] of Object.entries(queryObj)) {
        if (v == null) continue;
        const s = String(v).trim();
        if (s === "") continue;
        params.set(k, s);
      }
    }
    const q = params.toString();
    return q ? `${basePath}?${q}` : basePath;
  }
  ipcMain.handle("core:skillRegistry:hot", async (_event, queryObj) =>
    requestRuntimeWithAutoStart(skillRegistryQueryPath("/core/skill-registry/hot", queryObj)),
  );
  ipcMain.handle("core:skillRegistry:search", async (_event, queryObj) =>
    requestRuntimeWithAutoStart(skillRegistryQueryPath("/core/skill-registry/search", queryObj)),
  );
  ipcMain.handle("core:skillRegistry:detail", async (_event, queryObj) =>
    requestRuntimeWithAutoStart(skillRegistryQueryPath("/core/skill-registry/detail", queryObj)),
  );
  ipcMain.handle("core:localExecutor:devices", async () =>
    requestRuntimeWithAutoStart("/core/local_executor/devices"),
  );
  ipcMain.handle("core:localExecutor:codingSessions", async (_event, payload) => {
    const deviceId = String(payload?.deviceId || payload?.device_id || "").trim();
    const agentType = String(payload?.agentType || payload?.agent_type || "").trim();
    if (!deviceId || !agentType) return { ok: false, error: "deviceId and agentType are required", sessions: [] };
    const qs = new URLSearchParams({ agent_type: agentType });
    if (payload?.cwd) qs.set("cwd", String(payload.cwd));
    if (payload?.query) qs.set("query", String(payload.query));
    if (payload?.limit) qs.set("limit", String(payload.limit));
    const cid = String(payload?.conversationId || payload?.conversation_id || "").trim();
    if (cid) qs.set("conversation_id", cid);
    return requestRuntimeWithAutoStart(
      `/core/local_executor/${encodeURIComponent(deviceId)}/coding_sessions?${qs.toString()}`,
    );
  });
  // 执行端共享（主账号授权管理）：服务端只认设备主人；共享来的设备转授会被 403。
  ipcMain.handle("core:localExecutor:shares", async (_event, payload) => {
    const deviceId = String(payload?.deviceId || "").trim();
    if (!deviceId) return { ok: false, error: "deviceId is required" };
    return requestRuntimeWithAutoStart(`/core/local_executor/devices/${encodeURIComponent(deviceId)}/shares`);
  });
  ipcMain.handle("core:localExecutor:shareGrant", async (_event, payload) => {
    const deviceId = String(payload?.deviceId || "").trim();
    const userId = String(payload?.userId || "").trim();
    if (!deviceId || !userId) return { ok: false, error: "deviceId and userId are required" };
    return requestRuntimeWithAutoStart(`/core/local_executor/devices/${encodeURIComponent(deviceId)}/shares`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ user_id: userId }),
    });
  });
  ipcMain.handle("core:localExecutor:shareRevoke", async (_event, payload) => {
    const deviceId = String(payload?.deviceId || "").trim();
    const userId = String(payload?.userId || "").trim();
    if (!deviceId || !userId) return { ok: false, error: "deviceId and userId are required" };
    return requestRuntimeWithAutoStart(
      `/core/local_executor/devices/${encodeURIComponent(deviceId)}/shares/${encodeURIComponent(userId)}`,
      { method: "DELETE" },
    );
  });
  ipcMain.handle("core:localExecutor:bgTasks", async (_event, payload) => {
    const deviceId = String(payload?.deviceId || "").trim();
    if (!deviceId) return { ok: false, error: "deviceId is required" };
    const runningOnly = payload?.runningOnly === false ? "false" : "true";
    try {
      return await requestRuntimeWithAutoStart(
        `/core/local_executor/${encodeURIComponent(deviceId)}/bg_tasks?running_only=${runningOnly}`,
      );
    } catch (error) {
      // 记录过的执行端已删除 / 共享被撤销 / 属于别的账号：这是常态而非异常，
      // 按「离线且不可访问」回给面板（面板据此休眠该设备），不抛出、不刷主进程错误日志。
      if (error?.coreError && error.status === 404) {
        return { ok: false, gone: true, online: false, device_id: deviceId, tasks: [], count: 0, error: "执行端不存在或已无访问权限" };
      }
      throw error;
    }
  });
  ipcMain.handle("core:localExecutor:bgTaskDetail", async (_event, payload) => {
    const deviceId = String(payload?.deviceId || "").trim();
    const taskId = String(payload?.taskId || "").trim();
    if (!deviceId || !taskId) return { ok: false, error: "deviceId and taskId are required" };
    const tailBytes = Number.isFinite(Number(payload?.tailBytes))
      ? Math.floor(Number(payload.tailBytes))
      : 16384;
    return requestRuntimeWithAutoStart(
      `/core/local_executor/${encodeURIComponent(deviceId)}/bg_tasks/${encodeURIComponent(taskId)}?tail_bytes=${tailBytes}`,
    );
  });
  ipcMain.handle("core:skillRegistry:install", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/skill-registry/install-to-executor", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload && typeof payload === "object" ? payload : {}),
    }),
  );
  ipcMain.handle("core:skillRegistry:uninstall", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/skill-registry/uninstall-from-executor", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload && typeof payload === "object" ? payload : {}),
    }),
  );

  ipcMain.handle("core:executor:setConfig", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/executor/config", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:executor:execCommand", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/executor/command", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:executor:listFiles", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/executor/files/list", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:executor:readFile", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/executor/files/read", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:executor:detectRunSummary", async (_event, payload) =>
    requestRuntimeWithAutoStart("/core/executor/project/run-summary", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );

  ipcMain.handle("core:system:macosFilesystemPrivacyProbe", async () =>
    requestRuntimeWithAutoStart("/core/system/macos-filesystem-privacy-probe", { method: "GET" }),
  );

  ipcMain.handle("app:openLocalPath", async (_event, payload) => {
    const raw = payload && typeof payload.path === "string" ? payload.path.trim() : "";
    if (!raw || raw.includes("\0")) {
      return { ok: false, error: "无效路径" };
    }
    let normalized;
    try {
      normalized = path.resolve(raw);
    } catch (_e) {
      return { ok: false, error: "无效路径" };
    }
    const err = await shell.openPath(normalized);
    return err ? { ok: false, error: err } : { ok: true };
  });

  /** @see main.js `app:chooseDirectoryForFilesystemAccess`（须早注册，故放在主入口） */

  ipcMain.handle("app:getVersion", () => app.getVersion());
  ipcMain.handle("app:getBundledManifest", () => {
    const fs = require("fs");
    const path = require("path");
    const candidates = [
      path.join(__dirname, "bundled-manifest.json"),
      path.join(__dirname, "..", "bundled-manifest.json"),
    ];
    let lastErr = null;
    for (const p of candidates) {
      try {
        if (fs.existsSync(p)) {
          const m = JSON.parse(fs.readFileSync(p, "utf8"));
          return { ok: true, manifest: m };
        }
      } catch (e) {
        lastErr = e.message || String(e);
      }
    }
    return { ok: false, error: lastErr || "bundled-manifest.json not found" };
  });
  const desktopUpdater =
    injectedDesktopUpdater ||
    createDesktopUpdaterController({
      app,
      autoUpdater,
      getMainWindow,
      runQuitAndInstallUpdate,
      businessNetwork,
      // When main.js has not yet wired opts.desktopUpdater directly, leave legacy
      // app:update-* emission to main.js's existing setupAutoUpdater() to avoid duplicates.
      emitLegacyEvents: false,
      configureAutoUpdater: false,
    });
  if (!injectedDesktopUpdater && desktopUpdater && typeof desktopUpdater.attach === "function") {
    desktopUpdater.attach();
  }

  ipcMain.handle("app:getUpdateState", () => desktopUpdater.getState());
  ipcMain.handle("app:reportServerRelease", (event, payload) => {
    if (!trustedMainFrame(event)) {
      return { ok: false, accepted: false, reason: "forbidden" };
    }
    return desktopUpdater.handleServerRelease(payload);
  });
  ipcMain.handle("app:checkForUpdates", (event) => {
    if (!trustedMainFrame(event)) {
      return { ok: false, reason: "forbidden" };
    }
    return desktopUpdater.checkForUpdates({ source: "manual" });
  });
  ipcMain.handle("app:quitAndInstall", (event) => {
    if (!trustedMainFrame(event)) {
      return { ok: false, reason: "forbidden" };
    }
    return desktopUpdater.quitAndInstall();
  });
  // 重启应用。目前唯一调用方是内建浏览器设置里的「安全上下文白名单」——那个开关是启动参数，
  // Chromium 只在启动时解析一次，改完非重启不可（详见 main.js 的 relaunchApp 注释）。
  ipcMain.handle("app:relaunch", () => {
    if (typeof relaunchApp === "function") {
      return relaunchApp();
    }
  });
  ipcMain.handle("app:getVersionHistory", async () => {
    let platform = "win32";
    if (process.platform === "darwin") {
      platform = process.arch === "arm64" ? "darwin-arm64" : "darwin-x64";
    }
    const url = `${updateBaseUrl}/api/desktop-update/releases?platform=${platform}`;
    return new Promise((resolve) => {
      const mod = url.startsWith("https") ? https : http;
      mod
        .get(url, businessNetwork.requestOptions(), (res) => {
          let body = "";
          res.on("data", (chunk) => (body += chunk));
          res.on("end", () => {
            try {
              const data = JSON.parse(body);
              resolve({ ok: true, releases: Array.isArray(data) ? data : [] });
            } catch (_e) {
              resolve({ ok: false, releases: [], error: "解析失败" });
            }
          });
        })
        .on("error", (err) => {
          resolve({ ok: false, releases: [], error: err.message || "网络错误" });
        });
    });
  });
  ipcMain.handle("app:downloadVersion", async (_event, payload) => {
    const { version, filename } = payload || {};
    if (!version || !filename) {
      return { ok: false, error: "参数缺失" };
    }
    const downloadUrl = `${updateBaseUrl}/api/desktop-update/${encodeURIComponent(filename)}`;
    const tmpDir = app.getPath("temp");
    const destPath = path.join(tmpDir, filename);

    return new Promise((resolve) => {
      const doRequest = (url, redirectCount) => {
        if (redirectCount > 5) {
          resolve({ ok: false, error: "重定向次数过多" });
          return;
        }
        const reqMod = url.startsWith("https") ? https : http;
        reqMod
          .get(url, businessNetwork.requestOptions(), (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
              doRequest(res.headers.location, redirectCount + 1);
              return;
            }
            if (res.statusCode !== 200) {
              resolve({ ok: false, error: `HTTP ${res.statusCode}` });
              return;
            }
            const fileStream = fs.createWriteStream(destPath);
            const totalBytes = parseInt(res.headers["content-length"] || "0", 10);
            let downloaded = 0;
            res.on("data", (chunk) => {
              downloaded += chunk.length;
              fileStream.write(chunk);
              const mainWindow = getMainWindow();
              if (totalBytes > 0 && mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send("app:version-download-progress", {
                  version,
                  percent: Math.round((downloaded / totalBytes) * 100),
                });
              }
            });
            res.on("end", () => {
              fileStream.end(() => {
                shell.openPath(destPath).then(() => {
                  resolve({ ok: true, path: destPath });
                });
              });
            });
            res.on("error", (err) => {
              fileStream.end();
              resolve({ ok: false, error: err.message || "下载失败" });
            });
          })
          .on("error", (err) => {
            resolve({ ok: false, error: err.message || "网络错误" });
          });
      };
      doRequest(downloadUrl, 0);
    });
  });

  /**
   * 文件下载管理器（对话内文件卡片用）。下载在主进程跑、不绑定 BrowserWindow 生命周期，
   * 进度经 file-download:progress 广播给所有窗口。详见 main/downloadManager.js。
   */
  const downloadManager = createDownloadManager({
    app,
    dialog,
    shell,
    getMainWindow,
    BrowserWindow,
  });
  ipcMain.handle("file-download:start", (_event, payload) => downloadManager.start(payload || {}));
  ipcMain.handle("file-download:get-state", (_event, payload) => downloadManager.getState(payload || {}));
  ipcMain.handle("file-download:show-in-folder", (_event, payload) => downloadManager.showInFolder(payload || {}));
  ipcMain.handle("file-download:cancel", (_event, payload) => downloadManager.cancel(payload || {}));
}

module.exports = { registerIpcHandlers };
