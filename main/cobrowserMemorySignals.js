'use strict';

const MEMORY_SIGNAL_WORLD = 'flops-memory-saver';
const MEMORY_SIGNAL_BINDING = '__flopsMemorySaverSignal';

function captureMemorySignals() {
  if (window.__flopsMemorySaverSignalsInstalled) return;
  window.__flopsMemorySaverSignalsInstalled = true;
  const send = kind => {
    try { window.__flopsMemorySaverSignal(JSON.stringify({ kind })); } catch {}
  };
  const editable = event => {
    if (document.designMode === 'on') return true;
    return event.composedPath().some(node => node?.isContentEditable ||
      /^(INPUT|TEXTAREA|SELECT)$/.test(node?.tagName || ''));
  };
  for (const type of ['beforeinput', 'input', 'change']) {
    window.addEventListener(type, event => {
      if (event.isTrusted && editable(event)) send('user-edit');
    }, true);
  }
  // Mouse-only controls and canvas editors can change state without a key or
  // beforeinput event. Treat their trusted pointer gesture as an edit risk.
  window.addEventListener('pointerdown', event => {
    if (!event.isTrusted) return;
    const canvas = event.composedPath().some(node => node?.tagName === 'CANVAS');
    if (canvas || editable(event)) send('user-edit');
  }, true);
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
