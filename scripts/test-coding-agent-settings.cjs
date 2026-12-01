const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const path = require("node:path");
const test = require("node:test");
const { transformSync } = require("@babel/core");
const { JSDOM } = require("jsdom");
const React = require("react");

function loadPanel() {
  const filename = path.resolve(__dirname, "../src/components/CodingAgentsSection.jsx");
  const component = new Module(filename, module);
  component.filename = filename;
  component.paths = module.paths;
  const originalRequire = component.require.bind(component);
  component.require = name => {
    if (name === "./AgyLogin") return function FixtureTerminal({ api, agent, name, onBridgeStatus }) {
      React.useEffect(() => {
        api.observeBridge?.(onBridgeStatus);
        api.login("start", agent ? { agent_id: agent } : undefined);
        return () => { api.login("close"); };
      }, [api, agent, onBridgeStatus]);
      return React.createElement("div", { "aria-label": `${name} 交互终端` });
    };
    if (name === "../lib/browserOcclusionRegistry") return { useBrowserOcclusionClaim: () => {} };
    return originalRequire(name);
  };
  component._compile(transformSync(fs.readFileSync(filename, "utf8"), {
    babelrc: false,
    configFile: false,
    presets: ["@babel/preset-react"],
    plugins: ["@babel/plugin-transform-modules-commonjs"],
  }).code, filename);
  return component.exports.default;
}

const reply = result => ({ ok: true, result });

