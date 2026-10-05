import React, { useEffect, useState } from "react";
import { Monitor, MonitorOff } from "lucide-react";

export function createRelayStats() {
  return { startedAt: performance.now(), frames: 0, bytes: 0, receivedAt: null, rttAt: null, rttMs: null, viewerMs: null, roundTripMs: null, codec: "jpeg", bitrate: null, encodeMs: null, sourceDecodeMs: null, decodeMs: null, fallbackReason: null, fetchMs: null, transportMs: null, capStep: null, capQuality: null, capMaxWidth: null };
}

// Base64 is ASCII on the JSON relay: count its actual payload, including discarded frames.
// HTTP/TLS headers and other JSON fields are deliberately excluded.
export function recordRelayFrame(stats, result, elapsed, now = performance.now()) {
  for (const key of ["capStep", "capQuality", "capMaxWidth"]) {
    if (Number.isFinite(result[key])) stats[key] = result[key];
  }
  stats.codec = result.codec === "vp9" ? "vp9" : "jpeg";
  for (const key of ["bitrate", "encodeMs", "sourceDecodeMs", "codecPipelineMs", "fallbackReason"]) {
    if (result[key] != null) stats[key] = result[key];
  }
  if (!result.base64) return;
  stats.bytes += result.base64.length;
  stats.receivedAt = now;
  stats.fetchMs = elapsed;
  stats.transportMs = Number.isFinite(result.waitMs) ? Math.max(0, elapsed - result.waitMs - (Number(result.codecPipelineMs) || 0)) : null;
}

/** Resource Timing is recorded by Chromium's network loader, independently of the
 * renderer event loop. Wall time around await fetch/json also includes a blocked
 * renderer resuming the promise. Keep that delay visible, but out of RTT.
 * Use an observer rather than the global resource buffer (often already full).
 * `url` identifies one non-overlapping probe loop; reuse it for the CORS cache.
 * Concurrent frame requests must use a different URL.
 * Cross-origin responseEnd/startTime remain exposed even without Timing-Allow-Origin.
 */
export async function measureRelayRequest(url, request) {
  const started = performance.now();
  let entry = null;
  let observer = null;
  const collect = (entries) => {
    for (const candidate of entries) {
      if (candidate.name === url && candidate.initiatorType === "fetch" && candidate.startTime >= started - 1) entry = candidate;
    }
  };
  try {
    observer = new PerformanceObserver((list) => collect(list.getEntries()));
    observer.observe({ type: "resource" });
  } catch (_e) { /* Unsupported timing: never relabel wall time as RTT. */ }
  try {
    const result = await request();
    const finished = performance.now();
    if (observer) collect(observer.takeRecords());
    const roundTripMs = finished - started;
    const rttMs = entry && entry.responseEnd > 0 && entry.startTime >= started - 1
      ? entry.responseEnd - entry.startTime : null;
    return { result, timing: { roundTripMs, rttMs, viewerMs: rttMs == null ? null : Math.max(0, roundTripMs - rttMs) } };
  } finally {
    observer?.disconnect();
  }
}

const ms = (value) => value == null ? "—" : `${Math.round(value)} ms`;
const rate = (value) => value >= 1e6 ? `${(value / 1e6).toFixed(1)} MB/s` : `${(value / 1e3).toFixed(1)} KB/s`;

