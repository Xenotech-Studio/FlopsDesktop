const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const babel = require("@babel/core");
const { JSDOM } = require("jsdom");
const dom = new JSDOM('<main id="root"></main>', { url: "http://localhost/" });
global.window = dom.window;
global.document = dom.window.document;
global.navigator = dom.window.navigator;
global.Node = dom.window.Node;
global.Element = dom.window.Element;
global.HTMLElement = dom.window.HTMLElement;
global.HTMLInputElement = dom.window.HTMLInputElement;
global.Event = dom.window.Event;
global.MouseEvent = dom.window.MouseEvent;
global.KeyboardEvent = dom.window.KeyboardEvent;
global.IS_REACT_ACT_ENVIRONMENT = true;

const React = require("react");
const { act } = React;
const { createRoot } = require("react-dom/client");

const base = path.resolve(__dirname, "..");
const tick = () => new Promise((r) => setTimeout(r, 0));

function loadDesktopComponents({ escClaims }) {
  const cache = new Map();

  function load(file) {
    if (file.endsWith(".css")) return {};
    if (file.endsWith("/lib/escClaimRegistry.js")) {
      return {
        useEscClaim(active) {
          React.useEffect(() => {
            if (!active) return undefined;
            escClaims.active += 1;
            escClaims.events.push("acquire");
            return () => {
              escClaims.active -= 1;
              escClaims.events.push("release");
            };
          }, [active]);
        },
      };
    }
    if (file.endsWith("/lib/clientCompat.js")) {
      return {
        fetchDesktopApi: async () => {
          throw new Error("unexpected fetchDesktopApi call");
        },
      };
    }
    if (file.endsWith("/utils/userTime.js")) {
      return {
        formatUserDateTime(value) {
          return value ? `FMT(${value})` : "";
        },
      };
    }
    if (file.endsWith("/components/ExecuterTab.jsx")) {
      return {
        __esModule: true,
        default: function MockExecuterTab({ executorWorkspaceRoot, runtimeUp }) {
          return React.createElement(
            "div",
            { "data-testid": "local-executor-tab" },
            `LOCAL_EXECUTOR:${runtimeUp ? "up" : "down"}:${executorWorkspaceRoot || ""}`,
          );
        },
      };
    }
    // Stub unrelated SettingsTab sub-panels so SettingsTab mounts cleanly in isolation
    if (
      /\/components\/(NetworkSettings|XResearchSettings|OAuthProviderModal|ModelPicker|ModelCapabilityIcons|ModelTooltip|ShortcutSettings|UsageStatsPanel|SettingsSkillsHub|DictationDuckingSettings|ComposerPerfDiagSettings)\.jsx$/.test(
        file,
      ) ||
      /\/components\/userAuth\/(EditProfileModal|ChangePasswordModal|AccountSecurityModal)\.jsx$/.test(file)
    ) {
      return { __esModule: true, default: () => null };
    }
    if (file.endsWith("/hooks/useAgentMemory.js")) {
      const emptyRes = { value: "", max: 100, status: "ready", error: "", retry: () => {} };
      return {
        __esModule: true,
        default: () => ({
          resources: {
            soul: emptyRes,
            long: emptyRes,
            recent: emptyRes,
            day: emptyRes,
            profile: { value: { display_name: "", call_name: "" }, status: "ready" },
          },
          dayDate: "2026-11-23",
          saving: false,
          saved: false,
          hasChanges: false,
          save: () => {},
          reset: () => {},
          switchDay: () => {},
        }),
      };
    }
    if (file.endsWith("/lib/localSettings.js")) {
      return { CLEARABLE_NAMESPACES: [] };
    }

    if (cache.has(file)) return cache.get(file).exports;
    const mod = { exports: {} };
    cache.set(file, mod);
    const code = babel.transformSync(fs.readFileSync(file, "utf8"), {
      filename: file,
      babelrc: false,
      configFile: false,
      presets: [
        [require.resolve("@babel/preset-env"), { targets: { node: "current" } }],
        [require.resolve("@babel/preset-react"), { runtime: "automatic" }],
      ],
    }).code;
    vm.runInNewContext(code, {
      module: mod,
      exports: mod.exports,
      window: global.window,
      document: global.document,
      Node: global.window.Node,
      console,
      URL,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      require: (name) => {
        if (name.startsWith(".")) {
          return load(path.resolve(path.dirname(file), name));
        }
        return require(name);
      },
    });
    return mod.exports;
  }

  return {
    DeviceManagementPanel: load(path.join(base, "src/components/DeviceManagementPanel.jsx")).default,
    SettingsTab: load(path.join(base, "src/components/SettingsTab.jsx")).default,
  };
}