test("local mode prefills a savable address and preserves existing values and edits", async () => {
  const dom = new JSDOM('<div id="root"></div>');
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  global.window = dom.window;
  global.document = dom.window.document;
  global.IS_REACT_ACT_ENVIRONMENT = true;
  const { act } = React;
  const root = require("react-dom/client").createRoot(document.getElementById("root"));
  const Panel = loadPanel();
  const defaultUrl = "http://127.0.0.1:7890";
  const configuredUrl = "https://existing.test:8443";
  const configs = new Map([
    ["codex", { configured_mode: "member" }],
    ["claude", { configured_mode: "member", proxy_url: configuredUrl, has_http_proxy: true }],
    ["cursor", { configured_mode: "direct" }],
    ["agy", { configured_mode: "legacy", display_mode: null, has_http_proxy: true,
      conflicts: ["existing_http_proxy_values"] }],
  ].map(([agent, config]) => [agent, {
    revision: agent, eligibility: "eligible", bridge_supported: true, bridge_state: "configured",
    supported_modes: ["member", "local", "direct"], conflicts: [], ...config,
  }]));
  const writes = [];
  const api = {
    list: async () => reply({ agents: [...configs.keys()].map(agent_id => ({ agent_id, available: true })) }),
    getConfig: async agent => reply(configs.get(agent)),
    updateConfig: async (agent, data) => {
      writes.push([agent, data]);
      if (data.proxy_url === "socks5://invalid.test") return { ok: false, error: "invalid_proxy_url" };
      if (agent === "agy") return { ok: false, error: "proxy_conflict" };
      return reply({ ...configs.get(agent), configured_mode: data.mode, proxy_url: data.proxy_url,
        revision: `${agent}-saved`, has_http_proxy: true });
    },
  };
  const row = agent => document.querySelector(`[data-agent="${agent}"]`);
  const choose = (agent, mode) => act(async () => row(agent).querySelector(`input[value="${mode}"]`).click());
  const field = agent => row(agent).querySelector(".coding-agent-address input");
  const save = agent => row(agent).querySelector('button[type="submit"]');
  const edit = (agent, value) => act(async () => {
    const input = field(agent);
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, value);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  const request = (agent, proxy_url, accept_replace_http_proxy_keys = false) => [agent, {
    mode: "local", proxy_url, expected_revision: agent, accept_replace_http_proxy_keys,
  }];

  try {
    await act(async () => root.render(React.createElement(Panel, { api })));
    for (const agent of configs.keys()) {
      await act(async () => row(agent).querySelector('button[aria-label^="配置"]').click());
      assert.equal(field(agent), null);
      assert.equal(save(agent).disabled, true);
      await choose(agent, "local");
      assert.equal(field(agent).value, agent === "claude" ? configuredUrl : defaultUrl);
      assert.equal(save(agent).disabled, false);
    }
    await choose("codex", "member");
    assert.equal(field("codex"), null);
    assert.equal(save("codex").disabled, true);
    await choose("codex", "local");
    await choose("cursor", "direct");
    assert.equal(field("cursor"), null);
    assert.equal(save("cursor").disabled, true);
    await choose("cursor", "local");
    assert.deepEqual(writes, []);

    await act(async () => save("codex").click());
    assert.deepEqual(writes, [request("codex", defaultUrl)]);
    assert.equal(field("codex").value, defaultUrl);
    assert.equal(save("codex").disabled, true);
    await act(async () => save("claude").click());
    assert.deepEqual(writes.at(-1), request("claude", configuredUrl));

    await edit("cursor", " ");
    await choose("cursor", "direct");
    await choose("cursor", "local");
    assert.equal(field("cursor").value, " ");
    assert.equal(field("cursor").getAttribute("aria-invalid"), "true");
    assert.equal(save("cursor").disabled, true);
    await act(async () => save("cursor").click());
    assert.equal(writes.length, 2);

    await edit("cursor", "socks5://invalid.test");
    await act(async () => save("cursor").click());
    assert.match(row("cursor").querySelector('[role="alert"]').textContent, /HTTP 或 HTTPS/);
    await edit("cursor", "  http://edited.test:8080  ");
    await choose("cursor", "direct");
    await choose("cursor", "local");
    assert.equal(field("cursor").value, "  http://edited.test:8080  ");
    await act(async () => save("cursor").click());
    assert.deepEqual(writes.at(-1), request("cursor", "http://edited.test:8080"));

    assert.match(row("agy").textContent, /保存将替换此 CLI 已有的 HTTP \/ HTTPS 代理值/);
    await act(async () => save("agy").click());
    assert.deepEqual(writes.at(-1), request("agy", defaultUrl, true));
    assert.match(row("agy").querySelector('[role="alert"]').textContent, /已有代理配置与所选档位冲突/);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    delete global.window;
    delete global.document;
    delete global.IS_REACT_ACT_ENVIRONMENT;
  }
});

test("four independent agent rows cover eligibility, saving and installation", async () => {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost:4000" });
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  dom.window.HTMLDialogElement.prototype.close = function () {
    this.open = false;
    this.dispatchEvent(new dom.window.Event("close"));
  };
  global.window = dom.window;
  global.document = dom.window.document;
  global.IS_REACT_ACT_ENVIRONMENT = true;
  const { act } = React;
  const { createRoot } = require("react-dom/client");
  const root = createRoot(document.getElementById("root"));
  const Panel = loadPanel();
  const writes = [];
  const reads = [];
  const terminals = [];
  let completeInstall;
  let completeSave;
  const settings = {
    codex: { configured_mode: "legacy", display_mode: "direct", effective_mode: "unknown",
      eligibility: "eligible", bridge_supported: true, bridge_state: "configured",
      supported_modes: ["member", "local", "direct"] },
    claude: { eligibility: "unknown", configured_mode: "member", effective_mode: "blocked" },
    cursor: { eligibility: "eligible", bridge_supported: false, bridge_unsupported_reason: "agent_unsupported",
      configured_mode: "local", has_http_proxy: true, proxy_url: "http://proxy:8080" },
    agy: { configured_mode: "legacy", display_mode: "direct", effective_mode: "unknown", eligibility: "eligible",
      bridge_supported: true, bridge_state: "configured", bridge_enforcement: "sandbox",
      cli_version: null, supported_modes: ["member", "local", "direct"] },
  };
  const api = {
    list: async () => reply({ agents: Object.keys(settings).reverse().map(agent_id => ({
      agent_id, label: agent_id === "agy" ? "Antigravity CLI" : undefined,
      available: agent_id !== "agy", install_supported: true, terminal_supported: true,
    })) }),
    login: (action, payload) => terminals.push([action, payload]),
    getConfig: async agent_id => {
      reads.push(agent_id);
      return reply({ agent_id, revision: agent_id, configured_mode: "direct", effective_mode: "direct",
        supported_modes: ["local", "direct"], conflicts: [], ...settings[agent_id] });
    },
    updateConfig: (agent, data) => new Promise(resolve => {
      writes.push([agent, data]);
      completeSave = () => resolve(writes.length === 1 ? { ok: false, error: "revision_conflict" } : reply({
        agent_id: agent, revision: "saved", configured_mode: data.mode, effective_mode: data.mode,
        supported_modes: ["local", "direct"], conflicts: [], eligibility: "ineligible",
      }));
    }),
    startInstall: async (agent, data) => {
      assert.equal(agent, "agy");
      assert.match(data.idempotency_key, /^[a-f0-9-]{36}$/);
      return reply({ job_id: "job", state: "running", phase: "downloading" });
    },
    installStatus: job => new Promise(resolve => {
      assert.equal(job, "job");
      completeInstall = () => resolve(reply({ job_id: job, state: "succeeded" }));
    }),
  };

  const row = id => document.querySelector(`[data-agent="${id}"]`);
  const button = (id, label) => [...row(id).querySelectorAll("button")].find(node => node.textContent === label);
  const segment = (id, label) => [...row(id).querySelectorAll(".coding-agent-segment")]
    .find(node => node.textContent === label)?.querySelector('input[type="radio"]');
  const address = id => row(id).querySelector(".coding-agent-address input");
  const choose = async (id, label) => act(async () => segment(id, label).click());
  const click = async (id, label) => act(async () => button(id, label).click());
  const terminal = id => row(id).querySelector(".coding-agent-dialog-title button");

  try {
    await act(async () => root.render(React.createElement(Panel, { api })));
    assert.deepEqual([...document.querySelectorAll(".coding-agent-heading h3")].map(node => node.textContent),
      ["Codex", "Claude", "Cursor", "AGY"]);
    assert.equal(document.querySelector("select"), null);
    for (const id of Object.keys(settings)) {
      assert.equal(row(id).querySelector("header h3").nextElementSibling, terminal(id));
    }
    assert.equal(terminal("agy").disabled, true);
    assert.match(terminal("agy").title, /安装 CLI/);
    assert.deepEqual(terminals, []);
    assert.equal(segment("codex", "会员桥接").disabled, false);
    assert.equal(segment("claude", "会员桥接"), undefined);
    assert.match(row("claude").textContent, /会员桥接（不可用）.*无法确认/);
    assert.equal(segment("cursor", "会员桥接").disabled, true);
    assert.match(row("cursor").textContent, /Cursor 在当前平台尚无通过会员桥接验证/);
    assert.match(row("agy").textContent, /未安装/);
    assert.deepEqual(reads, ["codex", "claude", "cursor"]);

    await act(async () => row("codex").querySelector('[aria-label="配置 Codex"]').click());
    assert.equal(row("codex").querySelector("dialog").open, true);
    assert.equal(segment("codex", "无配置").checked, true);
    assert.equal(button("codex", "保存").disabled, true);
    assert.equal(writes.length, 0);
    await act(async () => terminal("codex").click());
    assert.equal(row("codex").querySelector("header h3").textContent, "Codex 终端");
    assert.deepEqual(terminals, [["start", { agent_id: "codex" }]]);
    await act(async () => row("codex").querySelector('[aria-label="关闭 Codex 设置"]').click());
    assert.deepEqual(terminals, [["start", { agent_id: "codex" }], ["close", undefined]]);
    await act(async () => row("codex").querySelector('[aria-label="配置 Codex"]').click());
    await choose("codex", "本机配置");
    await act(async () => row("codex").querySelector('[aria-label="关闭 Codex 设置"]').click());
    assert.equal(row("codex").querySelector("dialog").open, false);
    assert.equal(terminal("codex").disabled, true);
    assert.ok(address("codex"));
    assert.equal(address("cursor").value, "http://proxy:8080");
    await act(async () => row("cursor").querySelector('[aria-label="配置 Cursor"]').click());
    await choose("cursor", "无配置");
    assert.equal(segment("cursor", "无配置").checked, true);
    assert.equal(segment("cursor", "无配置").labels[0].textContent, "无配置");
    assert.equal(address("cursor"), null);
    assert.equal(button("cursor", "保存").disabled, false);
    assert.equal(row("cursor").querySelector('input[type="checkbox"]'), null);
    await act(async () => row("cursor").querySelector("form").dispatchEvent(
      new window.Event("submit", { bubbles: true, cancelable: true })));
    assert.equal(button("cursor", "保存中…").disabled, true);
    assert.equal(segment("codex", "本机配置").disabled, false);
    await act(async () => completeSave());
    assert.match(row("cursor").querySelector('[role="alert"]').textContent, /配置在别处已更新/);
    assert.equal(row("codex").querySelector('[role="alert"]'), null);
    assert.match(row("cursor").textContent, /当前代理 · 本机配置/);
    await act(async () => row("cursor").querySelector("form").dispatchEvent(
      new window.Event("submit", { bubbles: true, cancelable: true })));
    await act(async () => completeSave());
    const expected = ["cursor", {
      mode: "direct", proxy_url: undefined, expected_revision: "cursor", accept_replace_http_proxy_keys: true,
    }];
    assert.deepEqual(writes, [expected, expected]);
    assert.match(row("cursor").textContent, /当前代理 · 无配置.*已保存/);
    await act(async () => terminal("cursor").click());
    assert.equal(row("cursor").querySelector("header h3").textContent, "Cursor 终端");
    assert.deepEqual(terminals.at(-1), ["start", { agent_id: "cursor" }]);

    await act(async () => row("cursor").querySelector('[aria-label="关闭 Cursor 设置"]').click());
    await click("agy", "开始设置");
    assert.match(row("agy").querySelector("dialog").textContent, /第 1 步/);
    await click("agy", "安装");
    assert.match(row("agy").textContent, /正在下载/);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 550)); completeInstall(); });
    assert.match(row("agy").textContent, /已安装.*安装完成/);
    assert.doesNotMatch(row("agy").querySelector("dialog").textContent, /登录状态/);
    const member = segment("agy", "会员桥接");
    assert.equal(member.disabled, false);
    assert.equal(member.hasAttribute("aria-describedby"), false);
    assert.doesNotMatch(row("agy").querySelector("dialog").textContent, /版本|已通过会员桥接验证/);
    assert.equal(segment("agy", "无配置").checked, true);
    assert.equal(address("codex").placeholder, "http://127.0.0.1:7890");
    assert.equal(segment("codex", "本机配置").checked, true);
    assert.equal(reads.filter(agent => agent === "codex").length, 1);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    delete global.window;
    delete global.document;
    delete global.IS_REACT_ACT_ENVIRONMENT;
  }
});

