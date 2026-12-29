'use strict';

const $ = (id) => document.getElementById(id);
let busy = false;

const HYBRID_STATUS_TEXT = {
  waiting_scan: '请打开附近 iPhone 相机扫描二维码，并在手机上本人确认。',
  phone_connected: '手机已连接中继通道，正在等待蓝牙近距信号…',
  ble_advert_received: '已确认附近手机蓝牙近距信号，正在建立加密会话…',
  ready: '已与手机建立安全连接，请在 iPhone 上完成面容 ID / 触控 ID 确认…',
};

function renderQrMatrixDom(container, qrMatrix) {
  const ns = 'http://www.w3.org/2000/svg';
  const size = Number(qrMatrix?.size || 0);
  const modules = qrMatrix?.modules;
  if (!size || !Array.isArray(modules) || modules.length !== size * size) return;
  const qz = 4;
  const full = size + qz * 2;
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${full} ${full}`);
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'WebAuthn 手机扫码二维码');

  const bg = document.createElementNS(ns, 'rect');
  bg.setAttribute('width', String(full));
  bg.setAttribute('height', String(full));
  bg.setAttribute('fill', '#ffffff');
  svg.appendChild(bg);

  const pathParts = [];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r * size + c]) {
        pathParts.push(`M${c + qz},${r + qz}h1v1h-1z`);
      }
    }
  }
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', pathParts.join(''));
  path.setAttribute('fill', '#000000');
  svg.appendChild(path);

  container.replaceChildren(svg);
}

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

  if (details.kind === 'hybrid-qr') {
    $('qr-section').hidden = false;
    renderQrMatrixDom($('qr-container'), details.qrMatrix);
    $('qr-status').textContent = HYBRID_STATUS_TEXT[details.status] || HYBRID_STATUS_TEXT.waiting_scan;
    window.webauthnPrompt.onStatus?.((payload) => {
      if (payload?.status && HYBRID_STATUS_TEXT[payload.status]) {
        $('qr-status').textContent = HYBRID_STATUS_TEXT[payload.status];
      }
    });
  } else if (details.kind === 'select-authenticator' || details.kind === 'select-account') {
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
