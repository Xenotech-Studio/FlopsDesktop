import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const webRoot = resolve(root, '..', 'FlopsWeb');
const webpack = require('webpack');
const electronPath = require('electron');

async function bundleEntry(workDir, entryFile, outFile, content) {
  const entryPath = join(workDir, entryFile);
  writeFileSync(entryPath, content);
  await new Promise((resolvePromise, rejectPromise) => {
    webpack(
      {
        mode: 'development',
        devtool: false,
        entry: entryPath,
        output: { path: workDir, filename: outFile },
        resolve: {
          modules: [join(root, 'node_modules'), 'node_modules'],
          extensions: ['.js', '.jsx', '.json', '.wasm'],
          alias: {
            '@flops/overlay-events': join(root, 'src/flowtask-core/ui/overlay/overlayEvents.js'),
            '@': join(root, 'src'),
          },
        },
        module: {
          rules: [
            { test: /pdf\.worker\.min\.mjs$/, type: 'asset/resource' },
            {
              test: /\.(js|jsx)$/,
              exclude: /node_modules/,
              use: {
                loader: join(root, 'node_modules/babel-loader'),
                options: {
                  presets: [
                    join(root, 'node_modules/@babel/preset-env'),
                    [join(root, 'node_modules/@babel/preset-react'), { runtime: 'automatic' }],
                  ],
                },
              },
            },
            {
              test: /\.css$/,
              use: [join(root, 'node_modules/style-loader'), join(root, 'node_modules/css-loader')],
            },
            { test: /\.(png|jpe?g|gif|webp|svg|woff2?|ttf|eot)$/i, type: 'asset/resource' },
          ],
        },
      },
      (err, stats) => {
        if (err) return rejectPromise(err);
        if (stats.hasErrors()) return rejectPromise(new Error(stats.toString('errors-only')));
        resolvePromise();
      },
    );
  });
}