test("configuration reads distinguish loading, failure, unknown, and legacy local", async () => {
  const dom = new JSDOM('<div id="root"></div>');
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  global.window = dom.window;
  global.document = dom.window.document;
  global.IS_REACT_ACT_ENVIRONMENT = true;
  const { act } = React;
  const root = require("react-dom/client").createRoot(document.getElementById("root"));
  const Panel = loadPanel();
  let completeRead;
  const config = { configured_mode: "legacy", effective_mode: "unknown", revision: "fixture",
    supported_modes: ["member", "local", "direct"], eligibility: "eligible",
    bridge_supported: true, bridge_state: "configured" };
  const api = {
    list: async () => reply({ agents: [{ agent_id: "claude", available: true }] }),
    getConfig: () => new Promise(resolve => { completeRead = resolve; }),
    updateConfig: () => assert.fail("reads must not write configuration"),
    login: () => assert.fail("a legacy Core must not start Claude"),
  };
  const modal = () => document.querySelector("dialog[open]");
  const refresh = () => [...modal().querySelectorAll("button")].find(node => node.textContent === "刷新配置");
  try {
    await act(async () => root.render(React.createElement(Panel, { api })));
    await act(async () => document.querySelector('[aria-label="配置 Claude"]').click());
    assert.match(modal().querySelector('[role="status"]').textContent, /正在读取/);
    assert.equal(modal().querySelector('[role="radiogroup"]'), null);
    await act(async () => completeRead({ ok: false, error: "control_unavailable" }));
    assert.match(modal().querySelector('[role="alert"]').textContent, /不支持 Coding Agent 管理/);
    assert.equal(modal().querySelector('[role="radiogroup"]'), null);
    await act(async () => refresh().click());
    await act(async () => completeRead(reply({ ...config, display_mode: null, conflicts: ["native_all_proxy"] })));
    assert.equal(modal().querySelector('input:checked'), null);
    assert.match(modal().textContent, /无法确定当前代理档位.*ALL_PROXY/);
    await act(async () => refresh().click());
    await act(async () => completeRead(reply({ ...config, display_mode: "local", proxy_url: "http://fixture:80" })));
    assert.equal(modal().querySelector('input:checked').value, "local");
    assert.equal(modal().querySelector(".coding-agent-address input").value, "http://fixture:80");
    const terminal = modal().querySelector('[aria-label="打开 Claude 终端"]');
    assert.equal(terminal.disabled, true);
    assert.match(terminal.title, /当前 Core 不支持/);
    assert.equal(modal().querySelector('button[type="submit"]').disabled, true);
    await act(async () => modal().querySelector('input:checked').click());
    assert.equal(modal().querySelector('button[type="submit"]').disabled, false);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    delete global.window;
    delete global.document;
    delete global.IS_REACT_ACT_ENVIRONMENT;
  }
});

