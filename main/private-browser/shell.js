'use strict';
const api = window.privateBrowser;
const el = id => document.getElementById(id);
let active, overlay = false;
async function command(action, extra = {}) {
  const result = await api.command({ action, id: active, ...extra });
  if (!result.ok) el('status').textContent = result.error || '操作不可用';
}
function button(text, action) { const b = document.createElement('button'); b.textContent = text; b.onclick = action; return b; }
for (const action of ['new', 'back', 'forward', 'reload', 'devtools']) el(action).onclick = () => command(action);
el('navigation').onsubmit = e => { e.preventDefault(); let url = el('address').value.trim(); if (!/^[a-z][a-z\d+.-]*:/i.test(url)) url = `https://${url}`; void command('navigate', { url }); };
api.onState(state => {
  active = state.active;
  document.documentElement.classList.toggle('dark', state.dark);
  el('tabs').replaceChildren(...state.tabs.map(tab => {
    const item = document.createElement('span');
    const title = button(`◈ ${tab.title}`, () => command('activate', { id: tab.id })); title.className = `title ${tab.id === active ? 'active' : ''}`;
    const close = button('×', () => command('close', { id: tab.id })); close.setAttribute('aria-label', `关闭 ${tab.title}`);
    item.append(title, close); return item;
  }));
  if (document.activeElement !== el('address')) el('address').value = state.tabs.find(t => t.id === active)?.url.replace(/^about:blank$/, '') || '';
  el('notice').textContent = state.enhanced
    ? '无痕 · 当前增强模式已开启：进程级调试端口可能访问这些页面，此时不保证 agent 不可见。关闭最后一个标签后丢弃会话数据。'
    : '无痕 · 不记录历史，不向 Cobrowser agent 提供这些标签。关闭最后一个标签后丢弃数据；不隐藏网络身份。暂不支持下载和屏幕共享。';
  el('status').textContent = state.error;
  const requests = state.permissions.requests;
  const nextOverlay = requests.length > 0;
  if (overlay !== nextOverlay) { overlay = nextOverlay; void command('overlay', { value: overlay }); }
  el('permissions').hidden = !overlay;
  el('permissions').replaceChildren(...requests.map(r => {
    const card = document.createElement('article'), heading = document.createElement('h3'), origin = document.createElement('p');
    heading.textContent = `请求使用${r.types.map(t => state.permissions.labels[t]).join('、')}`;
    origin.textContent = `${r.origin}（顶层站点 ${r.topSite}）。授权仅保留在本次无痕会话。`;
    card.append(heading, origin);
    for (const [decision, label] of [['cancel', '拒绝本次'], ['once', '仅此文档'], ['session', '本会话允许']]) card.append(button(label, () => command('permission', { id: r.id, decision })));
    return card;
  }));
});
void command('ready');
