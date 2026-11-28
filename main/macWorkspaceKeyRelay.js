function installMacWorkspaceKeyRelay(
  wc,
  host,
  { relayCommandD = false, relayCommandEscape = false, platform = process.platform } = {},
) {
  if (platform !== 'darwin' || !wc?.on) return () => {};
  let prefixHeld = false;
  const send = (input) => {
    const target = typeof host === 'function' ? host() : host;
    if (!target || target.isDestroyed?.()) return;
    target.send('browser:navigation-key', {
      type: input.type === 'keyUp' ? 'keyup' : 'keydown',
      key: String(input.key || ''),
      code: String(input.code || ''),
      repeat: !!input.isAutoRepeat,
      metaKey: !!input.meta,
      altKey: !!input.alt,
      ctrlKey: !!input.control,
      shiftKey: !!input.shift,
    });
  };
  const onInput = (event, input = {}) => {
    const down = input.type === 'keyDown';
    const up = input.type === 'keyUp';
    const backquote = input.code === 'Backquote';
    const metaRelease = up && (input.key === 'Meta' || /^Meta/.test(input.code || ''));
    const cleanCommand = !!input.meta && !input.alt && !input.control;
    const digit = /^(?:Digit|Numpad)[1-9]$/.test(input.code || '');
    const docs = relayCommandD && down && cleanCommand && !input.shift && input.code === 'KeyD';
    const commandEscape =
      relayCommandEscape && down && cleanCommand && !input.shift &&
      (input.code === 'Escape' || input.key === 'Escape');
    if (down && backquote && cleanCommand && !input.isAutoRepeat) prefixHeld = true;
    const projectDigit = prefixHeld && cleanCommand && digit;
    const prefixRelease = prefixHeld && ((up && backquote) || metaRelease);
    if (!(backquote && (prefixHeld || cleanCommand)) && !projectDigit && !prefixRelease && !docs && !commandEscape) return;
    event.preventDefault();
    if (!input.isAutoRepeat) send(input);
    if (prefixRelease) prefixHeld = false;
  };
  const clear = () => { prefixHeld = false; };
  wc.on('before-input-event', onInput);
  wc.on('blur', clear);
  wc.on('destroyed', clear);
  return () => {
    wc.removeListener?.('before-input-event', onInput);
    wc.removeListener?.('blur', clear);
    wc.removeListener?.('destroyed', clear);
  };
}

module.exports = { installMacWorkspaceKeyRelay };
