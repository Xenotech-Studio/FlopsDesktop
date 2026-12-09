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
function loader() {
  const cache = new Map();
  function load(file) {
    if (file.endsWith('.css')) return {};
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} }; cache.set(file, module);
    const code = babel.transformSync(fs.readFileSync(file, 'utf8'), { filename: file, babelrc: false, configFile: false,
      presets: [['@babel/preset-env', { targets: { node: 'current' } }], ['@babel/preset-react', { runtime: 'automatic' }]] }).code;
    vm.runInNewContext(code, { module, exports: module.exports, window, document, console, setTimeout, clearTimeout,
      require: name => name.startsWith('.') ? load(path.resolve(path.dirname(file), name)) : require(name) }, { filename: file });
    return module.exports;
  }
  return rel => load(path.join(base, rel));
}

const noop = () => {};
const file = path.join(base, "src/lib/createAssistantChatStreamSession.js");
function harness(extraOptions = {}) {
  let frame, rendered, text, status;
  const browserCommands = [];
  function load(filename) {
    const module = { exports: {} };
    const code = babel.transformSync(fs.readFileSync(filename, 'utf8'), { filename, babelrc: false, configFile: false,
      presets: [['@babel/preset-env', { targets: { node: 'current' } }]] }).code;
    vm.runInNewContext(code, { module, exports: module.exports, console: { warn: noop }, setTimeout, clearTimeout,
      window: { electronAPI: { browser: { command: (...args) => browserCommands.push(args) } } },
      requestAnimationFrame: cb => { frame = cb; return 1; }, cancelAnimationFrame: () => { frame = null; },
      require: name => (name.endsWith('injectionIdentity.mjs') || name.endsWith('providerActivity.mjs')) ? load(path.resolve(path.dirname(filename), name))
        : new Proxy({ mergeDocumentBlocks: blocks => blocks }, { get: (obj, key) => obj[key] || noop }),
    });
    return module.exports;
  }
  const factory = load(file).createAssistantChatStreamSession;
  const session = factory({ panelId: 'test', coreApi: {}, ...extraOptions, setStreamStatus: v => { status = v; },
    setCurrentAssistantBlocks: v => { rendered = v; }, setStreamingText: v => { text = v; } });
  return { session, emit: event => session.onEvent(event), blocks: () => session.getLocalAssistantBlocks(),
    flush: () => { const cb = frame; frame = null; cb?.(); return { rendered, text, status }; }, status: () => status,
    browserCommands };
}

test('browser control visual follows run lifecycle and does not cross conversations', () => {
  const a = harness({ panelId: 'conversation-a' });
  const b = harness({ panelId: 'conversation-b' });
  a.emit({ type:'tool_start', tool_name:'local_browser_click' });
  assert.equal(a.browserCommands.length, 0, 'browser tools keep the indicator active');
  a.emit({ type:'tool_start', tool_name:'local_read_file' });
  assert.equal(JSON.stringify(a.browserCommands[0]), JSON.stringify(['agent.visual.clear', {}, 'conversation-a']));
  assert.equal(b.browserCommands.length, 0, 'another conversation is isolated');
  b.emit({ done:true });
  assert.equal(JSON.stringify(b.browserCommands[0]), JSON.stringify(['agent.visual.clear', {}, 'conversation-b']));
  a.session.onDisconnect();
  assert.equal(a.browserCommands.length, 2, 'disconnect and cancellation clear stale visuals');
});

const msg = (step, text, tools = []) => ({ role: 'assistant', run_id: 'fixture-run', _msg_id: `m${step}-${text}`,
  content: text, reasoning_content: `thought-${step}`, reasoning_seconds: step,
  metadata: { llm: { step, prompt_tokens: step * 100, temperature: step / 10 } },
  tool_calls: tools.map(id => ({ id, function: { name: 'fixture_tool', arguments: JSON.stringify({ step, id }) } })) });
const plain = value => JSON.parse(JSON.stringify(value));

