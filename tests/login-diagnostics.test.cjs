"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const babel = require("@babel/core");
const React = require("react");
const { JSDOM } = require("jsdom");
const { createRoot } = require("react-dom/client");

const mainDiag = require("../main/loginDiagnostics");

function loadEsm(filePath, cache = new Map()) {
  const abs = path.resolve(filePath);
  if (cache.has(abs)) return cache.get(abs).exports;
  const src = fs.readFileSync(abs, "utf8");
  const { code } = babel.transformSync(src, {
    filename: abs,
    babelrc: false,
    configFile: false,
    presets: [
      ["@babel/preset-env", { targets: { node: "current" } }],
      ["@babel/preset-react", { runtime: "automatic" }],
    ],
  });
  const mod = { exports: {} };
  cache.set(abs, mod);
  const ctx = {
    module: mod,
    exports: mod.exports,
    require: (name) => (name.startsWith(".") ? loadEsm(path.resolve(path.dirname(abs), name), cache) : require(name)),
    window: global.window,
    document: global.document,
    navigator: global.navigator,
    console,
    setTimeout,
    clearTimeout,
    URL,
  };
  vm.runInNewContext(code, ctx);
  return mod.exports;
}

const rendererDiag = loadEsm(path.resolve(__dirname, "../src/utils/loginDiagnostic.js"));
const loginErrorMessage = loadEsm(path.resolve(__dirname, "../src/utils/loginErrorMessage.js")).default;

test("main loginDiagnostics enforces strict allowlist for TLS, network, auth, and empty errors", () => {
  const tlsError = new Error(
    "Cannot connect: alice@example.com SuperSecretPass! tok_bearer_999 -----BEGIN CERTIFICATE----- CN=private.local",
  );
  tlsError.status = 502;
  tlsError.coreError = true;
  tlsError.stack = [
    "Error: secret_password_in_stack",
    "    at requestRuntime (/Users/alice/Projects/FlopsDesktop/bridge/runtimeClient.js:92:11)",
    "    at requestRuntimeWithAutoStart (C:\\Users\\alice\\FlopsDesktop\\main\\runtime.js:537:12)",
    "    at secretFn (/Users/alice/private/custom.js:12:3)",
  ].join("\n");
  tlsError.loginDiagnostic = {
    service_origin: "https://alice:secret@flops.xenotech.studio/api/srp?token=tok_bearer_999",
    core_version: "0.2.65",
    python_version: "3.12.12",
    openssl_version: "OpenSSL 3.0.15",
    network_enhancement: { saved: true, core_effective: true, relay_enabled: true },
    stage: "srp_challenge_request",
    error_category: "tls",
    error_type: "RuntimeErrorResponse",
    cause_chain: ["RuntimeErrorResponse", "URLError", "SSLCertVerificationError", "EvilInjectedClass"],
    http_status: 502,
    tls: {
      verify_code: 20,
      verify_code_name: "X509_V_ERR_UNABLE_TO_GET_LOCAL_ISSUER_CERT",
      reason: "CERTIFICATE_VERIFY_FAILED",
      library: "SSL",
      raw_pem: "-----BEGIN CERTIFICATE-----",
    },
    core_stack_frames: [
      "python_core/client/srp_client.py:srp_login:956",
      "/Users/alice/secret.py:leak:1",
      "stdlib:ssl.py:do_handshake:1319",
    ],
    extra_secret_field: "DO_NOT_EMIT",
  };

  const built = mainDiag.buildMainLoginDiagnostic({
    error: tlsError,
    serviceUrl: "https://flops.xenotech.studio",
    networkStatus: { saved: true, gui_effective: true, core_effective: true },
    appVersion: "0.5.5",
    electronVersion: "45.0.0",
    platform: "win32",
    arch: "x64",
    osRelease: "10.0.22631",
    now: new Date("2026-12-13T08:55:12.000Z"),
  });

  assert.equal(built.stage, "srp_challenge_request");
  assert.equal(built.error_category, "tls");
  assert.equal(built.service_origin, "https://flops.xenotech.studio");
  assert.deepEqual(built.cause_chain, ["RuntimeErrorResponse", "URLError", "SSLCertVerificationError"]);
  assert.deepEqual(built.core_stack_frames, [
    "python_core/client/srp_client.py:srp_login:956",
    "stdlib:ssl.py:do_handshake:1319",
  ]);
  assert.deepEqual(built.desktop_stack_frames, [
    "bridge/runtimeClient.js:requestRuntime:92",
    "main/runtime.js:requestRuntimeWithAutoStart:537",
  ]);

  const text = rendererDiag.formatLoginDiagnosticText(built);
  assert.match(text, /失败阶段: srp_challenge_request/);
  assert.match(text, /错误分类: tls/);
  assert.match(text, /verify_code=20 \(X509_V_ERR_UNABLE_TO_GET_LOCAL_ISSUER_CERT\)/);
  assert.match(text, /Desktop 0\.5\.5 \| Electron 45\.0\.0 \| Core 0\.2\.65 \| Python 3\.12\.12/);
  assert.match(text, /win32 \/ x64 \(OS 10\.0\.22631\) \| OpenSSL 3\.0\.15/);

  for (const forbidden of [
    "alice@example.com",
    "SuperSecretPass",
    "tok_bearer_999",
    "BEGIN CERTIFICATE",
    "private.local",
    "secret_password_in_stack",
    "/Users/alice",
    "C:\\Users\\alice",
    "EvilInjectedClass",
    "DO_NOT_EMIT",
  ]) {
    assert.equal(text.includes(forbidden), false, `must not leak ${forbidden}`);
  }

  // Network error (Core unreachable)
  const netErr = new Error("fetch failed");
  netErr.cause = { code: "ECONNREFUSED" };
  const builtNet = mainDiag.buildMainLoginDiagnostic({
    error: netErr,
    serviceUrl: "https://flops.xenotech.studio",
    networkStatus: { saved: false, gui_effective: false, core_effective: false },
    appVersion: "0.5.5",
  });
  assert.equal(builtNet.stage, "core_connect");
  assert.equal(builtNet.error_category, "core_unavailable");
  assert.equal(builtNet.errno_name, "ECONNREFUSED");

  // Auth error from older Core without login_diagnostic
  const authErr = new Error("Invalid credentials");
  authErr.status = 401;
  authErr.coreError = true;
  const builtAuth = mainDiag.buildMainLoginDiagnostic({
    error: authErr,
    serviceUrl: "https://flops.xenotech.studio",
  });
  assert.equal(builtAuth.stage, "core_http");
  assert.equal(builtAuth.error_category, "auth");
  assert.equal(builtAuth.http_status, 401);
  assert.equal(builtAuth.protocol_code, "http_401");

  // Empty / null error truthfully reports 不可用 for missing fields
  const builtEmpty = mainDiag.buildMainLoginDiagnostic({ error: null, now: new Date("2026-12-13T08:55:12.000Z") });
  assert.equal(builtEmpty.stage, "unknown");
  assert.equal(builtEmpty.protocol_code, "empty_error");
  const emptyText = rendererDiag.formatLoginDiagnosticText(builtEmpty);
  assert.match(emptyText, /服务地址: 不可用/);
  assert.match(emptyText, /Core 不可用/);
  assert.match(emptyText, /TLS 诊断: 不可用/);
  assert.match(emptyText, /调用位置 \(Core\): 不可用/);
});

