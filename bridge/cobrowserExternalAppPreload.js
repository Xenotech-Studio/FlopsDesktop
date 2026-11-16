'use strict';
const { ipcRenderer } = require('electron');
// No bridge exposed to page JS. Only trusted interaction in this isolated local
// document can answer; a DOM click dispatched by script is ignored.
window.addEventListener('DOMContentLoaded', async () => {
  const details = await ipcRenderer.invoke('external-app:details');
  if (!details) return;
  document.documentElement.dataset.theme = details.dark ? 'dark' : 'light';
  for (const [name, value] of Object.entries(details.tokens || {})) document.documentElement.style.setProperty(name, value);
  if (details.snapshot) document.getElementById('viewport-still').src = details.snapshot;
  const text = (id, value) => { document.getElementById(id).textContent = value; };
  text('source', details.source); text('page', details.page);
  if (!details.page || details.page === details.source) { document.getElementById('page').hidden = true; document.getElementById('page-label').hidden = true; }
  text('protocol', details.protocol || '无效协议'); text('target', details.target);
  const accept = document.getElementById('accept'), cancel = document.getElementById('cancel');
  accept.hidden = details.kind !== 'external';
  if (details.kind !== 'external') { text('status', details.reason); cancel.textContent = '关闭'; }
  let busy = false;
  const answer = async value => {
    if (busy) return;
    busy = true;
    accept.disabled = true;
    cancel.disabled = true;
    try {
      // Main closes this window immediately; no success/failure page is rendered.
      await ipcRenderer.invoke('external-app:answer', value);
    } catch {
      // Only an IPC failure while this document survives needs inline feedback.
      text('status', '请求未完成，未能确认系统处理结果。');
      cancel.disabled = false;
      busy = false;
    }
  };
  accept.addEventListener('click', event => { if (event.isTrusted) void answer(true); });
  cancel.addEventListener('click', event => { if (event.isTrusted) void answer(false); });
  document.addEventListener('keydown', event => {
    if (event.isTrusted && event.key === 'Tab') {
      const buttons = [...document.querySelectorAll('button:not(:disabled):not([hidden])')];
      const first = buttons[0], last = buttons.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    }
    if (event.isTrusted && event.key === 'Escape') { event.preventDefault(); void answer(false); }
  });
  cancel.focus();
});
