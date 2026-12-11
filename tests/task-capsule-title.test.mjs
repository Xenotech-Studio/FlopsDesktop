import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { taskCapsuleLabel, taskCapsuleTooltip } from '../src/lib/taskCapsulePresentation.mjs';
import { loadConversationHoverTasks } from '../src/utils/conversationHoverTasks.js';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

test('taskCapsuleLabel prefers explicit title and replaces raw Antigravity ACP placeholder with user-facing fallback', () => {
  // Known titles for AGY and Codex.
  assert.equal(
    taskCapsuleLabel({ kind: 'subagent', subagent_kind: 'agy', title: '排查 AGY 标题', description: 'Antigravity ACP' }),
    '排查 AGY 标题',
  );
  assert.equal(
    taskCapsuleLabel({ kind: 'subagent', subagent_kind: 'codex', title: '修复录音权限', description: 'codex 子 agent：查看日志' }),
    '修复录音权限',
  );

  // Historical / old-Core AGY task with unknown title never shows internal "Antigravity ACP".
  const legacyAgy = {
    kind: 'subagent',
    subagent_kind: 'agy',
    session_id: 'e70cf005-1234-5678',
    description: 'Antigravity ACP',
  };
  assert.equal(taskCapsuleLabel(legacyAgy), 'Antigravity CLI');
  assert.equal(taskCapsuleTooltip(legacyAgy), 'Antigravity CLI · 会话 e70cf005');

  const recoveryAgy = {
    kind: 'subagent',
    subagent_kind: 'agy',
    description: 'Antigravity ACP recovery',
  };
  assert.equal(taskCapsuleLabel(recoveryAgy), 'Antigravity CLI');
  assert.equal(taskCapsuleTooltip(recoveryAgy), 'Antigravity CLI');

  // Encrypted title sentinel is ignored.
  assert.equal(
    taskCapsuleLabel({ kind: 'subagent', subagent_kind: 'agy', title: '[encrypted title]', description: 'Antigravity ACP' }),
    'Antigravity CLI',
  );

  // Historical non-placeholder subagent description and non-subagent commands remain compatible.
  assert.equal(
    taskCapsuleLabel({ kind: 'subagent', subagent_kind: 'codex', description: 'codex 子 agent：排查日志' }),
    'codex 子 agent：排查日志',
  );
  assert.equal(
    taskCapsuleLabel({ kind: 'subagent', subagent_kind: 'claude' }),
    'Claude Code',
  );
  assert.equal(
    taskCapsuleLabel({ kind: 'command', command: 'pytest -q' }),
    'pytest -q',
  );
  assert.equal(
    taskCapsuleLabel({ kind: 'command' }),
    '后台任务',
  );
});

test('loadConversationHoverTasks prefers task title and sanitizes legacy Antigravity ACP fallback', async () => {
  const coreApi = {
    localExecutorBgTasks: async ({ deviceId }) => ({
      online: true,
      tasks: deviceId === 'dev-1' ? [
        {
          task_id: 't-agy-titled',
          conversation_id: 'conv-1',
          kind: 'subagent',
          subagent_kind: 'agy',
          title: 'AGY 会话标题',
          description: 'Antigravity ACP',
          started_at: '2026-12-11T10:00:00Z',
        },
        {
          task_id: 't-agy-untitled',
          conversation_id: 'conv-1',
          kind: 'subagent',
          subagent_kind: 'agy',
          description: 'Antigravity ACP',
          started_at: '2026-12-11T10:01:00Z',
        },
        {
          task_id: 't-codex-titled',
          conversation_id: 'conv-1',
          kind: 'subagent',
          subagent_kind: 'codex',
          title: 'Codex 对话标题',
          description: 'codex 子 agent：旧描述',
          started_at: '2026-12-11T10:02:00Z',
        },
        {
          task_id: 't-cmd-empty',
          conversation_id: 'conv-1',
          kind: 'command',
          started_at: '2026-12-11T10:03:00Z',
        },
      ] : [],
    }),
  };

  const result = await loadConversationHoverTasks(coreApi, 'conv-1', [
    { id: 't-agy-titled', deviceId: 'dev-1', description: 'Antigravity ACP' },
    { id: 't-agy-untitled', deviceId: 'dev-1', description: 'Antigravity ACP' },
    { id: 't-codex-titled', deviceId: 'dev-1', description: '' },
    { id: 't-cmd-empty', deviceId: 'dev-1', description: '来自 inbox 的命令备注' },
    { id: 't-offline-legacy', deviceId: 'dev-offline', description: 'Antigravity ACP' },
  ]);

  assert.deepEqual(
    result.map(t => [t.id, t.description]),
    [
      ['t-agy-titled', 'AGY 会话标题'],
      ['t-agy-untitled', 'Antigravity CLI'],
      ['t-codex-titled', 'Codex 对话标题'],
      ['t-cmd-empty', '来自 inbox 的命令备注'],
      ['t-offline-legacy', 'Antigravity CLI'],
    ],
  );
});

