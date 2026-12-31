/**
 * 端口转发弹窗设备排序、置顶与本机持久化偏好。
 *
 * 持久化通过 `localSettings`（Electron 侧落盘 `userData/local-settings.json` 的 `app.*`
 * 命名空间，不跨设备/账号云同步；非 Electron/测试环境自动回退 `localStorage`）。
 * 所有记录均以稳定 `device_id` 为键，不因设备重命名或暂时离线而丢失。
 */
import { LS_KEYS, lsGetJSON, lsSetJSON, lsSubscribe } from "./localSettings.js";

const PIN_KEY = LS_KEYS.portForwardPinnedDevices;
const LOCAL_EVENT = "flops:port-forward:pins-changed";

export function normalizePinnedDeviceIds(raw) {
  let list = raw;
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch (_e) {
      list = [];
    }
  }
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const result = [];
  for (const item of list) {
    const id = item == null ? "" : String(item).trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

export function sameDeviceIdList(left, right) {
  if (left === right) return true;
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

export function readPinnedDeviceIds() {
  return normalizePinnedDeviceIds(lsGetJSON(PIN_KEY, []));
}

export function writePinnedDeviceIds(ids) {
  const normalized = normalizePinnedDeviceIds(ids);
  lsSetJSON(PIN_KEY, normalized);
  if (typeof window !== "undefined") {
    try {
      const CE = window.CustomEvent || CustomEvent;
      window.dispatchEvent(new CE(LOCAL_EVENT, { detail: normalized }));
    } catch (_e) {
      /* ignore */
    }
  }
  return normalized;
}

export function subscribePinnedDeviceIds(onChange) {
  if (typeof onChange !== "function") return () => {};
  const emitLatest = () => onChange(readPinnedDeviceIds());

  const unsubFacade = lsSubscribe((patch) => {
    if (!patch || typeof patch !== "object") return;
    if (patch.__cleared || Object.prototype.hasOwnProperty.call(patch, PIN_KEY)) {
      emitLatest();
    }
  });

  const onLocalEvent = (event) => {
    const detail = event?.detail;
    if (Array.isArray(detail)) onChange(normalizePinnedDeviceIds(detail));
    else emitLatest();
  };
  const onStorage = (event) => {
    if (!event || event.key === null || event.key === PIN_KEY) {
      emitLatest();
    }
  };

  if (typeof window !== "undefined") {
    window.addEventListener(LOCAL_EVENT, onLocalEvent);
    window.addEventListener("storage", onStorage);
  }

  return () => {
    unsubFacade();
    if (typeof window !== "undefined") {
      window.removeEventListener(LOCAL_EVENT, onLocalEvent);
      window.removeEventListener("storage", onStorage);
    }
  };
}

/** 切换单个设备的置顶态；保留其他（含离线/隐藏）置顶设备与顺序。 */
export function togglePinnedDevice(pinnedIds, deviceId) {
  const id = deviceId == null ? "" : String(deviceId).trim();
  const base = normalizePinnedDeviceIds(pinnedIds);
  if (!id) return base;
  if (base.includes(id)) {
    return base.filter((item) => item !== id);
  }
  return [...base, id];
}

/**
 * 在可见置顶子集内重排顺序，并按槽位投影回完整 `pinnedIds`，
 * 保证离线或被搜索隐藏的置顶设备保持原有位置与相对顺序，绝不误改或丢失。
 */
export function reorderVisiblePinnedDevices(pinnedIds, visiblePinnedIds, draggedId, targetId, position = "before") {
  const base = normalizePinnedDeviceIds(pinnedIds);
  const dragged = draggedId == null ? "" : String(draggedId).trim();
  const target = targetId == null ? "" : String(targetId).trim();
  if (!dragged || !target || dragged === target) return base;

  const visibleSet = new Set(normalizePinnedDeviceIds(visiblePinnedIds));
  if (!visibleSet.has(dragged) || !visibleSet.has(target)) return base;

  const visibleSlots = [];
  const orderedVisible = [];
  for (let i = 0; i < base.length; i += 1) {
    if (visibleSet.has(base[i])) {
      visibleSlots.push(i);
      orderedVisible.push(base[i]);
    }
  }
  if (orderedVisible.length < 2) return base;

  const fromIdx = orderedVisible.indexOf(dragged);
  if (fromIdx < 0) return base;
  const remaining = orderedVisible.filter((id) => id !== dragged);
  const targetIdx = remaining.indexOf(target);
  if (targetIdx < 0) return base;

  const insertAt = position === "after" ? targetIdx + 1 : targetIdx;
  remaining.splice(insertAt, 0, dragged);

  if (sameDeviceIdList(orderedVisible, remaining)) return base;

  const next = [...base];
  for (let i = 0; i < visibleSlots.length; i += 1) {
    next[visibleSlots[i]] = remaining[i];
  }
  return next;
}

/** 键盘上/下移动可见置顶项（同样按槽位投影，不误改离线或被筛选隐藏的置顶项）。 */
export function moveVisiblePinnedDevice(pinnedIds, visiblePinnedIds, deviceId, delta) {
  const base = normalizePinnedDeviceIds(pinnedIds);
  const id = deviceId == null ? "" : String(deviceId).trim();
  if (!id || (delta !== -1 && delta !== 1)) return base;

  const visibleSet = new Set(normalizePinnedDeviceIds(visiblePinnedIds));
  if (!visibleSet.has(id)) return base;

  const visibleSlots = [];
  const orderedVisible = [];
  for (let i = 0; i < base.length; i += 1) {
    if (visibleSet.has(base[i])) {
      visibleSlots.push(i);
      orderedVisible.push(base[i]);
    }
  }
  const idx = orderedVisible.indexOf(id);
  const swapIdx = idx + delta;
  if (idx < 0 || swapIdx < 0 || swapIdx >= orderedVisible.length) return base;

  const reordered = [...orderedVisible];
  [reordered[idx], reordered[swapIdx]] = [reordered[swapIdx], reordered[idx]];

  const next = [...base];
  for (let i = 0; i < visibleSlots.length; i += 1) {
    next[visibleSlots[i]] = reordered[i];
  }
  return next;
}

/**
 * 严格三档稳定排序：
 *   1. 已置顶设备：严格按 `pinnedIds` 手动顺序
 *   2. 其余有转发的设备（forwardCount > 0）：按输入相对顺序
 *   3. 其余无转发设备：按输入相对顺序
 */
export function sortPortForwardDevices(devices, pinnedIds, getForwardCount) {
  if (!Array.isArray(devices) || devices.length <= 1) {
    return Array.isArray(devices) ? [...devices] : [];
  }
  const pinRank = new Map();
  normalizePinnedDeviceIds(pinnedIds).forEach((id, idx) => pinRank.set(id, idx));

  const pinned = [];
  const withForwards = [];
  const rest = [];

  for (const device of devices) {
    if (!device || !device.id) continue;
    const count = getForwardCount?.(device.id, device);
    if (pinRank.has(device.id)) {
      pinned.push(device);
    } else if (typeof count === "number" && Number.isFinite(count) && count > 0) {
      withForwards.push(device);
    } else {
      rest.push(device);
    }
  }

  pinned.sort((a, b) => pinRank.get(a.id) - pinRank.get(b.id));
  return [...pinned, ...withForwards, ...rest];
}
