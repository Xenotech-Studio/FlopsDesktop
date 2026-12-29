'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('webauthnPrompt', {
  getDetails: () => ipcRenderer.invoke('webauthn-prompt:details'),
  respond: (payload) => ipcRenderer.invoke('webauthn-prompt:respond', payload),
  onStatus: (cb) => {
    const listener = (_event, payload) => cb(payload);
    ipcRenderer.on('webauthn-prompt:status', listener);
    return () => ipcRenderer.removeListener('webauthn-prompt:status', listener);
  },
});
