/** Real cross-device benchmark. Both control and frames travel through /api/cobrowser/exec.
 * Requires the committed fixture and new Electron main process on the Windows executor.
 * COBROWSER_CDP_PORT=... COBROWSER_DEVICE_ID=... node scripts/test-cobrowser-vp9-live.js
 * 40 identical 24px scroll steps; each waits for its matching scrollY frame.
 * This measures controlled input-to-frame latency, not peak streaming fps.
 * Uses the viewer's existing session; never prints credentials. Only its test tabs are touched.
 */
const fs = require("fs"), path = require("path"), os = require("os");
const port = Number(process.env.COBROWSER_CDP_PORT);
const device = process.env.COBROWSER_DEVICE_ID;
const fixture = process.env.COBROWSER_FIXTURE_URL || "file:///D:/Projects/FlowSeries/Flops/FlopsDesktop/scripts/fixtures/cobrowser-video.html";
const output = process.env.COBROWSER_VIDEO_OUTPUT || path.join(os.tmpdir(), "cobrowser-vp9-live");
const decoder = fs.readFileSync(path.join(__dirname, "../src/lib/cobrowserVideo.js"), "utf8").replace(/export /g, "");
// Native process CPU counters avoid depending on the executor's DevTools setting.
// Windows CPU is normalized by logical CPU count; viewer CPU uses Electron's reported value.
const sampler = `const fs=require('fs'),os=require('os'),cp=require('child_process');
(async()=>{const out=process.argv[2],rows=[],previous=new Map();let at=Date.now();const start=at;while(Date.now()-start<180000&&!fs.existsSync(out+'.stop')){const raw=cp.execFileSync('powershell',['-NoProfile','-NonInteractive','-Command','Get-Process electron -ErrorAction SilentlyContinue | Select-Object Id,CPU | ConvertTo-Json -Compress'],{encoding:'utf8'}).trim();const data=raw?JSON.parse(raw):[];const list=Array.isArray(data)?data:[data];const now=Date.now();let seconds=0;for(const p of list){if(previous.has(p.Id))seconds+=Math.max(0,p.CPU-previous.get(p.Id));previous.set(p.Id,p.CPU)}let mode=null;try{mode=fs.readFileSync(out+'.mode','utf8').trim()}catch{}rows.push({mode,cpu:seconds*100000/(now-at)/os.cpus().length});at=now;fs.writeFileSync(out,JSON.stringify(rows));await new Promise(r=>setTimeout(r,500))}})().catch(e=>{console.error(e);process.exitCode=1});`;

