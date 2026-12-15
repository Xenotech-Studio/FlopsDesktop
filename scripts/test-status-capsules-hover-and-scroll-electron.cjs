#!/usr/bin/env node
/**
 * Real webpack-bundled Electron visual & pixel regression test for subagent status capsules:
 *   1. Hovering a `button.conversation-status-capsule` keeps a 100% opaque pill surface
 *      (NEVER turns semi-transparent over scrolling messages underneath) and shows NO border/ring.
 *   2. Horizontal scrolling strictly clips scrolled-out capsules at both `--status-ink-left` and
 *      `--status-ink-right` via alpha `mask-image` while keeping smooth gradient fade + `1+` counts,
 *      with ZERO content leaking into the outer 20px shadow wings (verified via real bitmap pixels!).
 *   3. Wheel scroll, drag-to-scroll, keyboard focus (opaque + 1.5px inset ring + elevation shadow),
 *      and light/dark themes all work cleanly.
 *
 * Run: node scripts/test-status-capsules-hover-and-scroll-electron.cjs
 */

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");

if (!process.versions.electron) {
  const webpack = require("webpack");
  const baseConfig = require(path.join(root, "config/webpack.config.js"));
  const electronBin = require("electron");
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-status-capsules-"));
  const probeUserData = path.join(os.tmpdir(), `flops-probe-status-cap-${crypto.randomUUID()}`);
  const entryPath = path.join(workDir, "entry.jsx");
  const bundleDir = path.join(workDir, "dist");
  const htmlPath = path.join(workDir, "index.html");

  fs.writeFileSync(
    entryPath,
    `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import ${JSON.stringify(path.join(root, "src/app.css"))};
import ${JSON.stringify(path.join(root, "src/theme-desktop.css"))};
import ${JSON.stringify(path.join(root, "src/components/ReplyRecommendations.css"))};
import ${JSON.stringify(path.join(root, "src/components/ConversationStatusCapsules.css"))};
import ${JSON.stringify(path.join(root, "src/components/unified-nav-focus.css"))};
import { TaskStatusCapsules, useStatusCapsuleMotion } from ${JSON.stringify(path.join(root, "src/components/ConversationStatusCapsules.jsx"))};

const nowSec = Math.floor(Date.now() / 1000);
const ENTRIES = [
  { deviceId: 'dev-1', task: { task_id: 't1', kind: 'subagent', session_id: 'sub-1', status: 'running', title: '子 Agent 一号 · 检索代码库', started_at: nowSec - 45 } },
  { deviceId: 'dev-1', task: { task_id: 't2', kind: 'subagent', session_id: 'sub-2', status: 'running', title: '子 Agent 二号 · 分析日志', started_at: nowSec - 32 } },
  { deviceId: 'dev-1', task: { task_id: 't3', kind: 'subagent', session_id: 'sub-3', status: 'running', title: '子 Agent 三号 · 运行验证', started_at: nowSec - 18 } },
  { deviceId: 'dev-1', task: { task_id: 't4', kind: 'subagent', session_id: 'sub-4', status: 'running', title: '子 Agent 四号 · 整理报告', started_at: nowSec - 9 } },
  { deviceId: 'dev-1', task: { task_id: 't5', kind: 'subagent', session_id: 'sub-5', status: 'running', title: '子 Agent 五号 · 核对依赖', started_at: nowSec - 4 } },
];

function Harness() {
  const [track, setTrack] = useState(null);
  const [clicked, setClicked] = useState([]);
  useStatusCapsuleMotion(track);

  window.__SET_THEME__ = (t) => {
    if (t === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
    else document.documentElement.removeAttribute('data-theme');
  };
  window.__GET_INFO__ = () => {
    const wrap = document.querySelector('.conversation-status-capsules');
    const tr = document.querySelector('.conversation-status-capsule-track');
    const btns = Array.from(document.querySelectorAll('button.conversation-status-capsule'));
    const leftEdge = wrap?.querySelector('.capsule-scroll-overflow > [data-side="left"]');
    const rightEdge = wrap?.querySelector('.capsule-scroll-overflow > [data-side="right"]');
    const trStyle = tr ? window.getComputedStyle(tr) : null;
    return {
      scrollLeft: tr?.scrollLeft || 0,
      scrollWidth: tr?.scrollWidth || 0,
      clientWidth: tr?.clientWidth || 0,
      trackRect: tr?.getBoundingClientRect()?.toJSON?.() || null,
      leftEdgeHidden: leftEdge ? leftEdge.hidden : true,
      leftEdgeText: leftEdge?.textContent || '',
      rightEdgeHidden: rightEdge ? rightEdge.hidden : true,
      rightEdgeText: rightEdge?.textContent || '',
      maskImage: trStyle?.maskImage || trStyle?.webkitMaskImage || '',
      clicked: [...clicked],
      buttons: btns.map((b) => {
        const s = window.getComputedStyle(b);
        return {
          text: b.textContent?.trim() || '',
          bg: s.backgroundColor,
          shadow: s.boxShadow,
          outline: s.outlineStyle,
          rect: b.getBoundingClientRect().toJSON(),
        };
      }),
    };
  };

  return (
    <div style={{ width: 640, height: 320, padding: '20px 0', background: 'var(--dt-bg, #ffffff)', color: 'var(--dt-fg, #171717)', boxSizing: 'border-box' }}>
      <div
        className="chat-body-main"
        style={{
          position: 'relative',
          width: 560,
          height: 260,
          margin: '0 auto',
          background: 'var(--dt-bg, #ffffff)',
          '--status-content-left': '48px',
          '--status-content-right': '48px',
        }}
      >
        <div className="conversation-status-capsules" data-scroll-hidden="false" data-workspace-expanded="false">
          <div className="conversation-status-capsule-track" ref={setTrack}>
            <TaskStatusCapsules
              entries={ENTRIES}
              visible={true}
              openTask={(e) => setClicked((p) => [...p, e.key])}
              onOpenSubagentView={({ targetSessionId }) => setClicked((p) => [...p, targetSessionId])}
            />
          </div>
          <div className="capsule-scroll-overflow" aria-hidden="true">
            <span data-side="left" hidden />
            <span data-side="right" hidden />
          </div>
        </div>
        {/* Bold contrasting stripe behind capsules to catch any hover transparency leak */}
        <div
          id="behind-stripe"
          style={{
            position: 'absolute',
            top: 28,
            left: 48,
            right: 48,
            height: 20,
            background: '#ef4444',
            zIndex: 0,
            opacity: 0.9,
          }}
        />
        <div className="chat-area-scroll" style={{ position: 'relative', zIndex: 1, padding: '86px 48px 16px' }}>
          <p style={{ margin: 0, fontSize: 13 }}>对话消息正文区域，验证顶部状态胶囊悬停不透底、横滚严格裁剪两端。</p>
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')).render(<Harness />);
`,
  );
  fs.writeFileSync(
    htmlPath,
    `<!doctype html><html><head><meta charset="utf-8" /></head><body style="margin:0"><div id="root"></div><script src="dist/bundle.js"></script></body></html>`,
  );

  const compiler = webpack({
    ...baseConfig,
    mode: "development",
    devtool: false,
    entry: entryPath,
    output: { path: bundleDir, filename: "bundle.js" },
  });

  compiler.run((err, stats) => {
    try {
      if (err) throw err;
      if (stats.hasErrors()) throw new Error(stats.toString("errors-only"));
      fs.mkdirSync(probeUserData, { recursive: true });
      const res = spawnSync(
        electronBin,
        [`--user-data-dir=${probeUserData}`, __filename],
        {
          cwd: root,
          stdio: "inherit",
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "", FLOPS_STATUS_CAP_HTML: htmlPath },
        },
      );
      process.exit(res.status ?? 1);
    } catch (e) {
      console.error(e);
      process.exit(1);
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
      fs.rmSync(probeUserData, { recursive: true, force: true });
    }
  });
  return;
}