test("AGY settings only mount the native terminal after an explicit click", async () => {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost:4000" });
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  dom.window.HTMLDialogElement.prototype.close = function () {
    this.open = false;
    this.dispatchEvent(new dom.window.Event("close"));
  };
  global.window = dom.window;
  global.document = dom.window.document;
  global.IS_REACT_ACT_ENVIRONMENT = true;
  const { act } = React;
  const { createRoot } = require("react-dom/client");
  const root = createRoot(document.getElementById("root"));
  const Panel = loadPanel();
  const calls = [];
  let config = { agent_id: "agy", configured_mode: "local", effective_mode: "local",
    proxy_url: "http://fixture.invalid:8080", has_http_proxy: true, revision: "fixture",
    supported_modes: ["direct", "local"], eligibility: "ineligible" };
  let observeBridge;
  const api = {
    list: async () => reply({ agents: [{ agent_id: "agy", available: true, login_supported: true }] }),
    getConfig: async () => reply(config),
    updateConfig: async (_agent, fields) => {
      assert.equal(fields.mode, "direct");
      config = { ...config, configured_mode: "direct", effective_mode: "direct", proxy_url: null, has_http_proxy: false };
      return reply(config);
    },
    checkAgyLogin: () => assert.fail("settings must not check AGY login"),
    login: action => calls.push(action),
    observeBridge: callback => { observeBridge = callback; },
  };
  const modal = () => document.querySelector("dialog");
  const button = label => [...modal().querySelectorAll("button")].find(node =>
    node.textContent === label || node.getAttribute("aria-label") === label);
  const openSettings = () => act(async () => document.querySelector('[aria-label="配置 AGY"]').click());
  try {
    await act(async () => root.render(React.createElement(Panel, { api })));
    await openSettings();
    assert.doesNotMatch(modal().textContent, /登录状态|重新登录/);
    assert.equal(button("打开 AGY 终端").disabled, false);
    assert.equal(modal().querySelector("header h3").nextElementSibling, button("打开 AGY 终端"));
    assert.deepEqual(calls, []);
    await act(async () => button("刷新配置").click());
    await act(async () => modal().querySelector('input[value="direct"]').click());
    assert.equal(button("打开 AGY 终端").disabled, true);
    await act(async () => button("保存").click());
    assert.equal(button("打开 AGY 终端").disabled, false);
    assert.deepEqual(calls, []);
    await act(async () => button("打开 AGY 终端").click());
    assert.ok(document.querySelector('[aria-label="AGY 交互终端"]'));
    assert.equal(modal().querySelector(".agy-bridge-status"), null);
    assert.deepEqual(calls, ["start"]);
    await act(async () => document.querySelector('[aria-label="关闭 AGY 设置"]').click());
    assert.equal(document.querySelector('[aria-label="AGY 交互终端"]'), null);
    assert.deepEqual(calls, ["start", "close"]);
    await openSettings();
    assert.deepEqual(calls, ["start", "close"]);
    config = { ...config, configured_mode: "member", effective_mode: "member",
      eligibility: "eligible", bridge_supported: true, supported_modes: ["member", "local", "direct"] };
    await act(async () => button("刷新配置").click());
    await act(async () => button("打开 AGY 终端").click());
    const status = modal().querySelector(".agy-bridge-status");
    assert.match(status.querySelector("summary").textContent, /检查中/);
    assert.equal(status.nextElementSibling.getAttribute("aria-label"), "关闭 AGY 设置");
    await act(async () => observeBridge({ state: "available", reason: "probe_passed", source: "probe",
      checked_at: 1700000000, sequence: 2 }));
    assert.match(status.querySelector("summary").textContent, /可用/);
    assert.match(status.textContent, /TLS 握手/);
    assert.match(status.textContent, /2023/);
    await act(async () => observeBridge({ state: "unavailable", reason: "tunnel_disconnected", source: "tunnel",
      checked_at: 1700000001, sequence: 1 }));
    assert.match(status.querySelector("summary").textContent, /可用/);
    await act(async () => observeBridge({ state: "unavailable", reason: "tunnel_disconnected", source: "tunnel",
      checked_at: 1700000001, sequence: 3 }));
    assert.match(status.querySelector("summary").textContent, /近期连接失败/);
    assert.match(status.textContent, /隧道异常中断/);
    await act(async () => observeBridge({ state: "unverified", reason: "failure_stale", observed_reason: "tunnel_disconnected",
      source: "tunnel", checked_at: 1700000001, sequence: 4 }));
    assert.match(status.querySelector("summary").textContent, /未验证/);
    assert.match(status.textContent, /上次观察.*隧道异常中断/);
    await act(async () => observeBridge({ state: "unverified", reason: "relay_ready", source: "relay_ready",
      target: "cloudcode-pa.googleapis.com", sequence: 5 }));
    assert.match(status.textContent, /目标 TLS 尚未重新验证/);
    await act(async () => observeBridge({ state: "unverified", reason: "probe_stale", source: "probe",
      open_target_tunnels: 1, open_other_tunnels: 2, sequence: 6 }));
    assert.match(status.querySelector("summary").textContent, /有已建立隧道/);
    assert.match(status.textContent, /预检目标 1 条 · 其他目标 2 条/);
    assert.match(status.textContent, /无法确认属于此终端/);
    await act(async () => observeBridge({ state: "unverified", reason: "probe_stale", source: "probe",
      open_target_tunnels: 0, open_other_tunnels: 2, sequence: 7 }));
    assert.match(status.querySelector("summary").textContent, /其他目标有隧道/);
    await act(async () => observeBridge({ state: "unverified", reason: "probe_stale", source: "probe",
      open_target_tunnels: 0, open_other_tunnels: 0, sequence: 8 }));
    assert.match(status.querySelector("summary").textContent, /未验证/);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    delete global.window;
    delete global.document;
    delete global.IS_REACT_ACT_ENVIRONMENT;
  }
});

