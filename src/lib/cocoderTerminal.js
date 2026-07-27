/** Cocoder 真交互式终端的 tab key 编码 + 客户端句柄注册表。
 *
 * key 形如 `term:{deviceId}:{termId}`，在内存里住底部终端面板专用的 cocoderTermKeys（与文件 tab
 * 系统分开）；持久化时并入 cocoder 桶的 open_files（term: 前缀区分、服务端 schema 不变），hydrate
 * 时用 isTerminalKey 拆回——重开会话时终端 tab 恢复，CocoderTerminal 重连即 reattach（执行端 PTY
 * 常驻，scrollback 重放）。
 *
 * 终端显示名（可重命名）也编码进落库 key：`term:{deviceId}:{termId}||{name}`（服务端 cocoder 桶
 * 是字段白名单重建，新增 term_names 字段会被静默丢弃，故借 open_files 的字符串通道捎带）。
 * 内存里 key 始终保持裸格式（不带 ||name）——改名不换 key，组件不 remount、active 引用不失效；
 * 仅 persist 时经 terminalKeyWithName 编码、hydrate 时经 splitTerminalKeysAndNames 拆回名字表。
 * termId 是纯 hex，"|" 不会出现在名字之前，首个 "||" 即名字分界（名字本身可含 "||"）。
 *
 * 注册表：termId → { kill }。关 tab（明确销毁 shell）时宿主先 killTerminalClient 再移除 key，
 * 与「切走/关窗只 detach、shell 保留」区分开。
 */

export const COCODER_TERM_KEY_PREFIX = "term:";

export const COCODER_TERM_NAME_SEP = "||";

export function isTerminalKey(key) {
  return String(key || "").startsWith(COCODER_TERM_KEY_PREFIX);
}

export function terminalKeyFor(deviceId, termId) {
  return `${COCODER_TERM_KEY_PREFIX}${deviceId}:${termId}`;
}

/** `term:{deviceId}:{termId}[||name]` → { deviceId, termId, name } | null（无名字时 name=""）。 */
export function parseTerminalKey(key) {
  const s = String(key || "");
  if (!s.startsWith(COCODER_TERM_KEY_PREFIX)) return null;
  const rest = s.slice(COCODER_TERM_KEY_PREFIX.length);
  const i = rest.indexOf(":");
  if (i <= 0) return null;
  const tail = rest.slice(i + 1);
  const j = tail.indexOf(COCODER_TERM_NAME_SEP);
  if (j < 0) return { deviceId: rest.slice(0, i), termId: tail, name: "" };
  return {
    deviceId: rest.slice(0, i),
    termId: tail.slice(0, j),
    name: tail.slice(j + COCODER_TERM_NAME_SEP.length),
  };
}

/** 裸 key + 名字 → 落库编码 key。名字为空 / 非法 key 时原样返回。 */
export function terminalKeyWithName(key, name) {
  const n = String(name || "").trim();
  if (!n) return key;
  const t = parseTerminalKey(key);
  if (!t) return key;
  return `${terminalKeyFor(t.deviceId, t.termId)}${COCODER_TERM_NAME_SEP}${n}`;
}

/** hydrate 侧：落库 key 列表 → { keys: 裸 key 去重列表, names: 裸 key → 名字 }。 */
export function splitTerminalKeysAndNames(rawKeys) {
  const keys = [];
  const names = {};
  const seen = new Set();
  for (const raw of Array.isArray(rawKeys) ? rawKeys : []) {
    const t = parseTerminalKey(raw);
    if (!t) continue;
    const bare = terminalKeyFor(t.deviceId, t.termId);
    if (!seen.has(bare)) {
      seen.add(bare);
      keys.push(bare);
    }
    if (t.name) names[bare] = t.name;
  }
  return { keys, names };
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
