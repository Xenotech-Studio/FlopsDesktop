'use strict';
const $ = id => document.getElementById(id);
const isTabSurface = (() => {
  try { return new URLSearchParams(location.search).get('surface') === 'tab'; } catch { return false; }
})();
if (isTabSurface) document.body.classList.add('is-tab');
const messages = { secure_storage_unavailable: '系统安全存储不可用，未保存任何密码。', vault_unavailable_or_corrupt: '无法解锁密码库；原文件已保留，请勿覆盖。',
  ambiguous_or_missing_form: '未找到唯一的登录表单，请使用顶层单一登录表单。', https_page_required: '请先打开本机 HTTPS 登录页面。',
  document_changed: '页面已变化，请重新选择。', fill_rejected: '页面与账号不匹配，或授权已失效。', preload_rejected: '表单已变化或不支持，请重新输入。' };
let refreshVersion = 0;
let busy = false;
let pendingStorageAction = null;
let lastState = null;
const storageErrors = new Set(['secure_storage_authorization_required', 'secure_storage_unavailable', 'vault_unavailable_or_corrupt']);
function storageFailure(r, operation, retried) {
  if (!storageErrors.has(r.error)) return false;
  if (operation.name !== 'authorize' && (operation.name !== 'state' || !pendingStorageAction)) pendingStorageAction = operation;
  $('storage-access').hidden = false;
  $('management').hidden = true; $('candidate').hidden = true;
  $('status').textContent = '';
  const mac = r.platform === 'darwin';
  $('access-intro').textContent = mac
    ? '继续后，系统可能询问是否允许 FlopsDesktop 访问钥匙串。请选择「始终允许」，以便安全保存和填充密码。密码不会以明文保存。'
    : '继续后将访问系统安全存储，以便安全保存和填充密码。密码不会以明文保存。';
  const first = r.error === 'secure_storage_authorization_required';
  $('access-error').textContent = first ? '' : messages[r.error];
  $('access-continue').hidden = !first;
  $('access-retry').hidden = first;
  $('access-help').hidden = !retried;
  $('access-help').textContent = mac
    ? '如果刚才选择了「拒绝」，系统可能不再主动询问。请打开「钥匙串访问」（应用程序 → 实用工具），找到「FlopsDesktop Safe Storage」，在该条目的「访问控制」中允许此应用访问；也可以联系我们。重试只会重新读取钥匙串，不能保证再次弹出系统授权窗。若密码库仍无法解锁，请保留原文件并联系我们。'
    : '请检查系统安全存储是否已解锁、是否允许此应用访问，然后重试；也可以联系我们。原密码库文件会保留。';
  return true;
}
async function action(name, id) {
  if (busy) return;
  busy = true;
  try {
    const r = await window.passwords.action(name, id);
    if (r.closed) return;
    if (!r.ok) {
      if (!storageFailure(r, { name, id }, false)) $('status').textContent = messages[r.error] || '操作未完成，请重试。';
      return;
    }
    $('status').textContent = name === 'fill' ? '已填入。页面及有访问权限的 Agent 可以读取填入值。' : '';
    render(r);
  } finally { busy = false; }
}
function renderEntries(r) {
  const query = ($('search')?.value || '').trim().toLocaleLowerCase();
  const entries = (r.entries || []).filter(item => !query || `${item.origin}\n${item.username || ''}`.toLocaleLowerCase().includes(query));
  $('entries').replaceChildren();
  for (const item of entries) {
    const row = document.createElement('div'); row.className = 'entry';
    for (const text of [item.origin, item.username || '（无用户名）']) { const p = document.createElement('p'); p.textContent = text; row.append(p); }
    const button = (label, fn) => { const b = document.createElement('button'); b.textContent = label; b.onclick = fn; row.append(b); return b; };
    const fill = button('填入本页', () => action('fill', item.entryId)); fill.disabled = item.origin !== r.origin;
    let secret = null;
    const show = button('显示', async () => {
      if (secret) { secret.value = ''; secret.remove(); secret = null; show.textContent = '显示'; return; }
      const version = refreshVersion;
      const result = await window.passwords.action('reveal', item.entryId);
      if (!result.ok) { storageFailure(result, { name: 'state' }, false); return; }
      if (!result.ok || version !== refreshVersion || !row.isConnected) return;
      secret = document.createElement('input'); secret.className = 'secret'; secret.readOnly = true; secret.value = result.password;
      row.append(secret); show.textContent = '隐藏';
      setTimeout(() => { if (secret) { secret.value = ''; secret.remove(); secret = null; show.textContent = '显示'; } }, 15000);
    });
    let deleting = false;
    const remove = button('删除', () => { if (!deleting) { deleting = true; remove.textContent = '确认删除'; } else action('delete', item.entryId); });
    $('entries').append(row);
  }
  if (!r.entries?.length) $('entries').textContent = '尚无保存的密码。';
  else if (!entries.length) $('entries').textContent = '没有匹配的已保存账号。';
}
function render(r) {
  lastState = r;
  $('storage-access').hidden = true;
  refreshVersion++;
  $('origin').textContent = r.origin ? `当前关联页面：${r.origin}` : '当前页面不能填充（需要本机 HTTPS 页面）';
  $('capture').disabled = !r.origin;
  hideCandidatePassword();
  $('management').hidden = r.mode === 'save';
  $('candidate').hidden = !r.candidate;
  if (r.candidate) { $('save-title').textContent = r.candidate.updating ? '更新此网站的密码？' : '保存此网站的密码？';
    $('candidate-label').textContent = r.candidate.origin;
    $('candidate-user').textContent = r.candidate.username || '（无用户名）';
    $('save').textContent = r.candidate.updating ? '更新密码' : '保存'; }
  renderEntries(r);
  $('never-sites').replaceChildren();
  for (const origin of r.neverSave || []) {
    const row = document.createElement('p'); row.className = 'never-row';
    const label = document.createElement('span'); label.textContent = origin;
    const button = document.createElement('button'); button.textContent = '重新询问'; button.onclick = () => action('allow-save', origin);
    row.append(label, button); $('never-sites').append(row);
  }
  if (!r.neverSave?.length) $('never-sites').textContent = '无';
}
async function authorize(retried) {
  if (busy) return;
  busy = true;
  $('access-continue').disabled = $('access-retry').disabled = true;
  let resume;
  try {
    const r = await window.passwords.action('authorize');
    if (!r.ok) {
      if (!storageFailure(r, { name: 'authorize' }, retried)) $('access-error').textContent = messages[r.error] || '操作未完成，请重试。';
      return;
    }
    resume = pendingStorageAction; pendingStorageAction = null;
    render(r);
  } finally { busy = false; $('access-continue').disabled = $('access-retry').disabled = false; }
  if (resume && resume.name !== 'state') await action(resume.name, resume.id);
}
$('access-continue').onclick = () => authorize(false);
$('access-retry').onclick = () => authorize(true);
let candidateShown = false, revealTimer = null;
function hideCandidatePassword() {
  candidateShown = false; clearTimeout(revealTimer);
  $('candidate-password').value = '••••••••••••'; $('candidate-password').setAttribute('aria-label', '密码（已隐藏）'); $('show-candidate').textContent = '显示';
}
function hideAllSecrets() {
  hideCandidatePassword();
  for (const el of document.querySelectorAll('.secret')) { el.value = ''; el.remove(); }
  for (const btn of document.querySelectorAll('.entry button')) { if (btn.textContent === '隐藏') btn.textContent = '显示'; }
}
$('show-candidate').onclick = async () => {
  if (candidateShown) { hideCandidatePassword(); return; }
  const version = refreshVersion;
  const r = await window.passwords.action('reveal-candidate');
  if (!r.ok) { storageFailure(r, { name: 'state' }, false); return; }
  if (!r.ok || version !== refreshVersion || !document.hasFocus()) return;
  candidateShown = true; $('candidate-password').value = r.password; $('candidate-password').setAttribute('aria-label', '密码（已显示）'); $('show-candidate').textContent = '隐藏';
  revealTimer = setTimeout(hideCandidatePassword, 15000);
};
$('search')?.addEventListener('input', () => {
  if (lastState) { refreshVersion++; renderEntries(lastState); }
});
for (const name of ['capture','save','dismiss','never']) $(name).onclick = () => action(name);
window.passwords.onRefresh(() => action('state'));
window.passwords.onHideSecrets?.(() => hideAllSecrets());
window.addEventListener('blur', () => hideAllSecrets());
action('state');
