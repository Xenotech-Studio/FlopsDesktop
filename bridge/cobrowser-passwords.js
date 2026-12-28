'use strict';
const $ = id => document.getElementById(id);
const isTabSurface = (() => {
  try { return new URLSearchParams(location.search).get('surface') === 'tab'; } catch { return false; }
})();
if (isTabSurface) document.body.classList.add('is-tab');
const messages = { secure_storage_unavailable: '系统安全存储不可用，未保存任何密码。', vault_unavailable_or_corrupt: '无法解锁密码库；原文件已保留，请勿覆盖。',
  ambiguous_or_missing_form: '未找到唯一的登录表单，请使用顶层单一登录表单。', https_page_required: '请先打开本机 HTTPS 登录页面。',
  document_changed: '页面已变化，请重新选择。', fill_rejected: '页面与账号不匹配，或授权已失效。', preload_rejected: '表单已变化或不支持，请重新输入。' };
const passkeyMessages = {
  account_required: '请先登录 Flops 账号后再使用通行密钥库。',
  auth_required: '当前未连接到 Flops 同步服务，请确认登录状态。',
  secure_storage_unavailable: '系统安全存储不可用，已拒绝明文降级。',
  passkey_store_corrupt: '本地通行密钥库校验失败；原文件已保留。',
  vault_key_not_provisioned: '当前设备尚未获得可信设备批准或密钥信封，无法解密同步库。',
  target_device_not_pending: '该设备不再处于待批准状态，请刷新。',
  local_verification_cancelled: '本机身份验证已取消。',
  device_not_trusted: '此设备尚未获得可信设备批准，服务端已拒绝访问。',
  revoked_key_cannot_reenroll: '已撤销设备不能复用旧密钥重新登记。',
  pairing_expired: '待批准请求已过期，请在新设备重新发起登记。',
  confirm_reset_required: '需要显式确认后才能重设通行密钥库。',
};
let refreshVersion = 0;
let busy = false;
let pkBusy = false;
let activeTab = 'passwords';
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

// ── Passkeys & WebAuthn Tab ─────────────────────────────────────────────────
function setTab(tab) {
  activeTab = tab;
  const isPasskeys = tab === 'passkeys';
  $('tab-passwords').classList.toggle('active', !isPasskeys);
  $('tab-passwords').setAttribute('aria-selected', String(!isPasskeys));
  $('tab-passkeys').classList.toggle('active', isPasskeys);
  $('tab-passkeys').setAttribute('aria-selected', String(isPasskeys));
  $('panel-passwords').hidden = isPasskeys;
  $('panel-passkeys').hidden = !isPasskeys;
  if (isPasskeys) void runPasskeyAction('state');
}
$('tab-passwords').onclick = () => setTab('passwords');
$('tab-passkeys').onclick = () => setTab('passkeys');

function badgeInfo(auth) {
  if (auth.available) return { cls: 'ok', text: '可用' };
  if (auth.status === 'vault_ready_bridge_disabled' || auth.status === 'available_with_pin_caveat') return { cls: 'warn', text: '部分就绪' };
  if (auth.status === 'unsupported_platform') return { cls: '', text: '其他平台' };
  return { cls: 'danger', text: '未就绪' };
}