function makeFixtureDevices() {
  return [
    {
      device_id: "dev-local",
      device_name: "MacBook Pro",
      online: true,
      shared: false,
      core_version: "0.2.50",
      last_heartbeat_at: "2026-11-23T04:00:00Z",
      workspace_root: "/Users/steven/work",
      shared_with: [{ user_id: "alice", granted_at: "2026-11-22T02:00:00Z" }],
      capabilities: ["executor.command.exec", "executor.skills.install"],
      workspace_skills: [
        { skill_slug: "qa-bot", description: "QA helper", skill_md_relative: ".flops/skills/qa-bot/SKILL.md" },
      ],
    },
    {
      device_id: "dev-offline",
      device_name: "Linux Box",
      online: false,
      shared: false,
      core_version: "0.2.49",
      last_heartbeat_at: "2026-11-21T10:00:00Z",
      workspace_root: "/home/steven",
      shared_with: [],
      capabilities: ["executor.files.list"],
      workspace_skills: [],
    },
    {
      device_id: "owner9:dev-gpu",
      device_name: "Team Mac · shared",
      online: true,
      shared: true,
      owner_user_id: "owner9",
      key_custody_notice: "共享提示：机器主人 owner9 可见输出。",
      core_version: "0.2.50",
      last_heartbeat_at: "2026-11-23T04:05:00Z",
      workspace_root: "/srv/gpu",
      capabilities: ["executor.command.exec"],
      workspace_skills: [],
    },
  ];
}

function createCoreApi(initialDevices = makeFixtureDevices()) {
  let devices = structuredClone(initialDevices);
  const calls = [];
  return {
    calls,
    setDevices(next) {
      devices = structuredClone(next);
    },
    getDevices() {
      return devices;
    },
    coreApi: {
      localExecutorDevices: async () => {
        calls.push({ op: "devices" });
        return { devices: structuredClone(devices) };
      },
      localExecutorShares: async ({ deviceId }) => {
        calls.push({ op: "shares", deviceId });
        const target = devices.find((d) => d.device_id === deviceId);
        return { ok: true, device_id: deviceId, grantees: structuredClone(target?.shared_with || []) };
      },
      localExecutorShareGrant: async ({ deviceId, userId }) => {
        calls.push({ op: "grant", deviceId, userId });
        const target = devices.find((d) => d.device_id === deviceId);
        if (!target) throw new Error("device not found");
        if (target.shared) throw new Error("shared devices cannot be re-shared");
        if (userId === "unknown-u") throw new Error("user not found");
        const rec = { user_id: userId, granted_at: "2026-11-23T05:00:00Z" };
        if (!target.shared_with.some((g) => g.user_id === userId)) {
          target.shared_with.push(rec);
        }
        return { ok: true, device_id: deviceId, grantee: rec };
      },
      localExecutorShareRevoke: async ({ deviceId, userId }) => {
        calls.push({ op: "revoke", deviceId, userId });
        const target = devices.find((d) => d.device_id === deviceId);
        if (!target) throw new Error("device not found");
        target.shared_with = target.shared_with.filter((g) => g.user_id !== userId);
        return { ok: true, device_id: deviceId, revoked: true };
      },
    },
  };
}

async function setInputValue(w, el, value) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, "value").set.call(el, value);
    el.dispatchEvent(new w.Event("input", { bubbles: true }));
    el.dispatchEvent(new w.Event("change", { bubbles: true }));
    await tick();
  });
}

