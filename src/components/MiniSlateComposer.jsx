import { createComposerRefLifecycle, isPendingRef, pendingRefCount } from '../flops-chat-ui/composerRefLifecycle.js';
import ComposerRefPill from '../flops-chat-ui/ComposerRefPill.jsx';
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createEditor, Editor, Element, Node, Point, Range, Text, Transforms } from "slate";
import { Editable, ReactEditor, Slate, useSlate, withReact } from "slate-react";
import { withHistory } from "slate-history";
import {
  buildSlateDocumentFromUserMessageContent,
  refPillJumpFields,
} from "../flops-chat-ui/composerHydrateFromUserMessage.js";
import { normalizeSkillPillTarget } from "../flops-chat-ui/slashSkills.js";
import { TAB_DRAG_MIMES, tabDragSession } from "../flops-chat-ui/tabDragSession.js";
import {
  resolveComposerDropPoint,
  measureComposerDropCaret,
} from "../flops-chat-ui/composerDropCaret.js";
import { setImeComposing as reportImeComposing, noteComposerOnChange } from "../lib/composerPerfDebug.js";
import {
  hasMultipleSlateParagraphs,
  measureComposerMultilineFromDom,
} from "../utils/composerMultilineLayout.mjs";

let composerDropInstanceSeq = 1;

/**
 * 聊天输入框：替代 <textarea> 的最小富文本编辑器，支持两种 inline-void pill：
 * - skill-pill：仅出现在第一个段落首位，对应原 activeSkillToken（/slug）
 * - ref-pill：可出现在任何位置，对应一条 flops_refs 引用项
 *
 * 与 FlopsWeb `MiniSlateComposer.jsx` 同源；桌面端复用同一套 Slate 模型与 imperative API。
 */

const PILL_TYPES = new Set(["ref-pill", "skill-pill", "direct-subagent-pill"]);

const EMPTY_VALUE = [{ type: "paragraph", children: [{ text: "" }] }];

function isPillElement(node) {
  return Element.isElement(node) && PILL_TYPES.has(node.type);
}

function hasForeignSlateFragment(data) {
  const encoded = data.getData('application/x-slate-fragment') ||
    data.getData('text/html').match(/data-slate-fragment="([^"]+)"/)?.[1];
  if (!encoded) return false;
  try {
    const fragment = JSON.parse(decodeURIComponent(atob(encoded)));
    const supported = node => Text.isText(node) || (Element.isElement(node) &&
      (node.type === 'paragraph' || PILL_TYPES.has(node.type)) && node.children.every(supported));
    return !Array.isArray(fragment) || !fragment.every(supported);
  } catch {
    return true;
  }
}

function findAnyDirectSubagentPillPath(editor) {
  const value = editor.children;
  if (!Array.isArray(value)) return null;
  for (let pIdx = 0; pIdx < value.length; pIdx += 1) {
    const para = value[pIdx];
    if (!Element.isElement(para)) continue;
    const kids = para.children || [];
    for (let cIdx = 0; cIdx < kids.length; cIdx += 1) {
      const child = kids[cIdx];
      if (Element.isElement(child) && child.type === "direct-subagent-pill") {
        return [pIdx, cIdx];
      }
    }
  }
  return null;
}

function clampSelectionAfterLeadingDirectPill(editor) {
  const first = editor.children?.[0];
  if (!Element.isElement(first)) return;
  const pillIdx = findLeadingDirectSubagentPillIndex(first);
  if (pillIdx < 0) return;
  const sel = editor.selection;
  if (!sel) return;
  const beforePill = (pt) => Array.isArray(pt?.path) && pt.path[0] === 0 && pt.path[1] <= pillIdx;
  if (!beforePill(sel.anchor) && !beforePill(sel.focus)) return;
  const afterNode = first.children?.[pillIdx + 1];
  if (!Text.isText(afterNode)) return;
  const target = { path: [0, pillIdx + 1], offset: 0 };
  if (Range.isCollapsed(sel)) {
    Transforms.select(editor, target);
  } else {
    const anchor = beforePill(sel.anchor) ? target : sel.anchor;
    const focus = beforePill(sel.focus) ? target : sel.focus;
    Transforms.select(editor, { anchor, focus });
  }
}

function withInlinesAndVoids(editor) {
  const {
    isInline,
    isVoid,
    isElementReadOnly,
    markableVoid,
    insertText,
    insertBreak,
    insertFragment,
    normalizeNode,
  } = editor;
  editor.isInline = (element) => (isPillElement(element) ? true : isInline(element));
  editor.isVoid = (element) => (isPillElement(element) ? true : isVoid(element));
  editor.isElementReadOnly = (element) => (isPillElement(element) ? true : isElementReadOnly(element));
  editor.markableVoid = (element) => (isPillElement(element) ? true : markableVoid(element));
  editor.insertText = (text) => {
    clampSelectionAfterLeadingDirectPill(editor);
    insertText(text);
  };
  editor.insertBreak = () => {
    clampSelectionAfterLeadingDirectPill(editor);
    insertBreak();
  };
  editor.insertFragment = (fragment) => {
    clampSelectionAfterLeadingDirectPill(editor);
    insertFragment(fragment);
  };
  editor.normalizeNode = (entry) => {
    const [, path] = entry;
    if (path.length === 0) {
      const pillPath = findAnyDirectSubagentPillPath(editor);
      if (pillPath) {
        const [pIdx, cIdx] = pillPath;
        if (pIdx > 0) {
          // A direct-subagent-pill MUST always anchor at the very start of paragraph 0.
          const pillNode = editor.children[pIdx].children[cIdx];
          Editor.withoutNormalizing(editor, () => {
            Transforms.removeNodes(editor, { at: pillPath });
            Transforms.insertNodes(editor, pillNode, { at: [0, 0] });
          });
          return;
        }
        const firstKids = editor.children[0]?.children || [];
        let strayBefore = "";
        for (let i = 0; i < cIdx; i += 1) {
          const ch = firstKids[i];
          if (Text.isText(ch) && ch.text) {
            strayBefore += ch.text;
          }
        }
        if (strayBefore) {
          const afterIdx = cIdx + 1;
          Editor.withoutNormalizing(editor, () => {
            for (let i = cIdx - 1; i >= 0; i -= 1) {
              const ch = firstKids[i];
              if (Text.isText(ch) && ch.text) {
                Transforms.delete(editor, {
                  at: {
                    anchor: { path: [0, i], offset: 0 },
                    focus: { path: [0, i], offset: ch.text.length },
                  },
                });
              }
            }
            if (Text.isText(editor.children[0]?.children?.[afterIdx])) {
              Transforms.insertText(editor, strayBefore, { at: { path: [0, afterIdx], offset: 0 } });
              Transforms.select(editor, { path: [0, afterIdx], offset: strayBefore.length });
            }
          });
          return;
        }
      }
    }
    normalizeNode(entry);
  };
  return editor;
}

function extractTextFromValue(nodes) {
  const out = [];
  let firstParagraph = true;
  for (const node of nodes) {
    if (!Element.isElement(node)) continue;
    if (!firstParagraph) out.push("\n");
    firstParagraph = false;
    walkParagraph(node, out);
  }
  return out.join("");
}

function normalizeDirectSubagentPillMode(node) {
  const hasDev = Boolean(String(node?.device_id || "").trim());
  if (!hasDev) return "auto_resume";
  const startTitle = String(node?.session_title || node?.title || "").trim();
  if (node?.mode === "start" && startTitle) return "start";
  if (node?.mode === "continue" && Boolean(String(node?.session_id || "").trim())) return "continue";
  return "pending_session";
}

function findLeadingDirectSubagentPillIndex(firstPara) {
  if (!Element.isElement(firstPara)) return -1;
  const kids = firstPara.children || [];
  for (let i = 0; i < kids.length; i += 1) {
    const child = kids[i];
    if (Element.isElement(child) && child.type === "direct-subagent-pill") {
      return i;
    }
    if (Text.isText(child)) {
      if ((child.text || "").length > 0) return -1;
    } else {
      return -1;
    }
  }
  return -1;
}

function walkParagraph(paraNode, out) {
  for (const child of paraNode.children || []) {
    if (Text.isText(child)) {
      out.push(child.text || "");
    } else if (Element.isElement(child)) {
      if (child.type === "skill-pill") {
        out.push(`/${String(child.slug || "").trim()}\n`);
      } else if (child.type === "direct-subagent-pill") {
        const cmd = String(child.command || "").trim();
        const bg = child.background ? " --background" : "";
        const dev = String(child.device_token || child.device_name || child.device_id || "").trim();
        const pillMode = normalizeDirectSubagentPillMode(child);
        if (!dev || pillMode === "auto_resume") {
          out.push(`${cmd}${bg} `);
        } else if (pillMode === "pending_session") {
          out.push(`${cmd}${bg} @${dev} `);
        } else {
          const startTitle = String(child.session_title || child.title || "").trim();
          const sess = pillMode === "start" ? (startTitle ? `new:${startTitle}` : "new") : String(child.session_id || "session").trim();
          out.push(`${cmd}${bg} @${dev} @${sess}\n`);
        }
      } else if (child.type === "ref-pill") {
        if (!isPendingRef(child)) out.push(String(child.mention || ""));
      } else {
        // FlowDoc fragments contain textblock > paragraph and nested inline nodes.
        // Never omit visible descendants when serializing a pasted fragment.
        walkParagraph(child, out);
      }
    }
  }
}

