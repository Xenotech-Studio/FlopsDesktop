const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const babel = require('@babel/core');
const base = path.resolve(__dirname, '..');
const file = path.join(base, 'src/lib/createAssistantChatStreamSession.js');
const source = fs.readFileSync(file, 'utf8');
const noop = () => {};
function harness(extraOptions = {}) {
  let frame, rendered, text, status;
  function load(filename) {
    const module = { exports: {} };
    const code = babel.transformSync(fs.readFileSync(filename, 'utf8'), { filename, babelrc: false, configFile: false,
      presets: [['@babel/preset-env', { targets: { node: 'current' } }]] }).code;
    vm.runInNewContext(code, { module, exports: module.exports, console: { warn: noop }, setTimeout, clearTimeout,
      requestAnimationFrame: cb => { frame = cb; return 1; }, cancelAnimationFrame: () => { frame = null; },
      require: name => (name.endsWith('injectionIdentity.mjs') || name.endsWith('providerActivity.mjs')) ? load(path.resolve(path.dirname(filename), name))
        : new Proxy({ mergeDocumentBlocks: blocks => blocks }, { get: (obj, key) => obj[key] || noop }),
    });
    return module.exports;
  }
  const factory = load(file).createAssistantChatStreamSession;
  const session = factory({ ...extraOptions, panelId: 'test', coreApi: {}, setStreamStatus: v => { status = v; },
    setCurrentAssistantBlocks: v => { rendered = v; }, setStreamingText: v => { text = v; } });
  return { session, emit: event => session.onEvent(event), blocks: () => session.getLocalAssistantBlocks(),
    flush: () => { const cb = frame; frame = null; cb?.(); return { rendered, text, status }; }, status: () => status };
}
const reset = { type: 'llm_attempt_reset', reason: 'steer', scope: 'reasoning' };
const thinking = content => ({ type: 'thinking_delta', content });
const injection = id => ({ type: 'user_injection', client_msg_id: id, content: id });
const plain = value => JSON.parse(JSON.stringify(value));
function prior(h) {
  h.emit(thinking('committed')); h.emit({ content: 'confirmed' });
  h.emit({ type: 'tool_call_start', index: 0, name: 'done' });
  h.emit({ type: 'tool_call_done', index: 0 });
  h.emit({ type: 'step_complete' });
  assert.equal(h.blocks().length, 3);
  return plain(h.blocks());
}

test('real session steer fixture preserves prior step, both injections, text/tool/task and syncs thinking', () => {
  const h = harness(), committed = prior(h);
  h.emit(thinking('old')); h.emit(injection('one')); h.emit(thinking('old2'));
  h.emit(reset);
  assert.deepEqual(plain(h.blocks().slice(0, 3)), committed);
  assert.deepEqual(Array.from(h.blocks(), b => b.type), ['thinking', 'text', 'tool', 'user_injection']);
  assert.equal(h.flush().status, 'thinking');
  h.emit(reset); assert.equal(h.blocks().length, 4);
  h.emit(injection('two')); h.emit(thinking('current')); h.emit({ content: 'new' });
  h.emit({ type: 'tool_call_start', index: 1, name: 'later' });
  h.emit({ type: 'task_event', task_event: { task_id: 'task' }, content: 'task' });
  h.emit(reset); h.emit(reset);
  assert.deepEqual(plain(h.blocks().slice(0, 3)), committed);
  assert.deepEqual(Array.from(h.blocks().filter(b => b.type === 'user_injection'), b => b.client_msg_id), ['one', 'two']);
  assert.equal(h.blocks().filter(b => b.type === 'thinking').length, 1);
  assert.ok(h.blocks().some(b => b.type === 'tool' && b.tool_name === 'later'));
  assert.ok(h.blocks().some(b => b.type === 'task_event'));
  const ui = h.flush();
  assert.deepEqual(plain(ui.rendered), plain(h.blocks()));
  assert.equal(ui.text, 'confirmednew'); assert.equal(ui.status, 'thinking');
  h.session.cancelPendingSync();
});