test('TaskStatusCapsules renders real JSX pills with AGY/Codex titles and safe fallback for legacy Antigravity ACP', async () => {
  const babel = require('@babel/core');
  const React = require('react');
  const { act } = React;
  const { createRoot } = require('react-dom/client');
  const { JSDOM } = require('jsdom');

  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
  const prev = { window: globalThis.window, document: globalThis.document, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const cache = new Map();
  function resolveFile(fromDir, spec) {
    const raw = path.resolve(fromDir, spec);
    if (fs.existsSync(raw) && fs.statSync(raw).isFile()) return raw;
    for (const ext of ['.js', '.jsx', '.mjs', '.cjs']) {
      if (fs.existsSync(raw + ext)) return raw + ext;
    }
    return raw;
  }
  function load(file) {
    if (file.endsWith('.css')) return {};
    if (file.endsWith('ReplyRecommendations.jsx')) {
      return { ENTRANCE_ANIMATION_NAME: 'enter', ENTRANCE_FALLBACK_MS: 100, prefersReducedMotion: () => true };
    }
    if (cache.has(file)) return cache.get(file).exports;
    const mod = { exports: {} };
    cache.set(file, mod);
    const code = babel.transformSync(fs.readFileSync(file, 'utf8'), {
      filename: file,
      babelrc: false,
      configFile: false,
      presets: [
        [require.resolve('@babel/preset-env'), { targets: { node: 'current' } }],
        [require.resolve('@babel/preset-react'), { runtime: 'automatic' }],
      ],
    }).code;
    vm.runInNewContext(code, {
      module: mod,
      exports: mod.exports,
      window: dom.window,
      document: dom.window.document,
      navigator: dom.window.navigator,
      setTimeout,
      clearTimeout,
      require: (spec) => {
        if (spec.startsWith('.')) return load(resolveFile(path.dirname(file), spec));
        if (spec === 'react') return React;
        return require(spec);
      },
    }, { filename: file });
    return mod.exports;
  }

  try {
    const { TaskStatusCapsules } = load(path.resolve(__dirname, '../src/components/ConversationStatusCapsules.jsx'));
    const opened = [];
    const entries = [
      {
        deviceId: 'dev-1',
        task: {
          task_id: 'subagent:agy-1',
          kind: 'subagent',
          subagent_kind: 'agy',
          session_id: 'agy-sess-001',
          title: 'AGY 根因修复',
          description: 'AGY 根因修复',
          status: 'running',
        },
      },
      {
        deviceId: 'dev-1',
        task: {
          task_id: 'subagent:agy-legacy',
          kind: 'subagent',
          subagent_kind: 'agy',
          session_id: 'e70cf005-9999',
          description: 'Antigravity ACP',
          status: 'running',
        },
      },
      {
        deviceId: 'dev-1',
        task: {
          task_id: 'subagent:codex-1',
          kind: 'subagent',
          subagent_kind: 'codex',
          session_id: 'codex-sess-001',
          title: 'Codex 标题对照',
          description: 'codex 子 agent：排查日志',
          status: 'running',
        },
      },
    ];
    const container = dom.window.document.getElementById('root');
    const root = createRoot(container);
    await act(async () => {
      root.render(React.createElement(TaskStatusCapsules, {
        entries,
        visible: true,
        openTask: () => {},
        onOpenSubagentView: (payload) => opened.push(payload),
      }));
    });
    const buttons = [...container.querySelectorAll('button.conversation-status-capsule')];
    assert.equal(buttons.length, 3);
    assert.deepEqual(
      buttons.map(btn => btn.querySelector('.conversation-status-capsule__label')?.textContent),
      ['AGY 根因修复', 'Antigravity CLI', 'Codex 标题对照'],
    );
    assert.equal(buttons[0].getAttribute('title'), 'AGY 根因修复');
    assert.equal(buttons[1].getAttribute('title'), 'Antigravity CLI · 会话 e70cf005');
    assert.equal(buttons[2].getAttribute('title'), 'Codex 标题对照');
    assert.doesNotMatch(container.textContent, /Antigravity ACP/);

    await act(async () => { buttons[0].click(); });
    assert.equal(opened.length, 1);
    assert.equal(opened[0].sessionId, 'agy-sess-001');
    assert.equal(opened[0].title, 'AGY 根因修复');
    assert.equal(opened[0].agentType, 'agy');
    await act(async () => { root.unmount(); });
  } finally {
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
  }
});