function isEditorEmpty(editor) {
  const value = editor.children;
  if (!Array.isArray(value) || value.length === 0) return true;
  if (value.length > 1) return false;
  const para = value[0];
  if (!Element.isElement(para)) return true;
  const kids = para.children || [];
  if (kids.length === 0) return true;
  for (const c of kids) {
    if (Text.isText(c)) {
      if (c.text && c.text.length > 0) return false;
    } else if (Element.isElement(c)) {
      return false;
    }
  }
  return true;
}

function extractSkillTarget(editor) {
  const value = editor.children;
  if (!Array.isArray(value) || value.length === 0) return null;
  const first = value[0];
  if (!Element.isElement(first)) return null;
  for (const child of first.children || []) {
    if (Element.isElement(child) && child.type === "skill-pill") {
      return normalizeSkillPillTarget(child);
    }
    if (Text.isText(child)) {
      if ((child.text || "").length > 0) return null;
    }
  }
  return null;
}

function extractSkillSlug(editor) {
  return extractSkillTarget(editor)?.slug || null;
}

function extractRefKeys(editor) {
  const seen = new Set();
  const out = [];
  for (const [node] of Node.descendants(editor)) {
    if (Element.isElement(node) && node.type === "ref-pill") {
      const k = String(node.refKey || "");
      if (!isPendingRef(node) && k && !seen.has(k)) {
        seen.add(k);
        out.push(k);
      }
    }
  }
  return out;
}

function extractDirectSubagentPill(editor) {
  const value = editor.children;
  if (!Array.isArray(value) || value.length === 0) return null;
  const first = value[0];
  let pillIdx = findLeadingDirectSubagentPillIndex(first);
  let child = pillIdx >= 0 ? first.children[pillIdx] : null;
  if (!child) {
    const anyPath = findAnyDirectSubagentPillPath(editor);
    if (!anyPath) return null;
    child = value[anyPath[0]]?.children?.[anyPath[1]] || null;
  }
  if (!child) return null;
  const pillMode = normalizeDirectSubagentPillMode(child);
  const hasSession = pillMode === "start" || pillMode === "continue";
  const startTitle = pillMode === "start" ? String(child.session_title || child.title || "").trim() : "";
  return {
    command: String(child.command || ""),
    agent_type: String(child.agent_type || ""),
    device_id: String(child.device_id || ""),
    device_name: String(child.device_name || child.device_id || ""),
    device_display_label: String(child.device_display_label || child.device_name || child.device_id || ""),
    device_shared: Boolean(child.device_shared),
    device_token: String(child.device_token || child.device_id || ""),
    mode: pillMode,
    session_id: pillMode === "continue" ? String(child.session_id || "") : "",
    session_title: pillMode === "start" ? (startTitle || null) : (pillMode === "continue" ? (child.session_title || null) : null),
    session_label: hasSession
      ? String(child.session_label || (pillMode === "start" ? (startTitle ? `@new:${startTitle}` : "@new") : ""))
      : "",
    cwd: hasSession ? String(child.cwd || "") : "",
    background: Boolean(child.background),
  };
}

/** Extract exact verbatim prompt text AFTER a leading `direct-subagent-pill` (no trimming). */
function extractDirectSubagentPrompt(editor) {
  const value = editor.children;
  if (!Array.isArray(value) || value.length === 0) return "";
  const out = [];
  let sawPill = false;
  for (let pIdx = 0; pIdx < value.length; pIdx += 1) {
    const para = value[pIdx];
    if (!Element.isElement(para)) continue;
    if (pIdx > 0) out.push("\n");
    for (const child of para.children || []) {
      if (!sawPill && pIdx === 0 && Element.isElement(child) && child.type === "direct-subagent-pill") {
        sawPill = true;
        continue;
      }
      if (!sawPill && pIdx === 0) continue;
      if (Text.isText(child)) {
        out.push(child.text || "");
      } else if (Element.isElement(child) && child.type === "ref-pill") {
        if (!isPendingRef(child)) out.push(String(child.mention || ""));
      }
    }
  }
  return sawPill ? out.join("") : "";
}

/**
 * Return caret offset inside paragraph 0's editable leading text:
 * - When a leading `direct-subagent-pill` is present, offset is relative to the text AFTER the pill (0 = right after pill).
 * - Otherwise, offset is relative to paragraph 0's leading plain text.
 * Returns null if caret is elsewhere or expanded.
 */
function getFirstParagraphCaretOffset(editor) {
  const sel = editor.selection;
  if (!sel || !Range.isCollapsed(sel)) return null;
  const pt = sel.focus;
  if (!Array.isArray(pt?.path) || pt.path[0] !== 0) return null;
  const first = editor.children?.[0];
  if (!Element.isElement(first)) return null;
  const kids = first.children || [];
  const pillIdx = findLeadingDirectSubagentPillIndex(first);
  if (pillIdx >= 0) {
    if (pt.path.length !== 2 || pt.path[1] <= pillIdx) return null;
    let offset = 0;
    for (let i = pillIdx + 1; i < kids.length; i += 1) {
      const child = kids[i];
      if (!Text.isText(child)) return null;
      if (pt.path[1] === i) {
        return offset + pt.offset;
      }
      offset += (child.text || "").length;
    }
    return null;
  }
  let offset = 0;
  for (let i = 0; i < kids.length; i += 1) {
    const child = kids[i];
    if (!Text.isText(child)) return null;
    if (pt.path.length === 2 && pt.path[1] === i) {
      return offset + pt.offset;
    }
    offset += (child.text || "").length;
  }
  return null;
}

function getLeadingPlainTextOfFirstParagraph(editor) {
  const value = editor.children;
  if (!Array.isArray(value) || value.length === 0) return "";
  const first = value[0];
  if (!Element.isElement(first)) return "";
  let buf = "";
  for (const child of first.children || []) {
    if (Text.isText(child)) {
      buf += child.text || "";
    } else {
      break;
    }
  }
  return buf;
}

function clearEditor(editor) {
  Transforms.deselect(editor);
  const childCount = editor.children.length;
  Editor.withoutNormalizing(editor, () => {
    for (let i = childCount - 1; i >= 0; i--) {
      Transforms.removeNodes(editor, { at: [i] });
    }
    Transforms.insertNodes(editor, EMPTY_VALUE[0], { at: [0] });
  });
  Transforms.select(editor, Editor.start(editor, [0]));
}

function insertRefPillAtSelection(editor, refData) {
  const refKey = String(refData?.key || "").trim();
  const mention = String(refData?.mention_text || "").trim() || `@${String(refData?.title || "").trim()}`;
  if (!refKey || !mention) return;

  for (const [node] of Node.descendants(editor)) {
    if (Element.isElement(node) && node.type === "ref-pill" && String(node.refKey || "") === refKey) {
      return;
    }
  }

  const pillNode = {
    type: "ref-pill",
    refKey,
    requestId: refData.requestId || "",
    refStatus: refData.refStatus || "ready",
    refLoading: Boolean(refData.refLoading),
    mention,
    title: String(refData?.title || ""),
    // kind 决定 pill 的图标（refKindIcon）。此前这里不带 kind、RefPillElement 也硬编码 📄，
    // 于是新增引用类型时 composer 里永远是旧图标，与发出去之后的气泡对不上。
    kind: String(refData?.kind || ""),
    isPointer: !(typeof refData?.content_md === "string" && refData.content_md.length > 0),
    // 本地文件引用带上 Cocoder 跳转字段（RefPillElement 据此渲染可点击 pill），与已发送消息一致
    ...refPillJumpFields(refData),
    children: [{ text: "" }],
  };

  if (!editor.selection) {
    const end = Editor.end(editor, []);
    Transforms.select(editor, end);
  } else if (Range.isExpanded(editor.selection)) {
    Transforms.collapse(editor, { edge: "end" });
  }

  Editor.withoutNormalizing(editor, () => {
    Transforms.insertNodes(editor, [pillNode, { text: " " }]);
    Transforms.move(editor);
  });
}

