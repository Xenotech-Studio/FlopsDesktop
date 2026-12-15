/**
 * Real Electron DOM interactive verification for the 3-mode mid-generation send shortcut preference:
 * - enter_interject (default): Enter -> interject, Mod+Enter -> queue
 * - enter_queue: Enter -> queue, Mod+Enter -> interject
 * - both_interject: Enter & Mod+Enter -> interject (shortcuts never queue; existing queue & recall preserved)
 *
 * Uses an isolated temporary `--user-data-dir` and exits cleanly without touching unrelated processes.
 * Usage: node scripts/test-mid-generation-shortcut-ui.cjs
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
  const entrySource = `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import {
  DEFAULT_MID_GEN_SEND_MODE,
  MID_GEN_SEND_MODE_ENTER_INTERJECT,
  MID_GEN_SEND_MODE_ENTER_QUEUE,
  MID_GEN_SEND_MODE_BOTH_INTERJECT,
  normalizeMidGenerationSendMode,
  resolveMidGenerationEnterAction,
  resolveMidGenerationPrimaryAction,
  midGenerationModifierLabel,
} from ${abs("src/flops-chat-ui/utils/midGenerationSendShortcut.js")};
import RecallBtn from ${abs("src/flops-chat-ui/UserInjectionRecallButton.jsx")};

const STORAGE_KEY = "test_layout_prefs_mid_gen_mode";
let nextSeq = 1;

function App() {
  const [platform, setPlatform] = useState("darwin");
  const [generating, setGenerating] = useState(true);
  const [mode, setMode] = useState(() => {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return normalizeMidGenerationSendMode(raw ? JSON.parse(raw).mid_generation_send_mode : undefined);
  });
  const [text, setText] = useState("");
  const [events, setEvents] = useState([]);
  const [queue, setQueue] = useState([{ id: "hist-1", text: "既有待发消息" }]);
  const [injections, setInjections] = useState([{ id: "inj-1", text: "已穿插消息" }]);

  const persistMode = (next) => {
    const normalized = normalizeMidGenerationSendMode(next);
    setMode(normalized);
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ mid_generation_send_mode: normalized }));
  };

  window.__harness = {
    setPlatform,
    setGenerating,
    setText,
    getState: () => ({ mode, platform, generating, text, events, queue, injections }),
    clearEvents: () => setEvents([]),
    remountFromStorage: () => {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      setMode(normalizeMidGenerationSendMode(raw ? JSON.parse(raw).mid_generation_send_mode : undefined));
    },
  };

  const handleAction = (kind) => {
    const body = text.trim();
    if (!body) return;
    setEvents((prev) => [...prev, { kind, text: body }]);
    if (kind === "queue") setQueue((prev) => [...prev, { id: "q-" + (nextSeq++), text: body }]);
    if (kind === "interject") setInjections((prev) => [...prev, { id: "i-" + (nextSeq++), text: body }]);
    setText("");
  };

  const onKeyDown = (e) => {
    if (generating) {
      const resolved = resolveMidGenerationEnterAction(e, { mode, platform });
      if (!resolved) return;
      e.preventDefault();
      if (resolved.action === "consume") return;
      handleAction(resolved.action);
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !e.nativeEvent?.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      handleAction("send");
    }
  };

  const modLabel = midGenerationModifierLabel(platform);

  return (
    <div style={{ padding: 24, fontFamily: "sans-serif" }}>
      <div role="radiogroup" aria-label="回复生成中的发送快捷键">
        <label>
          <input
            type="radio"
            name="mode"
            value={MID_GEN_SEND_MODE_ENTER_INTERJECT}
            checked={mode === MID_GEN_SEND_MODE_ENTER_INTERJECT}
            onChange={() => persistMode(MID_GEN_SEND_MODE_ENTER_INTERJECT)}
          />
          <span>Enter 立即穿插 / {modLabel} 加入待发（默认）</span>
        </label>
        <label>
          <input
            type="radio"
            name="mode"
            value={MID_GEN_SEND_MODE_ENTER_QUEUE}
            checked={mode === MID_GEN_SEND_MODE_ENTER_QUEUE}
            onChange={() => persistMode(MID_GEN_SEND_MODE_ENTER_QUEUE)}
          />
          <span>Enter 加入待发 / {modLabel} 立即穿插</span>
        </label>
        <label>
          <input
            type="radio"
            name="mode"
            value={MID_GEN_SEND_MODE_BOTH_INTERJECT}
            checked={mode === MID_GEN_SEND_MODE_BOTH_INTERJECT}
            onChange={() => persistMode(MID_GEN_SEND_MODE_BOTH_INTERJECT)}
          />
          <span>Enter 与 {modLabel} 都立即穿插（不使用快捷键送入待发区）</span>
        </label>
      </div>

      <textarea
        data-testid="composer"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
      />
      <button
        type="button"
        data-testid="send-btn"
        onClick={() => handleAction(generating ? resolveMidGenerationPrimaryAction(mode) : "send")}
      >
        {generating
          ? resolveMidGenerationPrimaryAction(mode) === "interject"
            ? "立即穿插"
            : "加入待发队列"
          : "发送"}
      </button>

      <div data-testid="injections">
        {injections.map((item) => (
          <div key={item.id} className="user-injection-inline">
            <span>{item.text}</span>
            <RecallBtn
              onRecall={() => {
                setInjections((prev) => prev.filter((x) => x.id !== item.id));
                setQueue((prev) => [...prev, { id: item.id, text: item.text }]);
              }}
            />
          </div>
        ))}
      </div>
      <div data-testid="queue-count">{queue.length}</div>
    </div>
  );
}

createRoot(document.getElementById("root")).render(<App />);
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
      if (stats.hasErrors()) return reject(new Error(stats.toString({ colors: false, errors: true })));
      resolve();
    });
  });
}

function writeRunner(outDir) {
  const runnerPath = path.join(outDir, "runner.cjs");
  const src = `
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
    await wait(200);

    // 1. Default unset mode is enter_interject; all 3 radio options visible with Mac label
    const init = await js(\`(() => {
      const radios = [...document.querySelectorAll('input[type="radio"][name="mode"]')];
      return {
        values: radios.map((r) => r.value),
        checked: radios.find((r) => r.checked)?.value,
        labels: radios.map((r) => r.parentElement.textContent.trim()),
      };
    })()\`);
    assert.deepEqual(init.values, ["enter_interject", "enter_queue", "both_interject"]);
    assert.equal(init.checked, "enter_interject");
    assert.match(init.labels[2], /Enter 与 Command \\+ Enter 都立即穿插/);

    // 2. Select third option (both_interject) via real DOM click and verify persistence across reload
    await js(\`document.querySelector('input[value="both_interject"]').click()\`);
    await wait(60);
    await win.reload();
    await wait(200);
    assert.equal(await js(\`window.__harness.getState().mode\`), "both_interject");
    assert.equal(await js(\`document.querySelector('[data-testid="send-btn"]').textContent\`), "立即穿插");

    // 3. Under both_interject (macOS): Enter & Cmd+Enter both interject; Shift+Enter & IME do not
    await js(\`window.__harness.setText("mac enter")\`);
    await wait(40);
    await js(\`document.querySelector('[data-testid="composer"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))\`);
    await wait(40);
    await js(\`window.__harness.setText("mac cmd enter")\`);
    await wait(40);
    await js(\`document.querySelector('[data-testid="composer"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }))\`);
    await wait(40);
    // Shift+Enter does NOT send/interject/queue
    await js(\`window.__harness.setText("keep multiline")\`);
    await wait(40);
    await js(\`document.querySelector('[data-testid="composer"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }))\`);
    await wait(40);
    // IME composition Enter does NOT send/interject/queue
    await js(\`document.querySelector('[data-testid="composer"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }))\`);
    await wait(40);
    let st = await js(\`window.__harness.getState()\`);
    assert.deepEqual(st.events, [
      { kind: "interject", text: "mac enter" },
      { kind: "interject", text: "mac cmd enter" },
    ]);
    assert.equal(st.text, "keep multiline");
    // Primary send button also interjects
    await js(\`document.querySelector('[data-testid="send-btn"]').click()\`);
    await wait(40);
    st = await js(\`window.__harness.getState()\`);
    assert.equal(st.events.at(-1).kind, "interject");
    assert.equal(st.queue.length, 1, "Shortcuts under both_interject must not add to pending queue");

    // 4. Windows/Linux label switches to Control + Enter and Ctrl+Enter also interjects
    await js(\`window.__harness.setPlatform("win32"); window.__harness.clearEvents(); window.__harness.setText("win ctrl enter");\`);
    await wait(40);
    assert.match(
      await js(\`document.querySelector('input[value="both_interject"]').parentElement.textContent\`),
      /Enter 与 Control \\+ Enter 都立即穿插/,
    );
    await js(\`document.querySelector('[data-testid="composer"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }))\`);
    await wait(40);
    st = await js(\`window.__harness.getState()\`);
    assert.deepEqual(st.events, [{ kind: "interject", text: "win ctrl enter" }]);

    // 5. Existing pending queue & recall icon button still work under both_interject
    const beforeQueue = await js(\`Number(document.querySelector('[data-testid="queue-count"]').textContent)\`);
    await js(\`document.querySelector('.user-injection-recall-btn').click()\`);
    await wait(60);
    const afterQueue = await js(\`Number(document.querySelector('[data-testid="queue-count"]').textContent)\`);
    assert.equal(afterQueue, beforeQueue + 1, "Recall to pending queue must remain functional under both_interject");

    // 6. Idle (non-generating) Enter still performs normal send
    await js(\`window.__harness.setGenerating(false); window.__harness.clearEvents(); window.__harness.setText("idle msg");\`);
    await wait(40);
    await js(\`document.querySelector('[data-testid="composer"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))\`);
    await wait(40);
    st = await js(\`window.__harness.getState()\`);
    assert.deepEqual(st.events, [{ kind: "send", text: "idle msg" }]);

    // 7. Existing two modes remain intact when toggled back
    await js(\`window.__harness.setGenerating(true); window.__harness.setPlatform("darwin"); window.__harness.clearEvents();\`);
    await js(\`document.querySelector('input[value="enter_queue"]').click()\`);
    await wait(40);
    await js(\`window.__harness.setText("q1")\`);
    await wait(40);
    await js(\`document.querySelector('[data-testid="composer"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))\`);
    await wait(40);
    await js(\`window.__harness.setText("i1")\`);
    await wait(40);
    await js(\`document.querySelector('[data-testid="composer"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }))\`);
    await wait(40);
    st = await js(\`window.__harness.getState()\`);
    assert.deepEqual(st.events, [
      { kind: "queue", text: "q1" },
      { kind: "interject", text: "i1" },
    ]);

    assert.deepEqual(consoleErrors, [], "Expected zero console errors");
    console.log("PASS: 3-mode mid-generation shortcut Electron DOM & persistence verification");
  } catch (err) {
    console.error("FAIL:", err);
    process.exitCode = 1;
  } finally {
    win.close();
    app.exit(process.exitCode || 0);
  }
});
`;
  fs.writeFileSync(runnerPath, src, "utf8");
  return runnerPath;
}

(async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-midgen-3mode-"));
  const userDataDir = path.join(os.tmpdir(), `flops-probe-${crypto.randomUUID()}`);
  try {
    await bundleFixture(outDir);
    const runnerPath = writeRunner(outDir);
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
