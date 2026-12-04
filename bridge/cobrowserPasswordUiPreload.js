'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('passwords', {
  action: (action, entryId) => ipcRenderer.invoke('cobrowser:password-manager', { action, entryId }),
  onRefresh: cb => { ipcRenderer.on('passwords:refresh', () => cb()); },
  onHideSecrets: cb => { ipcRenderer.on('passwords:hide-secrets', () => cb()); },
});
