/**
 * Cocoder CodeMirror 6 语法高亮主题（零依赖，手写，替代 oneDark / defaultHighlightStyle）。
 *
 * 每套主题导出为一个可直接塞进 EditorState.extensions 的数组：
 *   [ syntaxHighlighting(HighlightStyle), EditorView.theme(...) ]
 * 前者管 token 配色，后者管编辑器底色/前景/光标/选区/行号栏。
 *
 * 四套：
 *   modernDark / modernLight —— 复刻 VS Code Dark+ / Light+ 彩色配色
 *   grayDark   / grayLight   —— 纯黑白灰阶（无彩色、无加粗，靠 6 级灰度深浅区分）
 */

import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { EditorView } from "@codemirror/view";

/** 组装编辑器外观（底色/前景/光标/选区）。行号栏由 cocoder-desktop.css 统一管理，不走主题。 */
function makeTheme({ bg, fg, caret, selection, activeLine, dark }) {
  return EditorView.theme(
    {
      "&": { color: fg, backgroundColor: bg },
      ".cm-content": { caretColor: caret },
      ".cm-cursor, .cm-dropCursor": { borderLeftColor: caret },
      "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
        backgroundColor: selection,
      },
      ".cm-activeLine": { backgroundColor: activeLine },
    },
    { dark },
  );
}

/* ───────────────────────── 1. Modern Dark（VS Code Dark+）───────────────────────── */

const modernDarkHighlightStyle = HighlightStyle.define([
  { tag: [t.keyword, t.operatorKeyword, t.definitionKeyword], color: "#569CD6" },
  { tag: [t.controlKeyword, t.moduleKeyword], color: "#C586C0" },
  { tag: [t.string, t.special(t.string), t.regexp, t.escape], color: "#CE9178" },
  { tag: [t.number, t.bool, t.atom, t.null], color: "#B5CEA8" },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: "#DCDCAA" },
  { tag: [t.typeName, t.className, t.namespace], color: "#4EC9B0" },
  { tag: [t.variableName, t.propertyName, t.definition(t.variableName), t.attributeName], color: "#9CDCFE" },
  { tag: [t.comment, t.lineComment, t.blockComment], color: "#6A9955", fontStyle: "italic" },
  {
    tag: [t.operator, t.punctuation, t.bracket, t.paren, t.brace, t.squareBracket, t.angleBracket, t.derefOperator, t.separator],
    color: "#D4D4D4",
  },
  { tag: [t.tagName], color: "#569CD6" },
  { tag: [t.attributeValue], color: "#CE9178" },
]);

// 暗色底色不用 VS Code 原版 #1E1E1E，改跟随应用暗色卡片面 --color-bg（=--dt-raised #1a1a1f），
// 否则编辑区与 .cowriter-doc-pane 底色出现可见色差。style-mod 会把 var() 原样写进生成的样式表，
// 且暗色主题仅在 html[data-theme="dark"] 下挂载，变量必有定义；fallback 仅兜底。
const modernDarkTheme = makeTheme({
  bg: "var(--color-bg, #1a1a1f)",
  fg: "#D4D4D4",
  caret: "#AEAFAD",
  selection: "#264F78",
  activeLine: "rgba(255,255,255,0.04)",
  dark: true,
});

export const modernDark = [syntaxHighlighting(modernDarkHighlightStyle), modernDarkTheme];

/* ───────────────────────── 2. Modern Light（VS Code Light+）───────────────────────── */

const modernLightHighlightStyle = HighlightStyle.define([
  { tag: [t.keyword, t.operatorKeyword, t.definitionKeyword], color: "#0000FF" },
  { tag: [t.controlKeyword, t.moduleKeyword], color: "#AF00DB" },
  { tag: [t.string, t.special(t.string), t.regexp, t.escape], color: "#A31515" },
  { tag: [t.number, t.bool, t.atom, t.null], color: "#098658" },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: "#795E26" },
  { tag: [t.typeName, t.className, t.namespace], color: "#267F99" },
  { tag: [t.variableName, t.propertyName, t.definition(t.variableName), t.attributeName], color: "#001080" },
  { tag: [t.comment, t.lineComment, t.blockComment], color: "#008000", fontStyle: "italic" },
  {
    tag: [t.operator, t.punctuation, t.bracket, t.paren, t.brace, t.squareBracket, t.angleBracket, t.derefOperator, t.separator],
    color: "#000000",
  },
  { tag: [t.tagName], color: "#800000" },
  { tag: [t.attributeValue], color: "#A31515" },
]);

