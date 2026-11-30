"use strict";

const { randomUUID } = require("node:crypto");
const { webUrl } = require("./cobrowserPrivate");
const { createNavigation, navigationFailure } = require("./cobrowserNavigation");

function authorization(value) {
  const safe = webUrl(value);
  if (!safe) return null;
  const url = new URL(safe);
  if (url.origin !== "https://accounts.google.com" ||
      !["/o/oauth2/auth", "/o/oauth2/v2/auth"].includes(url.pathname) ||
      url.hash || !url.searchParams.get("state") || !url.searchParams.get("code_challenge") ||
      url.searchParams.get("response_type") !== "code") return null;
  const redirect = webUrl(url.searchParams.get("redirect_uri"));
  if (!redirect) return null;
  const callback = new URL(redirect);
  const loopback = callback.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(callback.hostname) && callback.port &&
    callback.pathname === "/auth/callback";
  const hosted = callback.origin === "https://antigravity.google" && callback.pathname === "/oauth-callback";
  if ((!loopback && !hosted) || callback.search || callback.hash) return null;
  return { url: safe, callback, state: url.searchParams.get("state") };
}

function navigationAllowed(value, auth) {
  const safe = webUrl(value);
  if (!safe) return false;
  const url = new URL(safe);
  if (url.origin === auth.callback.origin && url.pathname === auth.callback.pathname) {
    return url.searchParams.get("state") === auth.state;
  }
  return url.origin === "https://accounts.google.com";
}

function proxyConfig(value) {
  if (!value) return { mode: "direct" };
  const safe = webUrl(value);
  if (!safe) return null;
  const url = new URL(safe);
  if (url.pathname !== "/" || url.search || url.hash) return null;
  return { mode: "fixed_servers", proxyRules: url.origin, proxyBypassRules: "localhost;127.0.0.1;[::1]" };
}

