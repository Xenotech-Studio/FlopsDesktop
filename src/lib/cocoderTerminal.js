/** Cocoder 真交互式终端的 tab key 编码 + 客户端句柄注册表。
 *
 * key 形如 `term:{deviceId}:{termId}`，在内存里住底部终端面板专用的 cocoderTermKeys（与文件 tab
 * 系统分开）；持久化时并入 cocoder 桶的 open_files（term: 前缀区分、服务端 schema 不变），hydrate
 * 时用 isTerminalKey 拆回——重开会话时终端 tab 恢复，CocoderTerminal 重连即 reattach（执行端 PTY
 * 常驻，scrollback 重放）。
 *
 * 注册表：termId → { kill }。关 tab（明确销毁 shell）时宿主先 killTerminalClient 再移除 key，
 * 与「切走/关窗只 detach、shell 保留」区分开。
 */

export const COCODER_TERM_KEY_PREFIX = "term:";

export function isTerminalKey(key) {
  return String(key || "").startsWith(COCODER_TERM_KEY_PREFIX);
}

export function terminalKeyFor(deviceId, termId) {
  return `${COCODER_TERM_KEY_PREFIX}${deviceId}:${termId}`;
}

/** `term:{deviceId}:{termId}` → { deviceId, termId } | null */
export function parseTerminalKey(key) {
  const s = String(key || "");
  if (!s.startsWith(COCODER_TERM_KEY_PREFIX)) return null;
  const rest = s.slice(COCODER_TERM_KEY_PREFIX.length);
  const i = rest.indexOf(":");
  if (i <= 0) return null;
  return { deviceId: rest.slice(0, i), termId: rest.slice(i + 1) };
}

export function newTerminalId() {
  const a = new Uint8Array(12);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, "0")).join("");
}

const clients = new Map(); // termId → { kill }

export function registerTerminalClient(termId, handle) {
  if (termId && handle) clients.set(termId, handle);
}

export function unregisterTerminalClient(termId, handle) {
  if (termId && clients.get(termId) === handle) clients.delete(termId);
}

/** 关 tab 时调用：向执行端发 term_kill 销毁 PTY。组件未挂载（如 pane 关着）时静默跳过，shell 由执行端 TTL 兜底。 */
export function killTerminalClient(termId) {
  const h = termId ? clients.get(termId) : null;
  if (h) {
    try {
      h.kill();
    } catch {
      /* noop */
    }
  }
}
