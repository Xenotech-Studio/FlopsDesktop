import React, { memo, useMemo } from "react";
import { MarkdownContent } from "../flops-chat-ui";
import CodeRefPill from "../flops-chat-ui/CodeRefPill.jsx";
import CodeClipCard from "../flops-chat-ui/CodeClipCard.jsx";

/**
 * server 写库前把 assistant 正文里的 `[[ref:path:start-end:device[:mode]]]` 标记展开成 `<flops_ref .../>` 标签
 * （见 server.py `_expand_ref_markers_in_assistant`）。两种显示模式：
 *  - inline（默认）：纯元信息自闭合 `<flops_ref ... display="inline"/>` → 行内可点 pill（CodeRefPill）。
 *  - card：成对 `<flops_ref ... display="card">excerpt</flops_ref>`，excerpt 是 server 回读的文件行段正文
 *    → 代码片段卡片（CodeClipCard），整卡可点跳 Cocoder。
 *
 * 本组件把落库后的 assistant 文本切成「markdown 段」与「<flops_ref> 段」，markdown 段照常交给 MarkdownContent，
 * ref 段按 display 路由到 pill / card。权威定位来自属性 path/line_start/line_end/device_id。
 *
 * 兼容历史：老对话里可能仍是带 excerpt 的成对块 `<flops_ref ... begin>excerpt</flops_ref>`（无 display 属性）——
 * 按 inline pill 渲染，成对块正文丢弃、只取属性（与旧行为一致）。仅 display="card" 才把 excerpt 渲成卡片。
 *
 * 不含 <flops_ref> 的正文（含流式增量、绝大多数普通回复）走透明直通：原样渲染单个 MarkdownContent，
 * 保留其内部 memo、延迟渲染与单一工具栏行为。
 */

/** 两分支交替：自闭合 `<flops_ref .../>`（inline，属性=第 1 组）或成对 `<flops_ref ...>excerpt</flops_ref>`
 *  （card / 历史格式，属性=第 2 组、正文=第 3 组）。用交替而非「可选闭合段」以免自闭合标签把后面另一处
 *  paired 标签的 `</flops_ref>` 跨段吞进来。属性串内末尾若带 ` begin` bareword，属性解析时自然忽略。 */
const FLOPS_REF_BLOCK_RE = /<flops_ref\b([^>]*?)\/>|<flops_ref\b([^>]*?)>([\s\S]*?)<\/flops_ref>/g;
/** 从属性串解析 `name="value"` 对；`begin` 无 `="..."` 故被跳过。 */
const FLOPS_REF_ATTR_RE = /([a-zA-Z_][\w-]*)\s*=\s*"([^"]*)"/g;

/** 属性值反转义（与 server `_flops_ref_attr_escape` 对偶）。
 *  server 侧此前裸拼 f-string，标题里一个 `"` 就能把标签截断成非法 XML（commit subject
 *  `fix: don't break "foo"` 就是现成的例子）；那边改成转义 & < > " 之后，这里必须配套还原，
 *  否则 pill 文案上会露出 `&quot;`。& 最后还原，避免 `&amp;quot;` 被二次解成 `"`。 */
function decodeAttrValue(v) {
  if (typeof v !== "string" || v.indexOf("&") === -1) return v;
  return v
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** 把 assistant 正文切成有序段：{ type:'md', text } 与 { type:'ref', attrs, excerpt }。无块时返回单个 md 段。
 *  excerpt 仅成对块携带（card 用；inline / 历史块忽略）。 */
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
    // 自闭合 → 属性=m[1]、无正文；成对 → 属性=m[2]、正文(excerpt)=m[3]。
    segments.push({ type: "ref", attrs: parseAttrs(m[1] ?? m[2]), excerpt: m[1] != null ? null : m[3] });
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
    attrs[a[1]] = decodeAttrValue(a[2]);
  }
  return attrs;
}

/** 从 <flops_ref> 标签属性映射到 CodeRefPill / CodeClipCard 共用入参。缺行号时退化为 1，缺 path 时仍带 title 渲染。 */
function refPropsFromAttrs(attrs) {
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

function AssistantMarkdownWithRefs({ text, onContextMenu, ...rest }) {
  const src = typeof text === "string" ? text : String(text ?? "");
  const segments = useMemo(() => splitFlopsRefBlocks(src), [src]);
  const hasRef = segments.some((s) => s.type === "ref");

  // 无引用块 → 透明直通，保留 MarkdownContent 的单一工具栏 / 延迟渲染 / 内部 memo。
  if (!hasRef) {
    return <MarkdownContent text={src} {...rest} />;
  }

  // 找最后一个「会产出节点」的段：ref 段恒产 pill/card 节点；md 段仅在 trim 非空时产节点。
  let lastNodeIdx = -1;
  segments.forEach((seg, i) => {
    if (seg.type === "ref" || seg.text.trim()) lastNodeIdx = i;
  });
  // 工具栏（复制/重答/继续/用量/音频）只挂「最后一个产出节点且为 md」的段，保证它排在正文末尾、
  // 且避免多段各出一份工具栏。若正文以 <flops_ref> 收尾（最后节点是 pill/card），不能挂在任何靠前的
  // md 段上——否则工具栏会错排到 pill/card 之前；此时 carrierIdx 置 -1，改由下方分支在所有节点之后
  // 补一个空 MarkdownContent 承载工具栏。
  const carrierIdx =
    lastNodeIdx >= 0 && segments[lastNodeIdx].type === "md" ? lastNodeIdx : -1;
  const { deferredMarkdown } = rest;

  const nodes = [];
  segments.forEach((seg, i) => {
    if (seg.type === "ref") {
      const props = refPropsFromAttrs(seg.attrs);
      // display="card" 且带回读正文 → 代码片段卡片；否则（inline / 历史成对块 / card 但空正文）→ 行内 pill。
      if (seg.attrs.display === "card" && typeof seg.excerpt === "string" && seg.excerpt.length > 0) {
        nodes.push(<CodeClipCard key={`ref-${i}`} {...props} excerpt={seg.excerpt} />);
      } else {
        nodes.push(<CodeRefPill key={`ref-${i}`} {...props} />);
      }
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
  // 正文以 <flops_ref> 结尾（无尾随 markdown）时，补一个空 MarkdownContent 承载工具栏，排在 pill/card
  // 之后。它自身 text 为空，故用 copyTextOverride 把「复制」指向完整正文（各 md 段拼接），避免复制到空串。
  if (carrierIdx === -1) {
    const copyTextOverride = segments
      .filter((s) => s.type === "md")
      .map((s) => s.text)
      .join("");
    nodes.push(<MarkdownContent key="md-toolbar" text="" copyTextOverride={copyTextOverride} {...rest} />);
  }

  return <div className="assistant-md-with-refs" onContextMenu={onContextMenu}>{nodes}</div>;
}

/**
 * memo 边界：text 是从 block.content 抽出的字符串值——流式追加走 `content += chunk`（原地改块对象，
 * 引用不变），但抽出来的字符串本身是新值，正在追加的那个文本块仍会正确触发重渲染；已完成、内容没再变
 * 的历史文本块（含同一轮里更早的段落）该值原样不变，可以安全跳过重渲染，避免其中的选中文本被流式 tick 打断。
 */
export default memo(AssistantMarkdownWithRefs);
