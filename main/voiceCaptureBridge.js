// Register IPC without importing native capture or child_process on the default path.
function registerVoiceCapture(dependencies) {
  const { ipcMain } = dependencies;
  let runtime;
  const load = () => {
    if (!runtime) {
      const handlers = new Map();
      require('./voiceCapture').registerVoiceCapture({ ...dependencies, ipcMain: {
        handle: (name, fn) => handlers.set(name, fn),
        on: (name, fn) => handlers.set(name, fn),
      } });
      runtime = handlers;
    }
    return runtime;
  };
  ipcMain.handle('voice-capture:start', (event, args) => load().get('voice-capture:start')(event, args));
  ipcMain.handle('voice-capture:stop', (event, args) => runtime?.get('voice-capture:stop')(event, args) ?? { ok: true });
  ipcMain.handle('voice-capture:set-enabled', (event, args) => runtime?.get('voice-capture:set-enabled')(event, args) ?? { ok: true });
  ipcMain.on('voice-capture:ack', (event, args) => runtime?.get('voice-capture:ack')(event, args));
}
module.exports = { registerVoiceCapture };
