import { GLYPHS } from "./cocoderSetiGlyphs.js";

/**
 * Cocoder 文件类型图标：seti-icons 的单色字形（trimmed & vendored 到 cocoderSetiGlyphs.js）。
 * 内联 <svg> + fill:currentColor → 单色、简约、自动跟随主题色。文件树行与文件 tab 共用。
 * 文件夹仍用 lucide（见 CocoderFileTree.jsx），此处只管文件。
 */

/** 扩展名 → seti 字形 key。未命中回退 default。 */
const EXT_ICON = {
  // 代码
  js: "javascript", mjs: "javascript", cjs: "javascript",
  ts: "typescript", mts: "typescript", cts: "typescript",
  jsx: "react", tsx: "react",
  py: "python", pyw: "python",
  cs: "c-sharp",
  go: "go2", rs: "rust", java: "java",
  rb: "ruby", php: "php", vue: "vue", svelte: "html",
  kt: "kotlin", kts: "kotlin", swift: "swift", dart: "dart",
  c: "c", cpp: "cpp", cc: "cpp", cxx: "cpp", h: "cpp", hpp: "cpp", hxx: "cpp",
  hs: "haskell", ex: "elixir", exs: "elixir",
  clj: "clojure", cljs: "clojure", cljc: "clojure",
  scala: "scala", sc: "scala",
  lua: "lua", pl: "perl", pm: "perl", ps1: "powershell",
  sh: "shell", bash: "shell", zsh: "shell", fish: "shell",
  // 样式
  css: "css", scss: "sass", sass: "sass", less: "less",
  // 数据 / 配置
  json: "json", jsonc: "json", json5: "json",
  yml: "yml", yaml: "yml", xml: "xml",
  toml: "config", ini: "config", cfg: "config", conf: "config", config: "config", env: "config",
  properties: "config", editorconfig: "config",
  sql: "db", db: "db", sqlite: "db",
  // 文本 / 表格 / 批处理（无专属字形的回退到 default / shell）
  txt: "default", text: "default", log: "default", out: "default", rtf: "default",
  csv: "csv", tsv: "csv",
  bat: "shell", cmd: "shell", ps: "powershell",
  // 文档 / 媒体
  md: "markdown", mdx: "markdown", markdown: "markdown",
  html: "html", htm: "html",
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image",
  bmp: "image", avif: "image", ico: "image", tiff: "image",
  svg: "svg", pdf: "pdf",
  zip: "zip", tar: "zip", gz: "zip", tgz: "zip", rar: "zip", "7z": "zip", bz2: "zip", xz: "zip",
  ttf: "font", otf: "font", woff: "font", woff2: "font", eot: "font",
  mp4: "video", mov: "video", avi: "video", webm: "video", mkv: "video", m4v: "video",
  mp3: "audio", wav: "audio", flac: "audio", ogg: "audio", m4a: "audio", aac: "audio",
};

/** 特殊文件名（无扩展 / 配置文件）→ seti 字形 key。 */
const NAME_ICON = {
  ".gitignore": "git", ".gitattributes": "git", ".gitmodules": "git",
  dockerfile: "docker", ".dockerignore": "docker",
  "package.json": "npm", "package-lock.json": "npm", ".npmrc": "npm", ".nvmrc": "npm",
  "yarn.lock": "lock",
  makefile: "makefile", "cmakelists.txt": "makefile",
  "tsconfig.json": "tsconfig", "jsconfig.json": "tsconfig",
};

/** 由文件名解析出 seti 字形 key（exact filename → 前缀规则 → 扩展名 → default）。 */
function resolveGlyphKey(lower) {
  if (NAME_ICON[lower]) return NAME_ICON[lower];
  if (lower.startsWith(".env")) return "config"; // .env.local / .env.production 等
  if (lower.startsWith(".eslintrc")) return "eslint";
  if (lower.startsWith(".prettierrc")) return "config";
  if (lower.startsWith("readme")) return "info";
  if (lower.startsWith("license")) return "license";
  if (lower.startsWith("todo")) return "todo";
  const dot = lower.lastIndexOf(".");
  const ext = dot > 0 ? lower.slice(dot + 1) : "";
  return EXT_ICON[ext] || "default";
}

/** 由文件名返回字形 { d(inner SVG), vb(紧凑 viewBox) }。未知回退 default。 */
export function fileIconGlyph(name) {
  const lower = String(name || "").trim().toLowerCase();
  const key = lower ? resolveGlyphKey(lower) : "default";
  return GLYPHS[key] || GLYPHS.default;
}

/**
 * 文件类型图标：内联 seti 单色字形，fill:currentColor 跟随主题/父级文字色。
 * 用逐字形紧凑 viewBox（去内边距）→ 字形填满渲染框、居中，与 lucide 文件夹图标同尺寸视觉一致。
 */
export function CocoderFileIcon({ name, size = 16, className }) {
  const g = fileIconGlyph(name);
  return (
    <svg
      className={`cocoder-file-icon${className ? ` ${className}` : ""}`}
      width={size}
      height={size}
      viewBox={g.vb}
      fill="currentColor"
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: g.d }}
    />
  );
}
