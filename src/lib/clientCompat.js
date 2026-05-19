/**
 * 桌面端客户端最低支持版本网关：包装 window.fetch
 *  - 每个请求带 X-Client-Platform=desktop / X-Client-Version=<app.getVersion()>
 *  - 命中 426 时：不做 UI 屏蔽（屏蔽会把"应用更新"页一起锁住），改为派发
 *    `flops:client-outdated` 事件，由 index.js 在 React 层做"切到设置-应用更新 + 顶部横幅"
 *
 * Desktop 的 appVersion 通过 IPC（preload: window.flopsCore.getAppVersion）异步取，
 * 安装时先尝试拉一次缓存到本模块；拉不到/Electron 缺失时退到 0.0.0（不强制）。
 */

const PLATFORM = 'desktop';
let _appVersion = '0.0.0';
let _installed = false;
let _alreadyDispatched = false;

async function _bootstrapVersion() {
  try {
    if (typeof window === 'undefined' || !window.flopsCore || typeof window.flopsCore.getAppVersion !== 'function') {
      return;
    }
    const v = await window.flopsCore.getAppVersion();
    if (typeof v === 'string' && v.trim()) {
      _appVersion = v.trim();
    }
  } catch {
    /* noop */
  }
}

function appendVersionHeaders(init) {
  const next = { ...(init || {}) };
  const headers = new Headers(next.headers || {});
  if (!headers.has('X-Client-Platform')) headers.set('X-Client-Platform', PLATFORM);
  if (!headers.has('X-Client-Version')) headers.set('X-Client-Version', _appVersion);
  next.headers = headers;
  return next;
}

async function _read426Detail(res) {
  try {
    const clone = res.clone();
    const data = await clone.json();
    return {
      platform: data?.platform || PLATFORM,
      min: data?.min_supported_version || '',
      reported: data?.reported_version || _appVersion,
      message: data?.detail || '',
    };
  } catch {
    return { platform: PLATFORM, min: '', reported: _appVersion, message: '' };
  }
}

export async function installClientCompat() {
  if (_installed || typeof window === 'undefined') return;
  if (typeof window.fetch !== 'function') return;
  _installed = true;
  await _bootstrapVersion();
  const native = window.fetch.bind(window);
  window.fetch = async function patchedFetch(input, init) {
    const res = await native(input, appendVersionHeaders(init));
    if (res && res.status === 426 && !_alreadyDispatched) {
      _alreadyDispatched = true;
      const detail = await _read426Detail(res);
      try {
        window.dispatchEvent(new CustomEvent('flops:client-outdated', { detail }));
      } catch { /* noop */ }
    }
    return res;
  };
}

export function currentDesktopVersion() {
  return _appVersion;
}
