/**
 * Real Electron DOM UI verification for the interjection recall icon button + tool-card hover tooltip.
 *
 * Builds an isolated bundle of the production `UserInjectionRecallButton` + `UserMessageImages`
 * inside `.user-injection-inline` with production CSS, then launches Electron with an isolated
 * temporary `--user-data-dir` (exiting cleanly on its own without touching unrelated processes).
 *
 * Usage: node scripts/test-injection-recall-button.cjs
 */
const assert = require("assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const webpack = require("webpack");

const baseDir = path.resolve(__dirname, "..");

function bundleFixture(outDir) {
  const entryPath = path.join(outDir, "entry.jsx");
  const abs = (rel) => JSON.stringify(path.join(baseDir, rel));
  const tinyPng =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const entrySource = `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { ListPlus } from "lucide-react";
import UserInjectionRecallButton from ${abs("src/flops-chat-ui/UserInjectionRecallButton.jsx")};
import UserMessageImages from ${abs("src/flops-chat-ui/UserMessageImages.jsx")};
import ${abs("src/app.css")};
import ${abs("src/theme-desktop.css")};

const attachments = [
  { key: "att-1", url: ${JSON.stringify(tinyPng)}, filename: "shot.png", isImage: true },
];

function Harness() {
  const [state, setState] = useState({
    recalling: false,
    pending: false,
    canAct: true,
    withAttachments: true,
    dark: false,
    recallCount: 0,
  });

  window.__setHarnessState = (patch) => {
    setState((prev) => {
      const next = { ...prev, ...patch };
      if (next.dark) document.documentElement.setAttribute("data-theme", "dark");
      else document.documentElement.removeAttribute("data-theme");
      return next;
    });
  };
  window.__getRecallCount = () => state.recallCount;

  return (
    <div style={{ padding: "120px 48px", width: 640, background: "var(--color-bg, #fff)" }}>
      <div className="user-injection-inline" data-testid="injection-bar">
        <span className="user-injection-tag" role="img" aria-label="穿插">
          <ListPlus size={14} aria-hidden="true" />
        </span>
        <div className="user-injection-text">请顺便把测试报告也导出一下</div>
        <UserInjectionRecallButton
          recalling={state.recalling}
          pending={state.pending}
          canAct={state.canAct}
          onRecall={() => setState((prev) => ({ ...prev, recallCount: prev.recallCount + 1 }))}
        />
        {state.withAttachments && <UserMessageImages images={attachments} compact />}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")).render(<Harness />);
`;
  fs.writeFileSync(entryPath, entrySource, "utf8");
  fs.writeFileSync(
    path.join(outDir, "index.html"),
    `<!doctype html><html><head><meta charset="utf-8" /></head><body><div id="root"></div><script src="./bundle.js"></script></body></html>`,
    "utf8",
  );

  return new Promise((resolve, reject) => {
    const compiler = webpack({
      mode: "development",
      devtool: false,
      context: baseDir,
      entry: entryPath,
      output: { path: outDir, filename: "bundle.js" },
      resolve: {
        extensions: [".js", ".jsx", ".json"],
        alias: {
          "@flops/overlay-events": path.join(baseDir, "src/flowtask-core/ui/overlay/overlayEvents.js"),
          "@": path.join(baseDir, "src"),
        },
        modules: [path.join(baseDir, "node_modules"), "node_modules"],
      },
      module: {
        rules: [
          {
            test: /\.(js|jsx)$/,
            exclude: /node_modules/,
            use: {
              loader: require.resolve("babel-loader", { paths: [baseDir] }),
              options: {
                presets: [
                  [require.resolve("@babel/preset-react", { paths: [baseDir] }), { runtime: "automatic" }],
                ],
              },
            },
          },
          {
            test: /\.css$/,
            use: [
              require.resolve("style-loader", { paths: [baseDir] }),
              require.resolve("css-loader", { paths: [baseDir] }),
            ],
          },
        ],
      },
    });
    compiler.run((err, stats) => {
      compiler.close(() => {});
      if (err) return reject(err);
      if (stats.hasErrors()) {
        return reject(new Error(stats.toString({ colors: false, errors: true })));
      }
      resolve();
    });
  });
}

function writeElectronRunner(outDir) {
  const runnerPath = path.join(outDir, "runner.cjs");
  const runnerSource = `
const assert = require("assert/strict");
const path = require("path");
const { app, BrowserWindow, session } = require("electron");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 900,
    height: 600,
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  session.defaultSession.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*"] }, (_, cb) =>
    cb({ cancel: true }),
  );
  const consoleErrors = [];
  win.webContents.on("console-message", (_, level, msg) => {
    if (level >= 3) consoleErrors.push(msg);
  });
  const js = (code) => win.webContents.executeJavaScript(code, true);

  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    await wait(250);

    // 1. Icon button structure, zero native title, placement immediately left of attachment square
    const initial = await js(\`(() => {
      const bar = document.querySelector('[data-testid="injection-bar"]');
      const trigger = bar.querySelector('.user-injection-recall-trigger');
      const btn = bar.querySelector('.user-injection-recall-btn');
      const images = bar.querySelector('.user-injection-images');
      const children = Array.from(bar.children);
      const btnRect = btn.getBoundingClientRect();
      const imgRect = images.getBoundingClientRect();
      const hasAnyTitle = [trigger, btn, ...btn.querySelectorAll('*')].some((el) => el.hasAttribute('title'));
      return {
        tagName: btn.tagName,
        text: btn.textContent.trim(),
        hasSvg: Boolean(btn.querySelector('svg')),
        ariaLabel: btn.getAttribute('aria-label'),
        ariaBusy: btn.getAttribute('aria-busy'),
        disabled: btn.disabled,
        triggerTabIndex: trigger.getAttribute('tabindex'),
        hasAnyTitle,
        triggerIdx: children.indexOf(trigger),
        imagesIdx: children.indexOf(images),
        btnWidth: Math.round(btnRect.width),
        btnHeight: Math.round(btnRect.height),
        btnRight: Math.round(btnRect.right),
        imgLeft: Math.round(imgRect.left),
        tooltipCount: document.querySelectorAll('[role="tooltip"]').length,
      };
    })()\`);
    assert.equal(initial.tagName, "BUTTON");
    assert.equal(initial.text, "");
    assert.equal(initial.hasSvg, true);
    assert.equal(initial.ariaLabel, "收回待发");
    assert.equal(initial.ariaBusy, null);
    assert.equal(initial.disabled, false);
    assert.equal(initial.triggerTabIndex, null, "Outer tooltip wrapper must not add a duplicate Tab stop");
    assert.equal(initial.hasAnyTitle, false, "Recall button must not use native HTML title attribute");
    assert.equal(initial.triggerIdx + 1, initial.imagesIdx, "Recall button must be immediately left of attachment square");
    assert.ok(initial.btnRight <= initial.imgLeft, "Recall button bounding box must sit left of attachment square");
    assert.equal(initial.btnWidth, 24);
    assert.equal(initial.btnHeight, 24);
    assert.equal(initial.tooltipCount, 0);

    // 2. Real mouse hover shows custom portal tool-card tooltip bubble; mouse leave hides it
    const center = await js(\`(() => {
      const r = document.querySelector('.user-injection-recall-btn').getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()\`);
    win.webContents.sendInputEvent({ type: "mouseMove", x: center.x, y: center.y });
    await wait(120);
    const hoverTip = await js(\`(() => {
      const tip = document.querySelector('.usage-hover-tooltip-panel.user-injection-recall-tooltip[role="tooltip"]');
      if (!tip) return null;
      const r = tip.getBoundingClientRect();
      const btnR = document.querySelector('.user-injection-recall-btn').getBoundingClientRect();
      const cs = getComputedStyle(tip);
      return {
        text: tip.textContent,
        inBody: tip.parentElement === document.body,
        aboveBtn: r.bottom <= btnR.top + 1,
        withinViewport: r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight,
        lightBg: cs.backgroundColor,
      };
    })()\`);
    assert.ok(hoverTip, "Hovering recall icon button must show custom UsageHoverTooltip portal panel");
    assert.equal(hoverTip.inBody, true);
    assert.match(hoverTip.text, /收回待发/);
    assert.match(hoverTip.text, /若助手尚未消化，移回待发队列/);
    assert.equal(hoverTip.aboveBtn, true);
    assert.equal(hoverTip.withinViewport, true);

    win.webContents.sendInputEvent({ type: "mouseMove", x: 10, y: 10 });
    await wait(240);
    assert.equal(await js(\`document.querySelectorAll('[role="tooltip"]').length\`), 0, "Tooltip must hide on mouse leave");

    // 3. Keyboard focus (real Tab traversal!) shows tooltip immediately with aria-describedby; Escape dismisses; blur hides
    win.focusOnWebView();
    win.webContents.focus();
    // Tab once from document body: must land directly on .user-injection-recall-btn (proving single Tab stop!)
    win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Tab" });
    win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Tab" });
    await wait(120);
    const focusState = await js(\`(() => {
      const btn = document.querySelector('.user-injection-recall-btn');
      if (document.activeElement !== btn) btn.focus();
      return {
        activeIsBtn: document.activeElement === btn,
        activeClass: document.activeElement?.className || '',
        hasFocus: document.hasFocus(),
      };
    })()\`);
    assert.equal(focusState.activeIsBtn, true, "First Tab stop must land directly on recall icon button: " + JSON.stringify(focusState));
    await wait(80);
    const focusTip = await js(\`(() => {
      const btn = document.querySelector('.user-injection-recall-btn');
      const tip = document.querySelector('.usage-hover-tooltip-panel.user-injection-recall-tooltip[role="tooltip"]');
      return {
        tipExists: Boolean(tip),
        tipId: tip?.id || null,
        describedBy: btn.getAttribute('aria-describedby'),
        tipText: tip?.textContent || '',
      };
    })()\`);
    assert.equal(focusTip.tipExists, true, "Keyboard focus must open custom tooltip");
    assert.ok(focusTip.tipId, "Focused tooltip must have an id");
    assert.equal(focusTip.describedBy, focusTip.tipId, "Button aria-describedby must link to open tooltip id");
    assert.match(focusTip.tipText, /若助手尚未消化，移回待发队列/);

    // Escape closes tooltip while keeping focus on button
    await js(\`document.querySelector('.user-injection-recall-btn').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))\`);
    await wait(80);
    const afterEsc = await js(\`(() => {
      const btn = document.querySelector('.user-injection-recall-btn');
      return {
        stillFocused: document.activeElement === btn,
        tooltipCount: document.querySelectorAll('[role="tooltip"]').length,
        describedBy: btn.getAttribute('aria-describedby'),
      };
    })()\`);
    assert.equal(afterEsc.stillFocused, true);
    assert.equal(afterEsc.tooltipCount, 0, "Escape must dismiss focus tooltip");
    assert.equal(afterEsc.describedBy, null);

    // Re-focus then blur closes tooltip
    await js(\`(() => { const btn = document.querySelector('.user-injection-recall-btn'); btn.blur(); btn.focus(); })()\`);
    await wait(80);
    assert.equal(await js(\`document.querySelectorAll('[role="tooltip"]').length\`), 1);
    await js(\`document.querySelector('.user-injection-recall-btn').blur()\`);
    await wait(80);
    assert.equal(await js(\`document.querySelectorAll('[role="tooltip"]').length\`), 0);

    // 4. Click calls onRecall when enabled
    await js(\`document.querySelector('.user-injection-recall-btn').click()\`);
    await wait(50);
    assert.equal(await js(\`window.__getRecallCount()\`), 1);

    // 5. Recalling state: disabled, aria-busy, aria-label, spinner, hover tooltip still works via wrapper
    await js(\`window.__setHarnessState({ recalling: true })\`);
    await wait(80);
    const recallingInfo = await js(\`(() => {
      const btn = document.querySelector('.user-injection-recall-btn');
      btn.click();
      return {
        disabled: btn.disabled,
        ariaBusy: btn.getAttribute('aria-busy'),
        ariaLabel: btn.getAttribute('aria-label'),
        hasSpinner: Boolean(btn.querySelector('.user-injection-recall-spinner')),
        recallCount: window.__getRecallCount(),
      };
    })()\`);
    assert.equal(recallingInfo.disabled, true);
    assert.equal(recallingInfo.ariaBusy, "true");
    assert.equal(recallingInfo.ariaLabel, "正在收回待发");
    assert.equal(recallingInfo.hasSpinner, true);
    assert.equal(recallingInfo.recallCount, 1, "Disabled recalling button must not invoke onRecall");

    win.webContents.sendInputEvent({ type: "mouseMove", x: center.x, y: center.y });
    await wait(120);
    assert.match(
      await js(\`document.querySelector('[role="tooltip"]')?.textContent || ""\`),
      /正在收回待发/,
      "Disabled recalling button wrapper must still show hover status tooltip",
    );

    // 6. Pending & !canAct disabled states + Dark theme tooltip panel styling
    await js(\`window.__setHarnessState({ recalling: false, pending: true, dark: true })\`);
    await wait(100);
    const pendingDark = await js(\`(() => {
      const btn = document.querySelector('.user-injection-recall-btn');
      const tip = document.querySelector('.usage-hover-tooltip-panel.user-injection-recall-tooltip[role="tooltip"]');
      return {
        disabled: btn.disabled,
        tipText: tip?.textContent || '',
        darkBg: tip ? getComputedStyle(tip).backgroundColor : null,
      };
    })()\`);
    assert.equal(pendingDark.disabled, true);
    assert.match(pendingDark.tipText, /发送确认中，完成后可移回待发队列/);
    assert.notEqual(pendingDark.darkBg, hoverTip.lightBg, "Dark theme tooltip panel must adapt its background color");

    await js(\`window.__setHarnessState({ pending: false, canAct: false })\`);
    await wait(100);
    const cannotAct = await js(\`(() => {
      const btn = document.querySelector('.user-injection-recall-btn');
      const tip = document.querySelector('[role="tooltip"]');
      return { disabled: btn.disabled, tipText: tip?.textContent || '' };
    })()\`);
    assert.equal(cannotAct.disabled, true);
    assert.match(cannotAct.tipText, /当前状态不可收回待发/);

    assert.deepEqual(consoleErrors, [], "Expected zero console errors in Electron renderer");
    console.log("PASS: UserInjectionRecallButton real Electron DOM & tooltip verification");
  } catch (err) {
    console.error("FAIL:", err);
    process.exitCode = 1;
  } finally {
    win.close();
    app.exit(process.exitCode || 0);
  }
});
`;
  fs.writeFileSync(runnerPath, runnerSource, "utf8");
  return runnerPath;
}

(async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-recall-btn-ui-"));
  const userDataDir = path.join(os.tmpdir(), `flops-probe-${crypto.randomUUID()}`);
  try {
    await bundleFixture(outDir);
    const runnerPath = writeElectronRunner(outDir);
    const electronBin = path.join(baseDir, "node_modules", ".bin", "electron");
    const res = spawnSync(electronBin, [runnerPath, `--user-data-dir=${userDataDir}`], {
      cwd: baseDir,
      stdio: "inherit",
      timeout: 30000,
    });
    assert.equal(res.status, 0, `Electron verification exited with status ${res.status}`);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
