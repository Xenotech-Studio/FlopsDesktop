const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('flopsNativeScroll',{
  available:true,
  onEvent(cb){const listener=(_e,data)=>cb({...data,receivedAt:performance.timeOrigin+performance.now()});ipcRenderer.on('native-scroll:event',listener);return()=>{ipcRenderer.removeListener('native-scroll:event',listener);};},
});
contextBridge.exposeInMainWorld('scrollPerf',{
  clock:()=>ipcRenderer.invoke('perf:clock'),
  run:kind=>ipcRenderer.invoke('perf:run',kind),
  save:data=>ipcRenderer.invoke('perf:save',data),
  agent:()=>ipcRenderer.invoke('perf:agent'),
  onToken:cb=>{const listener=(_e,text)=>cb(text);ipcRenderer.on('perf:token',listener);return()=>ipcRenderer.removeListener('perf:token',listener);},
});
