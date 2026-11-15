/**
 * 桌面端客户端最低支持版本网关：包装 window.fetch
 *  - 每个请求带 X-Client-Platform=desktop / X-Client-Version=<app.getVersion()>
 *  - 命中 426 时：不做 UI 屏蔽（屏蔽会把"应用更新"页一起锁住），改为派发
 *    `flops:client-outdated` 事件，由 index.js 在 React 层做"切到设置-应用更新 + 顶部横幅"
 *
 * Desktop 的 appVersion 通过 IPC（preload: window.flopsCore.getAppVersion）异步取，
 * 安装时先尝试拉一次缓存到本模块；拉不到/Electron 缺失时退到 0.0.0（不强制）。
 */

import { setOriginDeviceIdProvider } from '../flowdoc-editor-core/deviceAttribution.js';
import { setPreviewApiAuthHeadersFn } from '../flowdoc-editor-core/previewApi.js';
import { setFlowdocPreferenceStore } from '../flowdoc-editor-core/preferenceStore.js';
import { lsGet, lsSet, lsRemove } from './localSettings.js';
import { isFlopsApiRequest, withDeviceAttribution } from './deviceAttribution.mjs';

const PLATFORM = 'desktop';
let _appVersion = '0.0.0';
let _installed = false;
let _alreadyDispatched = false;
let _originDeviceId = '';
let _deviceRead = null;

// Existing IPC reads config.json through core; never mint or persist a second ID.
export async function readOriginDeviceId() {
  if (_originDeviceId) return _originDeviceId;
  if (!_deviceRead) {
    _deviceRead = Promise.resolve().then(() => window.flopsCore?.runtimeInfo?.())
      .then(info => {
        _originDeviceId = String(info?.device?.device_id || '').trim();
        return _originDeviceId;
      }).catch(() => '').finally(() => { _deviceRead = null; });
  }
  return _deviceRead;
}

/**
 * Desktop 专用：editor-core 的 previewApi 用相对 `/api/preview…`，在 dev(:4000 代理)能通，
 * 但 prod 是 file:// origin，相对路径直接废，且从未注入鉴权 → 401。
 * 这里只对 `/api/preview` 端点把它重写到 server base 并补 Authorization（不动共享子模块）。
 * 由 index.js 在 session 变化时通过 setDesktopApiContext 注入最新 base/token。
 */
let _desktopApiCtx = null;
/** Authenticated desktop gateway requests, using the current renderer session. */
export function fetchDesktopApi(path, init = {}) {
  const { base, headers } = _desktopApiCtx || {};
  if (!base || !headers?.Authorization) throw new Error("请先登录后重试");
  return window.fetch(`${base.replace(/\/$/, '')}${path}`, {
    ...init,
    headers: { ...headers, ...init.headers },
  });
}

export function setDesktopApiContext(ctx) {
  _desktopApiCtx = ctx && typeof ctx === 'object' ? ctx : null;
  // editor-core 的 hasPreviewApiSupport() 以 _authHeadersFn 是否注入判断"转码后端可用"，
  // 据此显示/隐藏"立即生成 H.264 镜像"按钮。Desktop 走 fetch 拦截补 base，本不注入该 fn，
  // 会让按钮被误藏 → 这里同步注入鉴权头（base 仍由 window.fetch 拦截补全）。
  try {
    const hasAuth = !!(_desktopApiCtx && _desktopApiCtx.headers && _desktopApiCtx.headers.Authorization);
    setPreviewApiAuthHeadersFn(
      hasAuth ? () => ({ ...(_desktopApiCtx.headers || {}) }) : null,
    );
  } catch {
    /* noop */
  }
}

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

function appendVersionHeaders(input, init) {
  const next = { ...(init || {}) };
  const headers = new Headers(next.headers ?? input?.headers ?? {});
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
  setOriginDeviceIdProvider(readOriginDeviceId);
  // 把 flowdoc-editor-core 的本地偏好（paper 视图模式、flowbase 上次视图）收进统一门面
  // window.localSettings（落盘 JSON）；无门面时退回 localStorage。字符串语义。
  try {
    setFlowdocPreferenceStore({
      get: (key, fallback = null) => {
        const v = lsGet(key, undefined);
        return v === undefined ? fallback : v;
      },
      set: (key, value) => lsSet(key, value),
      remove: (key) => lsRemove(key),
    });
  } catch { /* noop */ }
  await _bootstrapVersion();
  const native = window.fetch.bind(window);
  window.fetch = async function patchedFetch(input, init) {
    // 仅重写 editor-core 的相对 /api/preview 端点 → server base + 注入鉴权
    if (typeof input === 'string' && input.startsWith('/api/preview') && _desktopApiCtx) {
      const { base, headers } = _desktopApiCtx;
      if (base) input = base + input;
      if (headers && typeof headers === 'object') {
        init = { ...(init || {}), headers: { ...headers, ...((init || {}).headers || {}) } };
      }
    }
    const attributed = withDeviceAttribution(input, init, {
      base: _desktopApiCtx?.base,
      deviceId: isFlopsApiRequest(input, _desktopApiCtx?.base, window.location.href)
        ? await readOriginDeviceId() : '',
      pageUrl: window.location.href,
    });
    const res = await native(input, appendVersionHeaders(input, attributed));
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