function insertSkillPillFromSlash(editor, slugOrTarget) {
  const target = normalizeSkillPillTarget(slugOrTarget);
  const cleanSlug = target?.slug || "";
  if (!cleanSlug) return;

  const pillAttrs = {
    slug: cleanSlug,
    source: target?.source || undefined,
    device_id: target?.device_id || undefined,
    device_name: target?.device_name || undefined,
    skill_md_relative: target?.skill_md_relative || undefined,
  };

  Editor.withoutNormalizing(editor, () => {
    let existingPath = null;
    for (const [node, path] of Node.children(editor, [0])) {
      if (Element.isElement(node) && node.type === "skill-pill") {
        existingPath = path;
        break;
      }
    }
    if (existingPath) {
      Transforms.setNodes(editor, pillAttrs, { at: existingPath });
      return;
    }

    const leading = getLeadingPlainTextOfFirstParagraph(editor);
    const m = leading.match(/^\/[^\s]*/);
    if (m) {
      const removeLen = m[0].length;
      Transforms.delete(editor, {
        at: {
          anchor: { path: [0, 0], offset: 0 },
          focus: { path: [0, 0], offset: removeLen },
        },
      });
    }

    const pillNode = {
      type: "skill-pill",
      ...pillAttrs,
      children: [{ text: "" }],
    };
    Transforms.insertNodes(editor, pillNode, { at: [0, 0] });
    const start = Editor.start(editor, [0]);
    Transforms.select(editor, start);
    Transforms.move(editor);
  });
}

function clearSkillPill(editor) {
  for (const [node, path] of Node.children(editor, [0])) {
    if (Element.isElement(node) && node.type === "skill-pill") {
      Transforms.removeNodes(editor, { at: path });
      return;
    }
  }
}

function replaceFirstParagraphRange(editor, startOffset, endOffset, replacementText) {
  const first = editor.children?.[0];
  if (!Element.isElement(first)) return;
  const pillIdx = findLeadingDirectSubagentPillIndex(first);
  const targetIdx = pillIdx >= 0 ? pillIdx + 1 : 0;
  const targetNode = first.children?.[targetIdx];
  const leading = pillIdx >= 0
    ? (Text.isText(targetNode) ? (targetNode.text || "") : "")
    : getLeadingPlainTextOfFirstParagraph(editor);
  if (!Text.isText(targetNode)) return;
  const s = Math.max(0, Math.min(Number(startOffset) || 0, leading.length));
  const e = Math.max(s, Math.min(Number(endOffset) || 0, leading.length));
  const rep = typeof replacementText === "string" ? replacementText : "";
  Editor.withoutNormalizing(editor, () => {
    if (e > s) {
      Transforms.delete(editor, {
        at: {
          anchor: { path: [0, targetIdx], offset: s },
          focus: { path: [0, targetIdx], offset: e },
        },
      });
    }
    if (rep) {
      Transforms.insertText(editor, rep, { at: { path: [0, targetIdx], offset: s } });
    }
    Transforms.select(editor, { path: [0, targetIdx], offset: s + rep.length });
  });
}

function selectAfterLeadingDirectSubagentPill(editor, desiredOffset = 0) {
  const first = editor.children?.[0];
  if (!Element.isElement(first)) return;
  const pillIdx = findLeadingDirectSubagentPillIndex(first);
  if (pillIdx < 0) return;
  const afterNode = first.children?.[pillIdx + 1];
  if (!Text.isText(afterNode)) return;
  const maxOff = (afterNode.text || "").length;
  const clamped = Math.max(0, Math.min(Number(desiredOffset) || 0, maxOff));
  try {
    Transforms.select(editor, { path: [0, pillIdx + 1], offset: clamped });
  } catch {
    /* ignore */
  }
}

function collapsePrefixToDirectSubagentPill(editor, prefixEndOffset, pillData, opts = {}) {
  if (!pillData || !pillData.command) return;
  const pillMode = normalizeDirectSubagentPillMode(pillData);
  const hasSession = pillMode === "start" || pillMode === "continue";
  const startTitle = pillMode === "start" ? String(pillData.session_title || pillData.title || "").trim() : "";
  const pillProps = {
    type: "direct-subagent-pill",
    command: String(pillData.command || ""),
    agent_type: String(pillData.agent_type || ""),
    device_id: String(pillData.device_id || ""),
    device_name: String(pillData.device_name || pillData.device_id || ""),
    device_display_label: String(pillData.device_display_label || pillData.device_name || pillData.device_id || ""),
    device_shared: Boolean(pillData.device_shared),
    device_token: String(pillData.device_token || pillData.device_id || ""),
    mode: pillMode,
    session_id: pillMode === "continue" ? String(pillData.session_id || "") : "",
    session_title: pillMode === "start" ? (startTitle || null) : (pillMode === "continue" ? (pillData.session_title || null) : null),
    session_label: hasSession
      ? String(pillData.session_label || (pillMode === "start" ? (startTitle ? `@new:${startTitle}` : "@new") : ""))
      : "",
    cwd: hasSession ? String(pillData.cwd || "") : "",
    background: Boolean(pillData.background),
  };
  const pillNode = {
    ...pillProps,
    children: [{ text: "" }],
  };

  let existingPillPath = null;
  let existingSkillPath = null;
  for (const [node, path] of Node.children(editor, [0])) {
    if (Element.isElement(node) && node.type === "direct-subagent-pill") {
      existingPillPath = path;
      break;
    }
    if (Element.isElement(node) && node.type === "skill-pill") {
      existingSkillPath = path;
      break;
    }
  }

  // In-place auto-resume recovery: preserves ALL existing `ref-pill` nodes and multiline structure!
  if (typeof opts?.prependToExistingPrompt === "string") {
    const prepend = opts.prependToExistingPrompt;
    if (existingPillPath) {
      const afterIdx = existingPillPath[1] + 1;
      Editor.withoutNormalizing(editor, () => {
        Transforms.setNodes(editor, pillProps, { at: existingPillPath });
        if (prepend && Text.isText(editor.children?.[0]?.children?.[afterIdx])) {
          Transforms.insertText(editor, prepend, { at: { path: [0, afterIdx], offset: 0 } });
        }
      });
      selectAfterLeadingDirectSubagentPill(editor, opts?.caretOffsetAfterPill ?? 1);
      return;
    }
    if (!isEditorEmpty(editor)) {
      const leading = getLeadingPlainTextOfFirstParagraph(editor);
      const leadMatch = leading.match(/^\/(?:codex|cc|cursor|agy)(?:[ \t]+(?:--background|--bg))?[ \t]+/i);
      const removeLen = leadMatch ? leadMatch[0].length : 0;
      Editor.withoutNormalizing(editor, () => {
        if (existingSkillPath) {
          Transforms.removeNodes(editor, { at: existingSkillPath });
        }
        if (removeLen > 0) {
          Transforms.delete(editor, {
            at: {
              anchor: { path: [0, 0], offset: 0 },
              focus: { path: [0, 0], offset: removeLen },
            },
          });
        }
        if (prepend) {
          Transforms.insertText(editor, prepend, { at: { path: [0, 0], offset: 0 } });
        }
        Transforms.insertNodes(editor, pillNode, { at: [0, 0] });
      });
      selectAfterLeadingDirectSubagentPill(editor, opts?.caretOffsetAfterPill ?? 1);
      return;
    }
    // Editor was already cleared (e.g. post-clear HTTP 400): rebuild from fallbackPromptText.
    const fb = typeof opts?.fallbackPromptText === "string" ? opts.fallbackPromptText : prepend;
    const lines = fb.length === 0 ? [""] : fb.split("\n");
    const paras = lines.map((line, idx) =>
      idx === 0
        ? { type: "paragraph", children: [{ text: "" }, pillNode, { text: line }] }
        : { type: "paragraph", children: [{ text: line }] },
    );
    Transforms.deselect(editor);
    const childCount = editor.children.length;
    Editor.withoutNormalizing(editor, () => {
      for (let i = childCount - 1; i >= 0; i -= 1) {
        Transforms.removeNodes(editor, { at: [i] });
      }
      Transforms.insertNodes(editor, paras, { at: [0] });
    });
    selectAfterLeadingDirectSubagentPill(editor, opts?.caretOffsetAfterPill ?? 1);
    return;
  }

  if (typeof opts?.setPromptText === "string") {
    const lines = opts.setPromptText.length === 0 ? [""] : opts.setPromptText.split("\n");
    const paras = lines.map((line, idx) =>
      idx === 0
        ? { type: "paragraph", children: [{ text: "" }, pillNode, { text: line }] }
        : { type: "paragraph", children: [{ text: line }] },
    );
    Transforms.deselect(editor);
    const childCount = editor.children.length;
    Editor.withoutNormalizing(editor, () => {
      for (let i = childCount - 1; i >= 0; i -= 1) {
        Transforms.removeNodes(editor, { at: [i] });
      }
      Transforms.insertNodes(editor, paras, { at: [0] });
    });
    selectAfterLeadingDirectSubagentPill(editor, opts?.caretOffsetAfterPill ?? 0);
    return;
  }

  if (existingPillPath && (opts?.updateExistingPill || opts?.replacePillOnly)) {
    const afterRange = opts?.replaceAfterRange || null;
    Editor.withoutNormalizing(editor, () => {
      Transforms.setNodes(editor, pillProps, { at: existingPillPath });
      const afterIdx = existingPillPath[1] + 1;
      if (afterRange) {
        const afterNode = editor.children?.[0]?.children?.[afterIdx];
        if (Text.isText(afterNode)) {
          const curText = afterNode.text || "";
          const s = Math.max(0, Math.min(Number(afterRange.start) || 0, curText.length));
          const e = Math.max(s, Math.min(Number(afterRange.end) || 0, curText.length));
          const rep = typeof afterRange.text === "string" ? afterRange.text : "";
          if (e > s) {
            Transforms.delete(editor, {
              at: {
                anchor: { path: [0, afterIdx], offset: s },
                focus: { path: [0, afterIdx], offset: e },
              },
            });
          }
          if (rep) {
            Transforms.insertText(editor, rep, { at: { path: [0, afterIdx], offset: s } });
          }
          if (opts?.splitAfterReplacementToNextLine) {
            Transforms.splitNodes(editor, {
              at: { path: [0, afterIdx], offset: s + rep.length },
              always: true,
            });
            Transforms.setNodes(editor, { type: "paragraph" }, { at: [1] });
          }
        }
      }
      if (opts?.mergeNextLine && editor.children.length > 1) {
        Transforms.mergeNodes(editor, { at: [1] });
      }
    });
    if (typeof opts?.caretOffsetAfterPill === "number") {
      selectAfterLeadingDirectSubagentPill(editor, opts.caretOffsetAfterPill);
    } else if (afterRange) {
      const s = Math.max(0, Number(afterRange.start) || 0);
      const repLen = typeof afterRange.text === "string" ? afterRange.text.length : 0;
      selectAfterLeadingDirectSubagentPill(editor, s + repLen);
    }
    return;
  }

  const prevCaret = getFirstParagraphCaretOffset(editor);
  const leading = getLeadingPlainTextOfFirstParagraph(editor);
  const removeLen = Math.max(0, Math.min(Number(prefixEndOffset) || 0, leading.length));

  Editor.withoutNormalizing(editor, () => {
    if (existingPillPath) {
      Transforms.removeNodes(editor, { at: existingPillPath });
    } else if (existingSkillPath) {
      Transforms.removeNodes(editor, { at: existingSkillPath });
    }
    if (removeLen > 0) {
      Transforms.delete(editor, {
        at: {
          anchor: { path: [0, 0], offset: 0 },
          focus: { path: [0, 0], offset: removeLen },
        },
      });
    }
    Transforms.insertNodes(editor, pillNode, { at: [0, 0] });
  });

  let desiredCaret = 0;
  if (typeof opts?.caretOffsetAfterPill === "number") {
    desiredCaret = opts.caretOffsetAfterPill;
  } else if (opts?.preserveCaret && typeof prevCaret === "number" && prevCaret >= removeLen) {
    desiredCaret = prevCaret - removeLen;
  }
  selectAfterLeadingDirectSubagentPill(editor, desiredCaret);
}