test('reasoning-only first step resets to empty, new reasoning streams normally; other reset scopes ignored', () => {
  const h = harness(); h.emit(thinking('old')); h.emit(reset);
  assert.equal(h.blocks().length, 0); assert.equal(h.flush().status, 'thinking');
  h.emit(thinking('current'));
  h.emit({ ...reset, scope: 'all' }); h.emit({ ...reset, reason: 'retry' });
  assert.equal(h.blocks()[0].content, 'current');
  h.session.cancelPendingSync();
});

test('existing llm_retrying still rolls back entire current step and keeps its status', () => {
  const h = harness(), committed = prior(h);
  h.emit(thinking('partial')); h.emit(injection('one')); h.emit({ content: 'partial' });
  h.emit({ type: 'llm_retrying', attempt: 1, max_attempts: 3 });
  assert.deepEqual(plain(h.blocks()), committed);
  assert.equal(h.flush().status, 'llm_retrying');
  assert.equal(h.session.getFinalText(), 'confirmed');
  h.session.cancelPendingSync();
});

test('production reset branch does not delete on invalid internal step boundaries', () => {
  // Execute the exact production branch with corrupt lexical state, without exposing a production test setter.
  let branch;
  babel.traverse(babel.parseSync(source, { babelrc: false, configFile: false }), {
    IfStatement(p) { if (p.node.test?.right?.value === 'llm_attempt_reset') branch = source.slice(p.node.start, p.node.end); },
  });
  assert.ok(branch);
  for (const boundary of [-1, NaN, Infinity, 0.5, undefined, '0', 2]) {
    const blocks = [{ type: 'thinking', content: 'keep' }]; let syncs = 0;
    const scope = { eventPayload: reset, stepStartBlocksIdx: boundary, localAssistantBlocks: blocks,
      syncBlocks: () => syncs++, setStreamStatus: () => { throw Error('invalid boundary changed status'); } };
    vm.runInNewContext(`(function(){${branch}})()`, scope);
    assert.equal(scope.localAssistantBlocks, blocks); assert.equal(syncs, 0);
  }
});


test('restore/send/regenerate/continue actual Chat factory options all consume steer reset', () => {
  const panel = fs.readFileSync(path.join(base, 'src/components/ChatConversationPanel.jsx'), 'utf8');
  const calls = [], names = new Set();
  babel.traverse(babel.parseSync(panel, { babelrc: false, configFile: false, parserOpts: { plugins: ['jsx'] } }), {
    ReferencedIdentifier(p) { names.add(p.node.name); },
    CallExpression(p) { if (p.node.callee.name === 'createAssistantChatStreamSession') calls.push(panel.slice(p.node.arguments[0].start, p.node.arguments[0].end)); },
  });
  assert.equal(calls.length, 4);
  for (const args of calls) {
    const scope = Object.fromEntries([...names].map(name => [name, noop]));
    Object.assign(scope, { contextUsage: { acceptEvent: noop, history: noop, finish: noop }, v2ResumeRunId: 'run' });
    const h = harness(vm.runInNewContext(`(${args})`, scope));
    const committed = prior(h);
    h.emit(thinking('old')); h.emit(injection('one')); h.emit(reset);
    assert.deepEqual(plain(h.blocks().slice(0, 3)), committed);
    assert.equal(h.blocks().length, 4);
    assert.equal(h.blocks()[3].client_msg_id, 'one');
    assert.equal(h.flush().status, 'thinking');
    h.session.cancelPendingSync();
  }
});

 test('display-safe stream activity shares id reducer, keeps parameters, terminal state and rejects opaque events',()=>{
 const h=harness();h.emit({type:'provider_activity',event:'hosted_tool',id:'one',name:'x_keyword_search',status:'in_progress',query:'fixture'});
 h.emit({type:'provider_activity',event:'hosted_tool',id:'one',name:'x_keyword_search',status:'completed'});
 h.emit({type:'provider_activity',event:'hosted_tool',id:'one',name:'x_keyword_search',status:'in_progress'});
 h.emit({type:'provider_activity',event:'reasoning',encrypted_content:'NEVER'});
 assert.equal(h.blocks().length,1);assert.equal(h.blocks()[0].status,'completed');assert.match(h.blocks()[0].arguments,/fixture/);assert.doesNotMatch(JSON.stringify(h.blocks()),/NEVER/);
 });