test("loginErrorMessage handles TLS, remote network, auth, and empty errors cleanly", () => {
  const tlsErr = new Error("x".repeat(200));
  tlsErr.loginDiagnostic = { error_category: "tls", stage: "srp_challenge_request" };
  assert.match(loginErrorMessage(tlsErr), /TLS/);

  const netErr = new Error("Cannot connect to remote server");
  netErr.loginDiagnostic = { error_category: "network", stage: "srp_challenge_request" };
  assert.match(loginErrorMessage(netErr), /Flops 服务器/);

  assert.equal(loginErrorMessage(new Error("Invalid credentials")), "用户 ID 或密码不正确。");
  assert.equal(loginErrorMessage(null), "登录失败，请稍后重试。");
  assert.equal(loginErrorMessage(""), "登录失败，请稍后重试。");
});

test("copyDiagnosticText supports clipboard API, execCommand fallback, and clean failure", async () => {
  const copied = [];
  const r1 = await rendererDiag.copyDiagnosticText("hello-diag", {
    navigatorObj: { clipboard: { writeText: async (t) => copied.push(t) } },
    documentObj: null,
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.method, "clipboard");
  assert.deepEqual(copied, ["hello-diag"]);

  const dom = new JSDOM("<!doctype html><body></body>", { url: "http://localhost/" });
  let execCalled = 0;
  dom.window.document.execCommand = (cmd) => {
    if (cmd === "copy") {
      execCalled += 1;
      return true;
    }
    return false;
  };
  const r2 = await rendererDiag.copyDiagnosticText("fallback-diag", {
    navigatorObj: { clipboard: { writeText: async () => { throw new Error("denied"); } } },
    documentObj: dom.window.document,
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.method, "execCommand");
  assert.equal(execCalled, 1);

  dom.window.document.execCommand = () => false;
  const r3 = await rendererDiag.copyDiagnosticText("cannot-copy", {
    navigatorObj: { clipboard: { writeText: async () => { throw new Error("denied"); } } },
    documentObj: dom.window.document,
  });
  assert.equal(r3.ok, false);
  assert.equal(r3.method, "none");
  dom.window.close();
});

test("LoginForm renders copy link button on failure, copies on click only, and handles clipboard failure & missing diagnostics", async () => {
  const dom = new JSDOM('<main id="root"></main>', { url: "http://localhost/" });
  const prevNavDesc = Object.getOwnPropertyDescriptor(global, "navigator");
  const prev = {
    window: global.window,
    document: global.document,
    act: global.IS_REACT_ACT_ENVIRONMENT,
  };
  global.window = dom.window;
  global.document = dom.window.document;
  Object.defineProperty(global, "navigator", { configurable: true, value: dom.window.navigator });
  global.IS_REACT_ACT_ENVIRONMENT = true;

  const copiedTexts = [];
  let shouldClipboardFail = false;
  Object.defineProperty(dom.window.navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text) => {
        if (shouldClipboardFail) throw new Error("clipboard blocked");
        copiedTexts.push(text);
      },
    },
  });
  dom.window.document.execCommand = () => false;

  const LoginForm = loadEsm(path.resolve(__dirname, "../src/components/LoginForm.jsx")).default;
  const root = createRoot(document.getElementById("root"));

  const sampleDiag = mainDiag.buildMainLoginDiagnostic({
    error: Object.assign(new Error("TLS error"), {
      status: 502,
      loginDiagnostic: {
        service_origin: "https://flops.xenotech.studio",
        core_version: "0.2.65",
        stage: "srp_challenge_request",
        error_category: "tls",
        error_type: "RuntimeErrorResponse",
        cause_chain: ["RuntimeErrorResponse", "URLError", "SSLCertVerificationError"],
        http_status: 502,
        tls: { verify_code: 20, verify_code_name: "X509_V_ERR_UNABLE_TO_GET_LOCAL_ISSUER_CERT", reason: "CERTIFICATE_VERIFY_FAILED", library: "SSL" },
      },
    }),
    serviceUrl: "https://flops.xenotech.studio",
    appVersion: "0.5.5",
    platform: "win32",
    arch: "x64",
    osRelease: "10.0.22631",
    now: new Date("2026-12-13T08:55:12.000Z"),
  });

  try {
    // No error -> no copy link button
    await React.act(async () =>
      root.render(
        React.createElement(LoginForm, {
          userId: "alice@example.com",
          onUserIdChange: () => {},
          password: "MySecretPassword!1",
          onPasswordChange: () => {},
          loading: false,
          onSubmit: (e) => e.preventDefault(),
          loginError: "",
          loginDiagnostic: null,
        }),
      ),
    );
    assert.equal(document.querySelector(".login-diag-link"), null);
    assert.equal(copiedTexts.length, 0);

    // With error -> link button shown; nothing copied until user clicks
    await React.act(async () =>
      root.render(
        React.createElement(LoginForm, {
          userId: "alice@example.com",
          onUserIdChange: () => {},
          password: "MySecretPassword!1",
          onPasswordChange: () => {},
          loading: false,
          onSubmit: (e) => e.preventDefault(),
          loginError: "TLS 安全连接校验失败，无法连接到服务器。",
          loginDiagnostic: sampleDiag,
        }),
      ),
    );
    const btn = document.querySelector(".login-diag-link");
    assert.ok(btn);
    assert.equal(btn.textContent, "复制诊断信息给开发者");
    assert.equal(copiedTexts.length, 0);

    // Click -> copies allowlisted diagnostic text, never userId/password
    await React.act(async () => btn.click());
    assert.equal(copiedTexts.length, 1);
    assert.match(copiedTexts[0], /verify_code=20/);
    assert.equal(copiedTexts[0].includes("alice@example.com"), false);
    assert.equal(copiedTexts[0].includes("MySecretPassword!1"), false);
    assert.equal(document.querySelector(".login-diag-link").textContent, "已复制诊断信息");
    assert.match(document.querySelector(".login-diag-feedback").textContent, /不含账号、密码或凭据/);

    // Clipboard failure + missing diagnostic -> renders manual fallback textarea with truthful 不可用
    shouldClipboardFail = true;
    await React.act(async () =>
      root.render(
        React.createElement(LoginForm, {
          userId: "alice@example.com",
          onUserIdChange: () => {},
          password: "MySecretPassword!1",
          onPasswordChange: () => {},
          loading: false,
          onSubmit: (e) => e.preventDefault(),
          loginError: "登录失败，请稍后重试。",
          loginDiagnostic: null,
        }),
      ),
    );
    await React.act(async () => document.querySelector(".login-diag-link").click());
    assert.equal(document.querySelector(".login-diag-link").textContent, "重新复制诊断信息");
    const textarea = document.querySelector(".login-diag-fallback-text");
    assert.ok(textarea);
    assert.match(textarea.value, /失败阶段: 不可用/);
    assert.match(textarea.value, /TLS 诊断: 不可用/);
    assert.equal(textarea.value.includes("alice@example.com"), false);
    assert.equal(textarea.value.includes("MySecretPassword!1"), false);
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
    global.window = prev.window;
    global.document = prev.document;
    if (prevNavDesc) Object.defineProperty(global, "navigator", prevNavDesc);
    else delete global.navigator;
    global.IS_REACT_ACT_ENVIRONMENT = prev.act;
  }
});

