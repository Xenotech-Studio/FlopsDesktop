import { createRuntimeInfoStore } from '__DESKTOP_ROOT__/src/lib/runtimeInfoStore.js';
import React, { useState, useRef, useCallback, useSyncExternalStore, memo, Profiler } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import * as Y from 'yjs';
import { slateNodesToInsertDelta, YjsEditor } from '__DESKTOP_ROOT__/node_modules/@slate-yjs/core';
import { Transforms, Node, Editor } from '__DESKTOP_ROOT__/node_modules/slate';
import RichEditor from '__DESKTOP_ROOT__/src/flowdoc-editor-core/Editor.jsx';
import VirtualMessageList from '__DESKTOP_ROOT__/src/components/VirtualMessageList.jsx';
import '__DESKTOP_ROOT__/src/app.css';
import '__DESKTOP_ROOT__/src/flops-chat-ui/chat-ui.css';
const root = createRoot(document.getElementById('root'));
window.renders = [];
const onRender = (id, phase, duration) => window.renders.push({
  id,
  phase,
  duration
});
const noop = () => {};
const wait = ms => new Promise(r => setTimeout(r, ms));
window.wait = wait;
const docs = [new Y.Doc(), new Y.Doc(), new Y.Doc()];
const nodes = Array.from({
  length: 12
}, (_, i) => ({
  type: 'textblock',
  blockId: 'block-' + i,
  children: [{
    type: 'paragraph',
    children: [{
      text: 'Performance collaboration fixture paragraph ' + i
    }]
  }]
}));
docs[0].get('content', Y.XmlText).applyDelta(slateNodesToInsertDelta(nodes));
Y.applyUpdate(docs[1], Y.encodeStateAsUpdate(docs[0]));
Y.applyUpdate(docs[2], Y.encodeStateAsUpdate(docs[0]));
docs[0].on('update', (u, o) => {
  if (o !== 'peer') queueMicrotask(() => Y.applyUpdate(docs[1], u, 'peer'));
});
docs[1].on('update', (u, o) => {
  if (o !== 'peer') queueMicrotask(() => Y.applyUpdate(docs[0], u, 'peer'));
});
const providers = docs.map(() => ({
  synced: true,
  ws: {
    readyState: 1
  },
  onSynced: f => {
    f();
    return noop;
  },
  onUpdateReceived: noop,
  onAwarenessUpdate: () => noop,
  sendAwareness: noop,
  updateAwareness: noop,
  getAwarenessStates: () => new Map(),
  onPresence: () => noop,
  getPresence: () => [],
  sendPresence: noop
}));
window.mountEditors = () => {
  flushSync(() => root.render(<div>{docs.map((d, i) => <div key={i} style={{
      height: 250,
      overflow: 'auto'
    }}><Profiler id={'editor-' + i} onRender={onRender}><RichEditor ydoc={d} provider={providers[i]} editorPaneHidden={i > 0} onReady={() => {
          window.ready = (window.ready || 0) + 1;
        }} /></Profiler></div>)}</div>));
};
function editors() {
  const el = document.getElementById('root');
  const f = el[Object.keys(el).find(k => k.startsWith('__reactContainer'))];
  const result = [];
  function w(n) {
    if (!n) return;
    if (n.type?.name === 'Slate') result.push(n.memoizedProps.editor);
    w(n.child);
    w(n.sibling);
  }
  w(f.stateNode.current);
  return result;
}
window.testCollaboration = async () => {
  const es = editors();
  if (es.length !== 3) throw Error('expected three editors: ' + es.length);
  Transforms.insertText(es[0], ' LOCAL_EDIT ', {
    at: Editor.start(es[0], [0])
  });
  YjsEditor.flushLocalChanges(es[0]);
  await wait(250);
  if (!Node.string(es[1]).includes('LOCAL_EDIT')) throw Error('peer update missing');
  es[0].undo();
  YjsEditor.flushLocalChanges(es[0]);
  await wait(250);
  if (Node.string(es[1]).includes('LOCAL_EDIT')) throw Error('undo did not sync');
  es[0].redo();
  YjsEditor.flushLocalChanges(es[0]);
  await wait(250);
  if (!Node.string(es[1]).includes('LOCAL_EDIT')) throw Error('redo did not sync');
  Transforms.insertText(es[1], ' PEER_EDIT ', {
    at: Editor.start(es[1], [1])
  });
  YjsEditor.flushLocalChanges(es[1]);
  await wait(250);
  if (!Node.string(es[0]).includes('PEER_EDIT')) throw Error('reverse update missing');
  return {
    editors: es.length,
    ready: window.ready,
    bidirectional: true,
    undoRedo: true
  };
};
const mk = i => ({
  role: i % 2 ? 'assistant' : 'user',
  _key: i,
  content: 'Message ' + i + ' ' + 'test content '.repeat(50),
  blocks: i % 2 ? [{
    type: 'text',
    content: 'Message ' + i + '\n' + 'long response '.repeat(70)
  }] : undefined
});
const originalMessages = Array.from({
  length: 260
}, (_, i) => ({
  ...mk(i + 200),
  _key: i
}));
const renderBlock = (b, i, k) => <div key={k + i} style={{
  whiteSpace: 'pre-wrap'
}}>{b.content}</div>;
function List() {
  const scroll = useRef(null),
    list = useRef(null);
  const [messages, setMessages] = useState(originalMessages);
  const [blocks, setBlocks] = useState([]);
  const [loading, setLoading] = useState(false);
  const [offset, setOffset] = useState(200);
  const chatAreaRef = scroll;
  const panelId = 'fixture';
  const [rawServerMessages, setRawServerMessages] = useState(originalMessages);
  const [messageWindowMeta, updateWindow] = useState({
    viewStart: 200,
    hasOlder: true
  });
  const setMessageWindowMeta = v => {
    updateWindow(v);
    setOffset(v.viewStart);
  };
  const loadingOlderRef = useRef(false),
    serverActiveChatV2RunIdRef = useRef(null),
    suppressAutoScrollOnceRef = useRef(false),
    olderScrollRestoreRef = useRef(null);
  const [, setLoadingOlderMessages] = useState(false);
  const coreApi = {
    getConversationMessagesBefore: async () => ({
      messages: Array.from({
        length: 200
      }, (_, i) => mk(i)),
      window: {
        total: 460,
        returned_start: 0,
        has_older: false
      }
    })
  };
  const rawMessagesToLocal = raw => raw.map((m, i) => ({
    ...m,
    _key: i
  }));
  const USE_NON_VIRTUAL = true,
    CHAT_MESSAGES_LOAD_OLDER = 200;
  const loadOlderMessages = __PANEL_LOAD_OLDER__;
  window.listApi = {
    scroll,
    list,
    setMessages,
    setBlocks,
    setLoading,
    setOffset,
    loadOlderMessages
  };
  return <div ref={scroll} className="chat-area-scroll chat-area-scroll--nonvirtual" style={{
    height: 600,
    overflow: 'auto',
    position: 'relative'
  }}><Profiler id="list" onRender={onRender}><VirtualMessageList ref={list} chatMessagesScrollRef={scroll} messages={messages} messageKeyOffset={offset} nonVirtual conversation={{
        messages
      }} conversationId="fixture" conversationFetchLoading={false} lastAssistantMessageIndex={messages.length - 1} contextCompressPlacement={{
        kind: 'beforeIndex',
        insertBeforeIndex: 100,
        activeSummary: {
          summary_text: 'fixture summary',
          covers_exclusive_end: 100
        }
      }} modelConfigSnapshot={{}} usageByAssistantIdx={{}} loading={loading} streaming={loading} currentAssistantBlocks={blocks} streamBlocks={blocks} liveInjections={[]} streamStatusLabel="talking" assistantBubbleName="Fixture" renderBlock={renderBlock} requestRegenerate={noop} requestContinueAgent={noop} canContinueAgentTail mergeStreamIntoLastAssistant={loading} toolCardViewMode="compact" /></Profiler></div>;
}
window.mountList = () => flushSync(() => root.render(<List />));
window.scrollList = async () => {
  const e = window.listApi.scroll.current;
  const start = performance.now();
  await new Promise(done => {
    function step(t) {
      const p = (t - start) / 8000;
      if (p >= 1) {
        done();
        return;
      }
      e.scrollTop = (e.scrollHeight - e.clientHeight) * (.5 + .3 * Math.sin(p * Math.PI * 6));
      requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
  });
  return true;
};
window.testList = async () => {
  const a = window.listApi,
    e = a.scroll.current;
  a.list.current.scrollToEnd();
  await wait(150);
  const bottomGap = e.scrollHeight - e.clientHeight - e.scrollTop;
  if (bottomGap > 2) throw Error('bottom ' + bottomGap);
  let called = false;
  a.list.current.scrollToContextCompressAnchor({
    kind: 'beforeIndex',
    insertBeforeIndex: 100
  }, () => called = true);
  await wait(150);
  const r = e.querySelector('[data-flops-context-compress-anchor]')?.getBoundingClientRect();
  const er = e.getBoundingClientRect();
  if (!called || !r || r.top < er.top || r.bottom > er.bottom) throw Error('summary anchor outside viewport');
  flushSync(() => {
    a.setLoading(true);
    a.setBlocks([{
      type: 'text',
      content: 'CONTINUE_FIXTURE'
    }]);
  });
  await wait(100);
  if (!document.body.textContent.includes('CONTINUE_FIXTURE')) throw Error('continue output missing');
  a.list.current.scrollToEnd();
  await wait(150);
  if (e.scrollHeight - e.clientHeight - e.scrollTop > 2) throw Error('stream bottom');
  flushSync(() => {
    a.setLoading(false);
    a.setBlocks([]);
  });
  return {
    bottomGap,
    summaryVisible: true,
    continueOutput: true
  };
};
window.unmount = () => flushSync(() => root.render(null));
window.testPrepend = async () => {
  const e = listApi.scroll.current;
  e.scrollTop = 100;
  await wait(150);
  const rows = [...e.querySelectorAll('[data-row-key]')].filter(r => /^(user|asst|task-event)-/.test(r.dataset.rowKey));
  const top = e.getBoundingClientRect().top;
  const chosen = rows.slice(1).find(r => r.getBoundingClientRect().top - top >= 0);
  const key = chosen.dataset.rowKey;
  const gap = chosen.getBoundingClientRect().top - top;
  await listApi.loadOlderMessages();
  await wait(250);
  const node = [...e.querySelectorAll('[data-row-key]')].find(r => r.dataset.rowKey === key);
  const delta = node.getBoundingClientRect().top - e.getBoundingClientRect().top - gap;
  if (Math.abs(delta) > 1) throw Error('prepend jumped ' + delta);
  return {
    anchorDelta: delta,
    rows: e.querySelectorAll('[data-row-key]').length
  };
};
const RuntimePanel = memo(function RuntimePanel({
  onOpen,
  onModel
}) {
  window.panelRenders = (window.panelRenders || 0) + 1;
  return <span>panel</span>;
});
function RuntimeFixture() {
  const [runtimeInfoStore] = useState(createRuntimeInfoStore);
  const runtimeInfo = useSyncExternalStore(runtimeInfoStore.subscribe, runtimeInfoStore.getSummary);
  const setRuntimeInfo = runtimeInfoStore.setSnapshot;
  const onOpen = useCallback(() => {}, []),
    onModel = useCallback(() => {}, []);
  window.pollRuntime = () => setRuntimeInfo({
    runtime_up: true,
    model: 'fixture-model',
    device: {
      workspace_root: '/fixture'
    },
    cpu: Math.random()
  });
  window.runtimeValue = runtimeInfo;
  return <Profiler id="runtime" onRender={onRender}>{Array.from({
      length: 43
    }, (_, i) => <RuntimePanel key={i} onOpen={onOpen} onModel={onModel} />)}</Profiler>;
}
window.mountRuntime = () => {
  flushSync(() => root.render(<RuntimeFixture />));
  flushSync(() => pollRuntime());
};

// ready 的显示门与 hydration 的写入门必须保持独立；空文档慢同步不能提前 seed。
window.testEmptyReady = async () => {
  const doc = new Y.Doc();
  let ready = 0;
  const provider = { ...providers[0], synced: false, ws: { readyState: 0 }, onSynced: () => noop };
  const mount = () => flushSync(() => root.render(<RichEditor ydoc={doc} provider={provider} onReady={() => ready++} />));
  mount();
  await wait(200);
  if (ready || doc.get('content', Y.XmlText).length) throw Error('unsynced document became ready/writable');
  provider.ws.readyState = WebSocket.OPEN;
  await wait(900);
  if (ready !== 1 || doc.get('content', Y.XmlText).length) throw Error('empty ready/hydration gates changed');
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(docs[0]));
  await wait(200);
  if (!Node.string(editors()[0]).includes('Performance collaboration')) throw Error('late content missing');
  window.unmount();
  mount();
  await wait(200);
  if (ready !== 2 || !Node.string(editors()[0]).includes('Performance collaboration')) throw Error('reconnect failed');
  window.unmount();
  doc.destroy();
  return { emptyReady: true, hydrationWriteGate: true, delayedContent: true, reconnect: true };
};