function unwrapDirectSubagentPillToText(editor, replacementText = "", opts = {}) {
  let pillPath = null;
  for (const [node, path] of Node.children(editor, [0])) {
    if (Element.isElement(node) && node.type === "direct-subagent-pill") {
      pillPath = path;
      break;
    }
  }
  if (!pillPath) return;
  const rep = typeof replacementText === "string" ? replacementText : "";
  Editor.withoutNormalizing(editor, () => {
    Transforms.removeNodes(editor, { at: pillPath });
    if (rep) {
      Transforms.insertText(editor, rep, { at: { path: [0, 0], offset: 0 } });
      Transforms.select(editor, { path: [0, 0], offset: rep.length });
    } else if (opts?.caretAtStart) {
      Transforms.select(editor, Editor.start(editor, [0]));
    } else if (opts?.keepPrompt) {
      Transforms.select(editor, Editor.end(editor, []));
    } else {
      Transforms.select(editor, Editor.start(editor, [0]));
    }
  });
}

function removeRefByKey(editor, key) {
  const target = String(key || "");
  if (!target) return;
  const matches = [];
  for (const [node, path] of Node.descendants(editor)) {
    if (Element.isElement(node) && node.type === "ref-pill" && String(node.refKey || "") === target) {
      matches.push(path);
    }
  }
  for (let i = matches.length - 1; i >= 0; i--) {
    Transforms.removeNodes(editor, { at: matches[i] });
  }
}

// 取灰字锚点当前覆盖的 [start, end]；锚点已失效（两端都取不到）时返回 null。
function resolveDictationRange(editor, anchor) {
  let start = anchor.startRef.current;
  const end = anchor.endRef.current;
  // 自愈：空 composer 起听写时，首帧插入后 Slate 规范化会删掉前导空文本节点，
  // 使 startRef 失效为 null（endRef 仍指向听写文字末尾，有效）。此时用 end 反推
  // 重建 startRef——听写文字独占该文本节点，其 offset 0 即听写起点——而不是静默
  // 丢弃后续所有 dictationUpdate。
  if (!start && end) {
    try {
      anchor.startRef.unref();
    } catch {
      /* 已释放 */
    }
    start = { path: end.path, offset: 0 };
    anchor.startRef = Editor.pointRef(editor, start, { affinity: "backward" });
  }
  if (!start || !end) return null;
  return { anchor: start, focus: end };
}

/**
 * 灰字锚点是活的 Slate 节点，用户可以直接在上面改字。判定锚点内容是否已被用户手改过：
 * 回读锚点当前文本，与最近一帧 ASR 写进去的文本（anchor.written）不同即为改过。
 *
 * 一旦判定为「用户已改」就粘住（anchor.userEdited），此后这段归用户所有：后续 ASR 帧不再
 * 覆写它（见 dictationUpdate），转正/取消也不得抹掉用户的版本（见 dictationCommit /
 * dictationCancel）。否则用户改完的字会被停止听写前后到达的最终帧、或被会话侧那份过时的
 * lastText 覆盖掉。
 */
function isDictationEdited(editor, anchor) {
  if (anchor.userEdited) return true;
  const range = resolveDictationRange(editor, anchor);
  if (!range) return false;
  let current;
  try {
    current = Editor.string(editor, range);
  } catch {
    return false;
  }
  if (current === String(anchor.written || "")) return false;
  anchor.userEdited = true;
  return true;
}

function replaceDictationRange(editor, anchor, text, pending) {
  const range = resolveDictationRange(editor, anchor);
  if (!range) return;
  Editor.withoutNormalizing(editor, () => {
    Transforms.select(editor, range);
    if (Range.isExpanded(range)) Transforms.delete(editor);
    if (text) {
      Transforms.insertNodes(editor, pending ? { text, asrPending: true } : { text });
    }
    anchor.endRef.unref();
    const sel = editor.selection;
    const newEnd = sel ? Range.end(sel) : anchor.startRef.current;
    anchor.endRef = Editor.pointRef(editor, newEnd, { affinity: "forward" });
  });
  // 记下本次写进锚点的文本：下次回读若与它不符，说明中间被用户手改过。
  anchor.written = text;
}

// 听写结束后彻底清除 asrPending：既剥掉整篇残留的灰色叶子标记（含手动输入时从相邻听写文字
// 继承到的标记），也清掉待生效的 pending mark，避免随后手动输入继续变灰。
function clearAsrPendingMarks(editor) {
  const at = { anchor: Editor.start(editor, []), focus: Editor.end(editor, []) };
  if (Range.isExpanded(at)) {
    Editor.withoutNormalizing(editor, () => {
      Transforms.unsetNodes(editor, "asrPending", {
        at,
        match: (n) => Text.isText(n) && n.asrPending === true,
      });
    });
  }
  const marks = Editor.marks(editor);
  if (marks && marks.asrPending) {
    Editor.removeMark(editor, "asrPending");
  }
}

function releaseDictationAnchor(anchorRef) {
  const a = anchorRef.current;
  if (!a) return;
  try {
    a.startRef.unref();
    a.endRef.unref();
  } catch {
    /* 已释放 */
  }
  anchorRef.current = null;
}

function replaceEditorChildren(editor, paragraphNodes) {
  const frag =
    Array.isArray(paragraphNodes) && paragraphNodes.length > 0
      ? paragraphNodes.map((p) => JSON.parse(JSON.stringify(p)))
      : [{ type: "paragraph", children: [{ text: "" }] }];
  Transforms.deselect(editor);
  Editor.withoutNormalizing(editor, () => {
    while (editor.children.length > 0) {
      Transforms.removeNodes(editor, { at: [0] });
    }
    for (let i = 0; i < frag.length; i += 1) {
      Transforms.insertNodes(editor, frag[i], { at: [i] });
    }
  });
  Transforms.select(editor, Editor.end(editor, []));
}

function getEditableDomNode(editor, containerEl) {
  try {
    return ReactEditor.toDOMNode(editor, editor);
  } catch {
    return containerEl?.querySelector?.('[data-slate-editor="true"]') || null;
  }
}

