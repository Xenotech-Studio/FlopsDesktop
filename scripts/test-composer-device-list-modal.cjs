/**
 * Real Electron BrowserWindow component integration test & visual preview for:
 * - Composer bottom-right BackgroundTasksPill / ComposerExecutorPill click+hover popover
 * - Bottom-left 「查看设备列表」 entry
 * - Desktop ComposerDeviceListModal (reusing CocoderAddRootModal shell + real DeviceManagementPanel)
 *   - Min/max height & long-list scrolling
 *   - Persistent bottom-center floating capsule 「在设置中打开」
 *   - Nested DeviceShareModal z-index & Esc ordering
 *   - Clicking 「在设置中打开」 closes modal and routes to Settings -> devices
 * - Shared BackgroundTasksPill Web contract (direct onOpenDeviceList without quick modal)
 *
 * No app restart, no network, no git mutations.
 */
const fs = require("fs");
const path = require("path");
const os = require("os");
const assert = require("assert/strict");
const { spawnSync } = require("child_process");
const webpack = require("webpack");

const base = path.resolve(__dirname, "..");

function buildFixture(outDir) {
  const abs = (p) => JSON.stringify(path.join(base, p));
  const entry = `
import React, { useState, useCallback, useEffect } from "react";
import { createRoot } from "react-dom/client";
import ComposerExecutorPill from ${abs("src/components/ComposerExecutorPill.jsx")};
import BackgroundTasksPill from ${abs("src/flops-chat-ui/BackgroundTasksPill.jsx")};
import ExecutorTaskDetailModal from ${abs("src/components/ExecutorTaskDetailModal.jsx")};
import { mountSidebarFindShortcut } from ${abs("main/shortcuts.mjs")};
import { hasVisibleAriaModal, isEscClaimActive } from ${abs("src/lib/escClaimRegistry.js")};
import ${abs("src/app.css")};
import ${abs("src/theme-desktop.css")};

function makeDevices(count) {
  const names = [
    "Steven的主MacBookPro",
    "Kiri4090",
    "Kiri采集中控",
    "FlopsServer",
    "Darwin-StevenMacboo...",
    "Windows-XENO-PC",
    "Dele服务器",
    "KiriA800",
    "Windows-STEVEN-PC",
  ];
  const out = [];
  for (let i = 0; i < count; i++) {
    const online = i < Math.min(count, 8);
    const shared = i === 6;
    out.push({
      device_id: shared ? "dev_dele@shared:alice" : "dev_92e580e3ec0c4ea7aefb2e0f" + String(i + 1).padStart(2, "0"),
      device_name: names[i] || ("执行端节点 #" + (i + 1)),
      online,
      shared,
      owner_user_id: shared ? "alice" : undefined,
      core_version: i % 2 === 0 ? "0.2.60" : "0.2.56",
      os: i % 3 === 0 ? "darwin" : "linux",
      arch: i % 3 === 0 ? "arm64" : "x64",
      last_seen_at: new Date(Date.now() - i * 60000).toISOString(),
      workspace_root: i % 3 === 0 ? "/Users/steven/Projects" : i % 3 === 1 ? "/home/ubuntu" : "D:\\\\Projects",
      capabilities: ["executor.exec", "executor.fs", "executor.task.list", "executor.browser"],
      workspace_skills: i === 0 ? [{ slug: "git-helper", description: "Git 助手" }] : [],
      shared_with: i === 2 ? [{ user_id: "bob", granted_at: new Date().toISOString() }] : [],
    });
  }
  return out;
}

window.__deviceCount = 12;
window.__webDirectOpens = 0;
window.__deviceFetchCalls = 0;
window.__sidebarFindCount = 0;

function createCoreApi(platform) {
  return {
    platform,
    localExecutorDevices: async () => {
      window.__deviceFetchCalls += 1;
      return { devices: makeDevices(window.__deviceCount) };
    },
    localExecutorBgTasks: async ({ deviceId }) => ({
      online: true,
      device_name: deviceId === "dev-mac-01" ? "Steven MacBook Pro" : deviceId,
      fetched_at: new Date().toISOString(),
      tasks: [
        {
          task_id: deviceId + "-t1",
          conversation_id: "conv-1",
          description: "构建 FlopsDesktop 预览包",
          command: "yarn build",
          status: "running",
          started_at: new Date(Date.now() - 45000).toISOString(),
          started_at_ts: Date.now() / 1000 - 45,
        },
      ],
    }),
    localExecutorBgTaskDetail: async ({ deviceId, taskId }) => ({
      ok: true,
      online: true,
      task: { task_id: taskId, description: "构建 FlopsDesktop 预览包", status: "running", log_tail: "ok" },
    }),
    localExecutorShares: async () => ({
      grantees: [{ user_id: "bob", granted_at: new Date().toISOString() }],
    }),
    localExecutorShareGrant: async ({ userId }) => ({
      grantee: { user_id: userId, granted_at: new Date().toISOString() },
    }),
    localExecutorShareRevoke: async () => ({ ok: true }),
  };
}

function Harness() {
  const [activeTab, setActiveTab] = useState("chat");
  const [activeSettingsSection, setActiveSettingsSection] = useState("general");
  const [theme, setTheme] = useState("light");
  const [mode, setMode] = useState("desktop");
  const [platform, setPlatform] = useState("darwin");
  const [externalModalOpen, setExternalModalOpen] = useState(false);

  const coreApi = React.useMemo(() => createCoreApi(platform), [platform]);

  useEffect(() => {
    return mountSidebarFindShortcut(window, {
      platform,
      isBlocked: () => isEscClaimActive() || hasVisibleAriaModal(),
      onFind: () => {
        window.__sidebarFindCount += 1;
      },
    });
  }, [platform]);

  window.__setTheme = (next) => {
    document.documentElement.setAttribute("data-theme", next);
    setTheme(next);
  };
  window.__setMode = (next) => setMode(next);
  window.__setPlatform = (next) => setPlatform(next);
  window.__setActiveTab = (next) => setActiveTab(next);
  window.__setExternalModal = (next) => setExternalModalOpen(Boolean(next));
  window.__resetNav = () => {
    setActiveTab("chat");
    setActiveSettingsSection("general");
    setExternalModalOpen(false);
  };
  window.__getNav = () => ({ activeTab, activeSettingsSection, theme, mode, platform });

  const openDeviceSettings = useCallback(() => {
    setActiveTab("settings");
    setActiveSettingsSection("devices");
  }, []);
  const openExecutorSettings = useCallback(() => {
    setActiveTab("settings");
    setActiveSettingsSection("executor");
  }, []);

  const runningTasks = {
    "dev-mac-01-t1": { deviceId: "dev-mac-01", description: "构建 FlopsDesktop 预览包" },
  };

  return (
    <div
      style={{
        height: "100vh",
        background: "var(--color-bg, #fff)",
        color: "var(--color-text, #111)",
        display: "flex",
        flexDirection: "column",
        justifyContent: "space-between",
        padding: 24,
        boxSizing: "border-box",
      }}
    >
      <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
        <div data-testid="nav-state" style={{ fontSize: 13 }}>
          tab={activeTab} · section={activeSettingsSection} · mode={mode} · platform={platform}
        </div>
        <div className="left-pane-cocoder" style={{ display: "inline-block" }}>
          <div className="cm-editor">
            <div className="cm-content" data-testid="cm-editor-input" contentEditable suppressContentEditableWarning tabIndex={0}>
              code
            </div>
          </div>
        </div>
        <div className="xterm" style={{ display: "inline-block" }}>
          <textarea data-testid="xterm-input" rows={1} cols={6} defaultValue="sh" />
        </div>
        <div className="cobrowser-group-host" style={{ display: "inline-block" }}>
          <div className="cobrowser-addressbar">
            <input data-testid="cobrowser-url-input" defaultValue="https://example.com" size={14} />
          </div>
        </div>
        <div className="conv-sidebar is-open" style={{ display: "inline-block" }}>
          <input data-testid="sidebar-search-input" placeholder="search conv" size={10} />
        </div>
      </div>

      {externalModalOpen ? (
        <div role="dialog" aria-modal="true" data-testid="external-modal" style={{ position: "fixed", top: 10, right: 10, padding: 8, border: "1px solid #999", background: "#fff" }}>
          External Dialog
        </div>
      ) : null}

      <div
        className="chat-composer-wrap"
        style={{
          alignSelf: "center",
          width: 640,
          border: "1px solid var(--color-border, #e5e5e5)",
          borderRadius: 16,
          padding: "14px 18px 10px",
          background: "var(--color-bg, #fff)",
        }}
      >
        <div className="composer-pill">
          <div
            className="composer-field composer-field--slate"
            data-testid="composer-editable"
            contentEditable
            suppressContentEditableWarning
            tabIndex={0}
            style={{ color: "var(--color-text-muted, #6b7280)", fontSize: 14, marginBottom: 14, outline: "none" }}
          >
            Type a message
          </div>
        </div>
        <div className="chat-composer-model-agent-row" style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <span style={{ fontSize: 12, color: "var(--color-text-muted, #6b7280)" }}>Gemini · Default Agent</span>
          <div className="chat-composer-trailing-widgets" style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
            {mode === "desktop" ? (
              <ComposerExecutorPill
                deviceIds={["dev-mac-01"]}
                coreApi={coreApi}
                active={activeTab === "chat"}
                conversationId="conv-1"
                runningTasks={runningTasks}
                runtimeUp
                localDeviceId="dev-mac-01"
                onOpenDeviceSettings={openDeviceSettings}
                onOpenExecutorSettings={openExecutorSettings}
                deviceModalPollIntervalMs={60000}
              />
            ) : (
              <BackgroundTasksPill
                deviceIds={["dev-mac-01"]}
                coreApi={coreApi}
                active
                conversationId="conv-1"
                runningTasks={runningTasks}
                DetailModal={ExecutorTaskDetailModal}
                onOpenDeviceList={() => {
                  window.__webDirectOpens += 1;
                  setActiveTab("settings");
                  setActiveSettingsSection("devices");
                }}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")).render(<Harness />);
`;

  fs.writeFileSync(path.join(outDir, "entry.jsx"), entry);
  fs.writeFileSync(
    path.join(outDir, "index.html"),
    '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="bundle.js"></script>',
  );

  return new Promise((resolve, reject) => {
    webpack(
      {
        mode: "development",
        devtool: false,
        context: base,
        entry: path.join(outDir, "entry.jsx"),
        output: { path: outDir, filename: "bundle.js" },
        resolve: {
          modules: [path.join(base, "node_modules")],
          extensions: [".js", ".jsx", ".json"],
          alias: {
            "@flops/overlay-events": path.join(base, "src/flowtask-core/ui/overlay/overlayEvents.js"),
            "@": path.join(base, "src"),
          },
        },
        resolveLoader: { modules: [path.join(base, "node_modules")] },
        module: {
          rules: [
            {
              test: /\.jsx?$/,
              exclude: /node_modules/,
              resolve: { fullySpecified: false },
              use: {
                loader: "babel-loader",
                options: {
                  babelrc: false,
                  configFile: false,
                  presets: [
                    require.resolve("@babel/preset-env"),
                    require.resolve("@babel/preset-react"),
                  ],
                },
              },
            },
            { test: /\.css$/, use: ["style-loader", "css-loader"] },
            { test: /\.(svg|png|woff2?|ttf)$/, type: "asset/resource" },
          ],
        },
      },
      (err, stats) => {
        if (err || stats.hasErrors()) {
          reject(new Error(err ? String(err) : stats.toString({ all: false, errors: true })));
          return;
        }
        resolve();
      },
    );
  });
}

