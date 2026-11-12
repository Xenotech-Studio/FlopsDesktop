// Bound to each managed page, never to arbitrary renderer IPC. No page-world API.
function installPageNavigationRelay(wc, host) {
  let held = false;
  const send = data => {
    const target = host();
    if (target && !target.isDestroyed()) target.send('browser:navigation-key', data);
  };
  wc.ipc.on('browser:navigation-key', (event, data) => {
    // The isolated preload accepts only trusted DOM input. Do not re-sample
    // focus here: IPC is asynchronous and navigation may already have moved it.
    if (event.sender !== wc) return;
    if (!data || !['keydown', 'keyup'].includes(data.type)) return;
    const key = String(data.key || '');
    const code = String(data.code || '');
    const modifier = ['Meta', 'Alt', 'Control', 'Shift'].includes(key);
    // Shape allowlist only. Modifier semantics live in navModifiers and its
    // isolated-preload mirror, not a third navigation implementation here.
    if (!modifier && !(/^(?:Digit|Numpad)[1-9]$/.test(code) || /^[1-9]$/.test(key) ||
      ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(key))) return;
    held = !!(data.metaKey || data.altKey);
    send({ type: data.type, key, code, repeat: !!data.repeat,
      metaKey: !!data.metaKey, altKey: !!data.altKey, ctrlKey: !!data.ctrlKey, shiftKey: !!data.shiftKey });
  });
  // Keyup may land in a different view/window after navigation. Clear hints on
  // lifecycle loss too, without dispatching host blur (which clears other state).
  for (const name of ['blur', 'destroyed', 'render-process-gone', 'did-start-loading'])
    wc.on(name, () => {
      if (held) send({ type: 'keyup', key: 'Meta' });
      held = false;
    });
}
module.exports = { installPageNavigationRelay };