test("bridge options distinguish unsupported platform, unconfigured service and non-membership", async () => {
  const { modeOptions, configRequest, bridgeEligibilityHint } = await import("../src/lib/codingAgentPresentation.mjs");
  const config = { supported_modes: ["local", "direct"], eligibility: "eligible",
    bridge_supported: false, bridge_unsupported_reason: "platform", revision: "local-revision" };
  assert.deepEqual(modeOptions(config)[0], {
    value: "member", label: "会员桥接", disabled: true, reason: "此 CLI 在当前平台尚未开放会员桥接，可选择本机配置或无配置。",
  });
  const unconfigured = { ...config, bridge_supported: true, bridge_state: "unconfigured",
    supported_modes: ["member", "local", "direct"] };
  assert.match(modeOptions(unconfigured)[0].reason, /服务尚未配置/);
  for (const [bridge_unsupported_reason, message] of [
    ["cli_missing", /未找到 Antigravity CLI.*安装及 Core 的 PATH/],
    ["transport", /缺少.*传输支持/],
    ["sandbox_unavailable", /缺少.*系统沙箱/],
    ["cli_version_unavailable", /未能读取 Antigravity CLI 版本/],
    ["agent_unsupported", /尚无通过会员桥接验证的构建/],
    ["unknown-to-this-desktop", /未报告具体/],
  ]) {
    assert.match(modeOptions({ ...config, bridge_unsupported_reason }, "Antigravity CLI")[0].reason, message);
  }
  const versionGate = { ...config, bridge_unsupported_reason: "cli_build" };
  assert.equal(modeOptions({ ...versionGate, cli_version: "0.172.1" }, "Codex CLI")[0].reason,
    "Codex CLI 0.172.1 尚未经过会员桥接验证，暂不可选。");
  for (const cli_version of [undefined, "/private/user/path"]) {
    const option = modeOptions({ ...versionGate, cli_version }, "Codex CLI")[0];
    assert.equal(option.reason, "当前 Codex CLI 构建尚未经过会员桥接验证，暂不可选。");
  }
  assert.match(bridgeEligibilityHint("signed_out"), /先登录 Flops/);
  assert.match(bridgeEligibilityHint("ineligible"), /没有会员桥接资格/);
  assert.match(bridgeEligibilityHint("unknown"), /联网后刷新/);
  assert.equal(modeOptions({ ...unconfigured, bridge_state: "configured", bridge_enforcement: "process_proxy" })[0].disabled, false);
  for (const eligibility of ["ineligible", "signed_out", "unknown"]) {
    assert.deepEqual(modeOptions({ ...unconfigured, eligibility }).map(option => option.value), ["local", "direct"]);
  }
  assert.deepEqual(configRequest(config, "local", " http://127.0.0.1:7890 ", false), {
    mode: "local", proxy_url: "http://127.0.0.1:7890", expected_revision: "local-revision",
    accept_replace_http_proxy_keys: false,
  });
});