async function runElectronRunner(outDir, shotDir) {
  const { app, BrowserWindow, session } = require("electron");
  await app.whenReady();
  const win = new BrowserWindow({
    show: false,
    width: 1120,
    height: 860,
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  session.defaultSession.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*"] }, (_, cb) =>
    cb({ cancel: true }),
  );
  const consoleErrors = [];
  win.webContents.on("console-message", (event) => {
    const lvl = event?.level ?? "";
    const msg = event?.message ?? String(event);
    if (lvl === "error" || lvl === 3) {
      console.error("[renderer error]", msg);
      consoleErrors.push(msg);
    }
  });
  const js = (code) => win.webContents.executeJavaScript(code);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const capture = async (name) => {
    if (!shotDir) return;
    fs.mkdirSync(shotDir, { recursive: true });
    fs.writeFileSync(path.join(shotDir, name), (await win.webContents.capturePage()).toPNG());
  };

  try {
    await win.loadFile(path.join(outDir, "index.html"));
    await wait(250);

    // 1) Click composer bottom-right icon -> popover opens immediately (no 120ms wait needed)
    await js(`document.querySelector('.composer-executor-pill').click()`);
    await wait(250);

    const popoverFacts = await js(`(() => {
      const host = document.querySelector('.executor-pill-tooltip-panel');
      const panel = document.querySelector('.executor-pill-panel');
      const btn = document.querySelector('.executor-pill-devices-btn');
      const meta = document.querySelector('.executor-pill-footer-meta');
      if (!host || !panel || !btn) return { open: false };
      const hr = host.getBoundingClientRect();
      const pr = panel.getBoundingClientRect();
      const br = btn.getBoundingClientRect();
      const mr = meta ? meta.getBoundingClientRect() : null;
      return {
        open: true,
        text: btn.textContent.trim(),
        bottomLeftAligned: br.left - pr.left < 24 && pr.bottom - br.bottom < 24,
        metaOnRight: mr ? mr.left > br.right : true,
        sameRow: mr ? Math.abs(mr.top - br.top) < 6 : true,
        noOuterDoubleScroll: host.scrollHeight <= host.clientHeight + 1,
        btnVisibleInsideHost: br.top >= hr.top && br.bottom <= hr.bottom + 1,
      };
    })()`);
    assert.equal(popoverFacts.open, true, "Popover should open on click");
    assert.equal(popoverFacts.text, "查看设备列表");
    assert.equal(popoverFacts.bottomLeftAligned, true, "Button should sit in bottom-left of popover");
    assert.equal(popoverFacts.metaOnRight, true, "Auto-refresh meta should remain to the right");
    assert.equal(popoverFacts.sameRow, true, "Footer button and refresh meta should align on one row");
    assert.equal(popoverFacts.noOuterDoubleScroll, true, "Tooltip host must not double-scroll or clip footer");
    assert.equal(popoverFacts.btnVisibleInsideHost, true, "Footer button must be visible inside tooltip host");
    await capture("01-popover-light.png");

    // 2) Click 「查看设备列表」 -> popover closes, quick Device List Modal opens with real DeviceManagementPanel
    await js(`document.querySelector('.executor-pill-devices-btn').click()`);
    await wait(300);

    const modalFacts = await js(`(() => {
      const popoverStillOpen = !!document.querySelector('.executor-pill-panel');
      const modal = document.querySelector('.composer-device-list-modal');
      const header = document.querySelector('.composer-device-list-header');
      const title = document.querySelector('.composer-device-list-title');
      const counts = document.querySelector('.composer-device-list-counts');
      const updated = document.querySelector('.composer-device-list-updated');
      const refreshBtn = document.querySelector('.composer-device-list-refresh-btn');
      const closeBtn = document.querySelector('.composer-device-list-close');
      const body = document.querySelector('.composer-device-list-body');
      const list = document.querySelector('.devices-list');
      const pill = document.querySelector('.composer-device-list-settings-pill');
      const cards = [...document.querySelectorAll('.device-card')];
      if (!modal || !header || !title || !counts || !updated || !refreshBtn || !closeBtn || !body || !list || !pill) {
        return { modalOpen: false };
      }
      const mr = modal.getBoundingClientRect();
      const tr = title.getBoundingClientRect();
      const cr = counts.getBoundingClientRect();
      const ur = updated.getBoundingClientRect();
      const rr = refreshBtn.getBoundingClientRect();
      const xr = closeBtn.getBoundingClientRect();
      const br = body.getBoundingClientRect();
      const pr = pill.getBoundingClientRect();
      const cs = getComputedStyle(modal);
      const headerCs = getComputedStyle(header);
      const pillCs = getComputedStyle(pill);
      const pillCenterOffset = Math.abs((pr.left + pr.width / 2) - (mr.left + mr.width / 2));
      const firstRowTop = cards[0] ? Math.round(cards[0].getBoundingClientRect().top) : 0;
      const columns = cards.filter((c) => Math.abs(Math.round(c.getBoundingClientRect().top) - firstRowTop) <= 2).length;
      const row3Card = cards[columns * 2];
      const row3Rect = row3Card ? row3Card.getBoundingClientRect() : null;
      const row3VisiblePx = row3Rect ? Math.max(0, Math.min(row3Rect.bottom, br.bottom) - row3Rect.top) : 0;
      const row3VisibleRatio = row3Rect && row3Rect.height > 0 ? row3VisiblePx / row3Rect.height : 0;
      return {
        popoverStillOpen,
        modalOpen: true,
        hasCocoderClass: modal.classList.contains('cocoder-add-modal'),
        titleText: title.textContent.trim(),
        hasNoteInQuickModal: !!modal.querySelector('.devices-note'),
        hasBodyToolbarInQuickModal: !!body.querySelector('.devices-toolbar'),
        headerNoBorderBottom: parseFloat(headerCs.borderBottomWidth) === 0,
        countsNextToTitleSameRow: cr.left > tr.right && Math.abs(cr.top - tr.top) < 10,
        updatedAndRefreshBeforeCloseSameRow:
          ur.left > cr.right && rr.left > ur.right && xr.left > rr.right && Math.abs(rr.top - tr.top) < 12,
        cards: cards.length,
        columns,
        row3VisiblePx: Math.round(row3VisiblePx),
        row3VisibleRatio: Number(row3VisibleRatio.toFixed(2)),
        noHorizontalOverflow: body.scrollWidth <= body.clientWidth + 1 && mr.left >= 0 && mr.right <= window.innerWidth + 1,
        minHeight: cs.minHeight,
        maxHeight: cs.maxHeight,
        height: Math.round(mr.height),
        scrollable: body.scrollHeight > body.clientHeight,
        pillText: pill.textContent.trim(),
        pillRadius: parseFloat(pillCs.borderRadius),
        pillCentered: pillCenterOffset < 4,
        pillNearBottom: mr.bottom - pr.bottom >= 10 && mr.bottom - pr.bottom <= 30,
        pillTopBeforeScroll: Math.round(pr.top),
      };
    })()`);
    assert.equal(modalFacts.popoverStillOpen, false, "Popover must close when opening modal");
    assert.equal(modalFacts.modalOpen, true, "Quick device list modal must open");
    assert.equal(modalFacts.hasCocoderClass, true, "Modal must reuse cocoder-add-modal style");
    assert.equal(modalFacts.titleText, "设备列表（快捷展开）", "Title must be 设备列表（快捷展开）");
    assert.equal(modalFacts.hasNoteInQuickModal, false, "Top explanatory .devices-note must be removed in quick modal");
    assert.equal(modalFacts.hasBodyToolbarInQuickModal, false, "Toolbar must be moved into header, not duplicated in body");
    assert.equal(modalFacts.headerNoBorderBottom, true, "Header and content must have no divider line");
    assert.equal(modalFacts.countsNextToTitleSameRow, true, "Online/Total counts must be on title row on the left");
    assert.equal(modalFacts.updatedAndRefreshBeforeCloseSameRow, true, "Updated time + Refresh must be on title row on the right before Close button");
    assert.equal(modalFacts.cards, 12, "Real DeviceManagementPanel should render all 12 devices");
    assert.equal(modalFacts.columns, 3, "Desktop width (1120px) modal should display 3 columns of device cards");
    assert(modalFacts.row3VisibleRatio >= 0.35, `At least a third of row 3 should be visible (got ratio=${modalFacts.row3VisibleRatio}, px=${modalFacts.row3VisiblePx})`);
    assert.equal(modalFacts.noHorizontalOverflow, true, "Modal must not overflow horizontally");
    assert.equal(modalFacts.scrollable, true, "Long device list must scroll inside modal body");
    assert.equal(modalFacts.pillText, "在设置中打开");
    assert(modalFacts.pillRadius >= 100, "Settings button must be capsule-shaped (border-radius: 999px)");
    assert.equal(modalFacts.pillCentered, true, "Floating capsule must be centered horizontally");
    assert.equal(modalFacts.pillNearBottom, true, "Floating capsule must anchor near bottom of modal");

    // Verify header refresh button actually triggers DeviceManagementPanel refresh
    const callsBeforeRefresh = await js(`window.__deviceFetchCalls`);
    await js(`document.querySelector('.composer-device-list-refresh-btn').click()`);
    await wait(150);
    const callsAfterRefresh = await js(`window.__deviceFetchCalls`);
    assert(callsAfterRefresh > callsBeforeRefresh, "Header refresh button must trigger live device reload");

    await capture("02-modal-long-light.png");

    // Dark mode visual check (top state showing 3 cols + row 3 peeking half + borderless header!)
    await js(`window.__setTheme('dark')`);
    await js(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    await wait(150);
    await capture("03-modal-long-dark.png");
    await js(`window.__setTheme('light')`);
    await js(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    await wait(100);

    // 2b) Narrow window responsive column drop + no overflow check
    win.setContentSize(720, 720);
    await wait(150);
    const mediumFacts = await js(`(() => {
      const modal = document.querySelector('.composer-device-list-modal');
      const body = document.querySelector('.composer-device-list-body');
      const cards = [...document.querySelectorAll('.device-card')];
      const mr = modal.getBoundingClientRect();
      const firstRowTop = Math.round(cards[0].getBoundingClientRect().top);
      const columns = cards.filter((c) => Math.abs(Math.round(c.getBoundingClientRect().top) - firstRowTop) <= 2).length;
      return {
        columns,
        noOverflow: body.scrollWidth <= body.clientWidth + 1 && mr.left >= 0 && mr.right <= window.innerWidth + 1,
        scrollable: body.scrollHeight > body.clientHeight,
      };
    })()`);
    assert.equal(mediumFacts.columns, 2, "720px viewport should responsively drop to 2 columns");
    assert.equal(mediumFacts.noOverflow, true, "720px viewport must not overflow horizontally");
    assert.equal(mediumFacts.scrollable, true, "720px viewport must remain vertically scrollable");

    win.setContentSize(480, 720);
    await wait(150);
    const narrowFacts = await js(`(() => {
      const modal = document.querySelector('.composer-device-list-modal');
      const body = document.querySelector('.composer-device-list-body');
      const pill = document.querySelector('.composer-device-list-settings-pill');
      const cards = [...document.querySelectorAll('.device-card')];
      const mr = modal.getBoundingClientRect();
      const pr = pill.getBoundingClientRect();
      const firstRowTop = Math.round(cards[0].getBoundingClientRect().top);
      const columns = cards.filter((c) => Math.abs(Math.round(c.getBoundingClientRect().top) - firstRowTop) <= 2).length;
      return {
        columns,
        noOverflow: body.scrollWidth <= body.clientWidth + 1 && mr.left >= 0 && mr.right <= window.innerWidth + 1,
        pillCentered: Math.abs((pr.left + pr.width / 2) - (mr.left + mr.width / 2)) < 4,
      };
    })()`);
    assert.equal(narrowFacts.columns, 1, "480px viewport should responsively drop to 1 column");
    assert.equal(narrowFacts.noOverflow, true, "480px viewport must not overflow horizontally");
    assert.equal(narrowFacts.pillCentered, true, "Floating capsule must stay centered in narrow viewport");
    await capture("05-modal-narrow-light.png");

    win.setContentSize(1120, 860);
    await wait(150);

    // 3) Scroll long list -> floating capsule stays fixed at exact same viewport Y while scrollTop advances
    const scrollFacts = await js(`(() => {
      const body = document.querySelector('.composer-device-list-body');
      const pill = document.querySelector('.composer-device-list-settings-pill');
      const beforeTop = Math.round(pill.getBoundingClientRect().top);
      body.scrollTop = body.scrollHeight;
      const afterTop = Math.round(pill.getBoundingClientRect().top);
      return { scrollTop: body.scrollTop, stayedFixed: beforeTop === afterTop };
    })()`);
    assert(scrollFacts.scrollTop > 100, "Modal body should actually scroll");
    assert.equal(scrollFacts.stayedFixed, true, "Floating capsule must stay fixed while scrolling");

    // 5) Nested DeviceShareModal z-index & Escape ordering check
    await js(`document.querySelector('.device-fold-trigger').click()`);
    await wait(200);
    const shareFacts = await js(`(() => {
      const outer = document.querySelector('.composer-device-list-backdrop');
      const inner = document.querySelector('.device-share-modal-backdrop');
      if (!outer || !inner) return { opened: false };
      return {
        opened: true,
        innerAboveOuter: Number(getComputedStyle(inner).zIndex) > Number(getComputedStyle(outer).zIndex),
      };
    })()`);
    assert.equal(shareFacts.opened, true, "Clicking share inside quick modal should open DeviceShareModal");
    assert.equal(shareFacts.innerAboveOuter, true, "DeviceShareModal must stack above quick device list modal");

    // Press Escape -> closes ONLY DeviceShareModal, keeps quick device list modal open
    await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
    await wait(150);
    const afterFirstEsc = await js(`({
      shareOpen: !!document.querySelector('.device-share-modal-backdrop'),
      quickOpen: !!document.querySelector('.composer-device-list-modal'),
    })`);
    assert.equal(afterFirstEsc.shareOpen, false, "First Esc closes DeviceShareModal");
    assert.equal(afterFirstEsc.quickOpen, true, "First Esc keeps quick device list modal open");

    // 6) Click 「在设置中打开」 -> closes quick modal and switches to Settings -> devices
    await js(`document.querySelector('.composer-device-list-settings-pill').click()`);
    await wait(150);
    const afterSettingsJump = await js(`({
      quickOpen: !!document.querySelector('.composer-device-list-modal'),
      nav: window.__getNav(),
    })`);
    assert.equal(afterSettingsJump.quickOpen, false, "Quick modal must close when jumping to settings");
    assert.equal(afterSettingsJump.nav.activeTab, "settings");
    assert.equal(afterSettingsJump.nav.activeSettingsSection, "devices");

    // 7) Short list min-height verification (1 device)
    await js(`window.__deviceCount = 1; window.__resetNav();`);
    await wait(150);
    await js(`document.querySelector('.composer-executor-pill').click()`);
    await wait(150);
    await js(`document.querySelector('.executor-pill-devices-btn').click()`);
    await wait(250);
    const shortFacts = await js(`(() => {
      const modal = document.querySelector('.composer-device-list-modal');
      const rect = modal.getBoundingClientRect();
      return { cards: document.querySelectorAll('.device-card').length, height: Math.round(rect.height) };
    })()`);
    assert.equal(shortFacts.cards, 1);
    assert(shortFacts.height >= 435, "Short list modal must honor min-height (>= 440px)");
    await capture("04-modal-short-light.png");

    // Esc closes quick modal cleanly
    await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
    await wait(100);
    assert.equal(await js(`!!document.querySelector('.composer-device-list-modal')`), false);

    // 7b) Desktop right-click shortcut on icon / badge area opens quick device list modal directly & blocks native context menu
    const desktopRightClickFacts = await js(`(() => {
      const target = document.querySelector('.composer-executor-pill-count') || document.querySelector('.composer-executor-pill');
      const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
      const notPrevented = target.dispatchEvent(ev);
      return { defaultPrevented: ev.defaultPrevented, notPrevented };
    })()`);
    await wait(250);
    assert.equal(desktopRightClickFacts.defaultPrevented, true, "Right-click on icon must prevent native context menu");
    const afterDesktopRightClick = await js(`({
      quickOpen: !!document.querySelector('.composer-device-list-modal'),
      popoverOpen: !!document.querySelector('.executor-pill-panel'),
    })`);
    assert.equal(afterDesktopRightClick.quickOpen, true, "Desktop right-click on icon must open quick device list modal directly");
    assert.equal(afterDesktopRightClick.popoverOpen, false, "Right-click must keep hover/click popover closed");

    // Close modal and verify left-click still opens upward popover normally, and right-clicking INSIDE popover does not hijack
    await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
    await wait(120);
    await js(`document.querySelector('.composer-executor-pill').click()`);
    await wait(150);
    const leftClickAfterRightClick = await js(`(() => {
      const panel = document.querySelector('.executor-pill-panel');
      if (!panel) return { popoverOpen: false };
      const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
      panel.dispatchEvent(ev);
      return {
        popoverOpen: true,
        panelContextMenuPrevented: ev.defaultPrevented,
        quickModalOpenedFromPanelRightClick: !!document.querySelector('.composer-device-list-modal'),
      };
    })()`);
    assert.equal(leftClickAfterRightClick.popoverOpen, true, "Left-click must still open upward popover after right-click shortcut");
    assert.equal(leftClickAfterRightClick.panelContextMenuPrevented, false, "Right-clicking inside popover panel must not be hijacked by trigger");
    assert.equal(leftClickAfterRightClick.quickModalOpenedFromPanelRightClick, false, "Right-clicking inside popover panel must not open quick modal");

    // 7c) Cross-platform Cmd+E (macOS) / Ctrl+E (Windows) shortcut, context priority,
    //     search auto-focus, live case-insensitive name & ID filtering, empty state,
    //     Up/Down + Enter card open, inline rename Esc safety, backdrop dismiss, & stale-query reset
    await js(`window.__deviceCount = 12; window.__resetNav(); window.__setPlatform('darwin');`);
    // Close any open popover first (UsageHoverTooltip listens on document)
    await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
    await wait(120);

    // Context priority on macOS: Ctrl+E must NOT open (preserve Emacs end-of-line);
    // Cmd+E inside code editor, terminal, browser URL bar, sidebar search, external modal, or IME must NOT open
    const macYieldFacts = await js(`(() => {
      const dispatchShortcut = (el, init) => {
        el.focus();
        const ev = new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', bubbles: true, cancelable: true, ...init });
        el.dispatchEvent(ev);
        return { prevented: ev.defaultPrevented, opened: !!document.querySelector('.composer-device-list-modal') };
      };
      const composer = document.querySelector('[data-testid="composer-editable"]');
      const cm = document.querySelector('[data-testid="cm-editor-input"]');
      const xterm = document.querySelector('[data-testid="xterm-input"]');
      const browserUrl = document.querySelector('[data-testid="cobrowser-url-input"]');
      const sidebarInput = document.querySelector('[data-testid="sidebar-search-input"]');

      const ctrlEOnMac = dispatchShortcut(composer, { ctrlKey: true });
      const cmdEInCodeEditor = dispatchShortcut(cm, { metaKey: true });
      const cmdEInXterm = dispatchShortcut(xterm, { metaKey: true });
      const cmdEInBrowser = dispatchShortcut(browserUrl, { metaKey: true });
      const cmdEInSidebar = dispatchShortcut(sidebarInput, { metaKey: true });

      // IME composing must block Cmd+E even inside composer
      composer.focus();
      composer.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      const cmdEInIme = dispatchShortcut(composer, { metaKey: true });
      composer.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));

      return { ctrlEOnMac, cmdEInCodeEditor, cmdEInXterm, cmdEInBrowser, cmdEInSidebar, cmdEInIme };
    })()`);
    assert.equal(macYieldFacts.ctrlEOnMac.opened, false, "macOS Ctrl+E must not open quick device list");
    assert.equal(macYieldFacts.cmdEInCodeEditor.opened, false, "Cmd+E inside code editor must not open quick device list");
    assert.equal(macYieldFacts.cmdEInCodeEditor.prevented, false, "Cmd+E inside code editor must not preventDefault");
    assert.equal(macYieldFacts.cmdEInXterm.opened, false, "Cmd+E inside terminal must not open quick device list");
    assert.equal(macYieldFacts.cmdEInBrowser.opened, false, "Cmd+E inside browser URL bar must not open quick device list");
    assert.equal(macYieldFacts.cmdEInSidebar.opened, false, "Cmd+E inside sidebar search must not open quick device list");
    assert.equal(macYieldFacts.cmdEInIme.opened, false, "Cmd+E during IME composition must not open quick device list");

    // External aria-modal blocks Cmd+E
    await js(`window.__setExternalModal(true)`);
    await wait(80);
    const blockedByExternalModal = await js(`(() => {
      const composer = document.querySelector('[data-testid="composer-editable"]');
      composer.focus();
      composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', metaKey: true, bubbles: true, cancelable: true }));
      return !!document.querySelector('.composer-device-list-modal');
    })()`);
    assert.equal(blockedByExternalModal, false, "External aria-modal must block Cmd+E");
    await js(`window.__setExternalModal(false)`);
    await wait(80);

    // Inactive tab blocks Cmd+E
    await js(`window.__setActiveTab('settings')`);
    await wait(80);
    const blockedWhenInactive = await js(`(() => {
      const composer = document.querySelector('[data-testid="composer-editable"]');
      composer.focus();
      composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', metaKey: true, bubbles: true, cancelable: true }));
      return !!document.querySelector('.composer-device-list-modal');
    })()`);
    assert.equal(blockedWhenInactive, false, "Inactive conversation panel must not respond to Cmd+E");
    await js(`window.__resetNav()`);
    await wait(80);

    // Open BackgroundTasksPill popover first, then press Cmd+E from composer -> closes popover, opens modal, auto-focuses search input
    await js(`document.querySelector('.composer-executor-pill').click()`);
    await wait(150);
    assert.equal(await js(`!!document.querySelector('.executor-pill-panel')`), true, "Popover should be open before Cmd+E");
    await js(`(() => {
      const composer = document.querySelector('[data-testid="composer-editable"]');
      composer.focus();
      composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', metaKey: true, bubbles: true, cancelable: true }));
    })()`);
    await wait(250);
    const afterMacCmdE = await js(`(() => {
      const box = document.querySelector('.composer-device-list-search-box');
      const input = document.querySelector('.composer-device-list-search-input');
      const boxCs = box ? getComputedStyle(box) : null;
      const inputCs = input ? getComputedStyle(input) : null;
      return {
        modalOpen: !!document.querySelector('.composer-device-list-modal'),
        popoverOpen: !!document.querySelector('.executor-pill-panel'),
        searchFocused: document.activeElement === input,
        searchValue: input?.value ?? null,
        cards: document.querySelectorAll('.device-card').length,
        searchCapsuleRadius: boxCs ? parseFloat(boxCs.borderRadius) : 0,
        searchBoxHeight: box ? Math.round(box.getBoundingClientRect().height) : 0,
        searchInputHeight: input ? Math.round(input.getBoundingClientRect().height) : 0,
        searchBoxShadow: boxCs ? boxCs.boxShadow : '',
        searchInputOutlineStyle: inputCs ? inputCs.outlineStyle : '',
        searchInputBoxShadow: inputCs ? inputCs.boxShadow : '',
      };
    })()`);
    assert.equal(afterMacCmdE.modalOpen, true, "macOS Cmd+E from composer must open quick device list modal");
    assert.equal(afterMacCmdE.popoverOpen, false, "macOS Cmd+E must close open hover/click popover");
    assert.equal(afterMacCmdE.searchFocused, true, "Search input must auto-focus on open");
    assert.equal(afterMacCmdE.searchValue, "", "Search input must start empty");
    assert.equal(afterMacCmdE.cards, 12, "All 12 devices should render initially");
    assert(afterMacCmdE.searchCapsuleRadius >= 100, "Search box must use sidebar-style full pill capsule radius");
    assert.equal(afterMacCmdE.searchBoxHeight, 30, "Search box height must align with 30px sidebar search capsule");
    assert(afterMacCmdE.searchInputHeight <= 30, "Search input must override global min-height:36px and fit inside 30px capsule");
    assert.equal(afterMacCmdE.searchBoxShadow, "none", "Focused search capsule must not draw a blue/gray box-shadow halo");
    assert.equal(afterMacCmdE.searchInputOutlineStyle, "none", "Focused search input must not show browser default outline");
    assert.equal(afterMacCmdE.searchInputBoxShadow, "none", "Focused search input must not draw box-shadow");

    // Dark-theme search box focus style check (no default outline, no halo)
    await js(`window.__setTheme('dark')`);
    await js(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const darkSearchStyle = await js(`(() => {
      const box = document.querySelector('.composer-device-list-search-box');
      const input = document.querySelector('.composer-device-list-search-input');
      input.focus();
      const boxCs = getComputedStyle(box);
      const inputCs = getComputedStyle(input);
      return {
        boxShadow: boxCs.boxShadow,
        inputOutlineStyle: inputCs.outlineStyle,
        inputBoxShadow: inputCs.boxShadow,
        boxBg: boxCs.backgroundColor,
      };
    })()`);
    assert.equal(darkSearchStyle.boxShadow, "none", "Dark mode focused search capsule must have no box-shadow halo");
    assert.equal(darkSearchStyle.inputOutlineStyle, "none", "Dark mode focused search input must have no browser default outline");
    assert.equal(darkSearchStyle.inputBoxShadow, "none", "Dark mode focused search input must have no box-shadow");
    await js(`window.__setTheme('light')`);
    await js(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

    // Live case-insensitive search by visible device name with ZERO extra device fetches
    const fetchCallsBeforeSearch = await js(`window.__deviceFetchCalls`);
    await js(`(() => {
      const input = document.querySelector('.composer-device-list-search-input');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'kiri');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await wait(120);
    const afterNameSearch = await js(`({
      fetchCalls: window.__deviceFetchCalls,
      cards: [...document.querySelectorAll('.device-card')].map((c) => ({
        name: c.querySelector('.device-card-name')?.textContent?.trim(),
        selected: c.getAttribute('data-keyboard-selected') === 'true',
      })),
      countBadge: document.querySelector('.composer-device-list-search-count')?.textContent?.trim(),
    })`);
    assert.equal(afterNameSearch.fetchCalls, fetchCallsBeforeSearch, "Live search must NOT trigger extra device fetch requests");
    assert.equal(afterNameSearch.cards.length, 3, "Searching 'kiri' should match 3 devices case-insensitively");
    assert.equal(afterNameSearch.cards[0].selected, true, "First matched device must be auto-highlighted for keyboard Enter");
    assert.equal(afterNameSearch.countBadge, "3 / 12", "Match count badge should show 3 / 12");

    // Keyboard ArrowDown / ArrowUp / Enter inside search input
    await js(`(() => {
      const input = document.querySelector('.composer-device-list-search-input');
      input.focus();
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    })()`);
    await wait(80);
    const afterArrowDown = await js(`[...document.querySelectorAll('.device-card')].map((c) => c.getAttribute('data-keyboard-selected') === 'true')`);
    assert.deepEqual(afterArrowDown, [false, true, false], "ArrowDown must advance highlight to second card");

    await js(`(() => {
      const input = document.querySelector('.composer-device-list-search-input');
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    })()`);
    await wait(100);
    const afterEnterOpen = await js(`(() => {
      const firstCard = document.querySelectorAll('.device-card')[0];
      const details = firstCard?.querySelector('details.device-fold');
      const summary = details?.querySelector('summary.device-fold-summary');
      return {
        detailsOpen: Boolean(details?.open),
        summaryFocused: document.activeElement === summary,
      };
    })()`);
    assert.equal(afterEnterOpen.detailsOpen, true, "Enter on highlighted device card must open its details fold");
    assert.equal(afterEnterOpen.summaryFocused, true, "Enter on highlighted device card must move focus to card summary");

    // Inline rename Escape must cancel rename ONLY without closing the quick device list modal
    await js(`document.querySelector('.device-card-name-edit-btn').click()`);
    await wait(80);
    const renameEscFacts = await js(`(() => {
      const editInput = document.querySelector('.device-card-name-input');
      if (!editInput) return { editOpened: false };
      editInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      return { editOpened: true };
    })()`);
    await wait(100);
    assert.equal(renameEscFacts.editOpened, true, "Inline rename input should open");
    assert.equal(await js(`!!document.querySelector('.device-card-name-input')`), false, "Escape should close inline rename input");
    assert.equal(await js(`!!document.querySelector('.composer-device-list-modal')`), true, "Escape in inline rename must keep quick device list modal open");

    // Search by device_id matches shared device while preserving permission rules (no share button on shared device)
    await js(`(() => {
      const input = document.querySelector('.composer-device-list-search-input');
      input.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'DEV_DELE');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await wait(100);
    const byIdFacts = await js(`(() => {
      const cards = [...document.querySelectorAll('.device-card')];
      return {
        count: cards.length,
        name: cards[0]?.querySelector('.device-card-name')?.textContent?.trim(),
        hasSharedBadge: !!cards[0]?.querySelector('.device-shared-badge'),
        hasShareButton: [...(cards[0]?.querySelectorAll('button.device-fold-trigger') || [])].some((b) => b.textContent.includes('共享给其他账号')),
        fetchCalls: window.__deviceFetchCalls,
      };
    })()`);
    assert.equal(byIdFacts.count, 1, "Case-insensitive device_id search should match shared device");
    assert.equal(byIdFacts.name, "Dele服务器");
    assert.equal(byIdFacts.hasSharedBadge, true, "Shared badge must remain visible");
    assert.equal(byIdFacts.hasShareButton, false, "Shared device permission guard must remain intact (no re-share button)");
    assert.equal(byIdFacts.fetchCalls, fetchCallsBeforeSearch, "ID search must not trigger extra requests");

    // Empty search state when nothing matches
    await js(`(() => {
      const input = document.querySelector('.composer-device-list-search-input');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'zzz-no-device-match');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await wait(100);
    const emptySearchFacts = await js(`({
      cards: document.querySelectorAll('.device-card').length,
      emptyText: document.querySelector('.devices-search-empty')?.textContent?.trim() || '',
    })`);
    assert.equal(emptySearchFacts.cards, 0, "Unmatched search should show zero cards");
    assert.equal(emptySearchFacts.emptyText, "未找到匹配设备", "Unmatched search should show concise empty state");

    // Narrow viewport search bar fit (no horizontal overflow)
    win.setContentSize(480, 720);
    await wait(120);
    const narrowSearchFacts = await js(`(() => {
      const modal = document.querySelector('.composer-device-list-modal');
      const box = document.querySelector('.composer-device-list-search-box');
      const mr = modal.getBoundingClientRect();
      const br = box.getBoundingClientRect();
      return {
        insideModal: br.left >= mr.left && br.right <= mr.right + 1,
        noOverflow: modal.scrollWidth <= modal.clientWidth + 1,
      };
    })()`);
    assert.equal(narrowSearchFacts.insideModal, true, "Search box must fit inside narrow 480px modal");
    assert.equal(narrowSearchFacts.noOverflow, true, "Narrow 480px modal with search box must not overflow horizontally");
    win.setContentSize(1120, 860);
    await wait(120);

    // Close via Escape -> restores focus to composer; reopen via right-click -> stale search query MUST be cleared!
    await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
    await wait(150);
    assert.equal(await js(`!!document.querySelector('.composer-device-list-modal')`), false, "Escape must close quick device list modal");
    assert.equal(
      await js(`document.activeElement === document.querySelector('[data-testid="composer-editable"]')`),
      true,
      "Closing modal via Escape should restore focus to composer",
    );

    await js(`(() => {
      const target = document.querySelector('.composer-executor-pill');
      target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
    })()`);
    await wait(220);
    const afterReopenRightClick = await js(`({
      modalOpen: !!document.querySelector('.composer-device-list-modal'),
      searchValue: document.querySelector('.composer-device-list-search-input')?.value ?? null,
      searchFocused: document.activeElement?.classList?.contains('composer-device-list-search-input'),
      cards: document.querySelectorAll('.device-card').length,
    })`);
    assert.equal(afterReopenRightClick.modalOpen, true, "Reopening via right-click must open modal");
    assert.equal(afterReopenRightClick.searchValue, "", "Reopened modal must NOT retain stale search query");
    assert.equal(afterReopenRightClick.searchFocused, true, "Reopened modal via right-click must auto-focus search input");
    assert.equal(afterReopenRightClick.cards, 12, "Reopened modal must show all 12 devices again");

    // Close via backdrop click outside
    await js(`(() => {
      const bd = document.querySelector('.composer-device-list-backdrop');
      bd.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      bd.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    })()`);
    await wait(120);
    assert.equal(await js(`!!document.querySelector('.composer-device-list-modal')`), false, "Clicking outside backdrop must close modal");

    // 7d) Toggle behavior (open -> close -> reopen) on macOS:
    //     - Cmd+E closes modal while search box is focused & restores focus to composer
    //     - Reopening via Cmd+E clears stale query & auto-focuses search box
    //     - Cmd+E also closes modal when search box is NOT focused (e.g. card summary or refresh button focused)
    //     - Ctrl+E on macOS does NOT close modal; IME composition inside modal does NOT close modal
    //     - Nested DeviceShareModal open -> Cmd+E must NOT close quick device list modal
    //     - Opening from popover button (which unmounts) -> Cmd+E closes & restores focus to composer fallback
    await js(`window.__setPlatform('darwin'); window.__resetNav();`);
    await wait(80);
    await js(`(() => {
      const composer = document.querySelector('[data-testid="composer-editable"]');
      composer.focus();
      composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', metaKey: true, bubbles: true, cancelable: true }));
    })()`);
    await wait(220);
    assert.equal(await js(`!!document.querySelector('.composer-device-list-modal')`), true, "Toggle cycle: initial Cmd+E opens modal");
    assert.equal(
      await js(`document.activeElement?.classList?.contains('composer-device-list-search-input')`),
      true,
      "Toggle cycle: search input is auto-focused on open",
    );

    // Type a query, verify Ctrl+E on macOS and IME Cmd+E do NOT close modal
    await js(`(() => {
      const input = document.querySelector('.composer-device-list-search-input');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'kiri');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', ctrlKey: true, bubbles: true, cancelable: true }));
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', metaKey: true, bubbles: true, cancelable: true }));
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    })()`);
    await wait(100);
    assert.equal(await js(`!!document.querySelector('.composer-device-list-modal')`), true, "macOS Ctrl+E and IME Cmd+E must NOT close modal");

    // Nested DeviceShareModal open -> Cmd+E must NOT close quick device list modal
    await js(`document.querySelector('.device-fold-trigger').click()`);
    await wait(180);
    assert.equal(await js(`!!document.querySelector('.device-share-modal-backdrop')`), true, "Nested DeviceShareModal should open");
    await js(`(() => {
      const shareInput = document.querySelector('.device-share-input') || document.querySelector('.device-share-modal');
      shareInput.focus();
      shareInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', metaKey: true, bubbles: true, cancelable: true }));
    })()`);
    await wait(120);
    const duringNestedShareCmdE = await js(`({
      shareOpen: !!document.querySelector('.device-share-modal-backdrop'),
      quickOpen: !!document.querySelector('.composer-device-list-modal'),
    })`);
    assert.equal(duringNestedShareCmdE.shareOpen, true, "Cmd+E while nested DeviceShareModal is open must not close share modal");
    assert.equal(duringNestedShareCmdE.quickOpen, true, "Cmd+E while nested DeviceShareModal is open must NOT close quick device list modal");

    // Close nested DeviceShareModal via Esc -> quick modal stays open
    await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
    await wait(140);
    assert.equal(await js(`!!document.querySelector('.device-share-modal-backdrop')`), false, "Esc closes nested DeviceShareModal");
    assert.equal(await js(`!!document.querySelector('.composer-device-list-modal')`), true, "Quick modal stays open after nested Esc");

    // Now press Cmd+E while search box is focused -> closes modal & restores focus to composer
    await js(`(() => {
      const input = document.querySelector('.composer-device-list-search-input');
      input.focus();
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', metaKey: true, bubbles: true, cancelable: true }));
    })()`);
    await wait(160);
    const afterToggleCloseFromSearch = await js(`({
      modalOpen: !!document.querySelector('.composer-device-list-modal'),
      composerFocused: document.activeElement === document.querySelector('[data-testid="composer-editable"]'),
    })`);
    assert.equal(afterToggleCloseFromSearch.modalOpen, false, "Second Cmd+E while search input focused must close quick device list");
    assert.equal(afterToggleCloseFromSearch.composerFocused, true, "Closing via Cmd+E must restore focus to composer");

    // Reopen via Cmd+E -> search is empty & auto-focused; then blur search to refresh button and press Cmd+E -> still closes & restores focus!
    await js(`(() => {
      const composer = document.querySelector('[data-testid="composer-editable"]');
      composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', metaKey: true, bubbles: true, cancelable: true }));
    })()`);
    await wait(220);
    const afterToggleReopen = await js(`({
      modalOpen: !!document.querySelector('.composer-device-list-modal'),
      searchFocused: document.activeElement?.classList?.contains('composer-device-list-search-input'),
      searchValue: document.querySelector('.composer-device-list-search-input')?.value ?? null,
      cards: document.querySelectorAll('.device-card').length,
    })`);
    assert.equal(afterToggleReopen.modalOpen, true, "Third Cmd+E must reopen quick device list");
    assert.equal(afterToggleReopen.searchFocused, true, "Reopened modal must auto-focus search input");
    assert.equal(afterToggleReopen.searchValue, "", "Reopened modal must clear stale search term");
    assert.equal(afterToggleReopen.cards, 12, "Reopened modal must show all 12 devices");

    // Move focus away from search input (to header refresh button) and press Cmd+E -> must close & restore focus to composer
    await js(`(() => {
      const refreshBtn = document.querySelector('.composer-device-list-refresh-btn');
      refreshBtn.focus();
      refreshBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', metaKey: true, bubbles: true, cancelable: true }));
    })()`);
    await wait(160);
    const afterToggleCloseUnfocusedSearch = await js(`({
      modalOpen: !!document.querySelector('.composer-device-list-modal'),
      composerFocused: document.activeElement === document.querySelector('[data-testid="composer-editable"]'),
    })`);
    assert.equal(afterToggleCloseUnfocusedSearch.modalOpen, false, "Cmd+E must close quick device list even when search input is NOT focused");
    assert.equal(afterToggleCloseUnfocusedSearch.composerFocused, true, "Closing from non-search control must still restore focus to composer");

    // Open via popover button (whose DOM unmounts when modal opens) -> close via Cmd+E -> restores focus to composer fallback
    await js(`document.querySelector('.composer-executor-pill').click()`);
    await wait(160);
    await js(`document.querySelector('.executor-pill-devices-btn').click()`);
    await wait(220);
    assert.equal(await js(`!!document.querySelector('.composer-device-list-modal')`), true, "Popover button still opens quick modal");
    await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', metaKey: true, bubbles: true, cancelable: true }))`);
    await wait(160);
    assert.equal(await js(`!!document.querySelector('.composer-device-list-modal')`), false, "Cmd+E closes modal opened from popover");
    assert.equal(
      await js(`document.activeElement === document.querySelector('[data-testid="composer-editable"]')`),
      true,
      "Closing modal opened from unmounted popover button must fall back focus cleanly to composer",
    );

    // 7e) Windows platform: Ctrl+E open -> close (search focused & unfocused) -> reopen; Meta+E does NOT open or close; nested share modal yields; code editor / browser yield
    await js(`window.__setPlatform('win32');`);
    await wait(100);
    const winShortcutFacts = await js(`(() => {
      const composer = document.querySelector('[data-testid="composer-editable"]');
      const cm = document.querySelector('[data-testid="cm-editor-input"]');
      const browserUrl = document.querySelector('[data-testid="cobrowser-url-input"]');

      composer.focus();
      composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', metaKey: true, bubbles: true, cancelable: true }));
      const metaEOpened = !!document.querySelector('.composer-device-list-modal');

      cm.focus();
      cm.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', ctrlKey: true, bubbles: true, cancelable: true }));
      const ctrlEInCodeOpened = !!document.querySelector('.composer-device-list-modal');

      browserUrl.focus();
      browserUrl.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', ctrlKey: true, bubbles: true, cancelable: true }));
      const ctrlEInBrowserOpened = !!document.querySelector('.composer-device-list-modal');

      composer.focus();
      composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', ctrlKey: true, bubbles: true, cancelable: true }));
      return { metaEOpened, ctrlEInCodeOpened, ctrlEInBrowserOpened };
    })()`);
    await wait(220);
    const afterWinCtrlE = await js(`({
      modalOpen: !!document.querySelector('.composer-device-list-modal'),
      searchFocused: document.activeElement?.classList?.contains('composer-device-list-search-input'),
    })`);
    assert.equal(winShortcutFacts.metaEOpened, false, "Windows Meta+E must NOT open quick device list");
    assert.equal(winShortcutFacts.ctrlEInCodeOpened, false, "Windows Ctrl+E in code editor must NOT open quick device list");
    assert.equal(winShortcutFacts.ctrlEInBrowserOpened, false, "Windows Ctrl+E in browser URL bar must NOT open quick device list");
    assert.equal(afterWinCtrlE.modalOpen, true, "Windows Ctrl+E from composer must open quick device list modal");
    assert.equal(afterWinCtrlE.searchFocused, true, "Windows Ctrl+E modal must auto-focus search input");

    // Windows Meta+E must NOT close; nested share modal yields to Windows Ctrl+E; then Windows Ctrl+E closes & restores composer focus
    await js(`document.querySelector('.composer-device-list-search-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', metaKey: true, bubbles: true, cancelable: true }))`);
    await wait(80);
    assert.equal(await js(`!!document.querySelector('.composer-device-list-modal')`), true, "Windows Meta+E must NOT close quick device list");

    await js(`document.querySelector('.device-fold-trigger').click()`);
    await wait(160);
    await js(`(document.querySelector('.device-share-input') || document.querySelector('.device-share-modal')).dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', ctrlKey: true, bubbles: true, cancelable: true }))`);
    await wait(100);
    assert.equal(await js(`!!document.querySelector('.composer-device-list-modal')`), true, "Windows Ctrl+E while nested DeviceShareModal is open must NOT close quick modal");
    await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
    await wait(120);

    // Close via Windows Ctrl+E while focus is NOT on search box (card summary focused) -> closes & restores focus to composer
    await js(`(() => {
      const summary = document.querySelector('summary.device-fold-summary');
      summary.focus();
      summary.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', ctrlKey: true, bubbles: true, cancelable: true }));
    })()`);
    await wait(160);
    assert.equal(await js(`!!document.querySelector('.composer-device-list-modal')`), false, "Windows Ctrl+E must close quick device list even when search input is not focused");
    assert.equal(
      await js(`document.activeElement === document.querySelector('[data-testid="composer-editable"]')`),
      true,
      "Windows Ctrl+E close must restore focus to composer",
    );

    // Reopen via Windows Ctrl+E, then close via Esc to confirm Esc still works
    await js(`document.querySelector('[data-testid="composer-editable"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', ctrlKey: true, bubbles: true, cancelable: true }))`);
    await wait(200);
    assert.equal(await js(`!!document.querySelector('.composer-device-list-modal')`), true, "Windows Ctrl+E must reopen quick device list");
    await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
    await wait(120);
    assert.equal(await js(`!!document.querySelector('.composer-device-list-modal')`), false, "Esc must still close modal after toggle cycles");

    // 7f) Card-scoped Tab / Shift+Tab focus navigation:
    //     - Multi-card 2nd & 3rd cards (never falls into 1st card)
    //     - Forward Tab & reverse Shift+Tab wrap inside the highlighted card
    //     - ArrowDown/ArrowUp while inside card updates highlight & returns DOM focus to search box with matching aria-activedescendant
    //     - Filtered cards, rapid synchronous keystrokes, zero-focusable-controls card, shared device card, and nested DeviceShareModal
    await js(`window.__setPlatform('darwin'); window.__resetNav(); window.__deviceCount = 12;`);
    await wait(80);
    await js(`(() => {
      const composer = document.querySelector('[data-testid="composer-editable"]');
      composer.focus();
      composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', metaKey: true, bubbles: true, cancelable: true }));
    })()`);
    await wait(220);

    // ArrowDown twice -> 2nd card (Kiri4090) highlighted -> Tab enters 2nd card's first control, NOT 1st card!
    await js(`(() => {
      const input = document.querySelector('.composer-device-list-search-input');
      input.focus();
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    })()`);
    await wait(80);
    const card2TabCycle = await js(`(() => {
      const cards = [...document.querySelectorAll('.device-card')];
      const card2 = cards[1];
      const input = document.querySelector('.composer-device-list-search-input');
      const fireTab = (shiftKey = false) => {
        const target = document.activeElement || input;
        target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', code: 'Tab', shiftKey, bubbles: true, cancelable: true }));
        const active = document.activeElement;
        return {
          inCard2: card2.contains(active),
          inCard1: cards[0].contains(active),
          tag: active?.tagName?.toLowerCase() || '',
          label: active?.getAttribute?.('aria-label') || active?.textContent?.trim()?.replace(/\\s+/g, ' ') || '',
        };
      };
      const step1 = fireTab(false); // edit btn on card2
      const step2 = fireTab(false); // share btn on card2
      const step3 = fireTab(false); // 能力 summary on card2
      const step4 = fireTab(false); // 工作区技能 summary on card2
      const step5Wrap = fireTab(false); // wraps back to edit btn on card2
      const step6ShiftBack = fireTab(true); // Shift+Tab wraps back to 工作区技能 on card2
      const step7ShiftPrev = fireTab(true); // Shift+Tab moves to 能力 on card2
      return {
        card2Name: card2.querySelector('.device-card-name')?.textContent?.trim(),
        steps: [step1, step2, step3, step4, step5Wrap, step6ShiftBack, step7ShiftPrev],
      };
    })()`);
    assert.equal(card2TabCycle.card2Name, "Kiri4090");
    assert.equal(card2TabCycle.steps[0].inCard2, true, "Tab after highlighting 2nd card must enter 2nd card");
    assert.equal(card2TabCycle.steps[0].inCard1, false, "Tab after highlighting 2nd card must NOT enter 1st card");
    assert.equal(card2TabCycle.steps[0].label, "编辑设备名");
    assert(card2TabCycle.steps[1].label.includes("共享给其他账号"), "2nd Tab stays in card 2 -> share button");
    assert(card2TabCycle.steps[2].label.includes("能力"), "3rd Tab stays in card 2 -> capabilities summary");
    assert(card2TabCycle.steps[3].label.includes("工作区技能"), "4th Tab stays in card 2 -> workspace skills summary");
    assert.equal(card2TabCycle.steps[4].label, "编辑设备名", "Tab wraps cleanly to first control of card 2");
    assert(card2TabCycle.steps[5].label.includes("工作区技能"), "Shift+Tab wraps backward to last control of card 2");
    assert(card2TabCycle.steps[6].label.includes("能力"), "Shift+Tab moves backward inside card 2");
    assert(card2TabCycle.steps.every((s) => s.inCard2 && !s.inCard1), "Every Tab/Shift+Tab step must remain inside card 2");

    // ArrowDown while focused inside card 2 -> highlights 3rd card (Kiri采集中控), syncs focus back to search input + aria-activedescendant,
    // and Shift+Tab enters 3rd card's LAST control!
    await js(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))`);
    await wait(80);
    const arrowFromCardToCard3 = await js(`(() => {
      const cards = [...document.querySelectorAll('.device-card')];
      const input = document.querySelector('.composer-device-list-search-input');
      const card3 = cards[2];
      const beforeTab = {
        searchFocused: document.activeElement === input,
        card3Selected: card3.getAttribute('data-keyboard-selected') === 'true',
        ariaActiveMatchesCard3: input.getAttribute('aria-activedescendant') === card3.id,
      };
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', code: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
      const afterShiftTab = {
        inCard3: card3.contains(document.activeElement),
        inCard1: cards[0].contains(document.activeElement),
        label: document.activeElement?.textContent?.trim()?.replace(/\\s+/g, ' ') || '',
      };
      return { card3Name: card3.querySelector('.device-card-name')?.textContent?.trim(), beforeTab, afterShiftTab };
    })()`);
    assert.equal(arrowFromCardToCard3.card3Name, "Kiri采集中控");
    assert.equal(arrowFromCardToCard3.beforeTab.searchFocused, true, "ArrowDown from inside card 2 must sync focus back to search input");
    assert.equal(arrowFromCardToCard3.beforeTab.card3Selected, true, "ArrowDown from inside card 2 must highlight 3rd card");
    assert.equal(arrowFromCardToCard3.beforeTab.ariaActiveMatchesCard3, true, "aria-activedescendant must match 3rd card id");
    assert.equal(arrowFromCardToCard3.afterShiftTab.inCard3, true, "Shift+Tab from search must enter 3rd card");
    assert.equal(arrowFromCardToCard3.afterShiftTab.inCard1, false, "Shift+Tab must NOT enter 1st card");
    assert(arrowFromCardToCard3.afterShiftTab.label.includes("工作区技能"), "Shift+Tab must enter last control of 3rd card");

    // Rapid synchronous keystrokes: from card 3, ArrowUp -> ArrowUp -> ArrowDown -> ArrowDown -> Tab in one tick -> lands on card 3!
    const rapidSyncFacts = await js(`(() => {
      const input = document.querySelector('.composer-device-list-search-input');
      const cards = [...document.querySelectorAll('.device-card')];
      // Focus search, reset to card 0 via ArrowUp x2, then rapid ArrowDown x2 + Tab in one synchronous tick -> card 3 (index 2)
      input.focus();
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', code: 'Tab', bubbles: true, cancelable: true }));
      const active = document.activeElement;
      return {
        inCard3: cards[2].contains(active),
        inCard1: cards[0].contains(active),
      };
    })()`);
    assert.equal(rapidSyncFacts.inCard3, true, "Rapid synchronous Arrow + Tab must land on 3rd card");
    assert.equal(rapidSyncFacts.inCard1, false, "Rapid synchronous Arrow + Tab must NOT land on 1st card");

    // Zero-focusable-controls card: disable all controls in card 2 -> highlight card 2 -> Tab / Shift+Tab must NOT jump to card 1!
    const zeroFocusableFacts = await js(`(() => {
      const input = document.querySelector('.composer-device-list-search-input');
      const cards = [...document.querySelectorAll('.device-card')];
      const card2 = cards[1];
      const buttons = [...card2.querySelectorAll('button')];
      const summaries = [...card2.querySelectorAll('summary')];
      buttons.forEach((b) => { b.disabled = true; });
      summaries.forEach((s) => { s.setAttribute('tabindex', '-1'); });

      // Move highlight from card 3 up to card 2
      document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
      const afterArrow = document.activeElement === input;
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', code: 'Tab', bubbles: true, cancelable: true }));
      const afterTab = {
        staysOnSearch: document.activeElement === input,
        inCard1: cards[0].contains(document.activeElement),
      };
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', code: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
      const afterShiftTab = {
        staysOnSearch: document.activeElement === input,
        inCard1: cards[0].contains(document.activeElement),
      };

      // Restore card 2 controls
      buttons.forEach((b) => { b.disabled = false; });
      summaries.forEach((s) => { s.removeAttribute('tabindex'); });
      return { afterArrow, afterTab, afterShiftTab };
    })()`);
    assert.equal(zeroFocusableFacts.afterArrow, true);
    assert.equal(zeroFocusableFacts.afterTab.staysOnSearch, true, "Tab on 0-focusable card must safely keep focus on search input");
    assert.equal(zeroFocusableFacts.afterTab.inCard1, false, "Tab on 0-focusable card must NOT jump into card 1");
    assert.equal(zeroFocusableFacts.afterShiftTab.staysOnSearch, true, "Shift+Tab on 0-focusable card must safely keep focus on search input");
    assert.equal(zeroFocusableFacts.afterShiftTab.inCard1, false, "Shift+Tab on 0-focusable card must NOT jump into card 1");

    // Filtered list Tab navigation: filter "kiri" (3 cards) -> ArrowDown to 2nd filtered card (Kiri采集中控) -> Tab enters 2nd filtered card!
    await js(`(() => {
      const input = document.querySelector('.composer-device-list-search-input');
      input.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'kiri');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await wait(100);
    const filteredTabFacts = await js(`(() => {
      const input = document.querySelector('.composer-device-list-search-input');
      const cards = [...document.querySelectorAll('.device-card')];
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', code: 'Tab', bubbles: true, cancelable: true }));
      const active = document.activeElement;
      return {
        filteredCount: cards.length,
        card2Name: cards[1]?.querySelector('.device-card-name')?.textContent?.trim(),
        inFilteredCard2: cards[1]?.contains(active),
        inFilteredCard1: cards[0]?.contains(active),
      };
    })()`);
    assert.equal(filteredTabFacts.filteredCount, 3);
    assert.equal(filteredTabFacts.card2Name, "Kiri采集中控");
    assert.equal(filteredTabFacts.inFilteredCard2, true, "Tab on filtered 2nd card must enter filtered 2nd card");
    assert.equal(filteredTabFacts.inFilteredCard1, false, "Tab on filtered 2nd card must NOT enter filtered 1st card");

    // Shared device card Tab & Shift+Tab (no edit/share button; includes shared help tooltip + capabilities + skills)
    await js(`(() => {
      const input = document.querySelector('.composer-device-list-search-input');
      input.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'dev_dele');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await wait(100);
    const sharedCardTabFacts = await js(`(() => {
      const input = document.querySelector('.composer-device-list-search-input');
      const sharedCard = document.querySelector('.device-card');
      const steps = [];
      for (let i = 0; i < 4; i++) {
        (document.activeElement || input).dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', code: 'Tab', bubbles: true, cancelable: true }));
        steps.push({
          inSharedCard: sharedCard.contains(document.activeElement),
          cls: document.activeElement?.className || '',
          text: document.activeElement?.textContent?.trim()?.replace(/\\s+/g, ' ') || '',
        });
      }
      document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', code: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
      const backStep = {
        inSharedCard: sharedCard.contains(document.activeElement),
        text: document.activeElement?.textContent?.trim()?.replace(/\\s+/g, ' ') || '',
      };
      return { steps, backStep };
    })()`);
    assert(sharedCardTabFacts.steps.every((s) => s.inSharedCard), "Tab on shared device card must stay inside shared card");
    assert(sharedCardTabFacts.steps[0].cls.includes("device-shared-source-help"), "Shared card 1st focusable should be risk help tooltip trigger");
    assert(sharedCardTabFacts.steps[1].text.includes("能力"), "Shared card 2nd focusable should be capabilities summary");
    assert(sharedCardTabFacts.steps[2].text.includes("工作区技能"), "Shared card 3rd focusable should be workspace skills summary");
    assert(sharedCardTabFacts.steps[3].cls.includes("device-shared-source-help"), "Shared card Tab should wrap to first focusable");
    assert(sharedCardTabFacts.backStep.inSharedCard && sharedCardTabFacts.backStep.text.includes("工作区技能"), "Shared card Shift+Tab should reverse cleanly");

    // 7g) Cmd+F (macOS) / Ctrl+F (Windows) inside quick device list focuses search box without triggering global sidebar find:
    //     - From focused card control with existing query -> focuses search input & preserves query
    //     - When search input already focused -> stays focused & preserves query, sidebar find blocked
    //     - Wrong platform modifier & IME -> do not hijack
    //     - Nested DeviceShareModal open -> Tab stays trapped in share modal & Cmd+F/Ctrl+F does NOT pull focus to device list search
    //     - After closing quick device list -> Cmd+F (macOS) / Ctrl+F (Windows) resumes triggering global sidebar find
    await js(`window.__sidebarFindCount = 0;`);
    await js(`(() => {
      const input = document.querySelector('.composer-device-list-search-input');
      input.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'kiri');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await wait(100);

    // Move focus to a card control, then press Cmd+F on macOS -> focuses search box, keeps 'kiri', sidebar find stays 0
    const macCmdFFacts = await js(`(() => {
      const box = document.querySelector('.composer-device-list-search-box');
      const input = document.querySelector('.composer-device-list-search-input');
      const cardBtn = document.querySelector('.device-card .device-fold-trigger');
      const cueSeqBeforeCmdF = box?.dataset?.focusCueSeq || '';
      const restRect = box ? box.getBoundingClientRect().toJSON() : null;
      cardBtn.focus();

      // Wrong modifier on macOS (Ctrl+F) must NOT hijack
      const ctrlFEv = new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', ctrlKey: true, bubbles: true, cancelable: true });
      cardBtn.dispatchEvent(ctrlFEv);
      const ctrlFStayedOnBtn = document.activeElement === cardBtn;

      // Cmd+F from card control -> focuses search input, preserves query, blocks sidebar find, plays shared focus cue
      const cmdFFromCardEv = new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', metaKey: true, bubbles: true, cancelable: true });
      cardBtn.dispatchEvent(cmdFFromCardEv);
      const peakRect = box ? box.getBoundingClientRect().toJSON() : null;
      const afterFromCard = {
        prevented: cmdFFromCardEv.defaultPrevented,
        searchFocused: document.activeElement === input,
        valuePreserved: input.value === 'kiri',
        sidebarFindCount: window.__sidebarFindCount,
        cueActive: !!box?.classList?.contains('shortcut-focus-cue--active'),
        cueSeq: box?.dataset?.focusCueSeq || '',
        rectUnchanged: Boolean(restRect && peakRect && restRect.width === peakRect.width && restRect.height === peakRect.height && restRect.top === peakRect.top && restRect.left === peakRect.left),
      };

      // Cmd+F when search input is ALREADY focused -> stays focused, keeps query, blocks sidebar find, replays cue
      const cmdFAlreadyFocusedEv = new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', metaKey: true, bubbles: true, cancelable: true });
      input.dispatchEvent(cmdFAlreadyFocusedEv);
      const afterAlreadyFocused = {
        prevented: cmdFAlreadyFocusedEv.defaultPrevented,
        searchFocused: document.activeElement === input,
        valuePreserved: input.value === 'kiri',
        sidebarFindCount: window.__sidebarFindCount,
        cueActive: !!box?.classList?.contains('shortcut-focus-cue--active'),
        cueSeq: box?.dataset?.focusCueSeq || '',
      };

      // IME composing -> Cmd+F must NOT be intercepted
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      const imeCmdFEv = new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', metaKey: true, bubbles: true, cancelable: true });
      input.dispatchEvent(imeCmdFEv);
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));

      return {
        cueSeqBeforeCmdF,
        ctrlFStayedOnBtn,
        afterFromCard,
        afterAlreadyFocused,
        imePrevented: imeCmdFEv.defaultPrevented,
      };
    })()`);
    assert.equal(macCmdFFacts.cueSeqBeforeCmdF, '', "Cmd+E open / plain focus must NOT trigger Cmd+F focus cue");
    assert.equal(macCmdFFacts.ctrlFStayedOnBtn, true, "macOS Ctrl+F must not steal focus from card button");
    assert.equal(macCmdFFacts.afterFromCard.prevented, true);
    assert.equal(macCmdFFacts.afterFromCard.searchFocused, true, "macOS Cmd+F from card control must focus device search input");
    assert.equal(macCmdFFacts.afterFromCard.valuePreserved, true, "macOS Cmd+F must preserve existing search query");
    assert.equal(macCmdFFacts.afterFromCard.sidebarFindCount, 0, "macOS Cmd+F inside modal must NOT trigger global sidebar find");
    assert.equal(macCmdFFacts.afterFromCard.cueActive, true, "macOS Cmd+F must trigger shared inward focus cue on device search box");
    assert.equal(macCmdFFacts.afterFromCard.cueSeq, '1', "macOS Cmd+F must increment focusCueSeq to 1");
    assert.equal(macCmdFFacts.afterFromCard.rectUnchanged, true, "device search focus cue must cause zero layout shift");
    assert.equal(macCmdFFacts.afterAlreadyFocused.prevented, true);
    assert.equal(macCmdFFacts.afterAlreadyFocused.searchFocused, true, "macOS Cmd+F while already in search must keep search focused");
    assert.equal(macCmdFFacts.afterAlreadyFocused.valuePreserved, true, "macOS Cmd+F while already in search must preserve query");
    assert.equal(macCmdFFacts.afterAlreadyFocused.sidebarFindCount, 0, "macOS Cmd+F while already in search must NOT trigger global sidebar find");
    assert.equal(macCmdFFacts.afterAlreadyFocused.cueActive, true, "repeat Cmd+F must replay shared focus cue");
    assert.equal(macCmdFFacts.afterAlreadyFocused.cueSeq, '2', "repeat Cmd+F must increment focusCueSeq to 2");
    assert.equal(macCmdFFacts.imePrevented, false, "IME Cmd+F must NOT be intercepted");

    // Nested DeviceShareModal: Tab stays inside share modal AND Cmd+F must NOT pull focus back to quick device list search!
    await js(`document.querySelector('.device-card .device-fold-trigger').click()`);
    await wait(160);
    const nestedModalTabAndFind = await js(`(() => {
      const shareModal = document.querySelector('.device-share-modal');
      const shareInput = document.querySelector('.device-share-input');
      const searchInput = document.querySelector('.composer-device-list-search-input');
      shareInput.focus();
      const cmdFEv = new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', metaKey: true, bubbles: true, cancelable: true });
      shareInput.dispatchEvent(cmdFEv);
      const afterCmdF = {
        stillInShareModal: shareModal.contains(document.activeElement),
        stoleToDeviceSearch: document.activeElement === searchInput,
        sidebarFindCount: window.__sidebarFindCount,
      };
      // Shift+Tab / Tab inside DeviceShareModal must stay inside share modal
      const lastBtn = shareModal.querySelector('.device-share-modal-footer button');
      lastBtn.focus();
      lastBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', code: 'Tab', bubbles: true, cancelable: true }));
      const tabStayedInShareModal = shareModal.contains(document.activeElement);
      return { afterCmdF, tabStayedInShareModal };
    })()`);
    assert.equal(nestedModalTabAndFind.afterCmdF.stillInShareModal, true, "Cmd+F while nested DeviceShareModal is open must keep focus in share modal");
    assert.equal(nestedModalTabAndFind.afterCmdF.stoleToDeviceSearch, false, "Cmd+F while nested DeviceShareModal is open must NOT pull focus to device search");
    assert.equal(nestedModalTabAndFind.afterCmdF.sidebarFindCount, 0, "Cmd+F while nested DeviceShareModal is open must NOT trigger global sidebar find");
    assert.equal(nestedModalTabAndFind.tabStayedInShareModal, true, "Tab inside nested DeviceShareModal must stay trapped inside share modal");

    // Close nested share modal, then close quick device list via Cmd+E -> global Cmd+F resumes working!
    await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
    await wait(120);
    await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', metaKey: true, bubbles: true, cancelable: true }))`);
    await wait(160);
    assert.equal(await js(`!!document.querySelector('.composer-device-list-modal')`), false, "Cmd+E closes quick modal cleanly after Tab/Cmd+F interactions");
    await js(`document.querySelector('[data-testid="composer-editable"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', metaKey: true, bubbles: true, cancelable: true }))`);
    await wait(60);
    assert.equal(await js(`window.__sidebarFindCount`), 1, "After closing quick device list, macOS Cmd+F must trigger original global sidebar find");

    // Windows Ctrl+F inside quick device list (card focus, already focused, nested share modal, and after close)
    await js(`window.__setPlatform('win32'); window.__sidebarFindCount = 0;`);
    await wait(100);
    await js(`(() => {
      const composer = document.querySelector('[data-testid="composer-editable"]');
      composer.focus();
      composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', ctrlKey: true, bubbles: true, cancelable: true }));
    })()`);
    await wait(200);
    await js(`(() => {
      const input = document.querySelector('.composer-device-list-search-input');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'kiri');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await wait(100);
    const winCtrlFFacts = await js(`(() => {
      const input = document.querySelector('.composer-device-list-search-input');
      const cardSummary = document.querySelector('.device-card summary.device-fold-summary');
      cardSummary.focus();

      // Meta+F on Windows must NOT hijack
      cardSummary.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', metaKey: true, bubbles: true, cancelable: true }));
      const metaFStayedOnSummary = document.activeElement === cardSummary;

      // Ctrl+F from card summary -> focuses search box, keeps 'kiri', sidebar find stays 0
      const ctrlFEv = new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', ctrlKey: true, bubbles: true, cancelable: true });
      cardSummary.dispatchEvent(ctrlFEv);
      return {
        metaFStayedOnSummary,
        prevented: ctrlFEv.defaultPrevented,
        searchFocused: document.activeElement === input,
        valuePreserved: input.value === 'kiri',
        sidebarFindCount: window.__sidebarFindCount,
      };
    })()`);
    assert.equal(winCtrlFFacts.metaFStayedOnSummary, true, "Windows Meta+F must not hijack focus");
    assert.equal(winCtrlFFacts.prevented, true);
    assert.equal(winCtrlFFacts.searchFocused, true, "Windows Ctrl+F from card control must focus device search input");
    assert.equal(winCtrlFFacts.valuePreserved, true, "Windows Ctrl+F must preserve existing search query");
    assert.equal(winCtrlFFacts.sidebarFindCount, 0, "Windows Ctrl+F inside modal must NOT trigger global sidebar find");

    // Nested share modal on Windows -> Ctrl+F does NOT pull focus to device search
    await js(`document.querySelector('.device-card .device-fold-trigger').click()`);
    await wait(160);
    const winNestedCtrlF = await js(`(() => {
      const shareModal = document.querySelector('.device-share-modal');
      const shareInput = document.querySelector('.device-share-input');
      shareInput.focus();
      shareInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', ctrlKey: true, bubbles: true, cancelable: true }));
      return {
        stillInShareModal: shareModal.contains(document.activeElement),
        sidebarFindCount: window.__sidebarFindCount,
      };
    })()`);
    assert.equal(winNestedCtrlF.stillInShareModal, true, "Windows Ctrl+F while nested DeviceShareModal is open must keep focus in share modal");
    assert.equal(winNestedCtrlF.sidebarFindCount, 0, "Windows Ctrl+F while nested DeviceShareModal is open must NOT trigger global sidebar find");

    // Close nested share modal first so quick device list modal is topmost again
    await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
    await wait(120);

    // 7c) Keyboard :focus-visible & card highlight styles in Light, Dark, and forced-colors: active
    //     Verify cards & in-card controls use restrained, card-fitting local rings (NO harsh #2563eb blue box)
    //     and restore crisp 2px solid outline under forced-colors: active for accessibility.
    await js(`document.querySelector('.composer-device-list-search-input') && (document.querySelector('.composer-device-list-search-input').value = '')`);
    const readFocusStyleFacts = async (selector) => {
      return js(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        const cs = getComputedStyle(el);
        return {
          matchesFocusVisible: el.matches(':focus-visible'),
          outlineStyle: cs.outlineStyle,
          outlineWidth: cs.outlineWidth,
          outlineColor: cs.outlineColor,
          borderColor: cs.borderColor,
          boxShadow: cs.boxShadow,
        };
      })()`);
    };

    const sendRealTab = async () => {
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Tab' });
      await wait(40);
    };

    // Ensure WebContents is focused so Chromium evaluates :focus-visible identically to an active desktop window
    win.webContents.focus();
    await wait(40);

    // Re-focus search with cleared query, ArrowDown to highlight 1st (online) card, Tab into in-card controls
    await js(`(() => {
      const clearBtn = document.querySelector('.composer-device-list-search-clear');
      if (clearBtn) clearBtn.click();
      const input = document.querySelector('.composer-device-list-search-input');
      input?.focus();
    })()`);
    await wait(80);
    await js(`document.querySelector('.composer-device-list-search-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))`);
    await wait(60);

    for (const theme of ['light', 'dark']) {
      if (theme === 'dark') {
        await js(`document.documentElement.setAttribute('data-theme', 'dark')`);
      } else {
        await js(`document.documentElement.removeAttribute('data-theme')`);
      }
      await wait(30);

      // Selected online card must NOT use harsh #2563eb blue border/shadow
      const onlineCardStyle = await readFocusStyleFacts('.composer-device-list-modal .device-card.is-online.is-keyboard-selected');
      assert.ok(onlineCardStyle, `${theme}: expected selected online card`);
      assert.equal(onlineCardStyle.borderColor.includes('37, 99, 235'), false, `${theme}: online card must not use #2563eb blue border`);
      assert.equal(onlineCardStyle.boxShadow.includes('37, 99, 235'), false, `${theme}: online card must not use #2563eb blue glow`);
      assert.notEqual(onlineCardStyle.boxShadow, 'none', `${theme}: online card must show clear local highlight ring`);

      // Real keyboard Tab into in-card controls so :focus-visible actually triggers in Chromium
      await js(`document.querySelector('.composer-device-list-search-input')?.focus()`);
      await wait(20);
      await sendRealTab();
      const focusedAfterTab1 = await js(`(() => {
        const el = document.activeElement;
        if (!el) return null;
        const cs = getComputedStyle(el);
        return {
          className: el.className,
          matchesFocusVisible: el.matches(':focus-visible'),
          outlineStyle: cs.outlineStyle,
          outlineColor: cs.outlineColor,
          boxShadow: cs.boxShadow,
        };
      })()`);
      assert.ok(focusedAfterTab1, `${theme}: Tab must focus first in-card control`);
      assert.equal(
        focusedAfterTab1.matchesFocusVisible,
        true,
        `${theme}: real keyboard Tab must activate :focus-visible (got ${JSON.stringify(focusedAfterTab1)})`,
      );
      assert.equal(focusedAfterTab1.outlineStyle, 'none', `${theme}: in-card control must replace harsh browser/blue outline`);
      assert.equal(focusedAfterTab1.boxShadow.includes('37, 99, 235'), false, `${theme}: in-card focus ring must not be #2563eb blue`);
      assert.notEqual(focusedAfterTab1.boxShadow, 'none', `${theme}: in-card control must display a visible local focus ring`);

      // Step through card controls until hitting both .device-fold-trigger and .device-fold-summary
      let sawFoldTrigger = focusedAfterTab1.className.includes('device-fold-trigger');
      let sawFoldSummary = focusedAfterTab1.className.includes('device-fold-summary');
      for (let i = 0; i < 6 && !(sawFoldTrigger && sawFoldSummary); i += 1) {
        await sendRealTab();
        const cur = await js(`(() => {
          const el = document.activeElement;
          if (!el) return null;
          const cs = getComputedStyle(el);
          return {
            className: el.className,
            matchesFocusVisible: el.matches(':focus-visible'),
            outlineStyle: cs.outlineStyle,
            boxShadow: cs.boxShadow,
          };
        })()`);
        if (cur?.className?.includes('device-fold-trigger') && !sawFoldTrigger) {
          sawFoldTrigger = true;
          assert.equal(cur.matchesFocusVisible, true, `${theme}: .device-fold-trigger must match :focus-visible`);
          assert.equal(cur.outlineStyle, 'none', `${theme}: .device-fold-trigger must not draw harsh blue outline`);
          assert.notEqual(cur.boxShadow, 'none', `${theme}: .device-fold-trigger must show visible local focus ring`);
        }
        if (cur?.className?.includes('device-fold-summary') && !sawFoldSummary) {
          sawFoldSummary = true;
          assert.equal(cur.matchesFocusVisible, true, `${theme}: .device-fold-summary must match :focus-visible`);
          assert.equal(cur.outlineStyle, 'none', `${theme}: .device-fold-summary must not draw UA blue outline`);
          assert.notEqual(cur.boxShadow, 'none', `${theme}: .device-fold-summary must show visible inset focus ring`);
        }
      }
      assert.equal(sawFoldTrigger, true, `${theme}: must verify .device-fold-trigger:focus-visible`);
      assert.equal(sawFoldSummary, true, `${theme}: must verify .device-fold-summary:focus-visible`);
    }

    // forced-colors: active accessibility check via CDP Emulation
    win.webContents.debugger.attach('1.3');
    try {
      await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {
        features: [{ name: 'forced-colors', value: 'active' }],
      });
      await wait(40);
      const forcedFacts = await js(`(() => {
        const active = document.activeElement;
        const card = document.querySelector('.composer-device-list-modal .device-card.is-keyboard-selected');
        const activeCs = active ? getComputedStyle(active) : null;
        const cardCs = card ? getComputedStyle(card) : null;
        return {
          activeMatchesFocusVisible: !!active?.matches?.(':focus-visible'),
          activeOutlineStyle: activeCs?.outlineStyle || '',
          activeOutlineWidth: activeCs?.outlineWidth || '',
          cardOutlineStyle: cardCs?.outlineStyle || '',
          cardOutlineWidth: cardCs?.outlineWidth || '',
        };
      })()`);
      assert.equal(forcedFacts.activeMatchesFocusVisible, true, 'forced-colors: active control must match :focus-visible');
      assert.equal(forcedFacts.activeOutlineStyle, 'solid', 'forced-colors: active control must restore solid Highlight outline');
      assert.equal(forcedFacts.activeOutlineWidth, '2px', 'forced-colors: active control outline must be 2px');
      assert.equal(forcedFacts.cardOutlineStyle, 'solid', 'forced-colors: keyboard-selected card must restore solid outline');
      assert.equal(forcedFacts.cardOutlineWidth, '2px', 'forced-colors: keyboard-selected card outline must be 2px');
      await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [] });
    } finally {
      win.webContents.debugger.detach();
    }
    await js(`document.documentElement.removeAttribute('data-theme')`);
    await wait(30);

    // Close quick modal -> Windows Ctrl+F resumes triggering global sidebar find
    await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', ctrlKey: true, bubbles: true, cancelable: true }))`);
    await wait(160);
    assert.equal(await js(`!!document.querySelector('.composer-device-list-modal')`), false);
    await js(`document.querySelector('[data-testid="composer-editable"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', ctrlKey: true, bubbles: true, cancelable: true }))`);
    await wait(60);
    assert.equal(await js(`window.__sidebarFindCount`), 1, "After closing quick device list, Windows Ctrl+F must trigger original global sidebar find");

    // 8) Web contract: shared BackgroundTasksPill invokes onOpenDeviceList directly with NO nested quick modal (both popover button & right-click)
    await js(`window.__resetNav(); window.__setMode('web');`);
    await wait(150);
    await js(`document.querySelector('.composer-executor-pill').click()`);
    await wait(200);
    await js(`document.querySelector('.executor-pill-devices-btn').click()`);
    await wait(150);
    const webFacts = await js(`({
      directOpens: window.__webDirectOpens,
      quickModalMounted: !!document.querySelector('.composer-device-list-modal'),
      popoverStillOpen: !!document.querySelector('.executor-pill-panel'),
      nav: window.__getNav(),
    })`);
    assert.equal(webFacts.directOpens, 1, "Web path should call onOpenDeviceList directly");
    assert.equal(webFacts.quickModalMounted, false, "Web path must NEVER mount Desktop quick modal");
    assert.equal(webFacts.popoverStillOpen, false, "Web path must close popover on click");
    assert.equal(webFacts.nav.activeTab, "settings");
    assert.equal(webFacts.nav.activeSettingsSection, "devices");

    // 8b) Web right-click shortcut on icon opens Settings devices tab directly with NO nested quick modal
    await js(`window.__resetNav();`);
    await wait(100);
    const webRightClickFacts = await js(`(() => {
      const icon = document.querySelector('.composer-executor-pill svg') || document.querySelector('.composer-executor-pill');
      const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
      icon.dispatchEvent(ev);
      return { defaultPrevented: ev.defaultPrevented };
    })()`);
    await wait(150);
    const afterWebRightClick = await js(`({
      directOpens: window.__webDirectOpens,
      quickModalMounted: !!document.querySelector('.composer-device-list-modal'),
      popoverOpen: !!document.querySelector('.executor-pill-panel'),
      nav: window.__getNav(),
    })`);
    assert.equal(webRightClickFacts.defaultPrevented, true, "Web right-click must prevent native context menu");
    assert.equal(afterWebRightClick.directOpens, 2, "Web right-click must directly invoke onOpenDeviceList");
    assert.equal(afterWebRightClick.quickModalMounted, false, "Web right-click must NEVER mount Desktop quick modal");
    assert.equal(afterWebRightClick.popoverOpen, false, "Web right-click must not open popover");
    assert.equal(afterWebRightClick.nav.activeTab, "settings");
    assert.equal(afterWebRightClick.nav.activeSettingsSection, "devices");

    assert.equal(consoleErrors.length, 0, "Zero console errors expected, got: " + consoleErrors.join(" | "));
    console.log("PASS: composer device list popover, 3-col/narrow quick modal, right-click shortcut, z-index/Esc, settings jump, and Web direct-nav contract");
  } finally {
    win.close();
    app.exit(process.exitCode || 0);
  }
}

if (process.versions.electron) {
  runElectronRunner(process.env.FLOPS_TEST_OUT, process.env.FLOPS_TEST_SHOTS).catch((e) => {
    console.error(e);
    process.exitCode = 1;
    require("electron").app.exit(1);
  });
} else {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-device-modal-test-"));
  const userDataDir = path.join(outDir, "user-data");
  const shotDir = process.argv[2] || "";
  buildFixture(outDir)
    .then(() => {
      const electronBin = require("electron");
      const res = spawnSync(electronBin, [`--user-data-dir=${userDataDir}`, __filename], {
        stdio: "inherit",
        env: { ...process.env, FLOPS_TEST_OUT: outDir, FLOPS_TEST_SHOTS: shotDir },
      });
      fs.rmSync(outDir, { recursive: true, force: true });
      process.exit(res.status ?? 1);
    })
    .catch((e) => {
      console.error(e);
      fs.rmSync(outDir, { recursive: true, force: true });
      process.exit(1);
    });
}