function buildDesktopFixtureSource() {
  return `
import React, { useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import ${JSON.stringify(join(root, 'src/app.css'))};
import ${JSON.stringify(join(root, 'src/flops-chat-ui/chat-ui.css'))};
import ${JSON.stringify(join(root, 'src/cowriter-desktop.css'))};
import ${JSON.stringify(join(root, 'src/theme-desktop.css'))};
import ${JSON.stringify(join(root, 'src/components/unified-nav-focus.css'))};
import ${JSON.stringify(join(root, 'src/flops-chat-ui/BackgroundTasksPill.css'))};
import ModelPicker from ${JSON.stringify(join(root, 'src/components/ModelPicker.jsx'))};
import ThinkingStrengthPicker from ${JSON.stringify(join(root, 'src/components/ThinkingStrengthPicker.jsx'))};
import AgentPicker from ${JSON.stringify(join(root, 'src/components/AgentPicker.jsx'))};
import ComposerContextRing from ${JSON.stringify(join(root, 'src/components/ComposerContextRing.jsx'))};

const SCENARIOS = {
  screenshot: {
    model: 'codex/gpt-6.1-terra',
    modelLabel: 'Codex · GPT-6.1 Terra',
    thinkingOptions: ['adaptive', 'low', 'medium', 'high', 'xhigh'],
    thinkingValue: 'medium',
    speedOptions: ['fast', 'ultrafast'],
    speedValue: 'fast',
    speedFallbackFrom: null,
    agentLabel: 'FLOPS',
    agentReadOnly: false,
    deviceCount: 0,
    deviceRunning: false,
    showUsage: true,
    mode: 'chat',
  },
  cowriter: {
    model: 'codex/gpt-6.1-terra',
    modelLabel: 'Codex · GPT-6.1 Terra',
    thinkingOptions: ['adaptive', 'low', 'medium', 'high'],
    thinkingValue: 'medium',
    speedOptions: ['fast', 'ultrafast'],
    speedValue: 'fast',
    speedFallbackFrom: null,
    agentLabel: 'FLOPS',
    agentReadOnly: false,
    deviceCount: 1,
    deviceRunning: true,
    showUsage: true,
    mode: 'cowriter',
  },
  long_labels: {
    model: 'anthropic/claude-opus-4-6-extended',
    modelLabel: 'Anthropic · Claude Opus 4.6 Extended Context',
    thinkingOptions: ['adaptive', 'low', 'medium', 'high', 'xhigh', 'max'],
    thinkingValue: 'xhigh',
    speedOptions: ['fast', 'ultrafast'],
    speedValue: 'ultrafast',
    speedFallbackFrom: null,
    agentLabel: '系统架构设计与评审总控助手',
    agentReadOnly: false,
    deviceCount: 3,
    deviceRunning: true,
    showUsage: true,
    mode: 'chat',
  },
  short_model_long_agent: {
    model: 'openai/o3',
    modelLabel: 'o3',
    thinkingOptions: ['low', 'medium', 'high'],
    thinkingValue: 'medium',
    speedOptions: [],
    speedValue: null,
    speedFallbackFrom: null,
    agentLabel: '系统架构设计与代码评审专家助手',
    agentReadOnly: false,
    deviceCount: 2,
    deviceRunning: false,
    showUsage: true,
    mode: 'chat',
  },
  fallback_hint: {
    model: 'codex/gpt-6.1-terra',
    modelLabel: 'Codex · GPT-6.1 Terra',
    thinkingOptions: ['low', 'medium', 'high'],
    thinkingValue: 'medium',
    speedOptions: [],
    speedValue: null,
    speedFallbackFrom: 'fast',
    agentLabel: 'FLOPS',
    agentReadOnly: false,
    deviceCount: 1,
    deviceRunning: true,
    showUsage: true,
    mode: 'chat',
  },
  readonly_agent: {
    model: 'codex/gpt-6.1-terra',
    modelLabel: 'Codex · GPT-6.1 Terra',
    thinkingOptions: ['low', 'medium', 'high'],
    thinkingValue: 'high',
    speedOptions: ['fast'],
    speedValue: 'fast',
    speedFallbackFrom: null,
    agentLabel: '只读专属架构顾问助手',
    agentReadOnly: true,
    deviceCount: 0,
    deviceRunning: false,
    showUsage: true,
    mode: 'chat',
  },
  no_thinking: {
    model: 'deepseek/deepseek-chat-v3-long-name',
    modelLabel: 'DeepSeek · DeepSeek-V3.2-Chat-Preview',
    thinkingOptions: [],
    thinkingValue: null,
    speedOptions: [],
    speedValue: null,
    speedFallbackFrom: null,
    agentLabel: 'FLOPS',
    agentReadOnly: false,
    deviceCount: 0,
    deviceRunning: false,
    showUsage: true,
    mode: 'chat',
  },
  welcome: {
    model: 'codex/gpt-6.1-terra',
    modelLabel: 'Codex · GPT-6.1 Terra',
    thinkingOptions: ['adaptive', 'low', 'medium', 'high'],
    thinkingValue: 'medium',
    speedOptions: ['fast', 'ultrafast'],
    speedValue: 'fast',
    speedFallbackFrom: null,
    agentLabel: 'FLOPS',
    agentReadOnly: false,
    deviceCount: 0,
    deviceRunning: false,
    showUsage: false,
    mode: 'welcome',
  },
};

function App() {
  const params = new URLSearchParams(window.location.search);
  const scenarioKey = params.get('scenario') || 'screenshot';
  const theme = params.get('theme') || 'dark';
  const sc = SCENARIOS[scenarioKey] || SCENARIOS.screenshot;

  const [modelOpen, setModelOpen] = useState(false);
  const [agentOpen, setAgentOpen] = useState(false);
  const [selectedModel, setSelectedModel] = useState(sc.model);
  const [selectedModelLabel, setSelectedModelLabel] = useState(sc.modelLabel);
  const [thinking, setThinking] = useState(sc.thinkingValue);
  const [speed, setSpeed] = useState(sc.speedValue);
  const [fallbackFrom, setFallbackFrom] = useState(sc.speedFallbackFrom);
  const [agentId, setAgentId] = useState('default');
  const [agentLabel, setAgentLabel] = useState(sc.agentLabel);
  const modelMenuRef = useRef(null);
  const agentMenuRef = useRef(null);

  useLayoutEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    window.__fixtureReady = true;
  }, [theme]);

  const modelOptions = [
    { value: sc.model, label: sc.modelLabel },
    { value: 'openai/gpt-5', label: 'OpenAI · GPT-5' },
    { value: 'anthropic/claude-sonnet-4-6', label: 'Anthropic · Claude Sonnet 4.6' },
  ];
  const agentOptions = [
    { value: 'default', label: sc.agentLabel },
    { value: 'architect', label: '架构顾问' },
    { value: 'reviewer', label: '代码审查助手' },
  ];

  if (sc.mode === 'welcome') {
    return (
      <div className="app-content" style={{ width: '100vw', height: '100vh', display: 'flex', flexDirection: 'column', justifyContent: 'center', alignItems: 'center', padding: '0 16px', background: theme === 'dark' ? '#161616' : '#ffffff' }}>
        <div className="composer-empty-row" style={{ width: '100%', maxWidth: 620 }}>
          <div className="composer-pill" style={{ minHeight: 54 }}>
            <span style={{ paddingLeft: 10, color: '#888' }}>+</span>
            <span style={{ paddingLeft: 8, color: '#888', fontSize: 14 }}>Type a message</span>
            <span />
            <span style={{ width: 32, height: 32, borderRadius: 16, background: '#333', display: 'inline-block' }} />
          </div>
        </div>
        <div className="chat-composer-model-agent-row chat-empty-model-agent-row">
          <ModelPicker
            menuRef={modelMenuRef}
            isOpen={modelOpen}
            onOpenChange={setModelOpen}
            selectedModel={selectedModel}
            selectedModelLabel={selectedModelLabel}
            options={modelOptions}
            showCapabilities={false}
            onSelect={(val) => {
              setSelectedModel(val);
              const found = modelOptions.find((o) => o.value === val);
              if (found) setSelectedModelLabel(found.label);
            }}
            extraClassName="model-row-empty"
          />
          <ThinkingStrengthPicker
            options={sc.thinkingOptions}
            value={thinking}
            onChange={setThinking}
            speedOptions={sc.speedOptions}
            speedValue={speed}
            onSpeedChange={(v) => { setSpeed(v); if (v === null) setFallbackFrom(null); }}
            speedFallbackFrom={fallbackFrom}
            extraClassName="model-row-empty"
          />
          <div className="welcome-agent-picker-shake">
            <AgentPicker
              menuRef={agentMenuRef}
              isOpen={agentOpen}
              onOpenChange={setAgentOpen}
              readOnly={sc.agentReadOnly}
              displayLabel={agentLabel}
              options={agentOptions}
              selectedAgentId={agentId}
              onSelect={(val) => {
                setAgentId(val);
                const found = agentOptions.find((o) => o.value === val);
                if (found) setAgentLabel(found.label);
                setAgentOpen(false);
              }}
            />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="app-content" style={{ width: '100vw', height: '100vh', display: 'flex', flexDirection: 'column', overflow: 'hidden', background: theme === 'dark' ? '#161616' : '#ffffff' }}>
      <div className={sc.mode === 'cowriter' ? 'chat-body chat-body--cowriter' : 'chat-body'} style={{ flex: 1, minHeight: 0, display: 'flex' }}>
        <div className="chat-body-main" style={{ flex: 1, minHeight: 0, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
          <div className="chat-body-main__stack" style={{ flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'flex-end' }}>
            <div className="chat-composer-wrap" style={{ position: 'relative' }}>
              <div className="chat-composer-chrome-parent">
                <div className="chat-composer-chrome">
                  <div className="chat-input-container">
                    <div className="composer-pill">
                      <span style={{ paddingLeft: 10, color: '#888', fontSize: 18 }}>+</span>
                      <span style={{ paddingLeft: 6, color: '#888', fontSize: 14 }}>Type a message</span>
                      <span style={{ color: '#888', fontSize: 14, paddingRight: 6 }} />
                      <span style={{ width: 32, height: 32, borderRadius: 16, background: '#444', display: 'inline-block' }} />
                    </div>
                  </div>
                  <div className="chat-composer-model-agent-row">
                    <div className="composer-model-agent-inline">
                      <ModelPicker
                        menuRef={modelMenuRef}
                        isOpen={modelOpen}
                        onOpenChange={setModelOpen}
                        selectedModel={selectedModel}
                        selectedModelLabel={selectedModelLabel}
                        options={modelOptions}
                        showCapabilities={false}
                        onSelect={(val) => {
                          setSelectedModel(val);
                          const found = modelOptions.find((o) => o.value === val);
                          if (found) setSelectedModelLabel(found.label);
                        }}
                      />
                      <ThinkingStrengthPicker
                        options={sc.thinkingOptions}
                        value={thinking}
                        onChange={setThinking}
                        speedOptions={sc.speedOptions}
                        speedValue={speed}
                        onSpeedChange={(v) => { setSpeed(v); if (v === null) setFallbackFrom(null); }}
                        speedFallbackFrom={fallbackFrom}
                      />
                      <AgentPicker
                        menuRef={agentMenuRef}
                        isOpen={agentOpen}
                        onOpenChange={setAgentOpen}
                        readOnly={sc.agentReadOnly}
                        displayLabel={agentLabel}
                        options={agentOptions}
                        selectedAgentId={agentId}
                        onSelect={(val) => {
                          setAgentId(val);
                          const found = agentOptions.find((o) => o.value === val);
                          if (found) setAgentLabel(found.label);
                          setAgentOpen(false);
                        }}
                      />
                    </div>
                    <div className="chat-composer-trailing-widgets">
                      <span className="composer-executor-pill-wrap">
                        <span className="usage-hover-tooltip-trigger">
                          <button type="button" className="composer-executor-pill" aria-label="设备状态" style={{ background: 'transparent', border: 0, padding: 0 }}>
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                              <rect x="2" y="3" width="20" height="14" rx="2" />
                              <line x1="8" y1="21" x2="16" y2="21" />
                              <line x1="12" y1="17" x2="12" y2="21" />
                            </svg>
                            {sc.deviceCount > 0 ? <span className="composer-executor-pill-count">{sc.deviceCount}</span> : null}
                            {sc.deviceRunning ? <span className="composer-executor-pill-running-dot" /> : null}
                          </button>
                        </span>
                      </span>
                      <span className="usage-hover-tooltip-trigger chat-composer-context-ring-tooltip" tabIndex={0} aria-label="上下文用量">
                        <span className="chat-composer-context-ring-pack">
                          <ComposerContextRing percent={28} />
                        </span>
                      </span>
                      {sc.showUsage ? (
                        <span className="usage-hover-tooltip-trigger chat-composer-usage-icon-tooltip" tabIndex={0} aria-label="本对话用量">
                          <span className="chat-composer-usage-icon" role="img" aria-label="本对话用量">
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                              <line x1="18" y1="20" x2="18" y2="10" />
                              <line x1="12" y1="20" x2="12" y2="4" />
                              <line x1="6" y1="20" x2="6" y2="14" />
                            </svg>
                          </span>
                        </span>
                      ) : null}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')).render(<App />);
`;
}

