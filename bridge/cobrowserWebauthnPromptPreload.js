'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('webauthnPrompt', {
  getDetails: () => ipcRenderer.invoke('webauthn-prompt:details'),
  respond: (payload) => ipcRenderer.invoke('webauthn-prompt:respond', payload),
});