function renderPasskeyState(state) {
  const webauthn = state.webauthn || {};
  const fp = state.flopsPasskeys || {};

  // 1. System WebAuthn capability cards
  const capWrap = $('pk-capabilities');
  capWrap.replaceChildren();
  const order = webauthn.platform === 'win32'
    ? ['windowsHello', 'externalSecurityKey', 'flopsPasskeys']
    : webauthn.platform === 'darwin'
      ? ['applePasswordsThirdParty', 'macosTouchID', 'externalSecurityKey', 'flopsPasskeys']
      : ['externalSecurityKey', 'flopsPasskeys'];
  for (const key of order) {
    const auth = webauthn.authenticators?.[key];
    if (!auth) continue;
    const card = document.createElement('div');
    card.className = 'pk-cap-card';
    const head = document.createElement('div');
    head.className = 'pk-cap-head';
    const title = document.createElement('span');
    title.className = 'pk-cap-title';
    title.textContent = auth.label;
    const bi = badgeInfo(auth);
    const badge = document.createElement('span');
    badge.className = `pk-badge ${bi.cls}`.trim();
    badge.textContent = bi.text;
    head.append(title, badge);
    const desc = document.createElement('p');
    desc.className = 'muted small';
    desc.textContent = auth.reason || '';
    card.append(head, desc);
    capWrap.append(card);
  }

  // 2. Apple prerequisites section
  const prereq = webauthn.prerequisites;
  const prereqWrap = $('pk-apple-prereq');
  prereqWrap.hidden = webauthn.platform !== 'darwin';
  if (prereq && webauthn.platform === 'darwin') {
    const body = $('pk-apple-prereq-body');
    body.replaceChildren();
    const meta = document.createElement('p');
    meta.textContent = `App ID: ${prereq.appIdentifier} · 受管权限: ${prereq.requiredManagedEntitlement} · Touch ID 组: ${prereq.touchIdAccessGroup}`;
    const ol = document.createElement('ol');
    for (const step of prereq.steps || []) {
      const li = document.createElement('li');
      li.textContent = step;
      ol.append(li);
    }
    body.append(meta, ol);
  }

  // 3. Flops Passkeys vault card
  const srvVault = fp.serverStatus?.vault;
  const curDev = fp.serverStatus?.current_device;
  const summaryParts = [];
  if (!fp.signedIn) {
    summaryParts.push('当前未登录 Flops 账号，无法按账号解锁或同步 Flops 通行密钥。');
  } else {
    summaryParts.push(`账号隔离已启用（当前状态：${fp.unlocked ? '已解锁' : '已锁定'}）`);
    if (fp.unlocked && fp.publicIdentity) {
      summaryParts.push(`本机公钥指纹：${fp.publicIdentity.keyFingerprint.slice(0, 16)}…`);
    }
    if (srvVault?.exists) {
      summaryParts.push(`云端密文库版本 epoch ${srvVault.key_epoch} · 可信设备 ${srvVault.trusted_device_count} 台 · 待批准 ${srvVault.pending_device_count} 台`);
    } else {
      summaryParts.push('云端尚未初始化通行密钥库，首台设备启用后将自动创建端到端加密库。');
    }
    if (curDev?.status === 'pending') {
      summaryParts.push(`本机等待批准中，校验码：${curDev.pairing_code || '（已过期，请重新登记）'}`);
    } else if (curDev?.status === 'revoked') {
      summaryParts.push('此设备已被撤销授权，无法解密或同步通行密钥。');
    }
  }
  $('pk-vault-summary').textContent = summaryParts.join(' · ');
  $('pk-bridge-note').textContent =
    '网页直连桥默认关闭：Electron 45 未开放自定义 WebAuthn 提供方接口，Flops 严格禁止篡改网页 navigator.credentials 或使用虚拟认证器替代产品路径。你在第三方站点仍完整保留浏览器原生 WebAuthn 流程。';

  $('pk-unlock').hidden = !fp.signedIn || fp.unlocked;
  $('pk-lock').hidden = !fp.unlocked;
  $('pk-enroll').hidden = !fp.signedIn || !fp.unlocked || curDev?.status === 'trusted';
  $('pk-sync').hidden = !fp.signedIn || !fp.unlocked || !fp.hasVaultKey;
  $('pk-reset').hidden = !fp.signedIn || !fp.unlocked;

  // 4. Passkey list
  const listEl = $('pk-list');
  listEl.replaceChildren();
  const passkeys = fp.passkeys || [];
  if (!fp.unlocked) {
    listEl.textContent = '请先解锁 Flops 通行密钥库以查看当前账号的通行密钥。';
  } else if (!fp.hasVaultKey) {
    listEl.textContent = '当前设备尚未持有端到端加密库密钥（请先启用首台设备或等待可信设备批准）。';
  } else if (passkeys.length === 0) {
    listEl.textContent = '当前账号尚无 Flops 通行密钥。';
  } else {
    for (const pk of passkeys) {
      const row = document.createElement('div');
      row.className = 'entry';
      const p1 = document.createElement('p');
      p1.textContent = `${pk.rpId} (${pk.origin})`;
      const p2 = document.createElement('p');
      p2.textContent = `${pk.userDisplayName || pk.userName} · 使用次数 ${pk.signCount} · 凭据 ${pk.credentialId.slice(0, 10)}…`;
      row.append(p1, p2);
      let deleting = false;
      const delBtn = document.createElement('button');
      delBtn.textContent = '删除';
      delBtn.onclick = () => {
        if (!deleting) { deleting = true; delBtn.textContent = '确认删除（同步墓碑）'; }
        else void runPasskeyAction('delete-passkey', { credentialId: pk.credentialId });
      };
      row.append(delBtn);
      listEl.append(row);
    }
  }

  // 5. Trusted & pending devices
  const devEl = $('pk-devices');
  devEl.replaceChildren();
  const devices = fp.serverStatus?.devices || [];
  if (!fp.signedIn) {
    devEl.textContent = '登录后可查看与管理当前账号的可信设备。';
  } else if (devices.length === 0) {
    devEl.textContent = '尚无已登记设备。';
  } else {
    for (const dev of devices) {
      const row = document.createElement('div');
      row.className = 'entry';
      const isMe = fp.publicIdentity && dev.device_id === fp.publicIdentity.deviceId;
      const p1 = document.createElement('p');
      p1.textContent = `${dev.device_name || dev.device_id}${isMe ? '（当前设备）' : ''} · [${dev.status}]`;
      const p2 = document.createElement('p');
      p2.textContent = `平台 ${dev.platform} · 指纹 ${String(dev.key_fingerprint || '').slice(0, 16)}…${dev.pairing_code ? ` · 校验码 ${dev.pairing_code}` : ''}`;
      row.append(p1, p2);
      if (dev.status === 'pending' && fp.unlocked && fp.hasVaultKey) {
        const approveBtn = document.createElement('button');
        approveBtn.className = 'primary';
        approveBtn.textContent = '批准此设备（本机确认）';
        approveBtn.onclick = () => void runPasskeyAction('approve-device', { deviceId: dev.device_id });
        row.append(approveBtn);
      }
      if (dev.status === 'trusted' && fp.unlocked && fp.hasVaultKey) {
        let revoking = false;
        const revBtn = document.createElement('button');
        revBtn.className = 'danger-btn';
        revBtn.textContent = isMe ? '撤销本机' : '撤销并轮换密钥';
        revBtn.onclick = () => {
          if (!revoking) { revoking = true; revBtn.textContent = '确认撤销此设备'; }
          else void runPasskeyAction('revoke-device', { deviceId: dev.device_id });
        };
        row.append(revBtn);
      }
      devEl.append(row);
    }
  }
}

