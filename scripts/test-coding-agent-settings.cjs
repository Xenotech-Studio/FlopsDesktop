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
  component._compile(transformSync(fs.readFileSync(filename, "utf8"), {
    babelrc: false,
    configFile: false,
    presets: ["@babel/preset-react"],
    plugins: ["@babel/plugin-transform-modules-commonjs"],
  }).code, filename);
  return component.exports.default;
}

const reply = result => ({ ok: true, result });

test("agent settings preserve disabled member choice, confirm replacement and show install progress", async () => {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost:4000" });
  global.window = dom.window;
  global.document = dom.window.document;
  global.IS_REACT_ACT_ENVIRONMENT = true;
  const { act } = React;
  const { createRoot } = require("react-dom/client");
  const root = createRoot(document.getElementById("root"));
  const Panel = loadPanel();
  const writes = [];
  let installed = false;
  let installJob;
  const api = {
    list: async () => reply({ agents: [
      { agent_id: "agy", label: "Antigravity CLI", available: installed, install_supported: true },
      { agent_id: "cursor", label: "Cursor CLI", available: true, install_supported: true },
    ] }),
    getConfig: async agent_id => reply({
      agent_id, revision: "r1", configured_mode: agent_id === "agy" ? "member" : "local",
      supported_modes: ["local", "direct"], has_http_proxy: agent_id === "cursor",
      proxy_url: agent_id === "cursor" ? "http://proxy:8080" : null, conflicts: [],
      eligibility: agent_id === "agy" ? "unknown" : "ineligible",
      effective_mode: agent_id === "agy" ? "blocked" : "local",
    }),
    updateConfig: async (agent, data) => {
      writes.push([agent, data]);
      return reply({
        agent_id: agent, revision: "r2", configured_mode: data.mode, supported_modes: ["local", "direct"],
        conflicts: [], eligibility: "ineligible", effective_mode: "direct",
      });
    },
    startInstall: async (agent, data) => {
      assert.equal(agent, "agy");
      assert.match(data.idempotency_key, /^[a-f0-9-]{36}$/);
      return reply({ job_id: "job", state: "running", phase: "downloading" });
    },
    installStatus: job => new Promise(resolve => {
      assert.equal(job, "job");
      installJob = () => { installed = true; resolve(reply({ job_id: job, state: "succeeded", phase: "complete" })); };
    }),
  };

  const select = (element, value) => {
    element.value = value;
    element.dispatchEvent(new window.Event("change", { bubbles: true }));
  };
  const click = element => element.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  const selectMode = () => document.querySelectorAll("select")[1];

  try {
    await act(async () => root.render(React.createElement(Panel, { api })));
    assert.equal(selectMode().value, "member");
    assert.equal(selectMode().selectedOptions[0].disabled, true);
    assert.match(document.body.textContent, /无法确认/);
    assert.equal(document.querySelector("input"), null);
    await act(async () => click([...document.querySelectorAll("button")].find(button => button.textContent.startsWith("安装 "))));
    assert.match(document.querySelector('[role="status"]').textContent, /下载/);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 500)); installJob(); });
    assert.match(document.body.textContent, /安装完成/);
    assert.doesNotMatch(document.querySelector("select").selectedOptions[0].textContent, /未安装/);

    await act(async () => select(document.querySelector("select"), "cursor"));
    assert.equal(selectMode().options.length, 2);
    const proxyInput = document.querySelector('input:not([type="checkbox"])');
    assert.equal(proxyInput.value, "http://proxy:8080");
    await act(async () => select(selectMode(), "direct"));
    assert.equal(document.querySelector('input:not([type="checkbox"])'), null);
    assert.equal(document.querySelector('button[type="submit"]').disabled, true);
    await act(async () => document.querySelector('input[type="checkbox"]').click());
    assert.equal(document.querySelector('button[type="submit"]').disabled, false);
    await act(async () => {
      document.querySelector("form").dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    });
    assert.deepEqual(writes, [["cursor", {
      mode: "direct", proxy_url: undefined, expected_revision: "r1", accept_replace_http_proxy_keys: true,
    }]]);
    assert.match(document.body.textContent, /已保存/);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    delete global.window;
    delete global.document;
    delete global.IS_REACT_ACT_ENVIRONMENT;
  }
});

test("Windows coding-agent IPC uses the authenticated Core helper", async () => {
  const childProcess = require("node:child_process");
  const originalExec = childProcess.execFile;
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const modulePath = require.resolve("../main/portForwardControl");
  const calls = [];
  childProcess.execFile = (exe, args, options, done) => {
    calls.push({ exe, args, options });
    done(null, JSON.stringify(reply({ agents: [] })));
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
  } finally {
    childProcess.execFile = originalExec;
    Object.defineProperty(process, "platform", platform);
    delete require.cache[modulePath];
  }
});
