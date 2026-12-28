'use strict';

const $ = (id) => document.getElementById(id);
let busy = false;

async function submitResponse(payload) {
  if (busy) return;
  busy = true;
  for (const el of document.querySelectorAll('button')) el.disabled = true;
  $('error-box').hidden = true;
  try {
    const res = await window.webauthnPrompt.respond(payload);
    if (res && res.ok === false && res.error) {
      $('error-box').textContent = res.error;
      $('error-box').hidden = false;
      busy = false;
      for (const el of document.querySelectorAll('button')) el.disabled = false;
    }
  } catch {
    $('error-box').textContent = '验证已取消或失效。';
    $('error-box').hidden = false;
  }
}

async function init() {
  const details = await window.webauthnPrompt.getDetails();
  if (!details) return;

  $('title').textContent = details.title || '通行密钥验证';
  $('subtitle').textContent = details.subtitle || '';

  if (details.relyingPartyId) {
    $('context-box').hidden = false;
    $('ctx-rpid').textContent = details.relyingPartyId;
  }
  if (details.origin) {
    $('ctx-origin-row').hidden = false;
    $('ctx-origin').textContent = details.origin;
  }
  if (details.accountLabel) {
    $('ctx-account-row').hidden = false;
    $('ctx-account').textContent = details.accountLabel;
  }
  if (details.operationLabel) {
    $('ctx-op-row').hidden = false;
    $('ctx-op').textContent = details.operationLabel;
  }

  if (details.kind === 'select-authenticator' || details.kind === 'select-account') {
    const list = $('options-list');
    list.hidden = false;
    list.replaceChildren();
    for (const opt of details.options || []) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'opt-btn';
      const t = document.createElement('span');
      t.className = 'opt-title';
      t.textContent = opt.label || opt.value;
      const d = document.createElement('span');
      d.className = 'opt-desc';
      d.textContent = opt.description || '';
      btn.append(t, d);
      btn.onclick = () => submitResponse({ accepted: true, selection: opt.value });
      list.append(btn);
    }
  } else if (details.kind === 'flops-passkey-confirm') {
    const confirmBtn = $('confirm-btn');
    confirmBtn.hidden = false;
    confirmBtn.textContent = details.confirmLabel || '本机确认';
    confirmBtn.onclick = () => submitResponse({ accepted: true });
  }

  if (Array.isArray(details.unavailableOptions) && details.unavailableOptions.length > 0) {
    $('unavailable-section').hidden = false;
    const ul = $('unavailable-list');
    ul.replaceChildren();
    for (const item of details.unavailableOptions) {
      const row = document.createElement('div');
      row.className = 'unavail-item';
      const strong = document.createElement('strong');
      strong.textContent = `${item.label}：`;
      row.append(strong, document.createTextNode(item.reason || '当前不可用'));
      ul.append(row);
    }
  }

  $('cancel-btn').onclick = () => submitResponse({ accepted: false });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      void submitResponse({ accepted: false });
    }
  });
}

void init();
