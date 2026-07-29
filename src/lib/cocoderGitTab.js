/** Cocoder「Git Graph」tab 的 key 编码。
 *
 * 与终端 tab（cocoderTerminal.js 的 `term:` 前缀）同思路，但 git tab 与文件 tab 同住一条
 * 顶部 tab 栏，故其 key 直接混在文件 tab 的 cocoderOpenFileKeys 列表里（而非终端那样的旁路
 * 列表），靠 `git:` 前缀与文件 key 区分。这样 git tab 天然复用文件 tab 的排序 / 关闭 / 拖拽
 * 重排 / 落库（并入 cocoder 桶的 open_files，服务端 schema 不变，hydrate 时按前缀识别）。
 *
 * key 形如 `git:{deviceId}:{absPath}`——记录「这是一个 git 窗口」+「打开的仓库目录路径」，
 * 与文件 key `${deviceId}:${absPath}`（见 cocoderFs.rootIdFor）同构、仅多一层 `git:` 前缀。
 * deviceId 无冒号（rootIdFor 约定），故剥掉前缀后按首个冒号切分即可拿回 { deviceId, path }。
 */

export const COCODER_GIT_KEY_PREFIX = "git:";

export function isGitTabKey(key) {
  return String(key || "").startsWith(COCODER_GIT_KEY_PREFIX);
}

export function gitTabKeyFor(deviceId, absPath) {
  return `${COCODER_GIT_KEY_PREFIX}${String(deviceId || "").trim()}:${String(absPath || "").trim()}`;
}

/** `git:{deviceId}:{absPath}` → { deviceId, path } | null（非 git key 或缺路径返回 null）。 */
export function parseGitTabKey(key) {
  const s = String(key || "");
  if (!s.startsWith(COCODER_GIT_KEY_PREFIX)) return null;
  const rest = s.slice(COCODER_GIT_KEY_PREFIX.length);
  const i = rest.indexOf(":");
  if (i <= 0) return null;
  return { deviceId: rest.slice(0, i), path: rest.slice(i + 1) };
}
