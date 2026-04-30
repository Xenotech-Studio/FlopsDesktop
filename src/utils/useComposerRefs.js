import { useCallback, useRef, useState } from "react";
import { truncateMentionTitle, formatMentionLineRange } from "./chatRefs.js";

/**
 * 桌面 composer 的 flops_refs 状态机：
 * - pendingRefs：UI 用 chip 行展示
 * - refDataMapRef：完整 RefData，发送时按顺序回填
 * - 插入 ref 时把 mention_text 写进 textarea：
 *   传 getTextareaEl 时按光标位置插；不传或返回 null 时追加到末尾
 *
 * 三个 composer 站点（ChatConversationPanel / AppStreamMirror / ChatTab 欢迎页）
 * 共享同一份 hook 实现；hook 实例数与发送源数一致：
 * - ChatConversationPanel：每个会话一个
 * - 欢迎页 + AppStreamMirror：共用 index.js 顶层一个（与 messageInput 同生命周期）
 */
export function useComposerRefs({ setTextValue, getTextareaEl } = {}) {
  const refDataByKeyRef = useRef(new Map());
  const [pendingRefs, setPendingRefs] = useState([]);

  const insertMention = useCallback(
    (mt) => {
      if (!mt || typeof setTextValue !== "function") return;
      setTextValue((prev) => {
        const el = typeof getTextareaEl === "function" ? getTextareaEl() : null;
        const p = String(prev || "");
        const start = el && typeof el.selectionStart === "number" ? el.selectionStart : p.length;
        const end = el && typeof el.selectionEnd === "number" ? el.selectionEnd : p.length;
        const ins = `${mt} `;
        return p.slice(0, start) + ins + p.slice(end);
      });
    },
    [setTextValue, getTextareaEl],
  );

  const register = useCallback(
    (fullRecord) => {
      if (!fullRecord || typeof fullRecord !== "object") return;
      const key = String(fullRecord.key || "").trim();
      if (!key) return;
      refDataByKeyRef.current.set(key, fullRecord);
      const mt = typeof fullRecord.mention_text === "string" ? fullRecord.mention_text : "";
      const label = mt.startsWith("@") ? mt.slice(1) : mt;
      const isPointer = !String(fullRecord.content_md || "").trim();
      const n =
        typeof fullRecord.char_count === "number"
          ? fullRecord.char_count
          : String(fullRecord.content_md || "").length;
      const subtitle = isPointer ? "按需阅读" : `${n} 字`;
      setPendingRefs((prev) => [
        ...prev.filter((x) => x.key !== key),
        { key, label, subtitle, isPointer },
      ]);
      insertMention(mt);
    },
    [insertMention],
  );

  const pickFlowDocRef = useCallback(
    ({ docId, title }) => {
      const id = String(docId || "").trim();
      if (!id) return;
      const name = String(title || "").trim() || id;
      register({
        key: `flowdoc_full:${id}`,
        kind: "flowdoc_full",
        title: name,
        content_md: "",
        char_count: 0,
        captured_at: Math.floor(Date.now() / 1000),
        source: { doc_id: id },
        mention_text: `@${truncateMentionTitle(name)}`,
      });
    },
    [register],
  );

  const pickSelectionAsChatRef = useCallback(
    (payload) => {
      const { docId, title, selectionMd, lineStart, lineEnd } = payload || {};
      const id = typeof docId === "string" ? docId.trim() : "";
      const md = typeof selectionMd === "string" ? selectionMd : "";
      if (!id || !md.trim()) return;
      const titleStr = String(title || id);
      const titleShort = truncateMentionTitle(titleStr);
      const lineSuffix = formatMentionLineRange(lineStart, lineEnd);
      const mention = lineSuffix ? `@${titleShort} ${lineSuffix}` : `@${titleShort}·摘录`;
      const head = md.slice(0, 24).replace(/\s+/g, " ");
      const lineKey = lineSuffix ? lineSuffix.slice(1, -1) : "noLine";
      const key = `flowdoc_selection:${id}:${lineKey}:${md.length}:${head}`;
      register({
        key,
        kind: "flowdoc_selection",
        title: titleStr,
        content_md: md,
        char_count: md.length,
        captured_at: Math.floor(Date.now() / 1000),
        source: {
          doc_id: id,
          ...(Number.isInteger(lineStart) && lineStart > 0 ? { line_start: lineStart } : {}),
          ...(Number.isInteger(lineEnd) && lineEnd > 0 ? { line_end: lineEnd } : {}),
        },
        mention_text: mention,
      });
    },
    [register],
  );

  const removeRef = useCallback(
    (key) => {
      const data = refDataByKeyRef.current.get(key);
      refDataByKeyRef.current.delete(key);
      setPendingRefs((prev) => prev.filter((x) => x.key !== key));
      if (data && typeof data.mention_text === "string" && data.mention_text && typeof setTextValue === "function") {
        const mt = data.mention_text;
        setTextValue((prev) => {
          const p = String(prev || "");
          const idx = p.indexOf(mt);
          if (idx === -1) return p;
          let end = idx + mt.length;
          if (end < p.length && p[end] === " ") end += 1;
          return p.slice(0, idx) + p.slice(end);
        });
      }
    },
    [setTextValue],
  );

  const clear = useCallback(() => {
    refDataByKeyRef.current = new Map();
    setPendingRefs([]);
  }, []);

  /**
   * 发送时调用：返回当前 pendingRefs 顺序的完整 RefData 数组。
   * 当 currentText 非空时，仅保留 mention_text 仍出现在文本里的（用户删了 mention 就不该再发该 ref）。
   * currentText 为空时全部保留（refs-only 发送场景）。
   */
  const snapshot = useCallback(
    (currentText) => {
      const text = String(currentText || "");
      return pendingRefs
        .map((x) => refDataByKeyRef.current.get(x.key))
        .filter((r) => r && (!text.trim() || text.includes(r.mention_text)));
    },
    [pendingRefs],
  );

  return { pendingRefs, pickFlowDocRef, pickSelectionAsChatRef, removeRef, clear, snapshot };
}