function buildWebFixtureSource() {
  return `
import React, { useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import ${JSON.stringify(join(webRoot, 'src/index.css'))};
import ${JSON.stringify(join(webRoot, 'src/pages/Chat.css'))};
import ${JSON.stringify(join(root, 'src/flops-chat-ui/BackgroundTasksPill.css'))};
import ModelPicker from ${JSON.stringify(join(webRoot, 'src/components/ModelPicker.jsx'))};
import ThinkingStrengthPicker from ${JSON.stringify(join(webRoot, 'src/components/ThinkingStrengthPicker.jsx'))};
import AgentPicker from ${JSON.stringify(join(webRoot, 'src/components/AgentPicker.jsx'))};
import ComposerContextRing from ${JSON.stringify(join(webRoot, 'src/components/ComposerContextRing.jsx'))};

function WebApp() {
  const params = new URLSearchParams(window.location.search);
  const theme = params.get('theme') || 'dark';
  const [modelOpen, setModelOpen] = useState(false);
  const [agentOpen, setAgentOpen] = useState(false);
  const [selectedModel, setSelectedModel] = useState('codex/gpt-6.1-terra');
  const [selectedModelLabel, setSelectedModelLabel] = useState('Codex · GPT-6.1 Terra');
  const [thinking, setThinking] = useState('medium');
  const [speed, setSpeed] = useState('fast');
  const [agentId, setAgentId] = useState('default');
  const [agentLabel, setAgentLabel] = useState('FLOPS');
  const modelMenuRef = useRef(null);
  const agentMenuRef = useRef(null);

  useLayoutEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    window.__fixtureReady = true;
  }, [theme]);

  const modelOptions = [
    { value: 'codex/gpt-6.1-terra', label: 'Codex · GPT-6.1 Terra' },
    { value: 'openai/gpt-5', label: 'OpenAI · GPT-5' },
  ];
  const agentOptions = [
    { value: 'default', label: 'FLOPS' },
    { value: 'architect', label: '架构顾问' },
  ];

  return (
    <div style={{ width: '100vw', height: '100vh', display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', background: theme === 'dark' ? '#161616' : '#ffffff' }}>
      <div className="chat-composer-wrap" style={{ position: 'relative' }}>
        <div className="chat-composer-chrome-parent">
          <div className="chat-composer-chrome" style={{ width: '100%', marginRight: 0 }}>
            <div className="chat-input-container">
              <div className="composer-pill" style={{ minHeight: 54 }}>
                <span style={{ paddingLeft: 10, color: '#888' }}>+</span>
                <span style={{ paddingLeft: 6, color: '#888', fontSize: 14 }}>Type a message</span>
              </div>
            </div>
            <div className="chat-composer-model-agent-row">
              <div className="chat-composer-model-agent-row-main">
                <ModelPicker
                  menuRef={modelMenuRef}
                  isOpen={modelOpen}
                  onOpenChange={setModelOpen}
                  selectedModel={selectedModel}
                  selectedModelLabel={selectedModelLabel}
                  options={modelOptions}
                  modelPriceReference={{}}
                  showModelPriceInDropdown={false}
                  modelCapabilitiesMap={{}}
                  modelThinkingStrengthsMap={{}}
                  onSelect={(val) => {
                    setSelectedModel(val);
                    const found = modelOptions.find((o) => o.value === val);
                    if (found) setSelectedModelLabel(found.label);
                    setModelOpen(false);
                  }}
                />
                <ThinkingStrengthPicker
                  options={['adaptive', 'low', 'medium', 'high']}
                  value={thinking}
                  onChange={setThinking}
                  speedOptions={['fast', 'ultrafast']}
                  speedValue={speed}
                  onSpeedChange={setSpeed}
                />
                <AgentPicker
                  menuRef={agentMenuRef}
                  isOpen={agentOpen}
                  onOpenChange={setAgentOpen}
                  readOnly={false}
                  displayLabel={agentLabel}
                  options={agentOptions}
                  selectedAgentId={agentId}
                  onSelect={(val) => {
                    setAgentId(val);
                    const found = agentOptions.find((o) => o.value === val);
                    if (found) setAgentLabel(found.label);
                    setAgentOpen(false);
                  }}
                />
              </div>
              <span className="composer-executor-pill-wrap">
                <button type="button" className="composer-executor-pill" aria-label="设备状态" style={{ background: 'transparent', border: 0, padding: 0 }}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <rect x="2" y="3" width="20" height="14" rx="2" />
                  </svg>
                </button>
              </span>
              <button type="button" className="chat-composer-attachments-pill">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                  <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                </svg>
                <span>2</span>
              </button>
              <span className="usage-hover-tooltip-trigger chat-composer-context-ring-tooltip" tabIndex={0}>
                <span className="chat-composer-context-ring-pack">
                  <ComposerContextRing percent={40} />
                </span>
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')).render(<WebApp />);
`;
}