function createAgyLogin({ electron, request, shell, getHost }) {
  const { session, WebContentsView } = electron;
  let active = null;

  function retireBrowser(login) {
    const browser = login.browser;
    if (!browser) return;
    login.browser = null;
    const { view, partition } = browser;
    if (!login.host.isDestroyed()) login.host.contentView.removeChildView(view);
    if (!view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false });
    void Promise.allSettled([
      partition.clearStorageData(), partition.clearCache(), partition.clearAuthCache(), partition.closeAllConnections(),
    ]);
  }

  function close(login) {
    if (active !== login) return;
    active = null;
    login.unobserve();
    retireBrowser(login);
    login.auth = null;
    // Start may still be resolving proxy policy. Close again after its reply.
    return login.start.catch(() => {}).then(() =>
      request({ op: "coding_agents.login_close", login_id: login.id })).catch(() => {});
  }

  function position(login) {
    const view = login.browser?.view;
    if (!view) return;
    if (!login.bounds || !login.host.isVisible() || login.browserFailed) {
      view.setVisible(false);
      return;
    }
    const [width, height] = login.host.getContentSize();
    const zoom = login.host.webContents.getZoomFactor();
    const [x, y, w, h] = ["x", "y", "width", "height"].map(key => Math.round(login.bounds[key] * zoom));
    const visible = x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= width && y + h <= height;
    if (visible) view.setBounds({ x, y, width: w, height: h });
    view.setVisible(visible);
  }

  async function show(login, auth) {
    retireBrowser(login);
    login.auth = auth;
    login.browserFailed = false;
    const proxy = proxyConfig(login.proxy);
    if (!proxy) {
      login.browserFailed = true;
      return;
    }
    // Reuse CoBrowser's sandboxed native-view and disposable private-partition model.
    // Do not register this view with shared navigation, capture, history or page preloads.
    const partition = session.fromPartition(`flops-agy-login-${randomUUID()}`, { cache: false });
    partition.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    partition.setPermissionCheckHandler(() => false);
    partition.setDevicePermissionHandler(() => false);
    partition.on("will-download", event => event.preventDefault());
    const view = new WebContentsView({ webPreferences: {
      session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false,
      nodeIntegrationInSubFrames: false, devTools: false,
    } });
    login.browser = { view, partition };
    view.setVisible(false);
    login.host.contentView.addChildView(view);
    const wc = view.webContents;
    const fail = () => {
      if (active !== login || login.browser?.view !== view) return;
      login.browserFailed = true;
      retireBrowser(login);
    };
    const check = (event, url) => {
      if (navigationAllowed(event.url || url, auth)) return;
      event.preventDefault();
      fail();
    };
    const navigation = createNavigation(wc, {
      changed: state => { if (navigationFailure(state)) setImmediate(fail); },
    });
    partition.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*"] }, (details, callback) => {
      const url = new URL(details.url);
      if (details.resourceType === "mainFrame") {
        const allowed = navigationAllowed(details.url, auth);
        if (allowed) navigation.request(details);
        callback({ cancel: !allowed });
        if (!allowed) setImmediate(fail);
        return;
      }
      // Prevent auth documents from reaching other services on the client device.
      const trusted = url.protocol === "https:" && !url.port && !url.username && !url.password &&
        /(?:^|\.)(google\.com|gstatic\.com|googleapis\.com|googleusercontent\.com|antigravity\.google)$/.test(url.hostname);
      callback({ cancel: !trusted });
    });
    wc.on("will-navigate", check);
    wc.on("will-redirect", check);
    wc.on("render-process-gone", fail);
    wc.setWindowOpenHandler(() => {
      setImmediate(fail);
      return { action: "deny" };
    });
    try {
      await partition.setProxy(proxy);
      if (active !== login || login.browser?.view !== view) return;
      position(login);
      navigation.load(auth.url);
    } catch {
      fail();
    }
  }

  return async (action, payload) => {
    if (action === "start") {
      if (active) return { ok: false, error: "login_busy" };
      const host = getHost();
      if (!host || host.isDestroyed()) return { ok: false, error: "login_unavailable" };
      const login = { id: randomUUID(), host, bounds: null, auth: null, browser: null, browserFailed: false };
      active = login;
      const stop = () => close(login);
      const navigated = (event, _url, inPlace, mainFrame) => {
        if ((event.isMainFrame ?? mainFrame) && !(event.isSameDocument ?? inPlace)) stop();
      };
      host.once("closed", stop);
      host.once("hide", stop);
      host.webContents.once("render-process-gone", stop);
      host.webContents.on("did-start-navigation", navigated);
      login.unobserve = () => {
        host.off("closed", stop);
        host.off("hide", stop);
        if (!host.isDestroyed()) {
          host.webContents.off("render-process-gone", stop);
          host.webContents.off("did-start-navigation", navigated);
        }
      };
      login.start = request({ op: "coding_agents.login_start", login_id: login.id });
      const reply = await login.start;
      if (active !== login) return { ok: false, error: "login_unavailable" };
      if (!reply.ok) {
        close(login);
        return { ok: false, error: reply.error };
      }
      login.proxy = reply.result.proxy;
      return { ok: true, id: login.id };
    }
    const login = active;
    if (!login || login.id !== payload?.id) return { ok: false, error: "login_unavailable" };
    if (login.host.isDestroyed() || !login.host.isVisible()) {
      close(login);
      return { ok: false, error: "login_unavailable" };
    }
    if (action === "close") {
      await close(login);
      return { ok: true };
    }
    if (action === "system") {
      if (!login.auth) return { ok: false, error: "login_unavailable" };
      const auth = login.auth;
      try {
        await shell.openExternal(auth.url);
        if (active === login && login.auth === auth) {
          retireBrowser(login);
          login.browserFailed = true;
        }
        return { ok: true };
      } catch {
        return { ok: false, error: "login_browser_unavailable" };
      }
    }
    if (action !== "exchange") return { ok: false, error: "unsupported_operation" };
    const { text, cols, rows, bounds } = payload;
    login.bounds = bounds && ["x", "y", "width", "height"].every(key => Number.isInteger(bounds[key])) ? bounds : null;
    position(login);
    const reply = await request({ op: "coding_agents.login_exchange", login_id: login.id, text, cols, rows });
    if (active !== login || !reply.ok) return { ok: false, error: reply.error || "login_unavailable" };
    const { authorization_url, output, written, exit_code: exitCode } = reply.result;
    const auth = authorization(authorization_url);
    if (auth && auth.url !== login.auth?.url && exitCode === null) {
      void show(login, auth).catch(() => {
        login.browserFailed = true;
        retireBrowser(login);
      });
    }
    const result = { ok: true, output, written, exitCode, hasBrowser: Boolean(login.auth), browserFailed: login.browserFailed };
    if (exitCode !== null) await close(login);
    return result;
  };
}

module.exports = { authorization, navigationAllowed, proxyConfig, createAgyLogin };