/**
 * 挂在 <Slate> 内部、紧跟 <Editable> 后的零 DOM 同步探针：
 * - 普通打字时 pendingMeasureRef.current 为 false，O(1) 直接返回，不做任何同步布局读取；
 * - 仅在程序灌入/替换内容（草稿恢复、历史消息编辑、推荐/续写应用、粘贴、插入 pill 等）后，
 *   于 React 把新 Slate 节点提交到 DOM 的同一帧绘制前（useLayoutEffect）测量真实换行状态并
 *   通知宿主，确保首次绘制即为正确的单/多行布局且无单行闪屏。
 */
function SlateMultilineSync({ pendingMeasureRef, onSyncMeasure }) {
  useSlate();
  useLayoutEffect(() => {
    if (!pendingMeasureRef.current) return;
    pendingMeasureRef.current = false;
    onSyncMeasure();
  });
  return null;
}

const DefaultElement = (props) => {
  const { attributes, children } = props;
  return (
    <p
      {...attributes}
      style={{
        margin: 0,
        padding: 0,
        whiteSpace: "pre-wrap",
        wordBreak: "break-word",
      }}
    >
      {children}
    </p>
  );
};

const SkillPillElement = (props) => {
  const { attributes, children, element } = props;
  const isLocal = element.source === "local" && Boolean(String(element.device_id || "").trim());
  const deviceLabel = isLocal
    ? String(element.device_name || element.device_id || "").trim()
    : "";
  const titleText = isLocal
    ? `/${element.slug} @ ${deviceLabel} (${element.device_id})`
    : `/${element.slug}`;
  return (
    <span {...attributes}>
      <span
        contentEditable={false}
        className="composer-skill-token composer-skill-token--inline"
        data-slash-skill-source={element.source || undefined}
        data-slash-skill-device-id={isLocal ? element.device_id : undefined}
        title={titleText}
        style={{ userSelect: "none" }}
      >
        <svg
          className="composer-skill-token__icon"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z" />
        </svg>
        <span className="composer-skill-token__slug">/{element.slug}</span>
        {deviceLabel ? (
          <span className="composer-skill-token__device">· {deviceLabel}</span>
        ) : null}
      </span>
      {children}
    </span>
  );
};

const DirectSubagentPillElement = (props) => {
  const { attributes, children, element } = props;
  const pillMode = normalizeDirectSubagentPillMode(element);
  const hasDevice = Boolean(String(element.device_id || "").trim());
  const hasSession = pillMode === "start" || pillMode === "continue";
  const pillStage = hasDevice && hasSession ? "ready" : hasDevice ? "session" : "command";
  const devLabel = hasDevice
    ? (element.device_display_label || element.device_name || element.device_id || "")
    : "";
  const sessLabel = hasSession
    ? (element.session_label ||
        (pillMode === "start"
          ? (element.session_title ? `@new:${element.session_title}` : "@new")
          : `@${element.session_id || ""}`))
    : "";
  const titleParts = [
    element.command,
    devLabel ? `@${devLabel}` : "续接上一轮或输入 @ 指定设备",
    sessLabel,
    element.background ? "--background（后台异步）" : "前台执行",
    element.device_id ? `device_id: ${element.device_id}` : "",
    element.cwd ? `cwd: ${element.cwd}` : "",
  ].filter(Boolean);
  return (
    <span {...attributes}>
      <span
        contentEditable={false}
        className="composer-direct-token"
        data-direct-subagent-pill="true"
        data-direct-stage={pillStage}
        data-direct-complete={hasDevice && hasSession ? "true" : "false"}
        data-direct-command={element.command || ""}
        data-direct-device-id={element.device_id || ""}
        data-direct-mode={pillMode}
        data-direct-background={element.background ? "true" : "false"}
        title={titleParts.join(" · ")}
        style={{ userSelect: "none" }}
      >
        <span className="composer-direct-token__cmd">{element.command}</span>
        {devLabel ? (
          <>
            <span className="composer-direct-token__sep" aria-hidden="true">·</span>
            <span className="composer-direct-token__device">@{devLabel}</span>
          </>
        ) : null}
        {sessLabel ? (
          <>
            <span className="composer-direct-token__sep" aria-hidden="true">·</span>
            <span className="composer-direct-token__session">{sessLabel}</span>
          </>
        ) : null}
        {element.background ? (
          <span className="composer-direct-token__bg">--background</span>
        ) : null}
      </span>
      {children}
    </span>
  );
};

const RefPillElement = ComposerRefPill;

function renderElement(props) {
  switch (props.element.type) {
    case "skill-pill":
      return <SkillPillElement {...props} />;
    case "direct-subagent-pill":
      return <DirectSubagentPillElement {...props} />;
    case "ref-pill":
      return <RefPillElement {...props} />;
    default:
      return <DefaultElement {...props} />;
  }
}

function renderLeaf({ attributes, children, leaf }, recommendationPreview = false) {
  if (leaf.asrPending || recommendationPreview) {
    return (
      <span {...attributes} style={{ opacity: 0.5 }}>
        {children}
      </span>
    );
  }
  return <span {...attributes}>{children}</span>;
}

/**
 * 安全 focus：绕开 slate-dom 的异步重试崩栈。
 *
 * slate-dom 的 `DOMEditor.focus` 里有一段：`editor.operations` 未清空时不当场 focus，而是
 * `setTimeout(() => focus(editor, { retries: n-1 }), 10)` 排一次异步重试后 return。那次重试
 * 逃出调用处的 try/catch——若届时 `editor.selection` 指向一个尚未 commit 的 DOM 叶子
 * （典型：Command+R 重挂载面板 + 异步草稿 setPlainText 回灌的竞态：selection 已落在新文本
 * 节点上，但 React 还没把该叶子渲进 DOM），重试内部 `toDOMRange → toDOMNode` 会抛未捕获的
 * "Cannot resolve a DOM node from Slate node"。
 *
 * 对策：只在 `editor.operations` 已清空时才交给 ReactEditor.focus——此时 slate 走纯同步路径，
 * 绝不会再排那条异步重试，任何 toDOMNode 失败都被本函数的 try/catch 当场吞掉；operations 未清空
 * 则用 requestAnimationFrame 自行重试（带次数上限防死循环），把 focus 推迟到下一帧 React commit 后。
 */
function safeFocus(editor, attemptsLeft = 8) {
  // editor 根节点解析不到 DOM = 未挂载（含组件卸载后 rAF 回调命中）：直接放弃。
  try {
    ReactEditor.toDOMNode(editor, editor);
  } catch {
    return;
  }
  if (editor.operations.length > 0 && attemptsLeft > 0) {
    requestAnimationFrame(() => safeFocus(editor, attemptsLeft - 1));
    return;
  }
  try {
    ReactEditor.focus(editor);
  } catch {
    /* selection 尚未落到已挂载 DOM：本次放弃，后续 focus 触发边会补 */
  }
}

/** 中文等 IME 组合输入中：勿把 Enter 当成发送 / 勿强插换行（候选栏回车选字依赖默认行为） */
function isEventDuringImeComposition(reactKeyboardEvent, imeComposingRef) {
  const ne = reactKeyboardEvent.nativeEvent;
  if (imeComposingRef?.current) return true;
  if (typeof ne.isComposing === "boolean" && ne.isComposing) return true;
  if (ne.keyCode === 229) return true;
  if (reactKeyboardEvent.key === "Process") return true;
  return false;
}

