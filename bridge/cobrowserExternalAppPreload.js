'use strict';
const { ipcRenderer } = require('electron');
// No bridge exposed to page JS. Only trusted interaction in this isolated local
// document can answer; a DOM click dispatched by script is ignored.
window.addEventListener('DOMContentLoaded', async () => {
  const details = await ipcRenderer.invoke('external-app:details');
  if (!details) return;
  document.documentElement.dataset.theme = details.dark ? 'dark' : 'light';
  const text = (id, value) => { document.getElementById(id).textContent = value; };
  text('source', details.source); text('page', details.page);
  text('protocol', details.protocol || '无效协议'); text('target', details.target);
  const accept = document.getElementById('accept'), cancel = document.getElementById('cancel');
  accept.hidden = details.kind !== 'external';
  if (details.kind !== 'external') { text('status', details.reason); cancel.textContent = '关闭'; }
  let busy = false, finished = false;
  const answer = async value => {
    if (busy) return;
    busy = true;
    accept.disabled = true;
    try {
      const result = await ipcRenderer.invoke('external-app:answer', value);
      if (result?.message) text('status', result.message);
      if (value) { finished = true; accept.hidden = true; cancel.textContent = '关闭'; cancel.focus(); }
    } catch { text('status', '请求未完成，未能确认系统处理结果。'); }
    finally { busy = false; }
  };
  accept.addEventListener('click', event => { if (event.isTrusted && !finished) void answer(true); });
  cancel.addEventListener('click', event => {
    if (!event.isTrusted) return;
    // Closing after handoff does not issue another OS request.
    if (finished) window.close(); else void answer(false);
  });
  document.addEventListener('keydown', event => {
    if (event.isTrusted && event.key === 'Escape') { event.preventDefault(); if (finished) window.close(); else void answer(false); }
  });
  cancel.focus();
});