test("Windows coding-agent IPC uses the authenticated Core helper", async () => {
  const childProcess = require("node:child_process");
  const originalExec = childProcess.execFile;
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const modulePath = require.resolve("../main/portForwardControl");
  const calls = [];
  childProcess.execFile = (exe, args, options, done) => {
    const invocation = { exe, args, options };
    calls.push(invocation);
    if (!args.includes("--coding-agent-control-stdin")) {
      done(null, JSON.stringify(reply({ agents: [] })));
    }
    return { stdin: {
      on() {},
      end(body) {
        invocation.stdin = JSON.parse(body);
        done(null, JSON.stringify(reply({ written: 12 })));
      },
    } };
  };
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  delete require.cache[modulePath];
  try {
    const { requestCodingAgent } = require(modulePath);
    const target = { command: "flops-core.exe", args: [], cwd: "C:\\Flops" };
    assert.equal((await requestCodingAgent({ op: "coding_agents.list", control_namespace: "portfwd" }, 2000, target)).ok, true);
    assert.equal((await requestCodingAgent({ op: "export" }, 2000, target)).ok, false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].exe, target.command);
    assert.deepEqual(calls[0].args, ["--coding-agent-control", '{"op":"coding_agents.list"}']);
    const login = { op: "coding_agents.login_exchange", login_id: "test-id", cols: 80, rows: 25,
      text: Buffer.from("fixture-code").toString("base64") };
    assert.equal((await requestCodingAgent(login, 2000, target)).result.written, 12);
    assert.deepEqual(calls[1].args, ["--coding-agent-control-stdin"]);
    assert.deepEqual(calls[1].stdin, login);
    const verify = { op: "coding_agents.verify_egress", agent_id: "agy", fresh: true };
    assert.equal((await requestCodingAgent({ ...verify, host: "ignored.example" }, 10000, target)).ok, true);
    assert.deepEqual(calls[2].args, ["--coding-agent-control", JSON.stringify(verify)]);
    const start = { op: "coding_agents.login_start_agent", login_id: "test-id", agent_id: "claude" };
    assert.equal((await requestCodingAgent({ ...start, executable: "ignored" }, 2000, target)).ok, true);
    assert.deepEqual(calls[3].args, ["--coding-agent-control-stdin"]);
    assert.deepEqual(calls[3].stdin, start);
    const summary = { op: "coding_agents.diagnostic_summary" };
    assert.equal((await requestCodingAgent(summary, 10000, target)).ok, true);
    assert.deepEqual(calls[4].args, ["--coding-agent-control", JSON.stringify(summary)]);
  } finally {
    childProcess.execFile = originalExec;
    Object.defineProperty(process, "platform", platform);
    delete require.cache[modulePath];
  }
});
