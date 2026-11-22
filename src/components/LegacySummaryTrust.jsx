import { useEffect, useRef, useState } from "react";

export default function LegacySummaryTrust({ session, request }) {
  const [report, setReport] = useState({});
  const running = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function run(apply) {
    if (running.current) return;
    if (apply && (!report.ready?.length || !window.confirm(
      `信任并迁移本人账号中已预检的 ${report.ready.length} 项旧摘要？摘要来源未经验证，内容可能已过时。`,
    ))) return;

    running.current = true;
    setReport({ running: true });
    const account = {
      expected_user_id: session.user_id,
      expected_server_url: session.server_base_url,
    };
    try {
      const candidates = apply ? report.ready : (await request(account)).sessions;
      const results = [];
      const ready = [];
      for (const { conversation_id, encrypted, summary_id } of candidates) {
        if (!mounted.current) return;
        let result;
        try {
          result = await request({
            ...account, conversation_id, encrypted, apply, accept_unverified_archive: true,
            expected_summary_id: summary_id,
          });
        } catch {
          result = { status: "request_failed" };
        }
        results.push([conversation_id, result]);
        if (!apply && result.status === "ready") ready.push({ conversation_id, encrypted, summary_id: result.summary_id });
      }
      if (mounted.current) setReport({ results, ready });
    } catch {
      if (mounted.current) setReport({ error: true });
    } finally {
      running.current = false;
    }
  }

  return (
    <details>
      <summary>恢复旧摘要</summary>
      <p>仅恢复本人账号的旧摘要，摘要来源未经验证。</p>
      <button type="button" disabled={report.running} onClick={() => run(false)}>预检账号旧摘要</button>
      <button type="button" disabled={report.running || !report.ready?.length} onClick={() => run(true)}>信任并迁移账号旧摘要</button>
      {report.running && <span role="status">正在检查账号会话…</span>}
      {report.error && <span role="status">无法读取迁移状态</span>}
      {report.results && (
        <details>
          <summary>结果（{report.results.length} 个会话）</summary>
          <ul>
            {report.results.map(([id, result]) => (
              <li key={id}>{id} {result.status} {result.budget_status} {result.source_verified === false && "来源未验证"}</li>
            ))}
          </ul>
        </details>
      )}
    </details>
  );
}
