import { mergeDocumentBlocks as mergeDocuments } from '../flops-chat-ui/utils/mergeDocumentBlocks.js';

// Retain source ownership when the shared renderer folds recording tools into a document.
export function mergeDocumentBlocks(blocks) {
  const merged = mergeDocuments(blocks);
  let cursor = 0;
  return merged?.map(block => {
    if (block === blocks[cursor]) { cursor += 1; return block; }
    if (block.type !== 'document_block') return block;
    const start = cursor++;
    while (cursor < blocks.length && blocks[cursor].type === 'text') cursor += 1;
    if (blocks[cursor]?.type === 'tool' && blocks[cursor].tool_name === 'stop_doc_recording') cursor += 1;
    return { ...block, callSourceBlocks: blocks.slice(start, cursor) };
  });
}