(async () => {
  if (!port || !device) throw new Error("Set COBROWSER_CDP_PORT and COBROWSER_DEVICE_ID");
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const target = targets.find((t) => t.url === "http://localhost:4000/");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const expression = `(${async function (device, fixture, decoderCode, samplerBase64) {
    const session = (await window.flopsCore.session()).session;
    const cid = `vp9-live-${Date.now()}`;
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` };
    const shell = async (ps) => {
      const command = "powershell -NoProfile -EncodedCommand " + btoa(Array.from(ps, (c) => c + "\0").join(""));
      const result = await (await fetch(session.server_base_url + "/api/cocoder/exec_command", { method: "POST", headers, body: JSON.stringify({ device_id: device, command }) })).json();
      if (result.ok === false || result.exit_code) throw new Error(result.stderr || result.error);
      return result.stdout;
    };
    const relay = async (command, args = {}) => {
      const res = await fetch(session.server_base_url + "/api/cobrowser/exec", { method: "POST", headers,
        body: JSON.stringify({ device_id: device, conversation_id: cid, command, args }) });
      const result = await res.json();
      if (!res.ok || result.ok === false) throw new Error(`${command}: ${result.error || res.status}`);
      return result;
    };
    const canvas = document.createElement("canvas");
    canvas.style.cssText = "position:fixed;left:-10000px;top:0"; document.body.append(canvas);
    const createDecoder = new Function(decoderCode + ";return createRelayVideoDecoder;")();
    let decodeMs = 0;
    const video = createDecoder((frame, packet, ms) => {
      canvas.width = frame.displayWidth; canvas.height = frame.displayHeight;
      canvas.getContext("2d").drawImage(frame, 0, 0); decodeMs = ms;
    });
    await shell(`$p=Join-Path $env:TEMP '${cid}.cjs';$o=Join-Path $env:TEMP '${cid}.json';[IO.File]::WriteAllBytes($p,[Convert]::FromBase64String('${samplerBase64}'));Start-Process node -ArgumentList @($p,$o) -WindowStyle Hidden`);
    const reports = [];
    let tab, viewer_id;
    try {
      for (const codec of ["jpeg", "vp9"]) {
        viewer_id = cid + codec;
        tab = (await relay("tab.new", { url: fixture + "?codec=" + codec })).id;
        await new Promise((resolve) => setTimeout(resolve, 800));
        const info = await relay("frame.start", { codec, viewer_id, maxWidth: 1600, maxHeight: 1000, quality: 55 });
        if (info.codec !== codec) throw new Error("Codec negotiation failed: " + JSON.stringify(info));
        let after_seq = 0, feedback = -1;
        const samples = [], latency = [], cpu = [];
        const draw = async (packet) => {
          const started = performance.now();
          if (codec === "vp9") { await video.decode(packet); after_seq = packet.seq; }
          else await new Promise((resolve, reject) => {
            const image = new Image(); image.onload = () => { canvas.width = image.width; canvas.height = image.height; canvas.getContext("2d").drawImage(image, 0, 0); decodeMs = performance.now() - started; resolve(); }; image.onerror = reject;
            image.src = "data:image/jpeg;base64," + packet.base64;
          });
        };
        const next = async () => {
          const t = performance.now();
          const packet = await relay("frame.next", { codec, viewer_id, after_seq, timeout_ms: 400, transport_ms: feedback });
          feedback = packet.base64 ? Math.max(0, performance.now() - t - (packet.waitMs || 0) - (packet.codecPipelineMs || 0)) : -1;
          if (packet.base64) {
            await draw(packet);
            samples.push({ bytes: packet.base64.length, encodeMs: packet.encodeMs, sourceDecodeMs: packet.sourceDecodeMs,
              pipelineMs: packet.codecPipelineMs, decodeMs, transportMs: feedback, width: canvas.width, height: canvas.height,
              step: packet.capStep, bitrate: packet.bitrate, frameType: packet.frameType, scrollY: packet.scrollY });
          }
          return packet;
        };
        await next(); // warm decoder and source; not included in measured scroll
        samples.length = 0;
        await shell(`[IO.File]::WriteAllText((Join-Path $env:TEMP '${cid}.json.mode'),'${codec}')`);
        const started = performance.now();
        for (let i = 1; i <= 40; i++) {
          const t = performance.now();
          await relay("input.scroll", { x: 800, y: 400, dx: 0, dy: 24 });
          let packet;
          do { packet = await next(); } while ((!packet.base64 || packet.scrollY < i * 24 - 1) && performance.now() - t < 5000);
          if (!packet.base64 || packet.scrollY < i * 24 - 1) throw new Error("Scrolled frame not delivered");
          latency.push(performance.now() - t);
          if (i % 5 === 0) cpu.push((await window.flopsCore.getAppMetrics()).reduce((sum, process) => sum + process.cpu.percentCPUUsage, 0));
          await new Promise((resolve) => setTimeout(resolve, Math.max(0, 80 - (performance.now() - t))));
        }
        const elapsed = performance.now() - started;
        reports.push({ codec, elapsed, samples, latency, cpu, png: canvas.toDataURL("image/png").split(",")[1] });
        await shell(`[IO.File]::WriteAllText((Join-Path $env:TEMP '${cid}.json.mode'),'')`);
        await relay("frame.stop", { viewer_id });
        await relay("tab.close", { id: tab }); tab = null;
        video.reset();
      }
      return { reports, executorCpu: JSON.parse(await shell(`$o=Join-Path $env:TEMP '${cid}.json';New-Item -ItemType File -Path ($o+'.stop') -Force | Out-Null;Get-Content -LiteralPath $o -Raw`)) };
    } finally {
      video.reset(); canvas.remove();
      if (tab) { await relay("frame.stop", { viewer_id }); await relay("tab.close", { id: tab }); }
      await shell(`$o=Join-Path $env:TEMP '${cid}.json';New-Item -ItemType File -Path ($o+'.stop') -Force | Out-Null;Start-Sleep -Seconds 1;Remove-Item -LiteralPath $o,($o+'.stop'),($o+'.mode'),(Join-Path $env:TEMP '${cid}.cjs') -Force -ErrorAction SilentlyContinue`);
    }
  }} )(${JSON.stringify(device)},${JSON.stringify(fixture)},${JSON.stringify(decoder)},${JSON.stringify(Buffer.from(sampler).toString("base64"))})`;
  try {
    const result = await new Promise((resolve, reject) => {
      ws.onmessage = (event) => {
        const response = JSON.parse(event.data);
        if (response.id !== 1) return;
        if (response.error || response.result.exceptionDetails) reject(new Error(JSON.stringify(response.error || response.result.exceptionDetails)));
        else resolve(response.result.result.value);
      };
      ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
    });
    fs.mkdirSync(output, { recursive: true });
    const avg = (items) => items.length ? items.reduce((a, b) => a + b, 0) / items.length : null;
    const percentile = (items, p) => [...items].sort((a, b) => a - b)[Math.ceil(items.length * p) - 1];
    for (const r of result.reports) {
      fs.writeFileSync(path.join(output, r.codec + ".png"), Buffer.from(r.png, "base64")); delete r.png;
      r.summary = { KBps: r.samples.reduce((sum, s) => sum + s.bytes, 0) / r.elapsed, fps: r.samples.length * 1000 / r.elapsed,
        inputToFrameP50: percentile(r.latency, .5), inputToFrameP90: percentile(r.latency, .9),
        encodeMs: avg(r.samples.map((s) => s.encodeMs).filter(Number.isFinite)),
        sourceDecodeMs: avg(r.samples.map((s) => s.sourceDecodeMs).filter(Number.isFinite)),
        decodeMs: avg(r.samples.map((s) => s.decodeMs)), viewerCpu: avg(r.cpu),
        executorCpu: avg(result.executorCpu.filter((s) => s.mode === r.codec).map((s) => s.cpu)),
        resolution: `${r.samples.at(-1).width}x${r.samples.at(-1).height}` };
      console.log(r.codec, JSON.stringify(r.summary));
    }
    fs.writeFileSync(path.join(output, "report.json"), JSON.stringify(result, null, 2));
    console.log("Artifacts:", output);
  } finally { ws.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
