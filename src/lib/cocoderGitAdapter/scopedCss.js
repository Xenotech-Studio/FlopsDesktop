/**
 * git-util-ui-core 样式的作用域注入。
 *
 * core 的 panel.css/diff.css 原生跑在 VS Code webview（独占 document），带 `:root` `*` `body`
 * `.app` `.sidebar` 等全局选择器——直接 import 进 Desktop 会污染宿主全局样式。这里把原始
 * 文本（webpack `?raw`）逐规则改写：所有选择器前缀 `.cocoder-git-scope`，`:root/body/html/#root`
 * 映射为容器自身，`@keyframes` 原样保留，然后注入一个 <style>。
 *
 * 前提（已核对，core 升级后若破坏需同步调整）：core 无 createPortal（弹窗/菜单都在容器内），
 * css 无 @media / 嵌套 at-rule，选择器无 :is()/:where() 逗号嵌套。
 */

// eslint-disable-next-line import/no-unresolved
import panelCssRaw from "../../git-util-ui-core/styles/panel.css?raw";
// eslint-disable-next-line import/no-unresolved
import diffCssRaw from "../../git-util-ui-core/styles/diff.css?raw";

export const GIT_SCOPE_CLASS = "cocoder-git-scope";

/** 单个选择器加前缀；:root/body/html/#root 指容器自身。 */
function prefixSelector(sel, scope) {
  const s = sel.trim();
  if (!s) return s;
  const m = /^(:root|html|body|#root)(.*)$/i.exec(s);
  if (m) {
    // `body` → `.scope`；`body .x` → `.scope .x`；`html[data-x]` → `.scope[data-x]`
    const rest = m[2] || "";
    return rest ? `${scope}${rest}` : scope;
  }
  return `${scope} ${s}`;
}

/** 整张样式表改写：顶层规则逐条前缀；@keyframes 块整体跳过。 */
export function scopeCssText(cssText, scope) {
  const src = String(cssText || "").replace(/\/\*[\s\S]*?\*\//g, ""); // 剥注释，避免干扰花括号配对
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const brace = src.indexOf("{", i);
    if (brace < 0) break;
    const selector = src.slice(i, brace).trim();
    // 找到与之配对的 }（@keyframes 等含嵌套块）
    let depth = 1;
    let j = brace + 1;
    while (j < n && depth > 0) {
      if (src[j] === "{") depth += 1;
      else if (src[j] === "}") depth -= 1;
      j += 1;
    }
    const body = src.slice(brace + 1, j - 1);
    if (/^@(keyframes|font-face|-)/i.test(selector)) {
      out += `${selector}{${body}}\n`;
    } else if (selector.startsWith("@")) {
      // @media 等含规则的 at-rule：递归改写内部（当前 core css 没有，防御性处理）
      out += `${selector}{${scopeCssText(body, scope)}}\n`;
    } else {
      const scoped = selector
        .split(",")
        .map((s) => prefixSelector(s, scope))
        .filter(Boolean)
        .join(",");
      out += `${scoped}{${body}}\n`;
    }
    i = j;
  }
  return out;
}

const STYLE_ID = "cocoder-git-scoped-css";

/** 幂等注入：首个 CocoderGitView 挂载时调用一次。 */
export function ensureGitCoreStylesInjected() {
  if (typeof document === "undefined" || document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent =
    scopeCssText(panelCssRaw, `.${GIT_SCOPE_CLASS}`) + scopeCssText(diffCssRaw, `.${GIT_SCOPE_CLASS}`);
  document.head.appendChild(style);
}