function assertSingleLineNoOverlap(label, result, { expectNoTruncation = false } = {}) {
  assert.ok(result.row.height <= 26, `${label}: row wrapped to multiple lines (height=${result.row.height})`);
  assert.ok(result.items.length >= 2, `${label}: expected multiple controls in row`);

  // Every control vertically centered on the same single line
  const centers = result.items.map((it) => (it.top + it.bottom) / 2);
  const spread = Math.max(...centers) - Math.min(...centers);
  assert.ok(spread <= 4, `${label}: controls not aligned on a single line (vertical center spread=${spread.toFixed(1)}px)`);

  // Strictly left-to-right with zero horizontal overlap and all controls visible inside viewport
  for (let i = 0; i < result.items.length; i++) {
    const cur = result.items[i];
    assert.ok(cur.width >= 12 && cur.height >= 12, `${label}: item[${i}] collapsed (${cur.cls}: ${cur.width}x${cur.height})`);
    assert.ok(cur.left >= 0 && cur.right <= result.viewportWidth + 4, `${label}: item[${i}] overflowed viewport (${cur.left}..${cur.right} in ${result.viewportWidth})`);
    if (cur.valWidth != null) {
      assert.ok(cur.valWidth >= 10, `${label}: item[${i}] text became invisible (valWidth=${cur.valWidth})`);
      if (expectNoTruncation) {
        assert.ok(
          cur.valScrollWidth <= cur.valClientWidth + 1,
          `${label}: unexpected truncation at wide width for "${cur.text}" (scroll=${cur.valScrollWidth}, client=${cur.valClientWidth})`,
        );
      }
    }
    if (i > 0) {
      const prev = result.items[i - 1];
      assert.ok(
        prev.right <= cur.left + 0.5,
        `${label}: overlap between item[${i - 1}] (${prev.right}) and item[${i}] (${cur.left})`,
      );
    }
  }
}