const MiniSlateComposer = forwardRef(function MiniSlateComposer(
  { disabled = false, placeholder = "", onChange, onMultilineChange, onSend, onKeyDown: onKeyDownProp, onPasteText, onDropTabRef, recommendationPreview = false, plainTextOnly = false },
  ref,
) {
  const editor = useMemo(() => withInlinesAndVoids(withReact(withHistory(createEditor()))), []);
  const editableContainerRef = useRef(null);
  const imeComposingRef = useRef(false);
  const [initialValue] = useState(() => EMPTY_VALUE);
  const dictationAnchorRef = useRef(null);
  const composerDropIdRef = useRef(`composer-drop-${composerDropInstanceSeq++}`);
  const dropPointRef = useRef(null);
  const [dropCaretRect, setDropCaretRect] = useState(null);

  const clearDropCaret = useCallback(() => {
    dropPointRef.current = null;
    setDropCaretRect(null);
  }, []);

  useEffect(() => {
    const id = composerDropIdRef.current;
    return () => {
      tabDragSession.deactivateComposer(id);
    };
  }, []);

  const canAcceptTabDrop = !disabled && !plainTextOnly && typeof onDropTabRef === "function";

  const resolveDropHost = useCallback((el) => {
    const base = el || editableContainerRef.current;
    return base?.closest?.(".composer-pill") || base || null;
  }, []);

  const handleTabDragOver = useCallback(
    (e, containerEl = null) => {
      if (!canAcceptTabDrop || !tabDragSession.canDropIntoComposer()) return false;
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) {
        try {
          e.dataTransfer.dropEffect = "copy";
        } catch {
          /* ignore read-only DataTransfer */
        }
      }
      const fieldEl = editableContainerRef.current;
      let editableEl = null;
      try {
        editableEl = ReactEditor.toDOMNode(editor, editor);
      } catch {
        editableEl = fieldEl;
      }
      if (!editableEl || !fieldEl) return true;
      const point = resolveComposerDropPoint(editor, ReactEditor, editableEl, e.clientX, e.clientY);
      if (!point) return true;
      dropPointRef.current = point;
      const rect = measureComposerDropCaret(editor, ReactEditor, editableEl, fieldEl, point);
      tabDragSession.activateComposer(composerDropIdRef.current, {
        containerEl: resolveDropHost(containerEl || fieldEl),
        onForceClear: clearDropCaret,
      });
      setDropCaretRect((prev) =>
        prev && rect && prev.left === rect.left && prev.top === rect.top && prev.height === rect.height
          ? prev
          : rect,
      );
      return true;
    },
    [canAcceptTabDrop, editor, clearDropCaret, resolveDropHost],
  );

  const handleTabDragLeave = useCallback(
    (e, containerEl = null) => {
      const host = resolveDropHost(containerEl || e?.currentTarget);
      const rt = e?.relatedTarget;
      if (rt && host && typeof host.contains === "function" && host.contains(rt)) return;
      tabDragSession.deactivateComposer(composerDropIdRef.current);
    },
    [resolveDropHost],
  );

  const isKnownTabDragEvent = useCallback((e) => {
    const types = e?.dataTransfer?.types;
    if (!types) return false;
    const list = Array.from(types);
    return Object.values(TAB_DRAG_MIMES).some((m) => list.includes(m));
  }, []);

  const handleTabDrop = useCallback(
    (e) => {
      if (!canAcceptTabDrop || !tabDragSession.canDropIntoComposer()) {
        if (isKnownTabDragEvent(e)) {
          e.preventDefault();
          return true;
        }
        return false;
      }
      e.preventDefault();
      e.stopPropagation();
      let editableEl = null;
      try {
        editableEl = ReactEditor.toDOMNode(editor, editor);
      } catch {
        editableEl = editableContainerRef.current;
      }
      const point =
        dropPointRef.current ||
        (editableEl ? resolveComposerDropPoint(editor, ReactEditor, editableEl, e.clientX, e.clientY) : null);
      const refDescriptor = tabDragSession.consumeForComposer(composerDropIdRef.current);
      clearDropCaret();
      if (!refDescriptor) return true;
      if (point) {
        try {
          Transforms.select(editor, point);
        } catch {
          /* fallback to current selection / end inside insertRefPillAtSelection */
        }
      }
      onDropTabRef(refDescriptor);
      return true;
    },
    [canAcceptTabDrop, editor, clearDropCaret, onDropTabRef, isKnownTabDragEvent],
  );

  const updatePointerTabDropCaret = useCallback(
    (clientX, clientY) => {
      if (!canAcceptTabDrop) {
        clearDropCaret();
        return false;
      }
      const fieldEl = editableContainerRef.current;
      const host = resolveDropHost(fieldEl);
      if (!host || !fieldEl || !Number.isFinite(Number(clientX)) || !Number.isFinite(Number(clientY))) {
        clearDropCaret();
        return false;
      }
      const rect = host.getBoundingClientRect();
      const insideComposer =
        clientX >= rect.left &&
        clientX <= rect.right &&
        clientY >= rect.top &&
        clientY <= rect.bottom;
      if (!insideComposer) {
        clearDropCaret();
        return false;
      }
      let editableEl = null;
      try {
        editableEl = ReactEditor.toDOMNode(editor, editor);
      } catch {
        editableEl = fieldEl;
      }
      if (!editableEl) {
        clearDropCaret();
        return true;
      }
      const point = resolveComposerDropPoint(editor, ReactEditor, editableEl, clientX, clientY);
      if (!point) return true;
      dropPointRef.current = point;
      const caretRect = measureComposerDropCaret(editor, ReactEditor, editableEl, fieldEl, point);
      setDropCaretRect((prev) =>
        prev && caretRect && prev.left === caretRect.left && prev.top === caretRect.top && prev.height === caretRect.height
          ? prev
          : caretRect,
      );
      return true;
    },
    [canAcceptTabDrop, editor, clearDropCaret, resolveDropHost],
  );

  const commitPointerTabDrop = useCallback(
    (refDescriptor, clientPoint = null) => {
      if (!canAcceptTabDrop || !refDescriptor) {
        clearDropCaret();
        return false;
      }
      let point = dropPointRef.current;
      if (!point && clientPoint && Number.isFinite(Number(clientPoint.x)) && Number.isFinite(Number(clientPoint.y))) {
        const fieldEl = editableContainerRef.current;
        const host = resolveDropHost(fieldEl);
        if (host && fieldEl) {
          const rect = host.getBoundingClientRect();
          if (
            clientPoint.x >= rect.left &&
            clientPoint.x <= rect.right &&
            clientPoint.y >= rect.top &&
            clientPoint.y <= rect.bottom
          ) {
            let editableEl = null;
            try {
              editableEl = ReactEditor.toDOMNode(editor, editor);
            } catch {
              editableEl = fieldEl;
            }
            if (editableEl) {
              point = resolveComposerDropPoint(editor, ReactEditor, editableEl, clientPoint.x, clientPoint.y);
            }
          }
        }
      }
      clearDropCaret();
      if (point) {
        try {
          Transforms.select(editor, point);
        } catch {
          /* fallback to current selection / end inside insertRefPillAtSelection */
        }
      }
      onDropTabRef(refDescriptor);
      requestAnimationFrame(() => safeFocus(editor));
      return true;
    },
    [canAcceptTabDrop, editor, clearDropCaret, resolveDropHost, onDropTabRef],
  );

  /**
   * isMultiline 由 ResizeObserver 缓存，reportChange（每键都调）只读这个 ref，不再每键做
   * getComputedStyle+scrollHeight 的强制同步布局读取——那是原先在打字机时最可疑的每键 layout
   * thrashing 来源，慢机器上尤其明显（forced reflow 代价随整页 DOM 规模放大）。ResizeObserver
   * 回调本身发生在浏览器已完成布局之后，读同一批属性不再触发额外重排；当换行状态变化（打字折行、
   * 窗口 resize、异步引用 pill 变宽、面板从隐藏切回可见、字体加载重排）时必须主动推送给宿主，
   * 而不能只写缓存等下一次按键。
   * null = 尚未取得有效可见排版测量（挂载首帧、容器隐藏或整篇内容刚替换尚未提交 DOM）。
   */
  const isMultilineRef = useRef(null);
  const lastReportedMultilineRef = useRef(false);
  const pendingLayoutMeasureRef = useRef(false);
  const replaceEpochRef = useRef(0);
  const onMultilineChangeRef = useRef(onMultilineChange);
  onMultilineChangeRef.current = onMultilineChange;

  const changeRef = useRef(() => {});
  const syncMultilineRef = useRef(() => null);
  const [refNotice, setRefNotice] = useState('');
  const refLifecycle = useMemo(() => createComposerRefLifecycle(editor, {
    insert: (ref) => {
      pendingLayoutMeasureRef.current = true;
      insertRefPillAtSelection(editor, ref);
    },
    changed: () => {
      pendingLayoutMeasureRef.current = true;
      changeRef.current();
    },
    notify: setRefNotice,
  }), [editor]);
  useEffect(() => () => refLifecycle.cancelAll(), [refLifecycle]);
  useEffect(() => {
    if (!refNotice) return undefined;
    const timer = setTimeout(() => setRefNotice(''), 4000);
    return () => clearTimeout(timer);
  }, [refNotice]);

  const emitLayoutMultiline = useCallback(
    (nextIsMultiline) => {
      const normalized = Boolean(nextIsMultiline);
      if (lastReportedMultilineRef.current === normalized) return;
      lastReportedMultilineRef.current = normalized;
      if (typeof onMultilineChangeRef.current === "function") {
        onMultilineChangeRef.current(normalized);
        return;
      }
      if (typeof onChange !== "function") return;
      const empty = isEditorEmpty(editor);
      const text = extractTextFromValue(editor.children);
      const skillSlug = extractSkillSlug(editor);
      const directSubagentPill = extractDirectSubagentPill(editor);
      const directSubagentPrompt = directSubagentPill ? extractDirectSubagentPrompt(editor) : "";
      const firstParagraphCaretOffset = getFirstParagraphCaretOffset(editor);
      const refKeys = extractRefKeys(editor);
      onChange({
        text,
        skillSlug,
        directSubagentPill,
        directSubagentPrompt,
        firstParagraphCaretOffset,
        refKeys,
        document: editor.children,
        pendingRefCount: pendingRefCount(editor),
        isMultiline: empty ? false : normalized,
        isEmpty: empty,
        isComposing: imeComposingRef.current,
        replaceEpoch: replaceEpochRef.current,
      });
    },
    [editor, onChange],
  );

  const syncMultilineFromDom = useCallback(
    (observerEntry = null) => {
      const empty = isEditorEmpty(editor);
      if (empty) {
        isMultilineRef.current = false;
        emitLayoutMultiline(false);
        return false;
      }
      if (hasMultipleSlateParagraphs(editor.children)) {
        isMultilineRef.current = true;
        emitLayoutMultiline(true);
        return true;
      }
      const containerEl = editableContainerRef.current;
      const editableEl = getEditableDomNode(editor, containerEl);
      const measured = measureComposerMultilineFromDom(containerEl, editableEl, observerEntry);
      if (measured === null) return null;
      isMultilineRef.current = measured;
      emitLayoutMultiline(measured);
      return measured;
    },
    [editor, emitLayoutMultiline],
  );
  syncMultilineRef.current = syncMultilineFromDom;

  useEffect(() => {
    const containerEl = editableContainerRef.current;
    if (!containerEl || typeof ResizeObserver === "undefined") return undefined;
    const editableEl = getEditableDomNode(editor, containerEl);
    const ro = new ResizeObserver((entries) => {
      if (!entries || entries.length === 0) return;
      const currentEditable = getEditableDomNode(editor, containerEl);
      const preferredEntry =
        (currentEditable && entries.find((entry) => entry.target === currentEditable)) ||
        entries[entries.length - 1];
      syncMultilineRef.current(preferredEntry);
    });
    ro.observe(containerEl);
    if (editableEl && editableEl !== containerEl) {
      ro.observe(editableEl);
    }
    return () => ro.disconnect();
  }, [editor]);

  useEffect(() => {
    const fontSet = typeof document !== "undefined" ? document.fonts : null;
    if (!fontSet) return undefined;
    let cancelled = false;
    const handleFontsSettled = () => {
      if (cancelled) return;
      syncMultilineRef.current(null);
    };
    if (typeof fontSet.addEventListener === "function") {
      fontSet.addEventListener("loadingdone", handleFontsSettled);
    }
    if (fontSet.ready && typeof fontSet.ready.then === "function") {
      fontSet.ready.then(handleFontsSettled).catch(() => {});
    }
    return () => {
      cancelled = true;
      if (typeof fontSet.removeEventListener === "function") {
        fontSet.removeEventListener("loadingdone", handleFontsSettled);
      }
    };
  }, []);

  const reportChange = useCallback(() => {
    // 诊断计数器（O(1)，enabled=false 时内部也只是两次自增，见 composerPerfDebug.js）：实测
    // "IME 组合期间我们的状态更新触发了几次"，不靠代码读出来的猜测。
    noteComposerOnChange(imeComposingRef.current);
    refLifecycle.reconcile();
    const empty = isEditorEmpty(editor);
    // 同步维护 DOM 属性供全局快捷键（如 Cmd/Ctrl+Backspace）零重渲染读取当前真实空/非空状态
    editableContainerRef.current?.setAttribute?.("data-composer-empty", empty ? "true" : "false");
    if (empty) {
      isMultilineRef.current = false;
    }
    if (typeof onChange !== "function") return;
    const text = extractTextFromValue(editor.children);
    const skillTarget = extractSkillTarget(editor);
    const skillSlug = skillTarget?.slug || null;
    const directSubagentPill = extractDirectSubagentPill(editor);
    const directSubagentPrompt = directSubagentPill ? extractDirectSubagentPrompt(editor) : "";
    const firstParagraphCaretOffset = getFirstParagraphCaretOffset(editor);
    const refKeys = extractRefKeys(editor);
    let isMultiline;
    if (empty) {
      isMultiline = false;
    } else if (hasMultipleSlateParagraphs(editor.children)) {
      isMultiline = true;
      isMultilineRef.current = true;
    } else if (isMultilineRef.current !== null) {
      isMultiline = isMultilineRef.current;
    } else if (pendingLayoutMeasureRef.current) {
      // 新灌入的整篇内容尚未 commit 到 DOM，勿拿旧 DOM 测量；交由同帧 SlateMultilineSync useLayoutEffect 绘制前同步测量。
      isMultiline = false;
    } else {
      const containerEl = editableContainerRef.current;
      const measured = measureComposerMultilineFromDom(containerEl, getEditableDomNode(editor, containerEl));
      if (measured !== null) isMultilineRef.current = measured;
      isMultiline = Boolean(measured);
    }
    lastReportedMultilineRef.current = isMultiline;
    onChange({
      text,
      skillSlug,
      skillTarget,
      directSubagentPill,
      directSubagentPrompt,
      firstParagraphCaretOffset,
      refKeys,
      document: editor.children,
      pendingRefCount: pendingRefCount(editor),
      isMultiline,
      isEmpty: empty,
      isComposing: imeComposingRef.current,
      replaceEpoch: replaceEpochRef.current,
    });
  }, [editor, onChange, refLifecycle]);
  changeRef.current = reportChange;

  const replaceDocumentAndReport = useCallback(
    (paragraphNodes) => {
      replaceEpochRef.current += 1;
      isMultilineRef.current = null;
      pendingLayoutMeasureRef.current = true;
      replaceEditorChildren(editor, paragraphNodes);
      reportChange();
    },
    [editor, reportChange],
  );

  useEffect(() => {
    reportChange();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      focus: () => {
        try {
          const node = ReactEditor.toDOMNode(editor, editor);
          if (document.hasFocus?.() && node.contains(document.activeElement)) return;
        } catch {}
        safeFocus(editor);
        try {
          const node = ReactEditor.toDOMNode(editor, editor);
          // A different native view (CoBrowser WebContentsView) can leave Slate's focused flag stale.
          if (!node.contains(document.activeElement)) node.focus({ preventScroll: true });
        } catch {}
      },
      focusUnlessFocused: (isCurrent = () => true) => {
        const focus = (attempts = 8) => {
          if (!isCurrent() || ReactEditor.isComposing(editor) || ReactEditor.isReadOnly(editor)) return;
          try {
            const node = ReactEditor.toDOMNode(editor, editor);
            if (node.contains(document.activeElement)) return;
            if (editor.operations.length) {
              if (attempts > 0) requestAnimationFrame(() => focus(attempts - 1));
              return;
            }
            ReactEditor.focus(editor);
            // A different native view can leave Slate's focused flag stale.
            if (!node.contains(document.activeElement)) node.focus({ preventScroll: true });
          } catch { /* Composer was unmounted. */ }
        };
        focus();
      },
      isEmpty: () => isEditorEmpty(editor),
      isComposing: () => imeComposingRef.current,
      isCaretAtEnd: () => {
        if (!editor.selection || !Range.isCollapsed(editor.selection)) return false;
        try {
          return Point.equals(editor.selection.focus, Editor.end(editor, []));
        } catch {
          return false;
        }
      },
      getText: () => extractTextFromValue(editor.children),
      getDocumentSnapshot: () => JSON.parse(JSON.stringify(editor.children || EMPTY_VALUE)),
      getSkillSlug: () => extractSkillSlug(editor),
      getSkillTarget: () => extractSkillTarget(editor),
      getDirectSubagentPill: () => extractDirectSubagentPill(editor),
      getDirectSubagentPrompt: () => extractDirectSubagentPrompt(editor),
      getRefKeys: () => extractRefKeys(editor),
      hasPendingRefs: () => pendingRefCount(editor) > 0,
      beginRefPill: refLifecycle.begin,
      cancelPendingRefs: () => { refLifecycle.cancelAll(); reportChange(); },
      clear: () => {
        refLifecycle.cancelAll();
        pendingLayoutMeasureRef.current = false;
        isMultilineRef.current = false;
        clearEditor(editor);
        reportChange();
      },
      syncMultilineLayout: () => syncMultilineFromDom(null),
      /** 纯文本灌入（草稿恢复用）：按 \n 拆段，不解析 skill / ref pill，保持纯文本结构。 */
      setPlainText: (text) => {
        const str = typeof text === "string" ? text : "";
        const lines = str.length === 0 ? [""] : str.split("\n");
        const paras = lines.map((line) => ({
          type: "paragraph",
          children: [{ text: line }],
        }));
        replaceDocumentAndReport(paras);
      },
      /** 应用/回退草稿续写快照：保留全部既有段落、skill-pill 与已就绪 ref-pill，光标留在末尾。 */
      applyContinuationDocument: (document) => {
        const next = Array.isArray(document) && document.length > 0
          ? document
          : [{ type: "paragraph", children: [{ text: "" }] }];
        replaceDocumentAndReport(next);
      },
      /** 恢复版本化草稿；调用方已完成节点白名单校验。 */
      setDraftDocument: (document) => {
        const next = Array.isArray(document) && document.length > 0
          ? document
          : [{ type: "paragraph", children: [{ text: "" }] }];
        refLifecycle.cancelAll();
        replaceDocumentAndReport(next);
      },
      insertRefPill: (refData) => {
        pendingLayoutMeasureRef.current = true;
        refLifecycle.begin(refData)?.resolve(refData);
      },
      removeRefByKey: (key) => {
        pendingLayoutMeasureRef.current = true;
        removeRefByKey(editor, key);
        reportChange();
      },
      insertSkillPillFromSlash: (slug) => {
        pendingLayoutMeasureRef.current = true;
        insertSkillPillFromSlash(editor, slug);
        reportChange();
      },
      clearSkillPill: () => {
        pendingLayoutMeasureRef.current = true;
        clearSkillPill(editor);
        reportChange();
      },
      replaceFirstParagraphRange: (startOffset, endOffset, replacementText) => {
        pendingLayoutMeasureRef.current = true;
        replaceFirstParagraphRange(editor, startOffset, endOffset, replacementText);
        reportChange();
      },
      collapsePrefixToDirectSubagentPill: (prefixEndOffset, pillData, opts) => {
        if (opts?.skipIfComposing && imeComposingRef.current) return;
        pendingLayoutMeasureRef.current = true;
        collapsePrefixToDirectSubagentPill(editor, prefixEndOffset, pillData, opts);
        reportChange();
      },
      unwrapDirectSubagentPillToText: (replacementText, opts) => {
        pendingLayoutMeasureRef.current = true;
        unwrapDirectSubagentPillToText(editor, replacementText, opts);
        reportChange();
      },
      setTextWithFirstParagraphCaret: (text, caretOffset) => {
        const str = typeof text === "string" ? text : "";
        const lines = str.length === 0 ? [""] : str.split("\n");
        const paras = lines.map((line) => ({
          type: "paragraph",
          children: [{ text: line }],
        }));
        replaceEpochRef.current += 1;
        isMultilineRef.current = null;
        pendingLayoutMeasureRef.current = true;
        replaceEditorChildren(editor, paras);
        const maxOff = (lines[0] || "").length;
        const clamped = Math.max(0, Math.min(Number(caretOffset) || 0, maxOff));
        try {
          Transforms.select(editor, { path: [0, 0], offset: clamped });
        } catch {
          /* ignore */
        }
        reportChange();
      },
      dictationBegin: () => {
        safeFocus(editor);
        if (!editor.selection) {
          Transforms.select(editor, Editor.end(editor, []));
        } else if (Range.isExpanded(editor.selection)) {
          Transforms.collapse(editor, { edge: "end" });
        }
        releaseDictationAnchor(dictationAnchorRef);
        const pt = Range.start(editor.selection);
        dictationAnchorRef.current = {
          startRef: Editor.pointRef(editor, pt, { affinity: "backward" }),
          endRef: Editor.pointRef(editor, pt, { affinity: "forward" }),
          written: "",
          userEdited: false,
        };
      },
      dictationUpdate: (text) => {
        const anchor = dictationAnchorRef.current;
        if (!anchor) return;
        // 用户已经在这段灰字上手打过：这段归他，后续识别帧（含停止听写后到达的最终帧）不再覆写。
        if (isDictationEdited(editor, anchor)) return;
        pendingLayoutMeasureRef.current = true;
        replaceDictationRange(editor, anchor, String(text || ""), true);
      },
      dictationCommit: (text) => {
        const anchor = dictationAnchorRef.current;
        if (!anchor) return;
        // 用户改过就原地转正（锚点里那段本身就是他改后的内容，只需剥掉灰色标记），
        // 不能拿会话侧的 text 覆盖回去；没改过才按传入文本落定（最终帧常修正在途结果）。
        pendingLayoutMeasureRef.current = true;
        if (!isDictationEdited(editor, anchor)) {
          replaceDictationRange(editor, anchor, String(text || ""), false);
        }
        releaseDictationAnchor(dictationAnchorRef);
        clearAsrPendingMarks(editor);
        reportChange();
      },
      dictationCancel: () => {
        const anchor = dictationAnchorRef.current;
        if (!anchor) return;
        // 丢弃在途灰字；但用户手改过的内容是他自己打的字，不跟着一起抹掉，原地转正保留。
        pendingLayoutMeasureRef.current = true;
        if (!isDictationEdited(editor, anchor)) {
          replaceDictationRange(editor, anchor, "", false);
        }
        releaseDictationAnchor(dictationAnchorRef);
        clearAsrPendingMarks(editor);
        reportChange();
      },
      hydrateWithUserMessageContent: (content, flopsRefs, options) => {
        safeFocus(editor);
        const doc = buildSlateDocumentFromUserMessageContent(content, flopsRefs, options);
        replaceDocumentAndReport(doc);
      },
      handleTabDragOver,
      handleTabDragLeave,
      handleTabDrop,
      updatePointerTabDropCaret,
      clearPointerTabDropCaret: clearDropCaret,
      commitPointerTabDrop,
    }),
    [editor, reportChange, replaceDocumentAndReport, syncMultilineFromDom, refLifecycle, handleTabDragOver, handleTabDragLeave, handleTabDrop, updatePointerTabDropCaret, clearDropCaret, commitPointerTabDrop],
  );

  const onSlateChange = useCallback(() => {
    reportChange();
  }, [reportChange]);

  const handlePaste = useCallback(
    (e) => {
      // 只看纯文本：剪贴板里若有图片/文件，交给 chat-body-main 的 onPaste 处理附件流程；
      // 也避免把图文混合的 HTML paste 误吞为 URL。
      const cd = e.clipboardData;
      if (!cd) return;
      if (plainTextOnly) {
        pendingLayoutMeasureRef.current = true;
        e.preventDefault();
        editor.insertTextData(cd);
        return;
      }
      const files = cd.files;
      if (files && files.length > 0) return;
      const text = cd.getData?.("text/plain") || "";
      if (!text) return;
      pendingLayoutMeasureRef.current = true;
      const consumed = onPasteText?.(text, e);
      if (consumed) e.preventDefault();
      else if (hasForeignSlateFragment(cd)) {
        // The composer accepts paragraphs and its own pills, not FlowDoc's block
        // schema. Slate otherwise prefers x-slate-fragment over text/plain.
        e.preventDefault();
        editor.insertTextData(cd);
      }
    },
    [editor, onPasteText, plainTextOnly],
  );

  const handleKeyDown = useCallback(
    (e) => {
      const duringImeComposition = isEventDuringImeComposition(e, imeComposingRef);
      if (!duringImeComposition && typeof onKeyDownProp === "function") {
        onKeyDownProp(e);
        if (e.defaultPrevented) return;
      }

      if (e.key === "Enter" && !e.shiftKey) {
        if (duringImeComposition) return;
        e.preventDefault();
        if (typeof onSend === "function") onSend();
        return;
      }
      if (e.key === "Enter" && e.shiftKey) {
        if (duringImeComposition) return;
        e.preventDefault();
        clampSelectionAfterLeadingDirectPill(editor);
        Transforms.splitNodes(editor, { always: true });
        Transforms.setNodes(editor, { type: "paragraph" });
      }
    },
    [editor, onKeyDownProp, onSend],
  );

  const renderComposerLeaf = useCallback(props => renderLeaf(props, recommendationPreview), [recommendationPreview]);

  return (
    <Slate editor={editor} initialValue={initialValue} onChange={onSlateChange}>
      {refNotice ? <div className="composer-ref-notice" role="status">{refNotice}</div> : null}
      <div
        ref={editableContainerRef}
        className="composer-field composer-field--slate"
        data-composer-empty={isEditorEmpty(editor) ? "true" : "false"}
        onDragOver={(e) => handleTabDragOver(e, editableContainerRef.current)}
        onDragLeave={(e) => handleTabDragLeave(e, editableContainerRef.current)}
        onDrop={handleTabDrop}
      >
        <Editable
          readOnly={disabled}
          placeholder={placeholder}
          renderElement={renderElement}
          renderLeaf={renderComposerLeaf}
          onCompositionStart={() => {
            imeComposingRef.current = true;
            reportImeComposing(true);
          }}
          onCompositionEnd={() => {
            imeComposingRef.current = false;
            reportImeComposing(false);
            changeRef.current();
            queueMicrotask(() => {
              if (!imeComposingRef.current) changeRef.current();
            });
          }}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          onDragOver={(e) => handleTabDragOver(e, editableContainerRef.current)}
          onDrop={handleTabDrop}
          spellCheck={false}
          autoCorrect="off"
          suppressContentEditableWarning
          style={{ outline: "none", minHeight: 24, lineHeight: "22px" }}
        />
        <SlateMultilineSync
          pendingMeasureRef={pendingLayoutMeasureRef}
          onSyncMeasure={syncMultilineFromDom}
        />
        {dropCaretRect ? (
          <span
            className="composer-drop-caret"
            data-composer-drop-caret="true"
            style={{
              left: dropCaretRect.left,
              top: dropCaretRect.top,
              height: dropCaretRect.height,
            }}
            aria-hidden="true"
          />
        ) : null}
      </div>
    </Slate>
  );
});

export default MiniSlateComposer;
