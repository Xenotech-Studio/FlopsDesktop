import React, { useEffect, useMemo, useRef, useState } from "react";
import { FileText, Loader2, RefreshCw } from "lucide-react";
import { cocoderReadFile, pathBasename } from "../lib/cocoderFs.js";

/**
 * Cocoder 中间内容区：读取并展示打开文件的内容（只读，等宽 + 行号）。
 * 编辑器（Monaco/CodeMirror）到位前先用这个只读查看器占位；后续把渲染换成编辑器即可。
 * @param {object} props { session, file:{ deviceId, path } | null }
 */
export default function CocoderFileView({ session, file }) {
  const [state, setState] = useState({ status: "idle" }); // idle|loading|ok|error
  const reqRef = useRef(0);

  const load = () => {
    if (!file) {
      setState({ status: "idle" });
      return;
    }
    const seq = ++reqRef.current;
    setState({ status: "loading" });
    cocoderReadFile({ session, deviceId: file.deviceId, path: file.path })
      .then(({ content, truncated }) => {
        if (reqRef.current !== seq) return;
        setState({ status: "ok", content, truncated });
      })
      .catch((e) => {
        if (reqRef.current !== seq) return;
        setState({ status: "error", error: String(e?.message || e) });
      });
  };

  useEffect(load, [session, file?.deviceId, file?.path]); // eslint-disable-line react-hooks/exhaustive-deps

  const lines = useMemo(
    () => (state.status === "ok" ? state.content.split("\n") : []),
    [state],
  );

  if (!file) {
    return (
      <div className="cocoder-view cocoder-view--empty">
        <FileText size={28} aria-hidden />
        <p>从左侧文件树点击一个文件查看内容</p>
      </div>
    );
  }

  return (
    <div className="cocoder-view">
      <div className="cocoder-view-header">
        <FileText size={14} aria-hidden />
        <span className="cocoder-view-name" title={file.path}>{pathBasename(file.path)}</span>
        <span className="cocoder-view-path" title={file.path}>{file.path}</span>
        {state.status === "ok" && state.truncated ? <span className="cocoder-view-trunc">已截断</span> : null}
        <button type="button" className="cocoder-view-reload" onClick={load} title="重新读取"><RefreshCw size={13} aria-hidden /></button>
      </div>
      <div className="cocoder-view-body">
        {state.status === "loading" ? (
          <div className="cocoder-view-hint"><Loader2 size={16} className="cocoder-add-spin" aria-hidden /> 读取中…</div>
        ) : state.status === "error" ? (
          <div className="cocoder-view-hint cocoder-view-hint--error">读取失败：{state.error}</div>
        ) : state.status === "ok" ? (
          <pre className="cocoder-view-pre">
            <code>
              {lines.map((ln, i) => (
                <div className="cocoder-view-line" key={i}>
                  <span className="cocoder-view-lineno">{i + 1}</span>
                  <span className="cocoder-view-linetext">{ln || " "}</span>
                </div>
              ))}
            </code>
          </pre>
        ) : null}
      </div>
    </div>
  );
}
