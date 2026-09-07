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
 *   工作区层      ⌘⌃ + N / ⌘⌃ + ←→      Ctrl+Alt + N / Ctrl+Alt + ←→
 *
 * Windows 用 Alt 而不是 Ctrl 做对话层，是为了让键位的**物理位置**与 mac 的 Command 对齐
 * （Alt 就在空格左边那颗），肌肉记忆两平台一致。
 *
 * ── 为什么互斥成立 ────────────────────────────────────────────────────────────
 * 工作区层总是比对话层**多按一颗**：mac 多 ⌃、Windows 多 Ctrl。所以对话层必须**显式排掉**
 * 那颗多出来的键，否则工作区的组合会连带命中对话层（工作区含 ⌘/Alt，正是对话层要的那颗）。
 * 下面两个函数各自的 `!` 条件就是干这个的，改任何一边都要回头看另一边。
 * 单测里有一张全组合矩阵钉死「任何一次按键最多命中一层」。
 *
 * 主进程 main/browserView.js 另有一份镜像实现（网页内按键转发用），那边是 CommonJS、不过
 * webpack，事件形状也不同（input.meta/.control/.alt）。改判据时两处一起改。
 *
 * 本文件零依赖、纯函数，可直接 node --test。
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
 * mac 排 ⌃、Windows 排 Ctrl —— 那是工作区层多出来的那颗，不排就会两层同时命中。
 * Windows 上这一条还顺带挡住 AltGr：AltGr 会同时报 ctrl+alt，带 ctrl 就不算对话层，
 * 于是打字时的 AltGr+数字 不会误跳对话。
 * 两边都排 shift 之外的多余修饰键，避免误吃更长的组合。
 *
 * @param {KeyboardEvent|{metaKey:boolean,ctrlKey:boolean,altKey:boolean}} e
 * @param {{isMac?: boolean}} [opts] 显式指定平台（单测用；缺省按运行环境判断）
 */
export function isConversationNavModifier(e, opts) {
  if (!e) return false;
  return resolveIsMac(opts)
    ? !!(e.metaKey && !e.ctrlKey && !e.altKey)
    : !!(e.altKey && !e.ctrlKey && !e.metaKey);
}

/**
 * **工作区层**（coxx 扁平 tab 列表：⌘⌃ / Ctrl+Alt + 数字、+ ←→）。
 *
 * 为什么不是 ⌘⇧：那一版和系统快捷键撞得太狠（截图选区、输入法切换等一大片都在 ⌘⇧ 上）。
 * 裸 ⌘ 也不行，那是对话层。
 *
 * ⚠️ Windows 某些键盘布局上 AltGr 同时报 ctrl+alt，那种布局下打字可能误触工作区层。
 * 真遇到再收窄（比如加 e.code 白名单或查 getModifierState('AltGraph')）。
 *
 * @param {KeyboardEvent|{metaKey:boolean,ctrlKey:boolean,altKey:boolean}} e
 * @param {{isMac?: boolean}} [opts] 显式指定平台（单测用；缺省按运行环境判断）
 */
export function isWorkspaceNavModifier(e, opts) {
  if (!e) return false;
  return resolveIsMac(opts)
    ? !!(e.metaKey && e.ctrlKey && !e.altKey)
    : !!(e.altKey && e.ctrlKey && !e.metaKey);
}