test('history deduplicates real run/step; selected call has only its own body, thoughts, usage and tool results', async () => {
  const dom = new JSDOM('<main id="root"></main>', { url: 'http://localhost/' });
  global.window = dom.window; global.document = dom.window.document; global.IS_REACT_ACT_ENVIRONMENT = true;
  const load = loader();
  const { rawMessagesToLocal } = load('src/utils/messageTransform.js');
  const { selectedCallDetails } = load('src/utils/llmCallGroups.js');
  const Modal = load('src/components/MessageDetailsModal.jsx').default;
  const root = createRoot(document.getElementById('root'));
  try {
    const raw = [msg(1, 'first', ['a', 'b']), { role:'tool', content:'{"a":true}' }, { role:'tool', content:'{"b":true}' },
      msg(1, 'continuation'), msg(2, 'second'), msg(3, '', ['c']), { role:'tool', content:'{"c":true}' }];
    const message = rawMessagesToLocal(raw)[0];
    assert.equal(message.llmCalls.length, 3);
    const updated=msg(1,'final');updated.metadata.llm.prompt_tokens=777;
    assert.equal(rawMessagesToLocal([msg(1,'partial'),updated])[0].llmCalls[0].prompt_tokens,777);
    const id = message.blocks.find(b => b.content === 'second').llm_call.id;
    const selected = { ...message, _llmCallId: id };
    const detail = selectedCallDetails(selected);
    assert.equal(detail.text, 'second'); assert.equal(detail.reasoning, 'thought-2');
    assert.equal(detail.calls[0].prompt_tokens, 200); assert.equal(detail.calls[0].temperature, .2);
    await act(() => root.render(React.createElement(Modal, { open:true, message:selected, onClose(){} })));
    assert.equal(document.querySelector('.message-details-text').textContent, 'second');
    assert.ok(!document.querySelector('.message-details-modal-body').textContent.includes('thought-1'));
    const refreshed = rawMessagesToLocal([msg(0, 'earlier'), ...raw])[0];
    assert.equal(selectedCallDetails({ ...refreshed, _llmCallId:id }).text, 'second', 'prepend does not move selection');
    assert.equal(selectedCallDetails({ ...message, _llmCallId:'stream:expired' }).missing, true);
    const tool = message.blocks.find(b => b.tool_call_id === 'c');
    assert.equal(selectedCallDetails({ ...message, _llmCallId:tool.llm_call.id }).text, '');
    const legacy = rawMessagesToLocal([{role:'assistant',content:'legacy'}])[0];
    assert.equal(legacy.blocks[0].llm_call.confirmed, false);
    const start = msg(1, '', ['start']); start.tool_calls[0].function.name = 'start_doc_recording';
    const documentMessage = rawMessagesToLocal([start, {role:'tool',content:'{"doc_id":"d"}'}, { ...msg(2, 'doc'), reasoning_content:'' }])[0];
    const documentBlock = documentMessage.blocks.find(b=>b.type==='document_block');
    assert.equal(documentBlock.callSourceBlocks.length, 2);
    assert.equal(selectedCallDetails({...documentMessage,_llmCallId:JSON.stringify(['fixture-run',2])}).text,'doc');
    const oldUnknown=rawMessagesToLocal([{role:'assistant',content:'old'}])[0].blocks[0].llm_call.id;
    const freshUnknown=rawMessagesToLocal([{role:'assistant',content:'new'}])[0];
    assert.equal(selectedCallDetails({...freshUnknown,_llmCallId:oldUnknown}).missing,true);
  } finally { await act(() => root.unmount()); dom.window.close(); delete global.window; delete global.document; }
});

test('live consecutive text calls never concatenate; tool indices are scoped; retry/cancel/continuation preserve boundaries', () => {
  const h = harness();
  h.emit({content:'one'}); h.emit({type:'step_complete'}); h.emit({content:'two'});
  assert.deepEqual(Array.from(h.blocks(), b=>b.content), ['one','two']);
  const oneId=h.blocks()[0].llm_call.id, twoId=h.blocks()[1].llm_call.id;
  assert.notEqual(oneId,twoId); assert.equal(h.blocks()[1].llm_call.confirmed,false);
  h.emit({type:'tool_call_start',index:0,name:'first'}); h.emit({type:'tool_call_done',index:0});
  h.emit({type:'tool_call_start',index:1,name:'second'});
  assert.ok(h.blocks().slice(1).every(b=>b.llm_call.id===twoId));
  h.emit({type:'step_complete'});
  const committed=plain(h.blocks());
  h.emit({type:'tool_call_start',index:0,name:'third'});
  assert.equal(h.blocks().at(-1).tool_name,'third');
  h.emit({type:'llm_retrying',attempt:1,max_attempts:2});
  assert.deepEqual(plain(h.blocks()),committed);
  h.emit({content:'retry'}); assert.notEqual(h.blocks().at(-1).llm_call.id,twoId);
  h.emit({type:'v2_step_rollback'}); assert.deepEqual(plain(h.blocks()),committed);
  h.emit({type:'thinking_delta',content:'new thought'}); h.emit({content:'new body'});
  assert.equal(h.blocks().at(-1).llm_call.id,h.blocks().at(-2).llm_call.id);
  h.session.cancelPendingSync(); const before=plain(h.blocks()); h.emit({content:'ignored'});
  assert.deepEqual(plain(h.blocks()),before);
  const live = harness();
  live.emit({ type: 'llm_call_start', llm_call: { run_id: 'live-run', request_id: 'live-call', step: 1, attempt: 1 } });
  live.emit({ content: 'in progress' });
  assert.equal(live.blocks()[0].llm_call.run_id, 'live-run');
  assert.equal(live.blocks()[0].llm_meta, undefined);
});

test('queue continuation and provider tool output indices never borrow the previous call identity', () => {
  let parked;
  const h=harness({onSendQueueTrigger:value=>{parked=value;}});
  const activity={type:'provider_activity',event:'hosted_tool',output_index:0,name:'x_keyword_search',status:'in_progress',query:'first'};
  h.emit(activity);const first=h.blocks()[0].llm_call.id;
  h.emit({type:'step_complete'});h.emit({...activity,query:'second'});
  assert.equal(h.blocks().length,2);assert.notEqual(h.blocks()[1].llm_call.id,first);
  const second=h.blocks()[1].llm_call.id;
  h.emit({type:'send_queue_trigger',content:'next'});assert.ok(parked.assistantBlocks.length);
  h.emit({content:'continued'});assert.notEqual(h.blocks()[0].llm_call.id,second);
  h.session.cancelPendingSync();
});
