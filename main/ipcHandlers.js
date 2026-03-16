const fs = require("fs");
const http = require("http");
const https = require("https");
const path = require("path");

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
    updateBaseUrl,
    shell,
  } = opts;

  const requestRuntimeWithAutoStart = runtime.requestRuntimeWithAutoStart.bind(runtime);
  const requestRuntimeStatusOnly = runtime.requestRuntimeStatusOnly.bind(runtime);
  const startCoreServiceFromUi = runtime.startCoreServiceFromUi.bind(runtime);
  const restartCoreServiceFromUi = runtime.restartCoreServiceFromUi.bind(runtime);
  const stopCoreServiceFromUi = runtime.stopCoreServiceFromUi.bind(runtime);

  ipcMain.handle("core:auth:login", async (_event, payload) =>
    requestRuntimeWithAutoStart("/v1/auth/login", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );

  ipcMain.handle("core:auth:logout", async () =>
    requestRuntimeWithAutoStart("/v1/auth/logout", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  );

  ipcMain.handle("core:auth:session", async () => requestRuntimeWithAutoStart("/v1/auth/session"));
  ipcMain.handle("core:auth:validate", async () => requestRuntimeWithAutoStart("/v1/auth/validate"));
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
  ipcMain.handle("core:openConversations:get", () => settings.readOpenConversations());
  ipcMain.handle("core:openConversations:set", (_event, list) => {
    if (typeof setLastOpenConversations === "function") setLastOpenConversations(list);
    return settings.writeOpenConversations(list);
  });
  ipcMain.handle("core:chat:listConversations", async () => requestRuntimeWithAutoStart("/v1/chat/conversations"));
  ipcMain.handle("core:chat:getConversation", async (_event, conversationId) =>
    requestRuntimeWithAutoStart(`/v1/chat/conversations/${encodeURIComponent(conversationId)}`));
  ipcMain.handle("core:chat:deleteConversation", async (_event, conversationId) =>
    requestRuntimeWithAutoStart(`/v1/chat/conversations/${encodeURIComponent(conversationId)}`, { method: "DELETE" }));
  ipcMain.handle("core:chat:startConversation", async () =>
    requestRuntimeWithAutoStart("/v1/chat/start", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  );

  ipcMain.handle("core:chat:send", async (_event, payload) =>
    requestRuntimeWithAutoStart("/v1/chat/send", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:chat:cancel", async (_event, payload) =>
    requestRuntimeWithAutoStart("/v1/chat/cancel", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:chat:safetyDecision", async (_event, payload) =>
    requestRuntimeWithAutoStart("/v1/chat/safety/decision", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:model:getConfig", async () => requestRuntimeWithAutoStart("/v1/models/config"));
  ipcMain.handle("core:model:set", async (_event, payload) =>
    requestRuntimeWithAutoStart("/v1/models/select", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:model:setAllowlist", async (_event, payload) =>
    requestRuntimeWithAutoStart("/v1/models/allowlist", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );

  ipcMain.handle("core:executor:getConfig", async () => requestRuntimeWithAutoStart("/v1/executor/config"));
  ipcMain.handle("core:executor:setConfig", async (_event, payload) =>
    requestRuntimeWithAutoStart("/v1/executor/config", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:executor:execCommand", async (_event, payload) =>
    requestRuntimeWithAutoStart("/v1/executor/command", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:executor:listFiles", async (_event, payload) =>
    requestRuntimeWithAutoStart("/v1/executor/files/list", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:executor:readFile", async (_event, payload) =>
    requestRuntimeWithAutoStart("/v1/executor/files/read", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:executor:detectRunSummary", async (_event, payload) =>
    requestRuntimeWithAutoStart("/v1/executor/project/run-summary", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );

  ipcMain.handle("app:getVersion", () => app.getVersion());
  ipcMain.handle("app:checkForUpdates", () => {
    autoUpdater.checkForUpdates().catch((err) => {
      const mainWindow = getMainWindow();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("app:update-error", { message: err?.message || "检查更新失败" });
      }
    });
    return { ok: true };
  });
  ipcMain.handle("app:quitAndInstall", () => {
    if (autoUpdater) autoUpdater.quitAndInstall(false, true);
  });
  ipcMain.handle("app:getVersionHistory", async () => {
    const platform = process.platform === "win32" ? "win32" : "darwin";
    const url = `${updateBaseUrl}/api/desktop-update/releases?platform=${platform}`;
    return new Promise((resolve) => {
      const mod = url.startsWith("https") ? https : http;
      mod
        .get(url, (res) => {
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
          .get(url, (res) => {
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
}

module.exports = { registerIpcHandlers };
