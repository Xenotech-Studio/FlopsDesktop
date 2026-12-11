'use strict';

const MEMORY_SIGNAL_WORLD = 'flops-memory-saver';
const MEMORY_SIGNAL_BINDING = '__flopsMemorySaverSignal';

function captureMemorySignals() {
  if (window.__flopsMemorySaverSignalsInstalled) return;
  window.__flopsMemorySaverSignalsInstalled = true;
  const send = (kind, detail = {}) => {
    try {
      window.__flopsMemorySaverSignal(JSON.stringify({
        kind,
        top: window === window.top,
        ...detail,
      }));
    } catch {}
  };
  const editable = event => {
    if (document.designMode === 'on') return true;
    return event.composedPath().some(node => node?.isContentEditable ||
      /^(INPUT|TEXTAREA|SELECT)$/.test(node?.tagName || ''));
  };
  const formRelated = event => {
    if (document.designMode === 'on') return true;
    return event.composedPath().some(node => node?.isContentEditable ||
      /^(FORM|INPUT|TEXTAREA|SELECT)$/.test(node?.tagName || ''));
  };
  for (const type of ['beforeinput', 'input', 'change']) {
    window.addEventListener(type, event => {
      if (event.isTrusted && editable(event)) {
        send('user-edit');
        send('form-interaction');
        send('user-interaction');
      }
    }, true);
  }
  // An arbitrary trusted gesture can mutate framework memory without touching
  // an editable element, title, favicon or beforeunload.  Once any interaction
  // occurs the document is not provably restorable and stays resident.
  for (const type of [
    'pointerdown', 'mousedown', 'touchstart', 'keydown', 'wheel',
    'dragstart', 'drop', 'submit', 'reset', 'contextmenu',
  ]) {
    window.addEventListener(type, event => {
      if (event.isTrusted) {
        send('user-interaction', { eventType: type });
        if (formRelated(event)) send('form-interaction', { eventType: type });
      }
    }, { capture: true, passive: true });
  }

  // A script can remove its own element after creating SPA state. Observe
  // insertion rather than relying only on document.scripts at sweep time.
  const scriptIn = node => node?.nodeType === Node.ELEMENT_NODE &&
    (node.tagName === 'SCRIPT' || node.querySelector?.('script'));
  if (document.scripts.length) send('dynamic-content', { source: 'existing-script' });
  const observer = new MutationObserver(records => {
    if (records.some(record => [...record.addedNodes].some(scriptIn))) {
      send('dynamic-content', { source: 'script-inserted' });
      observer.disconnect();
    }
  });
  observer.observe(document, { childList: true, subtree: true });
  send('ready');
}

function memorySignalScript() {
  return `(${captureMemorySignals.toString()})()`;
}

async function installMemorySaverSignals(send) {
  const checked = async (method, params) => {
    const result = await send(method, params);
    if (!result || result.__timeout || result.__error) throw new Error(`memory signal ${method} unavailable`);
    return result;
  };
  await checked('Runtime.enable', {});
  await checked('Runtime.addBinding', {
    name: MEMORY_SIGNAL_BINDING,
    executionContextName: MEMORY_SIGNAL_WORLD,
  });
  return checked('Page.addScriptToEvaluateOnNewDocument', {
    source: memorySignalScript(),
    worldName: MEMORY_SIGNAL_WORLD,
    runImmediately: true,
  });
}

module.exports = {
  MEMORY_SIGNAL_BINDING,
  MEMORY_SIGNAL_WORLD,
  captureMemorySignals,
  installMemorySaverSignals,
  memorySignalScript,
};