const modernLightTheme = makeTheme({
  bg: "#FFFFFF",
  fg: "#000000",
  caret: "#000000",
  selection: "#ADD6FF",
  activeLine: "rgba(0,0,0,0.04)",
  dark: false,
});

export const modernLight = [syntaxHighlighting(modernLightHighlightStyle), modernLightTheme];

/* ───────────────────────── 3. Gray Dark（纯灰阶暗色）───────────────────────── */

// 纯灰阶暗色（bg 跟随应用 --color-bg，暗色 #1a1a1f）：无加粗，6 级亮度区分。整体上抬一档、
// 落在人眼最敏感的中灰区，即便最暗的标点也不掉进近黑底上糊成一团的死区；L0 用偏灰白，避开刺眼纯白。
const grayDarkHighlightStyle = HighlightStyle.define([
  // L0 最亮：主体代码——变量 / 属性 / 函数名（偏灰白，非纯白）
  { tag: [t.variableName, t.propertyName, t.definition(t.variableName), t.attributeName, t.function(t.variableName), t.function(t.propertyName)], color: "#e0e0e0" },
  // L1：类型 / 类名
  { tag: [t.typeName, t.className, t.namespace, t.tagName], color: "#cccccc" },
  // L2：字符串 / 数字
  { tag: [t.string, t.special(t.string), t.regexp, t.escape, t.attributeValue], color: "#b8b8b8" },
  { tag: [t.number, t.bool, t.atom, t.null], color: "#b8b8b8" },
  // L3：关键字——抬到清晰可辨的中灰
  { tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.operatorKeyword, t.definitionKeyword], color: "#a8a8a8" },
  // L4：注释——退居次暗，但仍保持可读
  { tag: [t.comment, t.lineComment, t.blockComment], color: "#888888", fontStyle: "italic" },
  // L5 最不显眼：括号 / 分号等标点、运算符
  { tag: [t.operator, t.punctuation, t.bracket, t.paren, t.brace, t.squareBracket, t.angleBracket, t.derefOperator, t.separator], color: "#747474" },
]);

const grayDarkTheme = makeTheme({
  bg: "var(--color-bg, #1a1a1f)",
  fg: "#cccccc",
  caret: "#cccccc",
  selection: "#333333",
  activeLine: "rgba(255,255,255,0.035)",
  dark: true,
});

export const grayDark = [syntaxHighlighting(grayDarkHighlightStyle), grayDarkTheme];

/* ───────────────────────── 4. Gray Light（纯灰阶亮色）───────────────────────── */

// 纯灰阶亮色（bg #ffffff）：无加粗，靠 6 级深浅区分。越深越显眼，注释提到与行号同浅。
const grayLightHighlightStyle = HighlightStyle.define([
  // L0 最深：主体代码——变量 / 属性 / 函数名
  { tag: [t.variableName, t.propertyName, t.definition(t.variableName), t.attributeName, t.function(t.variableName), t.function(t.propertyName)], color: "#111111" },
  // L1：类型 / 类名
  { tag: [t.typeName, t.className, t.namespace, t.tagName], color: "#333333" },
  // L2：字符串 / 数字
  { tag: [t.string, t.special(t.string), t.regexp, t.escape, t.attributeValue], color: "#555555" },
  { tag: [t.number, t.bool, t.atom, t.null], color: "#555555" },
  // L3：关键字
  { tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.operatorKeyword, t.definitionKeyword], color: "#6e6e6e" },
  // L4：注释
  { tag: [t.comment, t.lineComment, t.blockComment], color: "#9a9a9a", fontStyle: "italic" },
  // L5 最不显眼：括号 / 分号等标点、运算符
  { tag: [t.operator, t.punctuation, t.bracket, t.paren, t.brace, t.squareBracket, t.angleBracket, t.derefOperator, t.separator], color: "#7e7e7e" },
]);

const grayLightTheme = makeTheme({
  bg: "#ffffff",
  fg: "#222222",
  caret: "#222222",
  selection: "#d5d5d5",
  activeLine: "rgba(0,0,0,0.035)",
  dark: false,
});

export const grayLight = [syntaxHighlighting(grayLightHighlightStyle), grayLightTheme];

/** 按 themeMode（"modern"|"gray"）+ dark 布尔挑一套主题扩展。 */
export function pickCocoderTheme(themeMode, dark) {
  if (themeMode === "gray") return dark ? grayDark : grayLight;
  return dark ? modernDark : modernLight;
}
