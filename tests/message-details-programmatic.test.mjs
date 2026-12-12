/** Verify Desktop MessageDetailsModal displays programmatic rounds without fake model and with '—' metrics. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const babel = require('@babel/core');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

/** Lightweight Babel CJS loader for Desktop JSX/ESM modules in pure Node tests. */
function loadModule(absPath, cache = new Map()) {
  const resolved = fs.existsSync(absPath)
    ? absPath
    : fs.existsSync(`${absPath}.js`)
      ? `${absPath}.js`
      : `${absPath}.jsx`;
  if (cache.has(resolved)) return cache.get(resolved).exports;
  const mod = { exports: {} };
  cache.set(resolved, mod);
  const src = fs.readFileSync(resolved, 'utf8');
  const { code } = babel.transformSync(src, {
    cwd: root,
    filename: resolved,
    presets: [
      [require.resolve('@babel/preset-env'), { modules: 'commonjs' }],
      [require.resolve('@babel/preset-react'), { runtime: 'automatic' }],
    ],
  });
  const localRequire = (spec) => {
    if (spec.endsWith('.css')) return {};
    if (spec === 'react') return React;
    if (spec === 'react-dom') return { createPortal: (node) => node };
    if (spec.startsWith('.')) {
      return loadModule(path.resolve(path.dirname(resolved), spec), cache);
    }
    return require(spec);
  };
  new Function('require', 'module', 'exports', code)(localRequire, mod, mod.exports);
  return mod.exports;
}

const modalMod = loadModule(path.join(root, 'src/components/MessageDetailsModal.jsx'));
const transformMod = loadModule(path.join(root, 'src/utils/messageTransform.js'));
const MessageDetailsModal = modalMod.default;
const { CallCard } = modalMod;
const { coalesceAssistantTurn } = transformMod;

function renderModal(message) {
  globalThis.document = { body: {} };
  return renderToStaticMarkup(
    React.createElement(MessageDetailsModal, { open: true, onClose: () => {}, message }),
  );
}

test('Desktop MessageDetailsModal: programmatic round never pretends to be a model and renders em-dash metrics', () => {
  const progCall = {
    kind: 'programmatic',
    programmatic: true,
    source: 'ref_auto_open_tool_packages',
    model: null,
    prompt_tokens: null,
    completion_tokens: null,
    total_tokens: null,
    cached_tokens: null,
    cache_creation_input_tokens: null,
    step: 1,
    duration_ms: 9,
    request_id: 'req-prog-1',
    run_id: 'run-1',
    attempt: 1,
  };
  const realCall1 = {
    model: 'u:deepseek/deepseek-v4-pro',
    prompt_tokens: 1000,
    completion_tokens: 50,
    total_tokens: 1050,
    cached_tokens: 200,
    cache_creation_input_tokens: 0,
    step: 2,
    duration_ms: 400,
    request_id: 'req-llm-2',
    run_id: 'run-1',
    attempt: 1,
  };
  const realCall2 = {
    model: 'u:deepseek/deepseek-v4-pro',
    prompt_tokens: 1500,
    completion_tokens: 100,
    total_tokens: 1600,
    cached_tokens: 800,
    cache_creation_input_tokens: 0,
    step: 3,
    duration_ms: 500,
    request_id: 'req-llm-3',
    run_id: 'run-1',
    attempt: 1,
  };

  // Single CallCard for programmatic round
  const cardHtml = renderToStaticMarkup(React.createElement(CallCard, { call: progCall, index: 0, total: 2 }));
  assert.match(cardHtml, /第 1 步 · 系统自动执行 · 工具包预激活/);
  assert.doesNotMatch(cardHtml, /message-details-model/);
  assert.doesNotMatch(cardHtml, /未知/);
  // 6 token/cache metric rows (input, output, total, cached, hit rate, cache write) all show —
  assert.equal((cardHtml.match(/<dd>—<\/dd>/g) || []).length, 6);
  assert.match(cardHtml, /执行耗时/);

  // Coalesced turn with 1 programmatic step + 2 real LLM steps:
  // whole-turn aggregate MUST exclude the programmatic step so total tokens & cache hit rate stay accurate!
  const coalesced = coalesceAssistantTurn([
    {
      role: 'assistant',
      content: null,
      run_id: 'run-1',
      tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'open_tool_packages', arguments: '{"package_paths":["/tools/planning"]}' } }],
      metadata: { llm: progCall },
    },
    { role: 'tool', tool_call_id: 'tc1', content: '{"success":true,"opened_tool_packages":["/tools/planning"]}' },
    {
      role: 'assistant',
      content: null,
      run_id: 'run-1',
      tool_calls: [{ id: 'tc2', type: 'function', function: { name: 'get_tasks', arguments: '{}' } }],
      metadata: { llm: realCall1 },
    },
    { role: 'tool', tool_call_id: 'tc2', content: '{"tasks":[]}' },
    { role: 'assistant', content: '已完成查询', run_id: 'run-1', metadata: { llm: realCall2 } },
  ]);

  const allHtml = renderModal({ ...coalesced, _llmCallId: null, _llmIndex: null });
  // Aggregate = (1000+1500=2,500 prompt, 150 completion, 2,650 total, 1,000 cached, 40.0% hit rate)
  assert.match(allHtml, /2,500/);
  assert.match(allHtml, /2,650/);
  assert.match(allHtml, /40\.0%/);

  // Single programmatic view via _llmCallId
  const progBlock = coalesced.blocks.find((b) => b.tool_name === 'open_tool_packages');
  assert.ok(progBlock?.llm_call?.id);
  const singleProgHtml = renderModal({ ...coalesced, _llmCallId: progBlock.llm_call.id });
  assert.match(singleProgHtml, /系统自动执行 · 工具包预激活/);
  assert.doesNotMatch(singleProgHtml, /deepseek/);
  assert.equal((singleProgHtml.match(/<dd>—<\/dd>/g) || []).length, 6);
});
