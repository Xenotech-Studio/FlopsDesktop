/**
 * 终端 → flops_refs 引用的构造（选区引用 / 会话引用）。
 *
 * 独立成模块而不是塞进 CocoderTerminal.jsx：这里最难的是「锚点」——要让执行端
 * （python_core/executor/terminal_text.py + terminal.py::_find_anchor）能在自己的 scrollback 里
 * 重新找到用户选中的那一段。两边必须用**同一套规范化口径**，且客户端算出来的锚点必须落在
 * **整行边界**上（服务端是按「连续若干整行」哈希匹配的）。这套推导值得单独放、单独读。
 *
 * ── 两种引用模式 ──────────────────────────────────────────────────────────
 * · 只读（默认）：content_md = 选中原文，source 里**不带 term_id** → 服务端投影不给任何
 *   「回读这个终端」的提示，模型只能看这段文本。用户没授权它翻别的东西。
 * · 可追溯：source 带 term_id + anchor_sha256 + anchor_nth_from_end → 服务端投影出
 *   local_terminal_read(mode="around", ...)，模型能取这段的前后文。
 *
 * ── 为什么锚点用内容哈希而不是行号 ────────────────────────────────────────
 * 终端一直在滚，环形缓冲还会从头部丢字节；行号在两次读之间毫无意义。内容寻址才稳。
 */

import forge from "node-forge";

/** sha256 十六进制。用 node-forge 而非 crypto.subtle：后者要 secure context，
 *  与 flops-chat-ui/crypto/aes.js 的取舍一致（file:// / 公网 IP HTTP 下也要能跑）。 */
export function sha256Hex(text) {
  const md = forge.md.sha256.create();
  md.update(forge.util.encodeUtf8(String(text ?? "")));
  return md.digest().toHex();
}

/**
 * 规范化终端文本，口径与执行端 `terminal_text.normalize_text` 逐字对应：
 * CRLF/CR → LF、每行 rstrip、去掉首尾空行。
 *
 * **只 rstrip 不 lstrip**：终端输出里的行首缩进是有意义的（堆栈、树形输出），
 * lstrip 会让锚点匹配变得不可信。
 */
export function normalizeTerminalText(text) {
  if (!text) return "";
  const s = String(text).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return s
    .split("\n")
    .map((ln) => ln.replace(/\s+$/, ""))
    .join("\n")
    .replace(/^\n+/, "")
    .replace(/\n+$/, "");
}

/**
 * 从 xterm buffer 还原「逻辑行」数组（把 isWrapped 的续行拼回去）。
 *
 * 必须拼：xterm 按终端宽度硬折行，一条 200 字符的日志在 80 列终端里是 3 个 buffer row；
 * 而执行端解码 scrollback 时**不折行**（它没有宽度概念）。不拼的话，凡是超过一行宽的内容
 * 算出来的锚点在服务端永远匹配不上。
 */
export function readLogicalLines(term) {
  const buf = term?.buffer?.active;
  if (!buf) return [];
  const out = [];
  let cur = null;
  for (let i = 0; i < buf.length; i += 1) {
    const line = buf.getLine(i);
    if (!line) continue;
    const text = line.translateToString(true);
    if (line.isWrapped && cur !== null) {
      cur += text;
    } else {
      if (cur !== null) out.push(cur);
      cur = text;
    }
  }
  if (cur !== null) out.push(cur);
  return out.map((ln) => ln.replace(/\s+$/, ""));
}

/**
 * 把用户的选区扩成**整行**锚点，并算出它在缓冲区里是倒数第几次出现。
 *
 * 为什么要扩成整行：服务端 `_find_anchor` 是拿「连续若干条完整解码行」去哈希比对的。用户选中
 * 半行（很常见——双击选一个词、拖选一段路径）时，那半行的哈希在服务端永远匹配不到。这里用
 * 缓冲区里**包含**该选区的那些完整逻辑行做锚点：模型据此定位到那一段，前后文照样取得到，
 * 而给用户看的 content_md 仍是他实际选中的原文。
 *
 * @returns {{anchorText: string, nthFromEnd: number, matched: boolean}}
 *   matched=false 表示没能在缓冲区里对上（理论上不该发生：选区就是从缓冲区里选的）——
 *   此时退化成「选区原文本身当锚点」，服务端大概率报 anchor_found:false 并降级给尾部，
 *   不会出错，只是少了精确定位。
 */
