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
    ThinkingBlock: load(path.join(base, 'src/components/ThinkingBlock.jsx')).default,
  };
}

test('Desktop SubagentViewModal and TaskEventCard reuse shared ThinkingBlock for AGY live ACP and historical transcript without regressions', async () => {
  const dom = new JSDOM('<main id="root"></main>', { url: 'http://localhost/' });
  global.window = dom.window;
  global.document = dom.window.document;
  global.IS_REACT_ACT_ENVIRONMENT = true;
  const { SubagentViewModal, TaskEventCard, ThinkingBlock } = loadComponents(dom.window);
  const root = createRoot(document.getElementById('root'));
  const calls = [];
  let reply = {
    ok: true,
    running: true,
    prompt_preview: '核查 AGY ACP 事件',
    model: 'gemini-4-neon-high',
    content_source: 'agy.acp.live',
    agent_blocks: [
      { type: 'thinking', content: '已完成的第一轮思考' },
      { type: 'tool', tool_name: 'read_file', status: 'completed', arguments: '{"Path":"/repo/a.py"}', result: { stdout: 'file ok', success: true } },
      { type: 'thinking', content: '正在进行的 ACP 流式思考' },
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
    assert.equal(document.querySelector('.agent-subblock-thinking'), null, 'must reuse ThinkingBlock instead of raw agent-subblock-thinking');

    // Live ACP: earlier thinking before tool is collapsed by default; trailing thinking is live & streaming.
    const liveThinkingBlocks = [...document.querySelectorAll('.thinking-block')];
    assert.equal(liveThinkingBlocks.length, 2);
    assert.ok(liveThinkingBlocks[0].classList.contains('closed'));
    assert.ok(liveThinkingBlocks[0].classList.contains('done'));
    assert.equal(liveThinkingBlocks[0].querySelector('.thinking-block-toggle').getAttribute('aria-expanded'), 'false');
    assert.equal(liveThinkingBlocks[0].querySelector('.thinking-block-body'), null);
    assert.doesNotMatch(document.body.textContent, /已完成的第一轮思考/);

    assert.ok(liveThinkingBlocks[1].classList.contains('open'));
    assert.ok(liveThinkingBlocks[1].classList.contains('live'));
    assert.equal(liveThinkingBlocks[1].querySelector('.thinking-block-toggle').getAttribute('aria-expanded'), 'true');
    const streamingBody = liveThinkingBlocks[1].querySelector('.thinking-block-body.streaming');
    assert.ok(streamingBody, 'trailing live thinking should render streaming body');
    assert.equal(streamingBody.textContent, '正在进行的 ACP 流式思考');

    // Clicking the collapsed earlier thinking block expands it and clicking again collapses it.
    await act(async () => {
      liveThinkingBlocks[0].querySelector('.thinking-block-toggle').click();
    });
    assert.equal(liveThinkingBlocks[0].querySelector('.thinking-block-toggle').getAttribute('aria-expanded'), 'true');
    assert.equal(liveThinkingBlocks[0].querySelector('.thinking-block-body').textContent, '已完成的第一轮思考');
    await act(async () => {
      liveThinkingBlocks[0].querySelector('.thinking-block-toggle').click();
    });
    assert.equal(liveThinkingBlocks[0].querySelector('.thinking-block-body'), null);

    // Clicking the collapsed inner tool card expands real args & result (tool behavior preserved).
    const toolBtn = document.querySelector('.tool-card-collapsed');
    assert.ok(toolBtn, 'AGY tool block should render a clickable collapsed tool card');
    await act(async () => {
      toolBtn.click();
    });
    assert.match(document.body.textContent, /\/repo\/a\.py/);
    assert.match(document.body.textContent, /file ok/);
    assert.equal(document.querySelector('[aria-label="打开原对话"]'), null);

    // Refreshing into completed historical transcript auto-collapses previously live thinking and keeps default collapsed.
    reply = {
      ok: true,
      running: false,
      prompt_preview: '核查 AGY ACP 事件',
      model: 'gemini-4-neon-high',
      content_source: 'agy.transcript',
      agent_blocks: [
        { type: 'thinking', content: '已完成的第一轮思考' },
        { type: 'tool', tool_name: 'read_file', status: 'completed', arguments: '{"Path":"/repo/a.py"}', result: { stdout: 'file ok', success: true } },
        { type: 'thinking', content: '第二轮思考定稿' },
        { type: 'text', content: '检查完成，工作内容可展开。' },
      ],
    };
    const refreshBtn = document.querySelector('[aria-label="刷新"]');
    await act(async () => {
      refreshBtn.click();
    });
    const doneThinkingBlocks = [...document.querySelectorAll('.thinking-block')];
    assert.equal(doneThinkingBlocks.length, 2);
    for (const node of doneThinkingBlocks) {
      assert.ok(node.classList.contains('closed'));
      assert.ok(node.classList.contains('done'));
      assert.equal(node.querySelector('.thinking-block-toggle').getAttribute('aria-expanded'), 'false');
      assert.equal(node.querySelector('.thinking-block-body'), null);
    }
    assert.match(document.body.textContent, /检查完成，工作内容可展开/);

    // Expand the second historical thinking block manually.
    await act(async () => {
      doneThinkingBlocks[1].querySelector('.thinking-block-toggle').click();
    });
    assert.equal(doneThinkingBlocks[1].querySelector('.thinking-block-body').textContent, '第二轮思考定稿');

    // Transcript without thinking never fabricates a ThinkingBlock.
    reply = {
      ok: true,
      running: false,
      prompt_preview: '无思考会话',
      content_source: 'agy.transcript',
      agent_blocks: [
        { type: 'text', content: '直接给出结论' },
      ],
    };
    await act(async () => {
      refreshBtn.click();
    });
    assert.equal(document.querySelectorAll('.thinking-block').length, 0);
    assert.match(document.body.textContent, /直接给出结论/);

    // Disconnected empty history shows honest message, never fabricates output.
    reply = {
      ok: true,
      running: false,
      prompt_preview: '断线测试',
      agent_blocks: [],
      empty_reason: 'acp_disconnected_empty',
    };
    await act(async () => {
      refreshBtn.click();
    });
    assert.equal(document.querySelectorAll('.thinking-block').length, 0);
    assert.match(document.body.textContent, /ACP 连接已断开，未收到可展示的工作内容/);

    // Codex & Claude subagent views also render shared ThinkingBlock without regression.
    for (const otherAgent of ['codex', 'claude']) {
      reply = {
        ok: true,
        running: false,
        prompt_preview: `${otherAgent} preview`,
        agent_blocks: [
          { type: 'thinking', content: `${otherAgent} internal thought` },
          { type: 'text', content: `${otherAgent} final text` },
        ],
      };
      await act(async () => {
        root.render(React.createElement(SubagentViewModal, {
          isOpen: true,
          onClose() {},
          targetSessionId: `${otherAgent}-session-1`,
          parentConversationId: 'parent-1',
          agentType: otherAgent,
          deviceId: 'mac-dev',
          cwd: '/repo',
          coreApi,
        }));
      });
      const blockEl = document.querySelector('.thinking-block');
      assert.ok(blockEl, `${otherAgent} modal should render shared ThinkingBlock`);
      assert.ok(blockEl.classList.contains('closed'));
      assert.match(document.body.textContent, new RegExp(`${otherAgent} final text`));
    }

    // Normal chat ThinkingBlock keeps short-thinking hide and timed label semantics intact.
    await act(async () => {
      root.render(React.createElement('div', null,
        React.createElement(ThinkingBlock, { block: { type: 'thinking', content: 'short', closed: true, seconds: 1.2 }, hideShortThinking: true }),
        React.createElement(ThinkingBlock, { block: { type: 'thinking', content: 'normal thought', closed: true, seconds: 4.6 }, hideShortThinking: true }),
        React.createElement(ThinkingBlock, { block: { type: 'thinking', content: 'summary body', closed: true, display_label: '研究过程摘要' }, hideShortThinking: true }),
      ));
    });
    const normalBlocks = [...document.querySelectorAll('.thinking-block')];
    assert.equal(normalBlocks.length, 2);
    assert.equal(normalBlocks[0].querySelector('.thinking-block-label').textContent, 'Thought for 4.6 s');
    assert.equal(normalBlocks[1].querySelector('.thinking-block-label').textContent, '研究过程摘要');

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

    // TaskEventCard shows background_tools_pending on normal completion without marking failure.
    await act(async () => {
      root.render(React.createElement(TaskEventCard, {
        key: 'agy-bg-ok',
        taskEvent: {
          kind: 'subagent_done',
          subagent_kind: 'agy',
          session_id: 'agy-session-1',
          device_id: 'mac-dev',
          cwd: '/repo',
          status: 'done',
          exit_code: 0,
          agent_ok: true,
          execution_status: 'completed',
          background_tools_pending: true,
          summary: '已提交，后台命令执行中。',
        },
        onOpenSubagentView: () => {},
      }));
    });
    assert.match(document.body.textContent, /子 agent 完成 · Antigravity CLI/);
    assert.equal(document.querySelector('.task-event-row--failed'), null);
    await act(async () => {
      document.querySelector('.task-event-head').click();
    });
    assert.match(document.body.textContent, /回合结束时仍有后台工具在执行/);
    assert.match(document.body.textContent, /已提交，后台命令执行中。/);

    // TaskEventCard distinguishes genuine AGY receipt unknown and displays terminal_error when expanded.
    await act(async () => {
      root.render(React.createElement(TaskEventCard, {
        key: 'agy-receipt-unknown',
        taskEvent: {
          kind: 'subagent_done',
          subagent_kind: 'agy',
          session_id: 'agy-session-1',
          device_id: 'mac-dev',
          cwd: '/repo',
          status: 'failed',
          exit_code: 1,
          agent_ok: false,
          execution_status: 'unknown',
          result_state: 'receipt_unknown',
          terminal_error: { code: 'agy_delivery_unknown', message: 'ACP connection closed' },
        },
        onOpenSubagentView: () => {},
      }));
    });
    assert.match(document.body.textContent, /子 agent 回执未知 · Antigravity CLI/);
    await act(async () => {
      document.querySelector('.task-event-head').click();
    });
    assert.match(document.body.textContent, /ACP connection closed/);
  } finally {
    await act(() => root.unmount());
    dom.window.close();
    delete global.window;
    delete global.document;
    delete global.IS_REACT_ACT_ENVIRONMENT;
  }
});
