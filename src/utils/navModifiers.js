import { isMacWorkspaceFoldChord } from "../../main/shortcuts.mjs";

/**
 * 两层导航快捷键的修饰键判据 —— **对话层**与**工作区层**。
 *
 * 放在同一个文件里是刻意的：这两条判据唯一的硬约束是**互斥**（同一次按键不能两层都命中），
 * 而互斥只有把它们摆在一起才看得出来。分散到各自的消费方去写，迟早出现「按一下同时切了
 * 对话又切了 tab」或者「角标亮着但按下去没反应」这类只在某个平台/某一路上错的毛病。
 *
 * ── 最终形态 ──────────────────────────────────────────────────────────────────
 *                    mac                 Windows / Linux
 *   对话层        ⌘ + N / ⌘ + ←→        Alt + N / Alt + ←→
 *   工作区层      ⌘⇧ + N / ←→ / , .   Alt+Shift + N / ←→ / ↑↓
 *
 * Mac 另有 Option+1..9、Option+←→（切 tab）与 Option+,/.（物理 Comma/Period，切模式）备用键；
 * Option+↑↓ 保留为对话平滑滚动，绝不用于工作区模式切换。
 *
 * Windows 用 Alt 而不是 Ctrl 做对话层，是为了让键位的**物理位置**与 mac 的 Command 对齐
 * （Alt 就在空格左边那颗），肌肉记忆两平台一致。
 *
 * ── 为什么互斥成立 ────────────────────────────────────────────────────────────
 * 工作区层总是比对话层**多按一颗**：两平台都多 Shift。所以对话层必须**显式排掉**
 * 那颗多出来的键，否则工作区的组合会连带命中对话层（工作区含 ⌘/Alt，正是对话层要的那颗）。
 * 下面两个函数各自的 `!` 条件就是干这个的，改任何一边都要回头看另一边。
 * 单测里有一张全组合矩阵钉死「任何一次按键最多命中一层」。
 *
 * bridge/cobrowserWebApiPreload.js 的网页捕获监听有镜像判据（沙箱 preload 无法 import ESM）。
 * 改判据时两处一起改；tests/workspace-mode-navigation.test.mjs 校验全矩阵。
 *
 * 这些判据均可直接用 node --test 验证。
 */

function detectIsMac() {
  // 首选 preload 暴露的 process.platform（window.flopsCore.platform）：那是进程的事实，
  // 比嗅 navigator 可靠。拿不到（单测 / preload 未就绪）再退回 UA 嗅探。
  if (typeof window !== "undefined" && typeof window.flopsCore?.platform === "string") {
    return window.flopsCore.platform === "darwin";
  }
  if (typeof navigator === "undefined") return false;
  const p = String(navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || "");
  return /mac/i.test(p);
}

function resolveIsMac(opts) {
  return typeof opts?.isMac === "boolean" ? opts.isMac : detectIsMac();
}

/**
 * **对话层**（切换已打开对话：⌘/Alt + 数字、⌘/Alt + ←→）。
 *
 * 两平台都排 Shift —— 那是工作区层多出来的那颗，不排就会两层同时命中。
 * Windows 上保留 Control 排除条件来挡住 AltGr：AltGr 会同时报 ctrl+alt，带 ctrl 就不算对话层，
 * 于是打字时的 AltGr+数字 不会误跳对话。
 * 两边都排 Control 和另一平台的主修饰键，避免误吃更长的组合。
 *
 * @param {KeyboardEvent|{metaKey:boolean,ctrlKey:boolean,altKey:boolean,shiftKey:boolean}} e
 * @param {{isMac?: boolean}} [opts] 显式指定平台（单测用；缺省按运行环境判断）
 */
export function isConversationNavModifier(e, opts) {
  if (!e) return false;
  return resolveIsMac(opts)
    ? !!(e.metaKey && !e.shiftKey && !e.ctrlKey && !e.altKey)
    : !!(e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey);
}

/**
 * **工作区层**（coxx 扁平 tab 列表：⌘⇧ / Alt+Shift + 数字、+ ←→）。
 *
 * 两平台都必须按住 Shift，并排除 Control（包括 Windows AltGr）。
 * 系统截图与输入语言切换存在冲突，详见 docs/workspace-mode-navigation.md。
 *
 * @param {KeyboardEvent|{metaKey:boolean,ctrlKey:boolean,altKey:boolean,shiftKey:boolean}} e
 * @param {{isMac?: boolean}} [opts] 显式指定平台（单测用；缺省按运行环境判断）
 */
export function isWorkspaceNavModifier(e, opts) {
  if (!e) return false;
  return resolveIsMac(opts)
    ? !!(e.metaKey && e.shiftKey && !e.ctrlKey && !e.altKey)
    : !!(e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey);
}

/** Mac-only Option alias for workspace digits 1..9, horizontal tab arrows (←/→),
 *  and physical Comma/Period (< / >) mode switching. Never use for vertical arrows (Option+↑/↓ scrolls chat). */
export function isWorkspaceDigitAliasModifier(e, opts) {
  return !!(e && resolveIsMac(opts) && e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey);
}

/**
 * Mac 工作区模式切换（上一个/下一个）：物理 Comma（< 键）与 Period（> 键），
 * 独立于输入法与字符映射（< / 《 / ， / ≤ 与 > / 》 / 。 / ≥ 均按物理 code 识别）。
 * Windows / Linux 保持 Alt+Shift+↑ / ↓，此函数恒返回 0。
 */
export function parseMacModeStepKey(e, opts) {
  if (!e || !resolveIsMac(opts)) return 0;
  if (e.code === "Comma") return -1;
  if (e.code === "Period") return 1;
  return 0;
}

/** 主键盘数字排 + 数字小键盘。`code` 不随修饰键、键盘布局、NumLock 变化，是唯一可靠的口径。 */
const NAV_DIGIT_CODE = /^(?:Digit|Numpad)([1-9])$/;

/**
 * 从按键事件里取 1..9；不是导航数字键则 null。**两层共用**，别各写一份。
 *
 * 以 `e.code` 为准而不是 `e.key`，两个原因：
 *  · **NumLock 关掉时小键盘的 `e.key` 是 "End" / "PageDown" / "Clear" 这些**，只看 key 就
 *    整个小键盘失效；`code` 恒为 Numpad1..Numpad9。
 *  · 带修饰键时 `e.key` 在不少布局上会变成符号或死键（mac 上 ⇧1 是 "!"），`code` 不受影响。
 *
 * `e.key` 只作回退，且要求它**整个**就是一位 1-9 —— 不能用裸 parseInt："1abc" 会被当成 1。
 * 回退这一层是留给报不出标准 `code` 的非常规键盘 / 输入法的。
 */
export function parseNavDigit(e) {
  if (!e) return null;
  const m = NAV_DIGIT_CODE.exec(String(e.code || ""));
  if (m) return Number(m[1]);
  const k = String(e.key || "");
  return /^[1-9]$/.test(k) ? Number(k) : null;
}

// Workspace folding uses the physical positions, independent of the layout:
// Command+Shift+Equal (+) expands/restores; Command+Shift+Minus (-) collapses/minimizes.
export function parseMacWorkspaceFoldKey(e, opts) {
  if (!isMacWorkspaceFoldChord(e, resolveIsMac(opts)) || e.isComposing || e.keyCode === 229 || e.key === "Dead") return null;
  return e.code === "Equal" ? "restore" : "minimize";
}