test("Desktop SettingsTab adds 设备管理 tab and leaves local Executor config intact", async (t) => {
  document.body.innerHTML = '<main id="root"></main>';
  const escClaims = { active: 0, events: [] };
  const { SettingsTab } = loadDesktopComponents({ escClaims });
  const root = createRoot(document.getElementById("root"));
  const { coreApi } = createCoreApi();
  const sectionChanges = [];
  const runtimeSnapshot = { device: { device_id: "dev-local", device_name: "MacBook Pro" } };
  const runtimeInfoStore = {
    subscribe: () => () => {},
    getSnapshot: () => runtimeSnapshot,
  };

  t.after(async () => {
    await act(async () => root.unmount());
    document.body.innerHTML = "";
  });

  const renderSection = (activeSection) =>
    act(async () => {
      root.render(
        React.createElement(SettingsTab, {
          coreApi,
          activeSection,
          onSectionChange: (sec) => sectionChanges.push(sec),
          runtimeInfoStore,
          runtimeUp: true,
          executorWorkspaceRoot: "/Users/steven/work",
          session: { user_id: "steven", device_id: "dev-local" },
        }),
      );
      await tick();
    });

  await renderSection("devices");
  const navLabels = [...document.querySelectorAll(".settings-sidebar-item-label")].map((el) => el.textContent.trim());
  assert.ok(navLabels.includes("设备管理"));
  assert.ok(!navLabels.includes("执行端管理"));
  assert.equal(document.querySelector(".settings-main-section-heading").textContent.trim(), "设备管理");
  assert.ok(document.querySelector(".settings-main--devices"));
  assert.equal(document.querySelectorAll("button.dm-card").length, 3);

  // Switch to Executor tab: local ExecuterTab untouched, redirect button leads to devices
  await renderSection("executor");
  assert.equal(document.querySelector('[data-testid="local-executor-tab"]').textContent, "LOCAL_EXECUTOR:up:/Users/steven/work");
  const goBtn = [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "前往设备管理");
  assert.ok(goBtn);
  await act(async () => {
    goBtn.click();
    await tick();
  });
  assert.deepEqual(sectionChanges, ["devices"]);
});