/** Only this small badge rerenders on the one-second statistics clock. */
export default function CobrowserRelayStats({ statsRef, deviceName, offline, active, connected, legacy, error }) {
  const [sample, setSample] = useState(null);
  useEffect(() => {
    let source = statsRef.current;
    let previous = { frames: source.frames, bytes: source.bytes, at: performance.now() };
    const timer = setInterval(() => {
      const now = performance.now();
      const stats = statsRef.current;
      if (source !== stats) {
        source = stats;
        previous = { frames: 0, bytes: 0, at: stats.startedAt };
      }
      const seconds = Math.max(0.001, (now - previous.at) / 1000);
      setSample({ ...stats, fps: (stats.frames - previous.frames) / seconds, bandwidth: (stats.bytes - previous.bytes) / seconds, now });
      previous = { frames: stats.frames, bytes: stats.bytes, at: now };
    }, 1000);
    return () => clearInterval(timer);
  }, [statsRef]);
  const running = active && !offline;
  const freshRtt = running && sample?.rttAt != null && sample.now - sample.rttAt < 10000;
  const viewerBusy = freshRtt && sample.viewerMs >= 200;
  const freshFrame = running && sample?.receivedAt != null && sample.now - sample.receivedAt < 5000;
  const status = offline ? "离线" : !active ? "已暂停" : error ? "重试中" : !connected ? "连接中" : legacy ? "逐帧截图 · 低帧率" : "推流";
  const quality = sample?.codec === "vp9" ? `档 ${sample.capStep ?? 0} · ${((sample.bitrate || 0) / 1e6).toFixed(1)} Mbps · 最大宽 ${sample.capMaxWidth ?? "—"} px` : legacy ? "固定 JPEG 质量 50（请求值）" : sample?.capStep != null
    ? `${sample.capStep === 0 ? "原始档" : `降档 ${sample.capStep}`} · JPEG ${sample.capQuality ?? "—"} · 最大宽 ${sample.capMaxWidth ?? "—"} px`
    : "对端未提供";
  return (
    <details className={`cobrowser-remote-badge${offline ? " is-offline" : ""}`} onKeyDown={(e) => { if (e.key === "Escape") { e.currentTarget.open = false; e.currentTarget.querySelector("summary")?.focus(); } }}>
      <summary title={`远端 · ${deviceName} · ${status}；点击查看链路统计`}>
        {offline ? <MonitorOff size={12} aria-hidden /> : <Monitor size={12} aria-hidden />}
        <span className="cobrowser-remote-name">远端 · {deviceName}</span>
        <span>{sample?.codec === "vp9" ? "VP9" : "JPEG"} · {sample && running ? `${sample.fps.toFixed(1)} fps · ${rate(sample.bandwidth)}` : "— fps · — KB/s"} · {ms(freshRtt ? sample.rttMs : null)}</span>
        {viewerBusy ? <span> · 查看端忙</span> : null}
        {status !== "推流" ? <span> · {status}</span> : null}
      </summary>
      <div className="cobrowser-relay-details">
        <dl>
          <dt>链路</dt><dd>{status}{legacy ? "（对端版本旧或推流不可用）" : ""}</dd>
          <dt>编码方式</dt><dd>{sample?.codec === "vp9" ? "VP9（帧间编码）" : "JPEG（独立帧）"}</dd>
          <dt>自适应画质</dt><dd>{quality}</dd>
          <dt>实际绘制帧率</dt><dd>{sample && running ? `${sample.fps.toFixed(1)} fps` : "—"}</dd>
          <dt>接收带宽</dt><dd>{sample && running ? rate(sample.bandwidth) : "—"}</dd>
          <dt>中继请求 RTT</dt><dd>{ms(freshRtt ? sample.rttMs : null)}</dd>
          <dt>查看端处理 / 调度</dt><dd>{ms(freshRtt ? sample.viewerMs : null)}</dd>
          <dt>状态请求完整耗时</dt><dd>{ms(freshRtt ? sample.roundTripMs : null)}</dd>
          <dt>取帧往返</dt><dd>{ms(freshFrame ? sample.fetchMs : null)}</dd>
          <dt>扣除等帧耗时</dt><dd>{ms(freshFrame ? sample.transportMs : null)}</dd>
          <dt>执行端解 JPEG / 编 VP9</dt><dd>{sample?.codec === "vp9" && freshFrame ? `${ms(sample.sourceDecodeMs)} / ${ms(sample.encodeMs)}` : "—"}</dd>
          <dt>查看端解码</dt><dd>{ms(freshFrame ? sample.decodeMs : null)}</dd>
          <dt>距上次收帧</dt><dd>{running && sample?.receivedAt != null ? `${((sample.now - sample.receivedAt) / 1000).toFixed(1)} s` : "—"}</dd>
        </dl>
        <p>每秒汇总；带宽按收到的 Base64 帧载荷计算（不含协议开销）。静止页面可能为 0 fps。</p>
        <p>RTT 每 3 秒测量一次，采用浏览器网络计时，包含请求排队、中继和执行端处理，并非纯网络 ping。查看端处理 / 调度单独显示；完整耗时包含两者。取帧耗时仍是查看端计时的最近一帧完整耗时；无新样本时显示 —。</p>
        {sample?.fallbackReason ? <p>JPEG 回退：{sample.fallbackReason}</p> : null}
        {legacy ? <p>可升级对端 Flops 恢复推流；若已升级，请检查对端推流是否可用。</p> : null}
      </div>
    </details>
  );
}
