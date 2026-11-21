const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const babel = require('@babel/core');
const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');
const { JSDOM } = require('jsdom');

const base = path.resolve(__dirname, '..');

function loadComponents(domWindow) {
  const cache = new Map();
  function resolveFile(fromDir, spec) {
    const raw = path.resolve(fromDir, spec);
    if (fs.existsSync(raw) && fs.statSync(raw).isFile()) return raw;
    for (const ext of ['.js', '.jsx', '.mjs', '.cjs']) {
      if (fs.existsSync(raw + ext)) return raw + ext;
    }
    if (fs.existsSync(raw) && fs.statSync(raw).isDirectory()) {
      for (const idx of ['index.js', 'index.jsx', 'index.mjs']) {
        if (fs.existsSync(path.join(raw, idx))) return path.join(raw, idx);
      }
    }
    return raw;
  }
  function load(file) {
    if (file.endsWith('.css')) return {};
    if (file.endsWith('AttachmentPreviewModal.jsx')) return { __esModule: true, default: () => null };
    if (file.endsWith('/MarkdownContent.jsx')) {
      return { __esModule: true, default: ({ text }) => React.createElement('div', { className: 'md-stub' }, text) };
    }
    if (file.endsWith('/ThinkingBlock.jsx')) {
      return { __esModule: true, default: ({ block }) => React.createElement('div', { className: 'thinking-stub' }, block?.content || '') };
    }
    if (file.endsWith('/escClaimRegistry.js')) return { useEscClaim: () => {} };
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
      window: domWindow,
      document: domWindow.document,
      navigator: domWindow.navigator,
      console,
      URL,
      setTimeout,
      clearTimeout,
      ResizeObserver: class { observe() {} disconnect() {} },
      require: (spec) => {
        if (spec === '@flops/overlay-events') {
          return load(path.join(base, 'src/flowtask-core/ui/overlay/overlayEvents.js'));
        }
        if (spec.startsWith('@/')) return load(resolveFile(path.join(base, 'src'), spec.slice(2)));
        if (spec.startsWith('.')) return load(resolveFile(path.dirname(file), spec));
        return require(spec);
      },
    });
    return mod.exports;
  }
  return {
    SubagentViewModal: load(path.join(base, 'src/components/SubagentViewModal.jsx')).default,
    TaskEventCard: load(path.join(base, 'src/components/TaskEventCard.jsx')).default,
  };
}

test('Desktop SubagentViewModal and TaskEventCard expand AGY thinking, tool calls, text, and honest empty states', async () => {
  const dom = new JSDOM('<main id="root"></main>', { url: 'http://localhost/' });
  global.window = dom.window;
  global.document = dom.window.document;
  global.IS_REACT_ACT_ENVIRONMENT = true;
  const { SubagentViewModal, TaskEventCard } = loadComponents(dom.window);
  const root = createRoot(document.getElementById('root'));
  const calls = [];
  let reply = {
    ok: true,
    running: true,
    prompt_preview: '核查 AGY ACP 事件',
    model: 'gemini-4-neon-high',
    content_source: 'agy.acp.live',
    agent_blocks: [
      { type: 'thinking', content: '正在检查 ACP 投影链路' },
      { type: 'tool', tool_name: 'read_file', status: 'completed', arguments: '{"Path":"/repo/a.py"}', result: { stdout: 'file ok', success: true } },
      { type: 'text', content: '检查完成，工作内容可展开。' },
    ],
  };
  const coreApi = {
    getExecutorSubagentView: async (payload) => {
      calls.push(payload);
      return reply;
    },
    getSubagentView: () => assert.fail('AGY must use executor_subagent_view, not cloud getSubagentView'),
  };

  try {
    await act(async () => {
      root.render(React.createElement(SubagentViewModal, {
        isOpen: true,
        onClose() {},
        targetSessionId: 'agy-session-1',
        parentConversationId: 'parent-1',
        agentType: 'agy',
        deviceId: 'mac-dev',
        cwd: '/repo',
        coreApi,
      }));
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].agent_type, 'agy');
    assert.equal(calls[0].session_id, 'agy-session-1');
    assert.match(document.body.textContent, /Antigravity CLI 子对话/);
    assert.match(document.body.textContent, /运行中/);
    assert.match(document.body.textContent, /正在检查 ACP 投影链路/);
    assert.match(document.body.textContent, /Read_file/);
    assert.match(document.body.textContent, /检查完成，工作内容可展开/);
    assert.equal(document.querySelector('[aria-label="打开原对话"]'), null);

    // Clicking the collapsed inner tool card expands real args & result.
    const toolBtn = document.querySelector('.tool-card-collapsed');
    assert.ok(toolBtn, 'AGY tool block should render a clickable collapsed tool card');
    await act(async () => {
      toolBtn.click();
    });
    assert.match(document.body.textContent, /\/repo\/a\.py/);
    assert.match(document.body.textContent, /file ok/);

    // Disconnected empty history shows honest message, never fabricates output.
    reply = {
      ok: true,
      running: false,
      prompt_preview: '断线测试',
      agent_blocks: [],
      empty_reason: 'acp_disconnected_empty',
    };
    const refreshBtn = document.querySelector('[aria-label="刷新"]');
    await act(async () => {
      refreshBtn.click();
    });
    assert.match(document.body.textContent, /ACP 连接已断开，未收到可展示的工作内容/);

    // TaskEventCard exposes 查看对话 for AGY subagent_done.
    const opened = [];
    await act(async () => {
      root.render(React.createElement(TaskEventCard, {
        taskEvent: {
          kind: 'subagent_done',
          subagent_kind: 'agy',
          session_id: 'agy-session-1',
          device_id: 'mac-dev',
          cwd: '/repo',
          status: 'exited',
          exit_code: 0,
          agent_ok: true,
          result_text: 'AGY 最终结论',
        },
        onOpenSubagentView: (p) => opened.push(p),
      }));
    });
    const viewBtn = document.querySelector('[aria-label="查看对话"]');
    assert.ok(viewBtn, 'Desktop AGY TaskEventCard must render 查看对话 button');
    await act(async () => {
      viewBtn.click();
    });
    assert.equal(opened.length, 1);
    assert.equal(opened[0].agentType, 'agy');
    assert.equal(opened[0].sessionId, 'agy-session-1');
  } finally {
    await act(() => root.unmount());
    dom.window.close();
    delete global.window;
    delete global.document;
    delete global.IS_REACT_ACT_ENVIRONMENT;
  }
});
