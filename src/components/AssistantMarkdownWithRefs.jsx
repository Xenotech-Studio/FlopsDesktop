import React, { useMemo } from "react";
import { MarkdownContent } from "../flops-chat-ui";
import CodeRefPill from "../flops-chat-ui/CodeRefPill.jsx";

/**
 * server 写库前把 assistant 正文里的 `[[ref:path:start-end:device]]` 标记展开成一个纯元信息的自闭合标签
 * `<flops_ref kind="local_file_lines" title="..." path="..." line_start=".." line_end=".."
 * device_id="..."/>`（见 server.py `_expand_ref_markers_in_assistant` / `_flops_ref_assistant_attrs`）。
 * 不再内嵌文件 excerpt——那是会过期的快照，且徒增 token 与历史正文噪声。
 *
 * 本组件把这类落库后的 assistant 文本切成「markdown 段」与「<flops_ref/> 标签」，markdown 段照常交给
 * MarkdownContent，<flops_ref/> 渲染成可点击的 CodeRefPill（点开 Cocoder 对应文件 + 高亮行段，
 * 由 CocoderRefContext 接线）。权威定位来自属性 path/line_start/line_end/device_id。
 *
 * 兼容历史：老对话里可能仍是带 excerpt 的成对块 `<flops_ref ... begin>excerpt</flops_ref>`，两种形态都吃，
 * 成对块的正文（excerpt）直接丢弃、只取属性。
 *
 * 不含 <flops_ref> 的正文（含流式增量、绝大多数普通回复）走透明直通：原样渲染单个 MarkdownContent，
 * 保留其内部 memo、延迟渲染与单一工具栏行为。
 */

/** 两分支交替：自闭合 `<flops_ref .../>`（新格式，属性=第 1 组）或成对 `<flops_ref ...>excerpt</flops_ref>`
 *  （历史格式，属性=第 2 组、正文=第 3 组丢弃）。用交替而非「可选闭合段」以免自闭合标签把后面另一处
 *  paired 标签的 `</flops_ref>` 跨段吞进来。属性串内末尾若带 ` begin` bareword，属性解析时自然忽略。 */
const FLOPS_REF_BLOCK_RE = /<flops_ref\b([^>]*?)\/>|<flops_ref\b([^>]*?)>([\s\S]*?)<\/flops_ref>/g;
/** 从属性串解析 `name="value"` 对；`begin` 无 `="..."` 故被跳过。值不转义 → 假定不含 `"`（与 server 同口径）。 */
const FLOPS_REF_ATTR_RE = /([a-zA-Z_][\w-]*)\s*=\s*"([^"]*)"/g;

/** 把 assistant 正文切成有序段：{ type:'md', text } 与 { type:'ref', attrs }。无块时返回单个 md 段。 */
function splitFlopsRefBlocks(src) {
  if (!src || src.indexOf("<flops_ref") === -1) {
    return [{ type: "md", text: src }];
  }
  const segments = [];
  let cursor = 0;
  let m;
  FLOPS_REF_BLOCK_RE.lastIndex = 0;
  while ((m = FLOPS_REF_BLOCK_RE.exec(src)) !== null) {
    if (m.index > cursor) {
      segments.push({ type: "md", text: src.slice(cursor, m.index) });
    }
    segments.push({ type: "ref", attrs: parseAttrs(m[1] ?? m[2]) });
    cursor = m.index + m[0].length;
  }
  if (cursor < src.length) {
    segments.push({ type: "md", text: src.slice(cursor) });
  }
  return segments;
}

function parseAttrs(attrStr) {
  const attrs = {};
  let a;
  FLOPS_REF_ATTR_RE.lastIndex = 0;
  while ((a = FLOPS_REF_ATTR_RE.exec(attrStr || "")) !== null) {
    attrs[a[1]] = a[2];
  }
  return attrs;
}

/** 从 <flops_ref> 标签属性映射到 CodeRefPill 入参。缺行号时退化为 1，缺 path 时 pill 仍带 title 标签渲染。 */
function pillPropsFromAttrs(attrs) {
  const path = attrs.path || "";
  const deviceId = attrs.device_id || attrs.executor_id || "";
  const ls = Number.parseInt(attrs.line_start, 10);
  const le = Number.parseInt(attrs.line_end, 10);
  const lineStart = Number.isFinite(ls) ? ls : 1;
  const lineEnd = Number.isFinite(le) ? le : lineStart;
  const fallbackLabel =
    (attrs.title || String(attrs.mention || "").replace(/^@/, "") || "code").trim() || "code";
  return { deviceId, path, lineStart, lineEnd, fallbackLabel };
}

export default function AssistantMarkdownWithRefs({ text, ...rest }) {
  const src = typeof text === "string" ? text : String(text ?? "");
  const segments = useMemo(() => splitFlopsRefBlocks(src), [src]);
  const hasRef = segments.some((s) => s.type === "ref");

  // 无引用块 → 透明直通，保留 MarkdownContent 的单一工具栏 / 延迟渲染 / 内部 memo。
  if (!hasRef) {
    return <MarkdownContent text={src} {...rest} />;
  }

  // 工具栏（复制/重答/继续/用量/音频）只挂最后一段有内容的 markdown，避免多段各出一份工具栏。
  let carrierIdx = -1;
  segments.forEach((seg, i) => {
    if (seg.type === "md" && seg.text.trim()) carrierIdx = i;
  });
  const { deferredMarkdown } = rest;

  const nodes = [];
  segments.forEach((seg, i) => {
    if (seg.type === "ref") {
      nodes.push(<CodeRefPill key={`ref-${i}`} {...pillPropsFromAttrs(seg.attrs)} />);
      return;
    }
    if (!seg.text.trim()) return; // 丢弃块之间的纯空白缝隙，避免堆叠空 markdown 盒
    const isCarrier = i === carrierIdx;
    nodes.push(
      <MarkdownContent
        key={`md-${i}`}
        text={seg.text}
        {...(isCarrier ? rest : { deferredMarkdown })}
      />,
    );
  });
  // 正文以 <flops_ref> 结尾（无尾随 markdown）时，补一个空 MarkdownContent 承载工具栏。
  if (carrierIdx === -1) {
    nodes.push(<MarkdownContent key="md-toolbar" text="" {...rest} />);
  }

  return <div className="assistant-md-with-refs">{nodes}</div>;
}