test('composer model/thinking/agent row stays single-line with ellipsis truncation, full discoverability, and clamped popups across narrow/wide/themes/variants (Desktop + Web)', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'flops-composer-row-test-'));
  const captureDir = process.env.CAPTURE_DIR ? resolve(process.env.CAPTURE_DIR) : '';
  if (captureDir) mkdirSync(captureDir, { recursive: true });

  try {
    await Promise.all([
      bundleEntry(workDir, 'desktop.jsx', 'desktop.bundle.js', buildDesktopFixtureSource()),
      bundleEntry(workDir, 'web.jsx', 'web.bundle.js', buildWebFixtureSource()),
    ]);

    const desktopHtml = join(workDir, 'desktop.html');
    const webHtml = join(workDir, 'web.html');
    writeFileSync(
      desktopHtml,
      '<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script src="./desktop.bundle.js"></script></body></html>',
    );
    writeFileSync(
      webHtml,
      '<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script src="./web.bundle.js"></script></body></html>',
    );

    const runnerPath = join(workDir, 'runner.cjs');
    writeFileSync(
      runnerPath,
      `
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const workDir = ${JSON.stringify(workDir)};
const desktopHtml = ${JSON.stringify(desktopHtml)};
const webHtml = ${JSON.stringify(webHtml)};
const captureDir = ${JSON.stringify(captureDir)};

app.setPath('userData', path.join(workDir, 'user-data'));
app.disableHardwareAcceleration();
setTimeout(() => { console.error('TIMEOUT'); app.exit(2); }, 45000).unref();

const nextPaint = (win) =>
  win.webContents.executeJavaScript('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');

async function load(win, file, query, width, height = 320) {
  win.setContentSize(width, height);
  await win.loadFile(file, { query });
  await win.webContents.executeJavaScript('(async () => { while (!window.__fixtureReady) await new Promise(requestAnimationFrame); await document.fonts.ready; })()');
  await nextPaint(win);
}

async function measureRow(win, viewportWidth) {
  return win.webContents.executeJavaScript(\`(() => {
    const row = document.querySelector('.chat-composer-model-agent-row');
    const rowRect = row.getBoundingClientRect();
    const items = Array.from(
      row.querySelectorAll('.model-trigger, .chat-agent-readonly-label, .speed-fallback-hint, .composer-executor-pill, .chat-composer-attachments-pill, .chat-composer-context-ring-tooltip, .chat-composer-usage-icon-tooltip')
    ).map((el) => {
      const r = el.getBoundingClientRect();
      const val = el.classList.contains('model-value') ? el : el.querySelector('.model-value');
      const vr = val ? val.getBoundingClientRect() : null;
      return {
        cls: el.className,
        text: (el.textContent || '').trim(),
        title: el.getAttribute('title') || '',
        left: Math.round(r.left * 10) / 10,
        right: Math.round(r.right * 10) / 10,
        top: Math.round(r.top * 10) / 10,
        bottom: Math.round(r.bottom * 10) / 10,
        width: Math.round(r.width * 10) / 10,
        height: Math.round(r.height * 10) / 10,
        valWidth: vr ? Math.round(vr.width * 10) / 10 : null,
        valScrollWidth: val ? val.scrollWidth : null,
        valClientWidth: val ? val.clientWidth : null,
      };
    });
    return {
      viewportWidth: \${viewportWidth},
      row: {
        left: Math.round(rowRect.left * 10) / 10,
        right: Math.round(rowRect.right * 10) / 10,
        width: Math.round(rowRect.width * 10) / 10,
        height: Math.round(rowRect.height * 10) / 10,
      },
      items,
    };
  })()\`);
}

async function maybeCapture(win, name) {
  if (!captureDir) return;
  const img = await win.webContents.capturePage();
  fs.writeFileSync(path.join(captureDir, name + '.png'), img.toPNG());
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 400,
    height: 320,
    show: false,
    useContentSize: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });

  const layoutCases = [
    { name: 'desktop_screenshot_378_dark', file: desktopHtml, query: { scenario: 'screenshot', theme: 'dark' }, width: 378 },
    { name: 'desktop_screenshot_340_dark', file: desktopHtml, query: { scenario: 'screenshot', theme: 'dark' }, width: 340 },
    { name: 'desktop_screenshot_340_light', file: desktopHtml, query: { scenario: 'screenshot', theme: 'light' }, width: 340 },
    { name: 'desktop_cowriter_360_dark', file: desktopHtml, query: { scenario: 'cowriter', theme: 'dark' }, width: 360 },
    { name: 'desktop_normal_640_dark', file: desktopHtml, query: { scenario: 'screenshot', theme: 'dark' }, width: 640, expectNoTruncation: true },
    { name: 'desktop_normal_640_light', file: desktopHtml, query: { scenario: 'screenshot', theme: 'light' }, width: 640, expectNoTruncation: true },
    { name: 'desktop_long_340_light', file: desktopHtml, query: { scenario: 'long_labels', theme: 'light' }, width: 340 },
    { name: 'desktop_short_model_long_agent_340_dark', file: desktopHtml, query: { scenario: 'short_model_long_agent', theme: 'dark' }, width: 340 },
    { name: 'desktop_fallback_378_dark', file: desktopHtml, query: { scenario: 'fallback_hint', theme: 'dark' }, width: 378 },
    { name: 'desktop_fallback_340_dark', file: desktopHtml, query: { scenario: 'fallback_hint', theme: 'dark' }, width: 340 },
    { name: 'desktop_readonly_340_light', file: desktopHtml, query: { scenario: 'readonly_agent', theme: 'light' }, width: 340 },
    { name: 'desktop_no_thinking_340_dark', file: desktopHtml, query: { scenario: 'no_thinking', theme: 'dark' }, width: 340 },
    { name: 'desktop_extreme_280_dark', file: desktopHtml, query: { scenario: 'screenshot', theme: 'dark' }, width: 280 },
    { name: 'desktop_welcome_360_light', file: desktopHtml, query: { scenario: 'welcome', theme: 'light' }, width: 360 },
    { name: 'desktop_welcome_640_dark', file: desktopHtml, query: { scenario: 'welcome', theme: 'dark' }, width: 640, expectNoTruncation: true },
    { name: 'web_narrow_360_dark', file: webHtml, query: { theme: 'dark' }, width: 360 },
    { name: 'web_narrow_320_light', file: webHtml, query: { theme: 'light' }, width: 320 },
    { name: 'web_normal_640_dark', file: webHtml, query: { theme: 'dark' }, width: 640, expectNoTruncation: true },
  ];

  const layouts = [];
  for (const c of layoutCases) {
    await load(win, c.file, c.query, c.width);
    const m = await measureRow(win, c.width);
    layouts.push({ name: c.name, expectNoTruncation: Boolean(c.expectNoTruncation), ...m });
    await maybeCapture(win, c.name);
  }

  // Interactive check at narrow 340px (Desktop): open Model, Thinking, Agent popups & verify clamping + selection + keyboard focus ring
  await load(win, desktopHtml, { scenario: 'screenshot', theme: 'dark' }, 340, 360);
  const interactions = {};

  // 1. Model picker popup + selection
  await win.webContents.executeJavaScript('document.querySelectorAll(".chat-composer-model-agent-row button.model-trigger")[0].click()');
  await nextPaint(win);
  interactions.modelMenu = await win.webContents.executeJavaScript(\`(() => {
    const m = document.querySelector('.model-menu');
    const r = m.getBoundingClientRect();
    return { left: Math.round(r.left * 10) / 10, right: Math.round(r.right * 10) / 10, width: Math.round(r.width * 10) / 10 };
  })()\`);
  await maybeCapture(win, 'interact_desktop_340_model_menu');
  await win.webContents.executeJavaScript('document.querySelectorAll(".model-menu .model-option")[1].click()');
  await nextPaint(win);
  interactions.afterModelSelect = await win.webContents.executeJavaScript('document.querySelectorAll(".chat-composer-model-agent-row button.model-trigger")[0].textContent.trim()');

  // 2. Thinking picker popup + selection
  await win.webContents.executeJavaScript('document.querySelectorAll(".chat-composer-model-agent-row button.model-trigger")[1].click()');
  await nextPaint(win);
  interactions.thinkingMenu = await win.webContents.executeJavaScript(\`(() => {
    const m = document.querySelector('.thinking-strength-menu');
    const r = m.getBoundingClientRect();
    return { left: Math.round(r.left * 10) / 10, right: Math.round(r.right * 10) / 10, width: Math.round(r.width * 10) / 10 };
  })()\`);
  await maybeCapture(win, 'interact_desktop_340_thinking_menu');
  await win.webContents.executeJavaScript('document.querySelectorAll(".thinking-strength-menu .model-option")[3].click()');
  await nextPaint(win);
  interactions.afterThinkingSelect = await win.webContents.executeJavaScript('document.querySelectorAll(".chat-composer-model-agent-row button.model-trigger")[1].textContent.trim()');

  // 3. Agent picker popup + selection (rightmost picker — hardest clamping case!)
  await win.webContents.executeJavaScript('document.querySelectorAll(".chat-composer-model-agent-row button.model-trigger")[2].click()');
  await nextPaint(win);
  interactions.agentMenu = await win.webContents.executeJavaScript(\`(() => {
    const m = document.querySelector('.agent-picker-row .model-menu');
    const r = m.getBoundingClientRect();
    return { left: Math.round(r.left * 10) / 10, right: Math.round(r.right * 10) / 10, width: Math.round(r.width * 10) / 10 };
  })()\`);
  await maybeCapture(win, 'interact_desktop_340_agent_menu');
  await win.webContents.executeJavaScript('document.querySelectorAll(".agent-picker-row .model-menu .model-option")[1].click()');
  await nextPaint(win);
  interactions.afterAgentSelect = await win.webContents.executeJavaScript('document.querySelectorAll(".chat-composer-model-agent-row button.model-trigger")[2].textContent.trim()');

  // 4. Fallback hint dismiss button clickable at 340px
  await load(win, desktopHtml, { scenario: 'fallback_hint', theme: 'dark' }, 340, 320);
  const hadFallbackBefore = await win.webContents.executeJavaScript('Boolean(document.querySelector(".speed-fallback-hint"))');
  await win.webContents.executeJavaScript('document.querySelector(".speed-fallback-hint__dismiss").click()');
  await nextPaint(win);
  const hasFallbackAfter = await win.webContents.executeJavaScript('Boolean(document.querySelector(".speed-fallback-hint"))');
  interactions.fallbackDismiss = { hadFallbackBefore, hasFallbackAfter };

  // 5. Web narrow 320px AgentPicker popup clamping
  await load(win, webHtml, { theme: 'light' }, 320, 360);
  await win.webContents.executeJavaScript('document.querySelector(".agent-picker-row button.model-trigger").click()');
  await nextPaint(win);
  interactions.webAgentMenu = await win.webContents.executeJavaScript(\`(() => {
    const m = document.querySelector('.agent-picker-row .model-menu');
    const r = m.getBoundingClientRect();
    return { left: Math.round(r.left * 10) / 10, right: Math.round(r.right * 10) / 10, width: Math.round(r.width * 10) / 10 };
  })()\`);
  await maybeCapture(win, 'interact_web_320_agent_menu');

  console.log(JSON.stringify({ layouts, interactions }));
  win.destroy();
  app.quit();
}).catch((err) => {
  console.error(err);
  app.exit(1);
});
`,
    );

    const res = spawnSync(electronPath, [runnerPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ELECTRON_ENABLE_LOGGING: '0' },
    });
    assert.equal(res.status, 0, `Electron runner failed: ${res.stderr.toString()}`);

    const { layouts, interactions } = JSON.parse(res.stdout.toString().trim());

    for (const c of layouts) {
      assertSingleLineNoOverlap(c.name, c, { expectNoTruncation: c.expectNoTruncation });
    }

    // Verify full-label title discoverability on Desktop & Web
    const screenshot378 = layouts.find((c) => c.name === 'desktop_screenshot_378_dark');
    assert.equal(screenshot378.items[0].title, 'Codex · GPT-6.1 Terra');
    assert.match(screenshot378.items[1].title, /思考强度：中/);
    assert.equal(screenshot378.items[2].title, 'FLOPS');

    const readonly340 = layouts.find((c) => c.name === 'desktop_readonly_340_light');
    assert.equal(readonly340.items[2].title, '只读专属架构顾问助手');

    const web320 = layouts.find((c) => c.name === 'web_narrow_320_light');
    assert.equal(web320.items[0].title, 'Codex · GPT-6.1 Terra');
    assert.equal(web320.items[2].title, 'FLOPS');

    // Verify all popups clamp within viewport and selections take effect
    for (const [key, menu] of [
      ['modelMenu', interactions.modelMenu],
      ['thinkingMenu', interactions.thinkingMenu],
      ['agentMenu', interactions.agentMenu],
    ]) {
      assert.ok(menu.left >= 7 && menu.right <= 340 - 7, `${key} escaped 340px viewport: ${JSON.stringify(menu)}`);
    }
    assert.equal(interactions.afterModelSelect, 'OpenAI · GPT-5');
    assert.match(interactions.afterThinkingSelect, /思考·高/);
    assert.equal(interactions.afterAgentSelect, '架构顾问');
    assert.deepEqual(interactions.fallbackDismiss, { hadFallbackBefore: true, hasFallbackAfter: false });

    assert.ok(
      interactions.webAgentMenu.left >= 7 && interactions.webAgentMenu.right <= 320 - 7,
      `webAgentMenu escaped 320px viewport: ${JSON.stringify(interactions.webAgentMenu)}`,
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