async function runPasskeyAction(subAction, payload = {}) {
  if (pkBusy || typeof window.passwords.passkeyAction !== 'function') return;
  pkBusy = true;
  const st = $('pk-status');
  st.classList.remove('ok');
  try {
    const r = await window.passwords.passkeyAction(subAction, payload);
    if (!r || !r.ok) {
      st.textContent = passkeyMessages[r?.error] || '通行密钥操作未完成，请重试。';
      return;
    }
    st.textContent = subAction === 'sync' ? '同步完成。' : subAction === 'approve-device' ? '已批准该可信设备。' : subAction === 'revoke-device' ? '已撤销设备并完成密钥轮换。' : '';
    if (st.textContent) st.classList.add('ok');
    renderPasskeyState(r);
  } finally {
    pkBusy = false;
  }
}

$('pk-unlock').onclick = () => void runPasskeyAction('unlock');
$('pk-lock').onclick = () => void runPasskeyAction('lock');
$('pk-enroll').onclick = () => void runPasskeyAction('enroll');
$('pk-sync').onclick = () => void runPasskeyAction('sync');
let resetArmed = false;
$('pk-reset').onclick = () => {
  if (!resetArmed) {
    resetArmed = true;
    $('pk-reset').textContent = '确认彻底清空旧库并重设（不可恢复）';
    return;
  }
  resetArmed = false;
  $('pk-reset').textContent = '重设通行密钥库…';
  void runPasskeyAction('reset-vault', { confirmReset: true });
};

window.passwords.onRefresh(() => {
  void action('state');
  if (activeTab === 'passkeys') void runPasskeyAction('state');
});
window.passwords.onHideSecrets?.(() => hideAllSecrets());
window.addEventListener('blur', () => hideAllSecrets());
action('state');
