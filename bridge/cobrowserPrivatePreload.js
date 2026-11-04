'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('privateBrowser', {
  command: payload => ipcRenderer.invoke('cobrowserPrivate:command', payload),
  onState: callback => { ipcRenderer.on('cobrowserPrivate:state', (_event, state) => callback(state)); },
});