test("Desktop DeviceManagementPanel: card click -> modal close, Esc claim, keyboard trap, rename, shares, shared/offline states", async (t) => {
  document.body.innerHTML = '<main id="root"></main>';
  const escClaims = { active: 0, events: [] };
  const { DeviceManagementPanel } = loadDesktopComponents({ escClaims });
  const root = createRoot(document.getElementById("root"));
  const api = createCoreApi();
  const renames = [];
  let runtimeRefreshCount = 0;

  t.after(async () => {
    await act(async () => root.unmount());
    document.body.innerHTML = "";
  });

  await act(async () => {
    root.render(
      React.createElement(DeviceManagementPanel, {
        coreApi: api.coreApi,
        runtimeUp: true,
        localDeviceId: "dev-local",
        pollIntervalMs: 0,
        onRefreshRuntimeInfo: () => {
          runtimeRefreshCount += 1;
        },
        renameDevice: async (deviceId, nextName) => {
          renames.push({ deviceId, nextName });
          const target = api.getDevices().find((d) => d.device_id === deviceId);
          target.device_name = nextName;
          return nextName;
        },
      }),
    );
    await tick();
  });

  const findCard = (text) =>
    [...document.querySelectorAll("button.dm-card")].find((b) => b.textContent.includes(text));
  const dialog = () => document.querySelector('[role="dialog"]');
  const backdrop = () => document.querySelector(".dm-modal-backdrop");

  // Shared device strips duplicate " · shared" suffix and shows explicit shared badge
  const sharedCard = findCard("Team Mac");
  assert.ok(sharedCard);
  assert.doesNotMatch(sharedCard.querySelector(".dm-card-name").textContent, /· shared/);
  assert.match(sharedCard.textContent, /shared/);
  assert.match(sharedCard.textContent, /只读共享/);

  // Open owned online local device
  const localCard = findCard("MacBook Pro");
  assert.match(localCard.textContent, /已共享 1/);
  await act(async () => {
    localCard.click();
    await tick();
  });
  assert.ok(dialog());
  assert.equal(escClaims.active, 1);
  assert.equal(document.activeElement, dialog());

  // Tab wraps inside modal
  const focusables = [...dialog().querySelectorAll("button:not(:disabled), input:not(:disabled)")];
  focusables.at(-1).focus();
  await act(async () => {
    document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    await tick();
  });
  assert.equal(document.activeElement, focusables[0]);

  // Rename local device -> calls renameDevice + onRefreshRuntimeInfo + updates card
  const nameInput = dialog().querySelector('input[aria-label="设备名"]');
  await setInputValue(dom.window, nameInput, "Steven-Workstation");
  const saveBtn = [...dialog().querySelectorAll("button")].find((b) => b.textContent.trim() === "保存");
  assert.ok(saveBtn, "save button should exist");
  assert.equal(saveBtn.disabled, false, `save button should be enabled, input value=${nameInput.value}`);
  await act(async () => {
    saveBtn.click();
    await tick();
  });
  assert.deepEqual(renames, [{ deviceId: "dev-local", nextName: "Steven-Workstation" }]);
  assert.equal(runtimeRefreshCount, 1);
  assert.match(dialog().textContent, /设备名已更新/);
  assert.ok(findCard("Steven-Workstation"));

  // Grant share via Enter key -> updates both modal list and card count
  const shareInput = dialog().querySelector('input[aria-label="被授权账号 ID"]');
  await setInputValue(dom.window, shareInput, "bob");
  await act(async () => {
    shareInput.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await tick();
  });
  assert.match(dialog().textContent, /已授权给 bob/);
  assert.match(dialog().querySelector(".dm-share-list").textContent, /bob/);
  assert.match(findCard("Steven-Workstation").textContent, /已共享 2/);

  // Unknown grantee error
  await setInputValue(dom.window, shareInput, "unknown-u");
  const grantBtn = [...dialog().querySelectorAll("button")].find((b) => b.textContent.trim() === "授权");
  await act(async () => {
    grantBtn.click();
    await tick();
  });
  assert.match(dialog().querySelector('[role="alert"]').textContent, /找不到该账号/);

  // Revoke alice -> updates modal list and card count back to 1
  const aliceRow = [...dialog().querySelectorAll(".dm-share-row")].find((r) => r.textContent.includes("alice"));
  assert.ok(aliceRow);
  await act(async () => {
    aliceRow.querySelector("button").click();
    await tick();
  });
  assert.match(dialog().textContent, /已撤回 alice 的授权/);
  assert.doesNotMatch(dialog().querySelector(".dm-share-list").textContent, /alice/);
  assert.match(findCard("Steven-Workstation").textContent, /已共享 1/);

  // Drag from inside modal onto backdrop must NOT close
  await act(async () => {
    dialog().dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true }));
    backdrop().dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    await tick();
  });
  assert.ok(dialog());

  // Escape closes modal, releases Esc claim, restores focus to card
  await act(async () => {
    document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await tick();
  });
  assert.equal(dialog(), null);
  assert.equal(escClaims.active, 0);
  assert.equal(document.activeElement, findCard("Steven-Workstation"));

  // Open shared device -> cannot rename or re-share; shows custody notice; backdrop click closes
  await act(async () => {
    sharedCard.click();
    await tick();
  });
  assert.equal(dialog().querySelector('input[aria-label="设备名"]'), null);
  assert.equal(dialog().querySelector('input[aria-label="被授权账号 ID"]'), null);
  assert.equal(
    [...dialog().querySelectorAll("button")].some((b) => ["授权", "撤回", "保存"].includes(b.textContent.trim())),
    false,
  );
  assert.match(dialog().textContent, /不可再转授给其他账号/);
  assert.match(dialog().querySelector('[role="note"]').textContent, /机器主人 owner9 可见输出/);
  await act(async () => {
    backdrop().dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true }));
    backdrop().dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    await tick();
  });
  assert.equal(dialog(), null);

  // Open offline owned device -> cannot rename, can still share, close via × button
  const offlineCard = findCard("Linux Box");
  assert.ok(offlineCard.classList.contains("is-offline"));
  await act(async () => {
    offlineCard.click();
    await tick();
  });
  assert.equal(dialog().querySelector('input[aria-label="设备名"]'), null);
  assert.match(dialog().textContent, /设备当前离线，暂不支持改名/);
  assert.ok(dialog().querySelector('input[aria-label="被授权账号 ID"]'));
  await act(async () => {
    dialog().querySelector('button[aria-label="关闭弹窗"]').click();
    await tick();
  });
  assert.equal(dialog(), null);
});

test("Desktop DeviceManagementPanel does not wake stopped Core when runtimeUp is false", async (t) => {
  document.body.innerHTML = '<main id="root"></main>';
  const escClaims = { active: 0, events: [] };
  const { DeviceManagementPanel } = loadDesktopComponents({ escClaims });
  const root = createRoot(document.getElementById("root"));
  const api = createCoreApi();
  let wentToExecutor = 0;

  t.after(async () => {
    await act(async () => root.unmount());
    document.body.innerHTML = "";
  });

  await act(async () => {
    root.render(
      React.createElement(DeviceManagementPanel, {
        coreApi: api.coreApi,
        runtimeUp: false,
        pollIntervalMs: 0,
        onGoToExecutorTab: () => {
          wentToExecutor += 1;
        },
      }),
    );
    await tick();
  });

  assert.equal(api.calls.length, 0);
  assert.match(document.body.textContent, /本机 Core 当前未运行/);
  const btn = [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "前往 Executor");
  assert.ok(btn);
  await act(async () => {
    btn.click();
    await tick();
  });
  assert.equal(wentToExecutor, 1);
});
