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
global.CompositionEvent = dom.window.CompositionEvent;
global.IS_REACT_ACT_ENVIRONMENT = true;

const React = require("react");
const { act } = React;
const { createRoot } = require("react-dom/client");

const base = path.resolve(__dirname, "..");
const tick = () => new Promise((r) => setTimeout(r, 0));

function loadDesktopComponents({ escClaims, fetchDesktopApiImpl } = {}) {
  const cache = new Map();

  function load(file) {
    if (file.endsWith(".css")) return {};
    if (file.endsWith("/flops-chat-ui")) {
      const dm = load(path.join(file, "DeviceManagementView.jsx"));
      return {
        DeviceManagementView: dm.default,
        DeviceShareModal: dm.DeviceShareModal,
        useTopBarWidgets: () => null,
        midGenerationModifierLabel: () => "Ctrl",
      };
    }
    if (file.endsWith("/flowtaskCoreInit.js")) {
      return {
        peekUserInfo: () => null,
        requestUserInfo: (id, callback) => callback(id === "owner9" ? { nickname: "设备主人" } : null),
      };
    }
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
        fetchDesktopApi: async (reqPath, init) => {
          if (typeof fetchDesktopApiImpl === "function") {
            return fetchDesktopApiImpl(reqPath, init);
          }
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
      device_id: "dev-gpu@shared:owner9",
      raw_device_id: "dev-gpu",
      device_name: "Team Mac · shared",
      owner_device_name: "Team Mac",
      personal_device_name: "",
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

test("Desktop SettingsTab adds 设备管理 tab with shared Web-aligned cards and leaves Executor intact", async (t) => {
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
  assert.equal(document.querySelectorAll(".device-card").length, 3);

  await renderSection("executor");
  assert.equal(
    document.querySelector('[data-testid="local-executor-tab"]').textContent,
    "LOCAL_EXECUTOR:up:/Users/steven/work",
  );
  const goBtn = [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "前往设备管理");
  assert.ok(goBtn);
  await act(async () => {
    goBtn.click();
    await tick();
  });
  assert.deepEqual(sectionChanges, ["devices"]);
});

test("Desktop DeviceManagementPanel: card body does not open modal; inline rename & details stay; share row opens dedicated share modal", async (t) => {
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
    [...document.querySelectorAll(".device-card")].find((c) => c.textContent.includes(text));
  const dialog = () => document.querySelector('[role="dialog"]');
  const backdrop = () => document.querySelector(".device-share-modal-backdrop");

  // Shared card strips duplicate " · shared" suffix, shows owner nickname and risk help, allows personal note edit, and has NO share row
  const sharedCard = findCard("Team Mac");
  assert.ok(sharedCard);
  assert.doesNotMatch(sharedCard.querySelector(".device-card-name").textContent, /· shared/);
  assert.match(sharedCard.textContent, /shared/);
  assert.equal(sharedCard.querySelector(".device-shared-source-label").textContent, "共享自设备主人");
  assert.equal(document.querySelector('[role="tooltip"]'), null);
  const riskHelp = sharedCard.querySelector('[role="button"][aria-expanded]');
  assert.ok(riskHelp);
  await act(async () => riskHelp.click());
  assert.equal(document.querySelector('[role="tooltip"]').textContent, "共享提示：机器主人 owner9 可见输出。");
  await act(async () => riskHelp.click());
  assert.equal(document.querySelector('[role="tooltip"]'), null);
  const sharedEditBtn = sharedCard.querySelector(".device-card-name-edit-btn");
  assert.ok(sharedEditBtn);
  assert.equal(sharedEditBtn.getAttribute("aria-label"), "编辑个人备注");
  assert.equal(sharedCard.querySelector(".device-card-name-clear-btn"), null);
  assert.equal(sharedCard.querySelector("button.device-fold-trigger"), null);
  assert.equal(sharedCard.querySelectorAll("details.device-fold").length, 2);

  // Clicking device card body or header does NOT open modal
  const localCard = findCard("MacBook Pro");
  assert.equal(localCard.tagName, "DIV");
  assert.equal(localCard.querySelectorAll("details.device-fold").length, 2);
  await act(async () => {
    localCard.click();
    localCard.querySelector(".device-card-meta-grid").click();
    await tick();
  });
  assert.equal(dialog(), null);

  // Inline rename via Pencil button + Enter works directly on card without modal
  const editBtn = localCard.querySelector(".device-card-name-edit-btn");
  assert.ok(editBtn);
  await act(async () => {
    editBtn.click();
    await tick();
  });
  const inlineInput = localCard.querySelector("input.device-card-name-input");
  assert.ok(inlineInput);
  await setInputValue(dom.window, inlineInput, "Steven-Workstation");
  await act(async () => {
    inlineInput.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await tick();
  });
  assert.deepEqual(renames, [{ deviceId: "dev-local", nextName: "Steven-Workstation" }]);
  assert.equal(runtimeRefreshCount, 1);
  assert.equal(localCard.querySelector(".device-card-name").textContent, "Steven-Workstation");
  assert.equal(dialog(), null);

  // Clicking the 「共享给其他账号」 row opens dedicated share modal
  const shareTrigger = localCard.querySelector("button.device-fold-trigger");
  assert.ok(shareTrigger);
  assert.match(shareTrigger.textContent, /共享给其他账号/);
  assert.equal(shareTrigger.querySelector(".device-fold-summary-count").textContent, "1");

  await act(async () => {
    shareTrigger.click();
    await tick();
  });
  assert.ok(dialog());
  assert.equal(escClaims.active, 1);
  assert.equal(document.activeElement, dialog());
  // Modal is dedicated to sharing: title "<name>’s Sharing", no yellow notice block, non-clickable circle-i info tooltip
  assert.equal(dialog().querySelector(".device-share-modal-title").textContent, "Steven-Workstation’s Sharing");
  assert.equal(dialog().querySelector(".device-share-notice"), null);
  assert.equal(dialog().querySelector('input[aria-label="设备名"]'), null);
  assert.ok(dialog().querySelector('input[aria-label="被授权账号 ID"]'));

  const infoTrigger = dialog().querySelector(".device-share-info-trigger");
  assert.ok(infoTrigger);
  assert.equal(infoTrigger.tagName, "SPAN");
  assert.equal(infoTrigger.getAttribute("role"), null);
  assert.equal(infoTrigger.tabIndex, 0);
  // Hovering info icon opens full verbatim explanation tooltip; clicking it does nothing
  await act(async () => {
    infoTrigger.dispatchEvent(new dom.window.MouseEvent("mouseover", { bubbles: true }));
    infoTrigger.dispatchEvent(new dom.window.MouseEvent("mouseenter", { bubbles: false }));
    infoTrigger.click();
    await tick();
  });
  const hoverTooltip = document.querySelector('[role="tooltip"].device-share-info-tooltip-panel');
  assert.ok(hoverTooltip);
  assert.equal(
    hoverTooltip.textContent,
    "被授权的账号可以像操作自己的设备一样操作这台机器（浏览器能力暂不共享），不能再转授；你可以随时撤回。 共享执行端上运行的命令、文件和输出对机器主人可见；加密对话在这台机器上跑后台任务时，该对话的解密密钥会临时保存在这台机器上（仅该对话，不含账号主密钥），机器主人有能力获取它，也能修改自己设备上已派发任务的输出和完成状态。",
  );
  assert.ok(dialog(), "clicking non-button info icon must not close modal");

  // Keyboard focus opens tooltip with aria-describedby; first Escape closes tooltip without closing modal
  await act(async () => {
    infoTrigger.dispatchEvent(new dom.window.MouseEvent("mouseout", { bubbles: true }));
    infoTrigger.dispatchEvent(new dom.window.MouseEvent("mouseleave", { bubbles: false }));
    infoTrigger.focus();
    await tick();
  });
  const focusTooltipId = infoTrigger.getAttribute("aria-describedby");
  assert.ok(focusTooltipId);
  assert.ok(document.getElementById(focusTooltipId));
  await act(async () => {
    document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await tick();
  });
  assert.ok(dialog(), "Escape on focused info tooltip closes tooltip first, keeping modal open");
  assert.equal(document.querySelector('[role="tooltip"].device-share-info-tooltip-panel'), null);

  // Tab trap wraps inside share modal (includes tabIndex=0 info trigger)
  const focusables = [...dialog().querySelectorAll('button:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])')];
  focusables.at(-1).focus();
  await act(async () => {
    document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    await tick();
  });
  assert.equal(document.activeElement, focusables[0]);
  // Blur info trigger before continuing interactions
  await act(async () => {
    focusables.at(-1).focus();
    await tick();
  });

  // Grant share via Enter -> updates modal list AND card share row count immediately
  const shareInput = dialog().querySelector('input[aria-label="被授权账号 ID"]');
  await setInputValue(dom.window, shareInput, "bob");
  await act(async () => {
    shareInput.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await tick();
  });
  assert.match(dialog().textContent, /已授权给 bob/);
  assert.match(dialog().querySelector(".device-share-list").textContent, /bob/);
  assert.equal(shareTrigger.querySelector(".device-fold-summary-count").textContent, "2");

  // Unknown account error
  await setInputValue(dom.window, shareInput, "unknown-u");
  const grantBtn = [...dialog().querySelectorAll("button")].find((b) => b.textContent.trim() === "授权");
  await act(async () => {
    grantBtn.click();
    await tick();
  });
  assert.match(dialog().querySelector('[role="alert"]').textContent, /找不到该账号/);

  // Revoke alice -> updates modal list AND card count back to 1
  const aliceRow = [...dialog().querySelectorAll(".device-share-row")].find((r) => r.textContent.includes("alice"));
  assert.ok(aliceRow);
  await act(async () => {
    aliceRow.querySelector("button").click();
    await tick();
  });
  assert.match(dialog().textContent, /已撤回 alice 的授权/);
  assert.doesNotMatch(dialog().querySelector(".device-share-list").textContent, /alice/);
  assert.equal(shareTrigger.querySelector(".device-fold-summary-count").textContent, "1");

  // Drag from inside modal onto backdrop must NOT close
  await act(async () => {
    dialog().dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true }));
    backdrop().dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    await tick();
  });
  assert.ok(dialog());

  // Escape closes modal, releases Esc claim, restores focus to share trigger row
  await act(async () => {
    document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await tick();
  });
  assert.equal(dialog(), null);
  assert.equal(escClaims.active, 0);
  assert.equal(document.activeElement, shareTrigger);

  // Offline owned device: cannot inline rename, but clicking its share row opens share modal
  const offlineCard = findCard("Linux Box");
  assert.ok(offlineCard.classList.contains("is-offline"));
  assert.equal(offlineCard.querySelector(".device-card-name-edit-btn"), null);
  const offlineShareTrigger = offlineCard.querySelector("button.device-fold-trigger");
  assert.ok(offlineShareTrigger);
  await act(async () => {
    offlineShareTrigger.click();
    await tick();
  });
  assert.ok(dialog());
  assert.match(dialog().textContent, /offline/);
  assert.ok(dialog().querySelector('input[aria-label="被授权账号 ID"]'));
  await act(async () => {
    backdrop().dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true }));
    backdrop().dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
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

test("Desktop DeviceManagementPanel guards IME composing Enter, keyCode 229, and post-compositionend timing on share & rename inputs", async (t) => {
  document.body.innerHTML = '<main id="root"></main>';
  const escClaims = { active: 0, events: [] };
  const { DeviceManagementPanel } = loadDesktopComponents({ escClaims });
  const root = createRoot(document.getElementById("root"));
  const api = createCoreApi();
  const renames = [];

  t.after(async () => {
    await act(async () => root.unmount());
    document.body.innerHTML = "";
  });

  await act(async () => {
    root.render(
      React.createElement(DeviceManagementPanel, {
        coreApi: api.coreApi,
        runtimeUp: true,
        pollIntervalMs: 0,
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

  const fireKey = async (el, opts = {}) => {
    await act(async () => {
      const ev = new dom.window.KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
        isComposing: Boolean(opts.isComposing),
      });
      if (opts.keyCode != null) {
        Object.defineProperty(ev, "keyCode", { value: opts.keyCode });
      }
      el.dispatchEvent(ev);
      await tick();
    });
  };

  // 1) Inline rename input: composing Enter / keyCode 229 / immediate post-compositionend Enter must NOT submit
  const localCard = [...document.querySelectorAll(".device-card")].find((c) => c.textContent.includes("MacBook Pro"));
  await act(async () => {
    localCard.querySelector(".device-card-name-edit-btn").click();
    await tick();
  });
  const renameInput = localCard.querySelector("input.device-card-name-input");
  await setInputValue(dom.window, renameInput, "中文设备名");

  await fireKey(renameInput, { isComposing: true });
  await fireKey(renameInput, { keyCode: 229 });
  await act(async () => {
    renameInput.dispatchEvent(new dom.window.CompositionEvent("compositionstart", { bubbles: true }));
    await tick();
  });
  await fireKey(renameInput, { isComposing: false });
  await act(async () => {
    renameInput.dispatchEvent(new dom.window.CompositionEvent("compositionend", { bubbles: true, data: "中文设备名" }));
    await tick();
  });
  // Immediate Safari-style Enter right after compositionend -> swallowed
  await fireKey(renameInput, { isComposing: false });
  assert.equal(renames.length, 0);
  assert.ok(localCard.querySelector("input.device-card-name-input"));

  // Next normal Enter submits cleanly
  await fireKey(renameInput, { isComposing: false });
  assert.deepEqual(renames, [{ deviceId: "dev-local", nextName: "中文设备名" }]);

  // 2) Share modal input: composing Enter / keyCode 229 / immediate post-compositionend Enter must NOT grant
  await act(async () => {
    localCard.querySelector("button.device-fold-trigger").click();
    await tick();
  });
  const dialog = () => document.querySelector('[role="dialog"]');
  const shareInput = dialog().querySelector('input[aria-label="被授权账号 ID"]');
  const grantCalls = () => api.calls.filter((c) => c.op === "grant");

  await setInputValue(dom.window, shareInput, "zhangsan");
  await fireKey(shareInput, { isComposing: true });
  await fireKey(shareInput, { keyCode: 229 });
  await act(async () => {
    shareInput.dispatchEvent(new dom.window.CompositionEvent("compositionstart", { bubbles: true }));
    await tick();
  });
  await fireKey(shareInput, { isComposing: false });
  await act(async () => {
    shareInput.dispatchEvent(new dom.window.CompositionEvent("compositionend", { bubbles: true, data: "zhangsan" }));
    await tick();
  });
  await fireKey(shareInput, { isComposing: false });
  assert.equal(grantCalls().length, 0);

  // Subsequent normal Enter grants cleanly
  await fireKey(shareInput, { isComposing: false });
  assert.equal(grantCalls().length, 1);
  assert.equal(grantCalls()[0].userId, "zhangsan");

  // Non-Enter composition end (>50ms ago) does NOT block normal Enter
  await setInputValue(dom.window, shareInput, "lisi");
  await act(async () => {
    shareInput.dispatchEvent(new dom.window.CompositionEvent("compositionstart", { bubbles: true }));
    shareInput.dispatchEvent(new dom.window.CompositionEvent("compositionend", { bubbles: true, data: "lisi" }));
    await new Promise((r) => setTimeout(r, 65));
  });
  await fireKey(shareInput, { isComposing: false });
  assert.equal(grantCalls().length, 2);
  assert.equal(grantCalls()[1].userId, "lisi");

  // Button click still grants normally
  await setInputValue(dom.window, shareInput, "wangwu");
  const grantBtn = [...dialog().querySelectorAll("button")].find((b) => b.textContent.trim() === "授权");
  await act(async () => {
    grantBtn.click();
    await tick();
  });
  assert.equal(grantCalls().length, 3);
  assert.equal(grantCalls()[2].userId, "wangwu");
});

test("Desktop SettingsTab layout wraps heading and sections in .settings-main-inner with full-width devices/agents and centered constrained sections", async (t) => {
  document.body.innerHTML = '<main id="root"></main>';
  const escClaims = { active: 0, events: [] };
  const { SettingsTab } = loadDesktopComponents({ escClaims });
  const root = createRoot(document.getElementById("root"));
  const { coreApi } = createCoreApi();
  const runtimeSnapshot = { device: { device_id: "dev-local", device_name: "MacBook Pro" } };
  const runtimeInfoStore = {
    subscribe: () => () => {},
    getSnapshot: () => runtimeSnapshot,
  };

  t.after(async () => {
    await act(async () => root.unmount());
    document.body.innerHTML = "";
  });

  const allSections = [
    "general",
    "models",
    "usage",
    "agents",
    "deskPet",
    "devices",
    "skills",
    "shortcuts",
    "account",
    "updates",
    "executor",
  ];

  for (const sectionId of allSections) {
    await act(async () => {
      root.render(
        React.createElement(SettingsTab, {
          coreApi,
          activeSection: sectionId,
          onSectionChange: () => {},
          runtimeInfoStore,
          runtimeUp: true,
          executorWorkspaceRoot: "/Users/steven/work",
          session: { user_id: "steven", device_id: "dev-local" },
          startupSetting: { enabled: false, supported: true },
          windowCloseBehavior: { minimizeToTray: true, supported: true },
          quickOpenGlobalShortcut: { accelerator: "CommandOrControl+Shift+Space", enabled: true },
          appIcon: { appIcon: "default" },
          appIconOptions: [{ id: "default", label: "默认" }],
          appearanceMode: "system",
          allowlistSelectedIds: new Set(),
          allowlistProviderKeys: new Set(),
          allowlistProvidersExpanded: {},
          appVersion: "0.2.50",
          updateStatus: "idle",
          versionHistory: [],
          changelogByVersion: {},
        }),
      );
      await tick();
    });

    const main = document.querySelector(".settings-main");
    assert.ok(main, `section ${sectionId} renders .settings-main`);
    assert.equal(main.getAttribute("data-settings-section"), sectionId);
    assert.ok(main.classList.contains(`settings-main--section-${sectionId}`));
    assert.equal(main.classList.contains("settings-main--agents"), sectionId === "agents");
    assert.equal(main.classList.contains("settings-main--devices"), sectionId === "devices");

    const inner = main.querySelector(":scope > .settings-main-inner");
    assert.ok(inner, `section ${sectionId} renders .settings-main-inner directly inside .settings-main`);
    assert.ok(inner.querySelector(":scope > .settings-main-heading-row"), `section ${sectionId} heading is inside .settings-main-inner`);
    assert.ok(inner.querySelector(":scope > .settings-sections"), `section ${sectionId} sections are inside .settings-main-inner`);
  }

  // Verify CSS layout contract in app.css
  const css = fs.readFileSync(path.join(base, "src/app.css"), "utf8");
  const ruleBody = (selectorPattern) => {
    const m = css.match(new RegExp(`${selectorPattern}\\s*\\{([^}]*)\\}`));
    assert.ok(m, `expected CSS rule matching ${selectorPattern}`);
    return m[1];
  };

  assert.match(ruleBody("\\.settings-main"), /overflow-x:\s*hidden/);
  const innerRule = ruleBody("\\.settings-main-inner");
  assert.match(innerRule, /margin-inline:\s*auto/);
  assert.match(innerRule, /max-width:\s*var\(--settings-content-max-width/);

  assert.match(ruleBody("\\.settings-main--agents\\s+\\.settings-main-inner"), /--settings-content-max-width:\s*none/);
  assert.match(ruleBody("\\.settings-main--devices\\s+\\.settings-main-inner"), /--settings-content-max-width:\s*none/);

  for (const constrained of ["general", "models", "usage", "deskPet", "skills", "shortcuts", "account", "updates", "executor"]) {
    assert.match(
      css,
      new RegExp(`\\.settings-main--section-${constrained}\\s+\\.settings-main-inner[\\s\\S]*?--settings-content-max-width:\\s*\\d+px`),
      `section ${constrained} must define an explicit --settings-content-max-width`,
    );
  }

  const sectionsRule = ruleBody("\\.settings-sections");
  assert.match(sectionsRule, /max-width:\s*none/);
  assert.doesNotMatch(sectionsRule, /max-width:\s*600px/);
});

test("Desktop DeviceManagementPanel: shared device personal note edit, clear (button & empty input), offline support, fallback, and 403 error via real PATCH path", async (t) => {
  document.body.innerHTML = '<main id="root"></main>';
  const escClaims = { active: 0, events: [] };
  const patchRequests = [];
  let forceForbidden = false;

  const sharedDevices = [
    {
      device_id: "dev-gpu@shared:owner9",
      raw_device_id: "dev-gpu",
      device_name: "Team Mac · shared",
      owner_device_name: "Team Mac",
      personal_device_name: "",
      online: false,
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
  const api = createCoreApi(sharedDevices);

  const { DeviceManagementPanel } = loadDesktopComponents({
    escClaims,
    fetchDesktopApiImpl: async (reqPath, init) => {
      const body = init?.body ? JSON.parse(init.body) : {};
      patchRequests.push({ reqPath, method: init?.method, body });
      if (forceForbidden) {
        return {
          ok: false,
          status: 403,
          json: async () => ({ detail: "shared device access denied or revoked" }),
        };
      }
      const nextPersonal = String(body.device_name || "").trim();
      const ownerName = "Team Mac";
      const effective = nextPersonal || ownerName;
      const target = api.getDevices()[0];
      target.personal_device_name = nextPersonal;
      target.device_name = `${effective} · shared`;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          device_id: "dev-gpu@shared:owner9",
          device_name: effective,
          personal_device_name: nextPersonal,
          owner_device_name: ownerName,
          shared: true,
        }),
      };
    },
  });

  const root = createRoot(document.getElementById("root"));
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
      }),
    );
    await tick();
  });

  const card = () => document.querySelector('[data-device-id="dev-gpu@shared:owner9"]');
  assert.ok(card());
  assert.equal(card().querySelector(".device-card-name").textContent, "Team Mac");
  assert.equal(card().querySelector(".device-shared-owner-name"), null);
  assert.equal(card().querySelector(".device-card-name-clear-btn"), null);

  // 1) Offline shared device can still edit personal note via Pencil + Enter
  await act(async () => {
    card().querySelector(".device-card-name-edit-btn").click();
    await tick();
  });
  const input1 = card().querySelector('input[aria-label="个人备注"]');
  assert.ok(input1);
  assert.equal(input1.value, "");
  await setInputValue(dom.window, input1, "实验室GPU");
  await act(async () => {
    input1.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await tick();
  });

  assert.equal(patchRequests.length, 1);
  assert.equal(patchRequests[0].method, "PATCH");
  assert.equal(patchRequests[0].reqPath, "/api/local_executor/devices/dev-gpu%40shared%3Aowner9");
  assert.deepEqual(patchRequests[0].body, { device_name: "实验室GPU" });
  assert.equal(runtimeRefreshCount, 0);
  assert.equal(card().querySelector(".device-card-name").textContent, "实验室GPU");
  assert.equal(card().querySelector(".device-shared-owner-name").textContent, "原名：Team Mac");
  assert.ok(card().querySelector(".device-card-name-clear-btn"));

  // 2) Clear personal note via dedicated 清除备注 button -> falls back to owner's name
  await act(async () => {
    card().querySelector(".device-card-name-clear-btn").click();
    await tick();
  });
  assert.equal(patchRequests.length, 2);
  assert.deepEqual(patchRequests[1].body, { device_name: "" });
  assert.equal(card().querySelector(".device-card-name").textContent, "Team Mac");
  assert.equal(card().querySelector(".device-shared-owner-name"), null);
  assert.equal(card().querySelector(".device-card-name-clear-btn"), null);

  // 3) Set note again, then clear by emptying input + Enter
  await act(async () => {
    card().querySelector(".device-card-name-edit-btn").click();
    await tick();
  });
  await setInputValue(dom.window, card().querySelector('input[aria-label="个人备注"]'), "临时备注");
  await act(async () => {
    card()
      .querySelector('input[aria-label="个人备注"]')
      .dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await tick();
  });
  assert.equal(card().querySelector(".device-card-name").textContent, "临时备注");

  await act(async () => {
    card().querySelector(".device-card-name-edit-btn").click();
    await tick();
  });
  const inputClear = card().querySelector('input[aria-label="个人备注"]');
  assert.equal(inputClear.value, "临时备注");
  await setInputValue(dom.window, inputClear, "   ");
  await act(async () => {
    inputClear.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await tick();
  });
  assert.equal(patchRequests.length, 4);
  assert.deepEqual(patchRequests[3].body, { device_name: "" });
  assert.equal(card().querySelector(".device-card-name").textContent, "Team Mac");

  // 4) Revoked 403 error surfaces cleanly without changing displayed name
  forceForbidden = true;
  await act(async () => {
    card().querySelector(".device-card-name-edit-btn").click();
    await tick();
  });
  const inputErr = card().querySelector('input[aria-label="个人备注"]');
  await setInputValue(dom.window, inputErr, "已撤权尝试");
  await act(async () => {
    inputErr.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await tick();
  });
  assert.match(card().querySelector('[role="alert"]').textContent, /无权访问该共享设备或授权已撤销/);
});
