/** R1 regression: verify ACTUAL Desktop TaskEventCard renders encrypted subagent_done cards (success, failure, locked) and legacy plaintext cards. */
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

function loadTaskEventCard(domWindow) {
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
    if (file.endsWith('/clientCompat.js')) return { fetchDesktopApi: async () => ({ ok: true, json: async () => ({}) }) };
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
      require: (spec) => {
        if (spec.endsWith('.css')) return {};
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
  return load(path.join(base, 'src/components/TaskEventCard.jsx')).default;
}

function mountAndOpen(props) {
  const dom = new JSDOM('<main id="root"></main>', { url: 'http://localhost/' });
  global.window = dom.window;
  global.document = dom.window.document;
  global.IS_REACT_ACT_ENVIRONMENT = true;
  const TaskEventCard = loadTaskEventCard(dom.window);
  const container = dom.window.document.getElementById('root');
  const root = createRoot(container);
  act(() => {
    root.render(React.createElement(TaskEventCard, props));
  });
  const headBtn = container.querySelector('button.task-event-head');
  assert.ok(headBtn, 'Desktop TaskEventCard head button must render');
  act(() => {
    headBtn.click();
  });
  const text = container.textContent || '';
  act(() => {
    root.unmount();
  });
  dom.window.close();
  return text;
}

test('Desktop TaskEventCard renders decrypted conclusion, error, locked notice, and legacy plaintext card', () => {
  const decryptedOk = [
    '【子 agent 完成 · Antigravity CLI】',
    '- 标题: Desktop 加密完成标题',
    '- session_id: sess-desk-enc-1  (agent_type=agy)',
    '',
    '【它的结论（最终答复）】',
    'DESKTOP_ENCRYPTED_CONCLUSION_VISIBLE_123',
    '',
    '要看完整过程/结果：subagent_get_session(agent_type="agy", session_id="sess-desk-enc-1")；要它继续做：subagent_continue(agent_type="agy", session_id=…, prompt=…)。',
  ].join('\n');

  const okText = mountAndOpen({
    conversationId: 'conv-desk-enc-1',
    conversationLocked: false,
    variant: 'trigger',
    taskEvent: {
      kind: 'subagent_done',
      subagent_kind: 'agy',
      session_id: 'sess-desk-enc-1',
      status: 'done',
      agent_ok: true,
      exit_code: 0,
      encrypted_content_only: true,
    },
    content: decryptedOk,
  });
  assert.ok(okText.includes('Desktop 加密完成标题'), `Expected decrypted title: ${okText}`);
  assert.ok(okText.includes('DESKTOP_ENCRYPTED_CONCLUSION_VISIBLE_123'), `Expected decrypted conclusion: ${okText}`);

  const decryptedFail = [
    '【子 agent 完成 · Claude Code】',
    '- session_id: sess-desk-fail-2  (agent_type=claude)',
    '- 状态: failed (exit_code=1)',
    '【原始终止错误】',
    '{"code":"cli_crash","message":"DESKTOP_SECRET_FAIL_ERROR_456"}',
    '',
    '要看完整过程/结果：subagent_get_session(agent_type="claude", session_id="sess-desk-fail-2")；要它继续做：subagent_continue(agent_type="claude", session_id=…, prompt=…)。',
  ].join('\n');
  const failText = mountAndOpen({
    conversationId: 'conv-desk-enc-2',
    conversationLocked: false,
    variant: 'trigger',
    taskEvent: {
      kind: 'subagent_done',
      subagent_kind: 'claude',
      session_id: 'sess-desk-fail-2',
      status: 'failed',
      agent_ok: false,
      exit_code: 1,
      encrypted_content_only: true,
    },
    content: decryptedFail,
  });
  assert.ok(failText.includes('DESKTOP_SECRET_FAIL_ERROR_456'), `Expected decrypted failure detail: ${failText}`);

  const lockedText = mountAndOpen({
    conversationId: 'conv-desk-locked',
    conversationLocked: true,
    variant: 'trigger',
    taskEvent: {
      kind: 'subagent_done',
      subagent_kind: 'codex',
      session_id: 'sess-desk-locked',
      status: 'done',
      agent_ok: true,
      encrypted_content_only: true,
    },
    content: '',
  });
  assert.ok(lockedText.includes('解锁后可查看加密完成内容'), `Expected unlock notice: ${lockedText}`);

  const plainText = mountAndOpen({
    conversationId: 'conv-desk-plain',
    conversationLocked: false,
    variant: 'trigger',
    taskEvent: {
      kind: 'subagent_done',
      subagent_kind: 'codex',
      session_id: 'sess-desk-plain',
      status: 'done',
      agent_ok: true,
      title: 'Desktop Plain Title',
      summary: 'DESKTOP_PLAIN_SUMMARY_789',
    },
    content: 'ignored fallback',
  });
  assert.ok(plainText.includes('Desktop Plain Title'));
  assert.ok(plainText.includes('DESKTOP_PLAIN_SUMMARY_789'));
});
