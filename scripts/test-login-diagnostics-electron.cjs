"use strict";

// Run directly with:
//   ./node_modules/.bin/electron scripts/test-login-diagnostics-electron.cjs --user-data-dir=/tmp/flops-probe-<id>
// Isolated mock Core on random loopback port; never touches real user Core or processes.
const { app, BrowserWindow, ipcMain } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const profile = app.commandLine.getSwitchValue("user-data-dir");
if (
  !profile ||
  !(
    path.resolve(profile).startsWith(path.resolve(os.tmpdir()) + path.sep) ||
    profile.startsWith("/tmp/flops-probe-")
  )
) {
  console.error("isolated temp profile required");
  app.exit(2);
}
fs.mkdirSync(profile, { recursive: true });
app.setPath("userData", profile);
app.setPath("sessionData", profile);
app.on("window-all-closed", () => {});

const rootDir = path.resolve(__dirname, "..");
const servers = [];
let win = null;
const report = { platform: process.platform, electron: process.versions.electron, checks: [] };

const listen = async (server) => {
  servers.push(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
};

let finish;
const deadline = setTimeout(() => finish?.(new Error("login diagnostics electron test timed out")), 30000);
finish = (error) => {
  clearTimeout(deadline);
  if (error) report.error = error.stack || String(error);
  try {
    if (win && !win.isDestroyed()) {
      win.destroy();
      win = null;
    }
  } catch (_e) {}
  for (const server of servers) {
    try {
      server.close();
    } catch (_e) {}
  }
  try {
    fs.writeFileSync(path.join(profile, "report.json"), JSON.stringify(report, null, 2));
  } catch (_e) {}
  console.log(JSON.stringify(report));
  app.exit(error ? 1 : 0);
};

app.whenReady().then(async () => {
  try {
    let loginMode = "success";

    const mockCore = http.createServer((req, res) => {
      let rawBody = "";
      req.on("data", (chunk) => {
        rawBody += chunk;
      });
      req.on("end", () => {
        if (req.url === "/core/network/preferences") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              version: 1,
              saved: false,
              core_effective: false,
              restart_required: false,
              error: null,
            }),
          );
          return;
        }
        if (req.url === "/core/auth/login" && req.method === "POST") {
          let parsed = {};
          try {
            parsed = JSON.parse(rawBody || "{}");
          } catch (_e) {}

          if (loginMode === "success") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                ok: true,
                message: "Login successful",
                session: {
                  user_id: parsed.user_id || "ok-user",
                  access_token: "tok_success_only_in_session",
                  server_base_url: parsed.server_base_url || "https://flops.xenotech.studio",
                  device_id: "dev-probe-1",
                },
                k_user_base64: "kuser_probe_b64",
              }),
            );
            return;
          }

          if (loginMode === "tls" || loginMode === "tls_19") {
            const isCode19 = loginMode === "tls_19";
            res.writeHead(502, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                ok: false,
                error:
                  "Cannot connect to remote server: <urlopen error [SSL: CERTIFICATE_VERIFY_FAILED] " +
                  "alice@example.com SuperSecretPass!99 tok_bearer_secret_999 -----BEGIN CERTIFICATE----- " +
                  "CN=internal.corp.local /Users/alice C:\\Users\\alice>",
                login_diagnostic: {
                  service_origin: "https://alice:SuperSecretPass!99@flops.xenotech.studio/api/srp?token=tok_bearer_secret_999",
                  core_version: "0.2.67",
                  python_version: "3.12.12",
                  openssl_version: "OpenSSL 3.0.15",
                  network_enhancement: { saved: false, core_effective: false, relay_enabled: false },
                  stage: "srp_challenge_request",
                  error_category: "tls",
                  error_type: "RuntimeErrorResponse",
                  cause_chain: [
                    "RuntimeErrorResponse",
                    "URLError",
                    "SSLCertVerificationError",
                    "EvilInjectedType",
                  ],
                  http_status: 502,
                  tls: {
                    verify_code: isCode19 ? 19 : 20,
                    verify_code_name: isCode19
                      ? "X509_V_ERR_SELF_SIGNED_CERT_IN_CHAIN"
                      : "X509_V_ERR_UNABLE_TO_GET_LOCAL_ISSUER_CERT",
                    reason: "CERTIFICATE_VERIFY_FAILED",
                    library: "SSL",
                    raw_pem: "-----BEGIN CERTIFICATE-----SECRET_PEM",
                  },
                  core_stack_frames: [
                    "python_core/client/srp_client.py:srp_login:953",
                    "/Users/alice/secret.py:leak:1",
                    "stdlib:ssl.py:do_handshake:1319",
                  ],
                  extra_secret_field: "DO_NOT_EMIT",
                },
              }),
            );
            return;
          }

          if (loginMode === "auth_403") {
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                ok: false,
                error: "Authentication failed",
                login_diagnostic: {
                  service_origin: "https://flops.xenotech.studio",
                  core_version: "0.2.67",
                  python_version: "3.12.12",
                  openssl_version: "OpenSSL 3.0.15",
                  network_enhancement: { saved: false, core_effective: false, relay_enabled: false },
                  stage: "srp_proof_request",
                  error_category: "auth",
                  error_type: "RuntimeErrorResponse",
                  cause_chain: ["RuntimeErrorResponse", "HTTPError"],
                  http_status: 403,
                  protocol_code: "http_403",
                  core_stack_frames: ["python_core/client/srp_client.py:srp_login:989"],
                  extra_secret_field: "DO_NOT_EMIT",
                },
              }),
            );
            return;
          }

          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "unexpected probe mode" }));
          return;
        }
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end("{}");
      });
    });

    const corePort = await listen(mockCore);
    process.env.FLOPS_RUNTIME_URL = `http://127.0.0.1:${corePort}`;

    // Load real production main/bridge modules bound to the isolated mock Core port.
    const businessNetwork = require(path.join(rootDir, "main", "businessNetwork.js"));
    const { requestRuntime } = require(path.join(rootDir, "bridge", "runtimeClient.js"));
    const { registerIpcHandlers } = require(path.join(rootDir, "main", "ipcHandlers.js"));

    await businessNetwork.initialize();
    assert.equal(businessNetwork.status().gui_effective, false);

    // Sync IPC stubs required by real bridge/preload.js on load.
    ipcMain.on("native-scroll:available", (e) => {
      e.returnValue = false;
    });
    ipcMain.on("scroll-perf:available", (e) => {
      e.returnValue = false;
    });
    ipcMain.on("browser:presentation-diagnostics-available", (e) => {
      e.returnValue = false;
    });
    ipcMain.on("localSettings:hydrate", (e) => {
      e.returnValue = {};
    });

    let forceCoreRefused = false;
    const runtimeStub = {
      requestRuntimeWithAutoStart: async (pathname, init) => {
        if (forceCoreRefused) {
          const err = new Error("connect ECONNREFUSED 127.0.0.1:18300");
          err.code = "ECONNREFUSED";
          throw err;
        }
        return requestRuntime(pathname, init);
      },
      requestRuntimeStatusOnly: async () => ({ ok: true, runtime_up: true }),
      startCoreServiceFromUi: async () => ({ ok: true }),
      restartCoreServiceFromUi: async () => ({ ok: true }),
      stopCoreServiceFromUi: async () => ({ ok: true }),
      getRuntimeLaunchTarget: () => null,
    };

    const settingsStub = {
      readWindowCloseSetting: () => ({ destroyWindowOnClose: true }),
      writeWindowCloseSetting: () => {},
      normalizeAppearanceMode: (v) => v || "system",
      normalizeCobrowserZoom: (v) => v || 1,
      normalizeTrustedInsecureOrigins: () => [],
      getAppliedTrustedInsecureOrigins: () => [],
      normalizeWebApiGrants: () => [],
      normalizeWebApiOrigin: () => null,
      normalizeWebApiScopes: () => [],
      WEB_API_GRANT_SCHEMA_VERSION: 2,
      readOpenConversations: () => [],
      writeOpenConversations: () => true,
      readComposerDraft: () => "",
      writeComposerDraft: () => true,
      readViewportState: () => null,
      writeViewportState: () => true,
      readLocalSettings: () => ({}),
      writeLocalSettings: () => {},
      clearLocalSettingsNamespaces: () => ({}),
      clearViewportStates: () => {},
    };

    registerIpcHandlers({
      ipcMain,
      app,
      getMainWindow: () => win,
      runtime: runtimeStub,
      settings: settingsStub,
      launchAgent: {
        getCoreServiceStartupStatus: async () => ({ supported: false, enabled: false }),
        setCoreServiceStartupEnabled: async () => ({ supported: false, enabled: false }),
      },
      getAppIconOptions: () => [],
      applyAppIconToWindowAndTray: async () => {},
      setLastOpenConversations: () => {},
      getDestroyWindowOnClose: () => true,
      setDestroyWindowOnClose: () => {},
      autoUpdater: { checkForUpdates: async () => {} },
      runQuitAndInstallUpdate: () => {},
      relaunchApp: async () => {},
      restartForNetwork: async () => ({ ok: true }),
      updateBaseUrl: "https://flops.xenotech.studio",
      shell: { openExternal: async () => {}, openPath: async () => "" },
      reregisterGlobalQuickOpenShortcut: () => {},
    });

    const pagePath = path.join(profile, "index.html");
    fs.writeFileSync(pagePath, "<!doctype html><html><head><meta charset=\"utf-8\"></head><body>login-diag-probe</body></html>");

    win = new BrowserWindow({
      show: false,
      webPreferences: {
        preload: path.join(rootDir, "bridge", "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    await win.loadFile(pagePath);

    const diagModuleUrl = pathToFileURL(path.join(rootDir, "src", "utils", "loginDiagnostic.js")).href;
    const msgModuleUrl = pathToFileURL(path.join(rootDir, "src", "utils", "loginErrorMessage.js")).href;

    const runRendererLogin = async (payload) =>
      win.webContents.executeJavaScript(`(async () => {
        const {
          unwrapLoginResult,
          buildRendererLoginDiagnostic,
          formatLoginDiagnosticId,
          formatLoginDiagnosticText,
          isWindowsTlsSelfSignedInChainError,
        } = await import(${JSON.stringify(diagModuleUrl)});
        const { default: loginErrorMessage } = await import(${JSON.stringify(msgModuleUrl)});
        const appVersion = await window.flopsCore.getAppVersion();
        try {
          const res = unwrapLoginResult(await window.flopsCore.login(${JSON.stringify(payload)}));
          return { ok: true, result: res };
        } catch (e) {
          const diag = buildRendererLoginDiagnostic({
            error: e,
            serviceUrl: "https://flops.xenotech.studio",
            platform: window.flopsCore?.platform || null,
            desktopVersion: appVersion || null,
            bridgeUnavailable: false,
          });
          return {
            ok: false,
            isError: e instanceof Error,
            hasLoginDiagnosticOnError: Boolean(e && typeof e === "object" && e.loginDiagnostic),
            uiErrorText: loginErrorMessage(e),
            diag,
            diagId: formatLoginDiagnosticId(diag),
            remediationEligible: isWindowsTlsSelfSignedInChainError(diag),
            remediationEligibleIfWin32: isWindowsTlsSelfSignedInChainError({
              ...diag,
              environment: { ...diag.environment, platform: "win32" },
            }),
            formattedText: formatLoginDiagnosticText(diag),
          };
        }
      })()`);

    // 1) Success path across real contextIsolation
    loginMode = "success";
    const okRes = await runRendererLogin({
      user_id: "alice@example.com",
      password: "SuperSecretPass!99",
      server_base_url: "https://flops.xenotech.studio",
      device_name: "FlopsDesktopGUI",
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.result.session.access_token, "tok_success_only_in_session");
    report.checks.push("success_passthrough");

    // 2) TLS verification failure across real contextIsolation + strict allowlist non-leakage
    loginMode = "tls";
    const tlsRes = await runRendererLogin({
      user_id: "alice@example.com",
      password: "SuperSecretPass!99",
      server_base_url: "https://flops.xenotech.studio",
      device_name: "FlopsDesktopGUI",
    });
    assert.equal(tlsRes.ok, false);
    assert.equal(tlsRes.isError, true);
    assert.equal(tlsRes.hasLoginDiagnosticOnError, true, "loginDiagnostic must survive contextBridge");
    assert.equal(tlsRes.diag.stage, "srp_challenge_request");
    assert.equal(tlsRes.diag.error_category, "tls");
    assert.equal(tlsRes.diag.error_type, "RuntimeErrorResponse");
    assert.deepEqual(tlsRes.diag.cause_chain, [
      "RuntimeErrorResponse",
      "URLError",
      "SSLCertVerificationError",
    ]);
    assert.equal(tlsRes.diag.http_status, 502);
    assert.equal(tlsRes.diag.versions.electron, process.versions.electron);
    assert.equal(tlsRes.diag.versions.core, "0.2.67");
    assert.equal(tlsRes.diag.versions.python, "3.12.12");
    assert.equal(tlsRes.diag.versions.openssl, "OpenSSL 3.0.15");
    assert.equal(tlsRes.diag.environment.platform, process.platform);
    assert.ok(tlsRes.diag.environment.arch);
    assert.ok(tlsRes.diag.environment.os_release);
    assert.deepEqual(tlsRes.diag.network_enhancement, {
      saved: false,
      gui_effective: false,
      core_effective: false,
      relay_enabled: false,
    });
    assert.deepEqual(tlsRes.diag.tls, {
      verify_code: 20,
      verify_code_name: "X509_V_ERR_UNABLE_TO_GET_LOCAL_ISSUER_CERT",
      reason: "CERTIFICATE_VERIFY_FAILED",
      library: "SSL",
    });
    assert.deepEqual(tlsRes.diag.core_stack_frames, [
      "python_core/client/srp_client.py:srp_login:953",
      "stdlib:ssl.py:do_handshake:1319",
    ]);
    assert.ok(tlsRes.diag.desktop_stack_frames.some((f) => f.startsWith("bridge/runtimeClient.js:")));
    assert.equal(tlsRes.uiErrorText, "TLS 安全连接校验失败，无法连接到服务器。");
    assert.equal(tlsRes.diagId, "FLOPS-LOGIN-TLS-SRP_CHAL-V20");
    assert.equal(tlsRes.remediationEligible, false);
    assert.equal(tlsRes.remediationEligibleIfWin32, false, "verify_code 20 must not trigger code 19 remediation");
    assert.match(tlsRes.formattedText, /诊断 ID: FLOPS-LOGIN-TLS-SRP_CHAL-V20/);
    assert.match(tlsRes.formattedText, /失败阶段: srp_challenge_request/);
    assert.match(tlsRes.formattedText, /verify_code=20 \(X509_V_ERR_UNABLE_TO_GET_LOCAL_ISSUER_CERT\)/);
    assert.match(tlsRes.formattedText, /网络增强: 已保存=关闭 \| GUI生效=关闭 \| Core生效=关闭 \| 中继启用=关闭/);

    const forbiddenSecrets = [
      "alice@example.com",
      "SuperSecretPass!99",
      "tok_bearer_secret_999",
      "BEGIN CERTIFICATE",
      "SECRET_PEM",
      "internal.corp.local",
      "/Users/alice",
      "C:\\Users\\alice",
      "EvilInjectedType",
      "DO_NOT_EMIT",
    ];
    const diagJson = JSON.stringify(tlsRes.diag);
    for (const secret of forbiddenSecrets) {
      assert.equal(tlsRes.formattedText.includes(secret), false, `formattedText leaked ${secret}`);
      assert.equal(diagJson.includes(secret), false, `diag JSON leaked ${secret}`);
      assert.equal(tlsRes.uiErrorText.includes(secret), false, `uiErrorText leaked ${secret}`);
      assert.equal(String(tlsRes.diagId).includes(secret), false, `diagId leaked ${secret}`);
    }
    report.checks.push("tls_context_isolation_and_allowlist");

    // 2b) TLS verify_code 19 (SELF_SIGNED_CERT_IN_CHAIN) across real contextIsolation
    loginMode = "tls_19";
    const tls19Res = await runRendererLogin({
      user_id: "alice@example.com",
      password: "SuperSecretPass!99",
      server_base_url: "https://flops.xenotech.studio",
      device_name: "FlopsDesktopGUI",
    });
    assert.equal(tls19Res.ok, false);
    assert.equal(tls19Res.hasLoginDiagnosticOnError, true);
    assert.equal(tls19Res.diag.stage, "srp_challenge_request");
    assert.equal(tls19Res.diag.error_category, "tls");
    assert.deepEqual(tls19Res.diag.tls, {
      verify_code: 19,
      verify_code_name: "X509_V_ERR_SELF_SIGNED_CERT_IN_CHAIN",
      reason: "CERTIFICATE_VERIFY_FAILED",
      library: "SSL",
    });
    assert.equal(tls19Res.diagId, "FLOPS-LOGIN-TLS-SRP_CHAL-V19");
    assert.equal(tls19Res.remediationEligible, process.platform === "win32");
    assert.equal(tls19Res.remediationEligibleIfWin32, true);
    assert.equal(tls19Res.uiErrorText, "TLS 安全连接校验失败，无法连接到服务器。");
    assert.match(tls19Res.formattedText, /诊断 ID: FLOPS-LOGIN-TLS-SRP_CHAL-V19/);
    assert.match(tls19Res.formattedText, /verify_code=19 \(X509_V_ERR_SELF_SIGNED_CERT_IN_CHAIN\)/);
    for (const secret of forbiddenSecrets) {
      assert.equal(tls19Res.formattedText.includes(secret), false, `tls19 formattedText leaked ${secret}`);
      assert.equal(String(tls19Res.diagId).includes(secret), false, `tls19 diagId leaked ${secret}`);
    }
    report.checks.push("tls_code19_context_isolation_and_gating");

    // 3) Auth failure (HTTP 403 Authentication failed) across real contextIsolation
    loginMode = "auth_403";
    const authRes = await runRendererLogin({
      user_id: "alice@example.com",
      password: "WrongPassword!42",
      server_base_url: "https://flops.xenotech.studio",
      device_name: "FlopsDesktopGUI",
    });
    assert.equal(authRes.ok, false);
    assert.equal(authRes.hasLoginDiagnosticOnError, true);
    assert.equal(authRes.diag.stage, "srp_proof_request");
    assert.equal(authRes.diag.error_category, "auth");
    assert.equal(authRes.diag.http_status, 403);
    assert.equal(authRes.diag.protocol_code, "http_403");
    assert.equal(authRes.diag.versions.electron, process.versions.electron);
    assert.equal(authRes.diag.versions.core, "0.2.67");
    assert.equal(authRes.uiErrorText, "用户 ID 或密码不正确。");
    assert.equal(authRes.diagId, "FLOPS-LOGIN-AUTH-SRP_PROOF-HTTP_403");
    assert.equal(authRes.remediationEligible, false);
    assert.equal(authRes.remediationEligibleIfWin32, false);
    assert.equal(authRes.formattedText.includes("alice@example.com"), false);
    assert.equal(authRes.formattedText.includes("WrongPassword!42"), false);
    assert.equal(authRes.formattedText.includes("DO_NOT_EMIT"), false);
    report.checks.push("auth_403_context_isolation");

    // 4) Core unreachable (ECONNREFUSED) preserves main-process diagnostic fields
    forceCoreRefused = true;
    const refusedRes = await runRendererLogin({
      user_id: "alice@example.com",
      password: "SuperSecretPass!99",
      server_base_url: "https://flops.xenotech.studio",
      device_name: "FlopsDesktopGUI",
    });
    forceCoreRefused = false;
    assert.equal(refusedRes.ok, false);
    assert.equal(refusedRes.hasLoginDiagnosticOnError, true);
    assert.equal(refusedRes.diag.stage, "core_connect");
    assert.equal(refusedRes.diag.error_category, "core_unavailable");
    assert.equal(refusedRes.diag.errno_name, "ECONNREFUSED");
    assert.equal(refusedRes.diag.versions.electron, process.versions.electron);
    assert.equal(refusedRes.diag.network_enhancement.gui_effective, false);
    assert.equal(refusedRes.uiErrorText, "无法连接本机 Flops Core，请先启动或稍后重试。");
    assert.equal(refusedRes.diagId, "FLOPS-LOGIN-CORE-CORE_CONN-ECONNREFUSED");
    assert.equal(refusedRes.remediationEligible, false);
    assert.equal(refusedRes.remediationEligibleIfWin32, false);
    assert.equal(refusedRes.formattedText.includes("SuperSecretPass!99"), false);
    report.checks.push("core_econnrefused_context_isolation");

    // 5) Abnormal path: malformed error envelope without diagnostic object
    ipcMain.removeHandler("core:auth:login");
    ipcMain.handle("core:auth:login", async () => ({
      __flopsLoginError: true,
      message: "SecretLeak!999",
      loginDiagnostic: "corrupted-non-object",
    }));
    const malformedRes = await runRendererLogin({
      user_id: "alice@example.com",
      password: "SuperSecretPass!99",
      server_base_url: "https://flops.xenotech.studio",
      device_name: "FlopsDesktopGUI",
    });
    assert.equal(malformedRes.ok, false);
    assert.equal(malformedRes.isError, true);
    assert.equal(malformedRes.hasLoginDiagnosticOnError, false);
    assert.equal(malformedRes.diag.stage, "ipc_invoke");
    assert.equal(malformedRes.diag.error_category, "client");
    assert.equal(malformedRes.diag.error_type, "Error");
    assert.equal(malformedRes.formattedText.includes("SecretLeak!999"), false);
    assert.equal(malformedRes.formattedText.includes("SuperSecretPass!99"), false);
    report.checks.push("malformed_envelope_fallback");

    // 6) Abnormal path: direct IPC rejection (unregistered handler)
    ipcMain.removeHandler("core:auth:login");
    const ipcFailRes = await runRendererLogin({
      user_id: "alice@example.com",
      password: "SuperSecretPass!99",
      server_base_url: "https://flops.xenotech.studio",
      device_name: "FlopsDesktopGUI",
    });
    assert.equal(ipcFailRes.ok, false);
    assert.equal(ipcFailRes.isError, true);
    assert.equal(ipcFailRes.hasLoginDiagnosticOnError, false);
    assert.equal(ipcFailRes.diag.stage, "ipc_invoke");
    assert.equal(ipcFailRes.diag.error_category, "client");
    assert.equal(ipcFailRes.diag.error_type, "Error");
    assert.equal(ipcFailRes.diagId, "FLOPS-LOGIN-CLIENT-IPC-ERROR");
    assert.equal(ipcFailRes.remediationEligible, false);
    assert.equal(ipcFailRes.remediationEligibleIfWin32, false);
    assert.equal(ipcFailRes.formattedText.includes("alice@example.com"), false);
    assert.equal(ipcFailRes.formattedText.includes("SuperSecretPass!99"), false);
    report.checks.push("ipc_direct_rejection_fallback");

    report.ok = true;
    finish();
  } catch (error) {
    finish(error);
  }
});
