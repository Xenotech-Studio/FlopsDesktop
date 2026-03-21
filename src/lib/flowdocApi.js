import { markdownToYDocSnapshot } from "../flowdoc-editor-core/markdownToYDocSnapshot.js";
import { fetchRuntimeCoreOrV1 } from "./runtimeCoreOrV1Fetch.js";

/** 将 Markdown 转为 Y.Doc 快照并 POST 到 FlowDoc（经 runtime 代理）。返回 { snapshot_id } 供前端检测增量修改。 */
export async function saveDocumentToFlowdoc(runtimeBaseUrl, docId, markdownContent) {
  if (!runtimeBaseUrl || !docId) return null;
  const snapshot = markdownToYDocSnapshot(markdownContent || "");
  const corePath = `/core/flowdoc/doc/${encodeURIComponent(docId)}/snapshot`;
  const res = await fetchRuntimeCoreOrV1(runtimeBaseUrl, corePath, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: snapshot,
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`FlowDoc 落盘失败 ${res.status}: ${errText}`);
  }
  const data = await res.json();
  return data?.snapshot_id ?? null;
}