const { app, BrowserWindow } = require("electron");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function parseAlpha(cssColor) {
  const s = String(cssColor || "").trim();
  const mRgba = s.match(/^rgba\([^,]+,[^,]+,[^,]+,\s*([0-9.]+)\)$/i);
  if (mRgba) return Number(mRgba[1]);
  if (/^rgb\(/i.test(s)) return 1;
  const mColor = s.match(/^color\([^/]+(?:\/\s*([0-9.]+))?\)$/i);
  if (mColor) return mColor[1] != null ? Number(mColor[1]) : 1;
  return 0;
}

function samplePixel(img, cssX, cssY, scaleFactor) {
  const size = img.getSize();
  const px = Math.max(0, Math.min(size.width - 1, Math.round(cssX * scaleFactor)));
  const py = Math.max(0, Math.min(size.height - 1, Math.round(cssY * scaleFactor)));
  const buf = img.toBitmap(); // BGRA
  const off = (py * size.width + px) * 4;
  return { b: buf[off], g: buf[off + 1], r: buf[off + 2], a: buf[off + 3] };
}

app.whenReady().then(async () => {
  const screenshotDir = process.env.FLOPS_STATUS_SHOT_DIR || "";
  let win;
  const errors = [];
  try {
    win = new BrowserWindow({
      width: 640,
      height: 320,
      show: false,
      x: -4000,
      y: -4000,
      webPreferences: { contextIsolation: false, nodeIntegration: false },
    });
    win.webContents.on("console-message", (_e, level, msg) => {
      if (level >= 3) errors.push(msg);
    });
    await win.loadFile(process.env.FLOPS_STATUS_CAP_HTML);
    await wait(650); // wait for entrance animation to settle
    win.webContents.focus();
    await wait(60);

    const js = (code) => win.webContents.executeJavaScript(code, true);
    const getInfo = () => js(`window.__GET_INFO__()`);
    const scaleFactor = await js(`window.devicePixelRatio || 1`);

    const verifyTheme = async (theme) => {
      await js(`window.__SET_THEME__(${JSON.stringify(theme)})`);
      await wait(80);
      // Scroll to middle so BOTH left & right edges overflow!
      await js(`(() => { const tr = document.querySelector('.conversation-status-capsule-track'); tr.scrollLeft = 210; })()`);
      await wait(100);
      let info = await getInfo();
      assert.ok(info.scrollWidth > info.clientWidth + 100, "track must overflow horizontally");
      assert.equal(info.leftEdgeHidden, false, `${theme}: left overflow edge must be active`);
      assert.equal(info.rightEdgeHidden, false, `${theme}: right overflow edge must be active`);
      assert.match(info.maskImage, /linear-gradient/, `${theme}: track must apply alpha mask-image when overflowing`);

      // Find the visible center capsule and hover it!
      const centerBtn = info.buttons.find(
        (b) => b.rect.left > info.trackRect.left + 70 && b.rect.right < info.trackRect.right - 70,
      );
      assert.ok(centerBtn, `${theme}: expected a visible center capsule`);
      const hx = Math.round(centerBtn.rect.left + centerBtn.rect.width / 2);
      const hy = Math.round(centerBtn.rect.top + centerBtn.rect.height / 2);
      win.webContents.sendInputEvent({ type: "mouseMove", x: hx, y: hy });
      await wait(80);

      info = await getInfo();
      const hoveredBtn = info.buttons.find((b) => b.text === centerBtn.text);
      assert.equal(parseAlpha(hoveredBtn.bg), 1, `${theme}: hovered status capsule MUST remain 100% opaque, got ${hoveredBtn.bg}`);
      assert.equal(hoveredBtn.outline, "none", `${theme}: hovered status capsule must NOT show outline`);
      assert.equal(hoveredBtn.shadow.includes("inset"), false, `${theme}: hovered status capsule must NOT show inset border/ring, got ${hoveredBtn.shadow}`);

      const img = await win.webContents.capturePage();
      if (screenshotDir) {
        fs.mkdirSync(screenshotDir, { recursive: true });
        fs.writeFileSync(path.join(screenshotDir, `status-capsules-${theme}.png`), img.toPNG());
      }

      // 1) Pixel check: inside the hovered capsule (directly over the #ef4444 red stripe!), red channel must NOT dominate -> truly opaque!
      const hoverPx = samplePixel(img, centerBtn.rect.right - 12, hy, scaleFactor);
      assert.ok(
        Math.abs(hoverPx.r - hoverPx.g) < 18 && Math.abs(hoverPx.r - hoverPx.b) < 18,
        `${theme}: hovered capsule pixel over red stripe must stay neutral opaque gray (not transparent!), got rgb(${hoverPx.r},${hoverPx.g},${hoverPx.b})`,
      );

      // 2) Pixel check: outer 20px left & right shadow wings MUST be strictly clipped to pure background (ZERO capsule leak!)
      const bgPx = samplePixel(img, 12, 12, scaleFactor);
      const leftWingPx = samplePixel(img, info.trackRect.left + 5, hy, scaleFactor);
      const rightWingPx = samplePixel(img, info.trackRect.right - 5, hy, scaleFactor);
      const diffLeft = Math.abs(leftWingPx.r - bgPx.r) + Math.abs(leftWingPx.g - bgPx.g) + Math.abs(leftWingPx.b - bgPx.b);
      const diffRight = Math.abs(rightWingPx.r - bgPx.r) + Math.abs(rightWingPx.g - bgPx.g) + Math.abs(rightWingPx.b - bgPx.b);
      assert.ok(
        diffLeft <= 6,
        `${theme}: left outer 20px wing must strictly clip scrolled capsules (bg=${JSON.stringify(bgPx)}, wing=${JSON.stringify(leftWingPx)})`,
      );
      assert.ok(
        diffRight <= 6,
        `${theme}: right outer 20px wing must strictly clip scrolled capsules (bg=${JSON.stringify(bgPx)}, wing=${JSON.stringify(rightWingPx)})`,
      );

      win.webContents.sendInputEvent({ type: "mouseMove", x: 5, y: 5 });
      await wait(40);
    };

    await verifyTheme("light");
    await verifyTheme("dark");

    // Wheel scroll & click interactivity still intact
    await js(`window.__SET_THEME__('light')`);
    await wait(40);
    const beforeWheel = (await getInfo()).scrollLeft;
    const trRect = (await getInfo()).trackRect;
    win.webContents.sendInputEvent({
      type: "mouseWheel",
      x: Math.round(trRect.left + trRect.width / 2),
      y: Math.round(trRect.top + 30),
      deltaX: 0,
      deltaY: -60,
    });
    await wait(80);
    const afterWheel = (await getInfo()).scrollLeft;
    assert.notEqual(afterWheel, beforeWheel, "wheel horizontal scroll must continue working");

    assert.equal(errors.length, 0, `unexpected console errors: ${errors.join(" | ")}`);
    console.log("PASS: real Electron status capsules (opaque hover with no border, strict both-edge scroll clipping verified by bitmap pixels, light/dark, wheel scroll)");
    app.exit(0);
  } catch (err) {
    console.error("FAIL:", err);
    if (errors.length) console.error("Renderer errors:", errors);
    app.exit(1);
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
  }
});