export function deriveAnchor(logicalLines, selectionText) {
  const norm = normalizeTerminalText(selectionText);
  const fallback = { anchorText: norm, nthFromEnd: 1, matched: false };
  if (!norm || !Array.isArray(logicalLines) || logicalLines.length === 0) return fallback;
  const selLines = norm.split("\n");
  const n = selLines.length;
  const lines = logicalLines;

  // 从后往前找：用户引用的几乎总是靠近尾部的内容，且「倒数第 1 次」正是默认语义。
  // 首行/末行按「包含」匹配（可能是半行），中间行必须整行相等（它们一定是完整行）。
  let hitStart = -1;
  for (let i = lines.length - n; i >= 0; i -= 1) {
    if (!lines[i].includes(selLines[0])) continue;
    let ok = true;
    for (let k = 1; k < n - 1; k += 1) {
      if (lines[i + k] !== selLines[k]) {
        ok = false;
        break;
      }
    }
    if (ok && n > 1 && !lines[i + n - 1].includes(selLines[n - 1])) ok = false;
    if (ok) {
      hitStart = i;
      break;
    }
  }
  if (hitStart < 0) return fallback;

  const anchorLines = lines.slice(hitStart, hitStart + n);
  const anchorText = anchorLines.join("\n");
  // 这组整行序列自身可能在缓冲区里重复出现（重跑同一条命令、循环里的同一条日志）。
  // 数出「本次命中之后（含）还有几次」= 它是倒数第几次，服务端按同一口径回数即可命中同一处。
  let nthFromEnd = 1;
  for (let i = lines.length - n; i > hitStart; i -= 1) {
    let same = true;
    for (let k = 0; k < n; k += 1) {
      if (lines[i + k] !== anchorLines[k]) {
        same = false;
        break;
      }
    }
    if (same) nthFromEnd += 1;
  }
  return { anchorText, nthFromEnd, matched: true };
}

/** 引用标题用的短摘要：首个非空行，超长截断。 */
function summarize(text, max = 40) {
  const first = String(text || "")
    .split("\n")
    .map((s) => s.trim())
    .find(Boolean) || "";
  return first.length > max ? `${first.slice(0, max - 1)}…` : first;
}

/** 单条引用的正文上限：选区一般不大，但「全选整个 scrollback」也就一次点击的事。 */
const SELECTION_MAX_CHARS = 20000;

/**
 * 构造 shell_selection 引用。
 *
 * @param {object} p
 *   selection   用户选中的原文（xterm getSelection()）
 *   term        xterm Terminal 实例（可追溯模式下用来还原逻辑行、推锚点）
 *   deviceId / termId / termName / cwd
 *   traceable   true = 可追溯（带 term_id + 锚点）；false = 只读
 * @returns {object|null} flops_refs 条目；选区为空返回 null
 */
export function buildShellSelectionRef({
  selection,
  term,
  deviceId = "",
  termId = "",
  termName = "",
  cwd = "",
  traceable = false,
} = {}) {
  const verbatim = String(selection ?? "");
  const norm = normalizeTerminalText(verbatim);
  if (!norm) return null;
  const content =
    norm.length > SELECTION_MAX_CHARS
      ? `${norm.slice(0, SELECTION_MAX_CHARS)}\n…（已截断，原文 ${norm.length} 字符）`
      : norm;
  const body = `\`\`\`\n${content}\n\`\`\``;
  const name = String(termName || "终端");

  const source = { device_id: deviceId || undefined, term_name: name };
  if (cwd) source.cwd = cwd;
  let anchorForKey = norm;
  if (traceable && termId) {
    const { anchorText, nthFromEnd } = deriveAnchor(readLogicalLines(term), verbatim);
    anchorForKey = anchorText;
    source.term_id = termId;
    source.anchor_sha256 = sha256Hex(anchorText);
    source.anchor_nth_from_end = nthFromEnd;
  }
  // key 里用锚点（而非整段原文）的哈希：同一段内容以两种模式各引一次时 key 不同，chip 不会互相顶掉；
  // 同一模式重复引同一段则 key 相同、天然去重。
  const digest = sha256Hex(`${traceable ? "t" : "r"} ${anchorForKey}`).slice(0, 16);
  return {
    key: `shell_selection:${deviceId}:${termId || "_"}:${digest}`,
    kind: "shell_selection",
    title: `${name} · ${summarize(norm)}`,
    content_md: body,
    char_count: body.length,
    captured_at: Math.floor(Date.now() / 1000),
    source,
  };
}

/**
 * 构造 shell_session 引用（pointer 模式：content_md 为空，模型按需自己去 local_terminal_read）。
 * 整个终端的 scrollback 动辄几百 KB，不该整包灌进一轮上下文。
 */
export function buildShellSessionRef({ deviceId = "", termId = "", termName = "", cwd = "" } = {}) {
  if (!termId) return null;
  const name = String(termName || "终端");
  return {
    key: `shell_session:${deviceId}:${termId}`,
    kind: "shell_session",
    title: name,
    content_md: "",
    char_count: 0,
    captured_at: Math.floor(Date.now() / 1000),
    source: {
      device_id: deviceId || undefined,
      term_id: termId,
      term_name: name,
      ...(cwd ? { cwd } : {}),
    },
  };
}