test("runtimeClient preserves Core login_diagnostic across HTTP error and preload unwrap", async () => {
  const http = require("node:http");
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url === "/core/auth/login") {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            error: "Cannot connect to remote server: SSL verify failed",
            login_diagnostic: {
              service_origin: "https://flops.xenotech.studio",
              core_version: "0.2.65",
              python_version: "3.12.12",
              openssl_version: "OpenSSL 3.0.15",
              network_enhancement: { saved: false, core_effective: false, relay_enabled: false },
              stage: "srp_challenge_request",
              error_category: "tls",
              error_type: "RuntimeErrorResponse",
              cause_chain: ["RuntimeErrorResponse", "URLError", "SSLCertVerificationError"],
              http_status: 502,
              tls: {
                verify_code: 20,
                verify_code_name: "X509_V_ERR_UNABLE_TO_GET_LOCAL_ISSUER_CERT",
                reason: "CERTIFICATE_VERIFY_FAILED",
                library: "SSL",
              },
              core_stack_frames: ["python_core/client/srp_client.py:srp_login:956"],
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end("{}");
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const prevUrl = process.env.FLOPS_RUNTIME_URL;
  const clientPath = require.resolve("../bridge/runtimeClient");
  try {
    process.env.FLOPS_RUNTIME_URL = `http://127.0.0.1:${server.address().port}`;
    delete require.cache[clientPath];
    const { requestRuntime } = require("../bridge/runtimeClient");
    let caught = null;
    try {
      await requestRuntime("/core/auth/login", { method: "POST", body: JSON.stringify({}) });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught);
    assert.equal(caught.status, 502);
    assert.equal(caught.coreError, true);
    assert.equal(caught.loginDiagnostic?.stage, "srp_challenge_request");
    assert.equal(caught.loginDiagnostic?.tls?.verify_code, 20);

    const built = mainDiag.buildMainLoginDiagnostic({
      error: caught,
      serviceUrl: "https://flops.xenotech.studio",
      appVersion: "0.5.5",
    });
    assert.equal(built.stage, "srp_challenge_request");
    assert.equal(built.tls.verify_code, 20);
    assert.ok(built.desktop_stack_frames.some((f) => f.startsWith("bridge/runtimeClient.js:")));

    const { types: utilTypes } = require("node:util");
    // Renderer unwraps the plain IPC error envelope after contextBridge cloning
    const envelope = {
      __flopsLoginError: true,
      message: caught.message,
      loginDiagnostic: built,
    };
    let unwrappedErr = null;
    try {
      rendererDiag.unwrapLoginResult(envelope);
    } catch (err) {
      unwrappedErr = err;
    }
    assert.ok(utilTypes.isNativeError(unwrappedErr));
    assert.equal(unwrappedErr.name, "Error");
    assert.equal(unwrappedErr.message, caught.message);
    assert.equal(unwrappedErr.loginDiagnostic?.stage, "srp_challenge_request");
    assert.equal(unwrappedErr.loginDiagnostic?.tls?.verify_code, 20);
    const rendered = rendererDiag.buildRendererLoginDiagnostic({
      error: unwrappedErr,
      serviceUrl: "https://flops.xenotech.studio",
      platform: "win32",
      desktopVersion: "0.6.0",
    });
    assert.equal(rendered.stage, "srp_challenge_request");
    assert.equal(rendered.error_category, "tls");
    assert.equal(rendered.tls.verify_code, 20);

    // Non-error success result passes through untouched
    const okPayload = { ok: true, session: { access_token: "tok" } };
    assert.deepEqual(rendererDiag.unwrapLoginResult(okPayload), okPayload);

    // Malformed envelope with non-object loginDiagnostic still throws safely
    let malformedErr = null;
    try {
      rendererDiag.unwrapLoginResult({ __flopsLoginError: true, message: "bad", loginDiagnostic: "invalid" });
    } catch (err) {
      malformedErr = err;
    }
    assert.ok(utilTypes.isNativeError(malformedErr));
    assert.equal(malformedErr.name, "Error");
    assert.equal(malformedErr.loginDiagnostic, null);
  } finally {
    if (prevUrl === undefined) delete process.env.FLOPS_RUNTIME_URL;
    else process.env.FLOPS_RUNTIME_URL = prevUrl;
    delete require.cache[clientPath];
    server.close();
  }
});
