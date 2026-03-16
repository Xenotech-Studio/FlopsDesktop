/** 将 [start_doc_recording, text..., stop_doc_recording] 合并为一个 document_block；未结束时也合并为一条（in_progress） */
export function mergeDocumentBlocks(blocks) {
  if (!blocks || blocks.length === 0) return blocks;
  const out = [];
  let i = 0;
  while (i < blocks.length) {
    const b = blocks[i];
    if (b.type === "tool" && b.tool_name === "start_doc_recording") {
      const startBlock = b;
      let docId = null;
      try {
        const res = startBlock.result && typeof startBlock.result === "object" ? startBlock.result : {};
        docId = res.doc_id || null;
      } catch (_) {}
      const textParts = [];
      let j = i + 1;
      let endBlock = null;
      while (j < blocks.length) {
        const next = blocks[j];
        if (next.type === "text") {
          textParts.push(next.content || "");
          j++;
        } else if (next.type === "tool" && next.tool_name === "stop_doc_recording") {
          endBlock = next;
          j++;
          break;
        } else {
          break;
        }
      }
      const content = textParts.join("\n\n").trim();
      const savedSnapshotId =
        endBlock?.result && typeof endBlock.result === "object" ? endBlock.result.snapshot_id : null;
      out.push({
        type: "document_block",
        doc_id: docId,
        content,
        in_progress: !endBlock,
        start_result: startBlock.result,
        saved_snapshot_id: savedSnapshotId ?? null,
      });
      i = j;
      continue;
    }
    out.push(b);
    i++;
  }
  return out;
}
