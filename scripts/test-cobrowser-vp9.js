/** Isolated real browser/codec probe: electron scripts/test-cobrowser-vp9.js
 * Writes full-viewport PNGs and measurements under COBROWSER_VIDEO_OUTPUT or /tmp.
 */
const { app, BrowserWindow, webContents } = require("electron");
const path = require("path");
const fs = require("fs");
const os = require("os");
const assert = require("assert/strict");
const { pathToFileURL } = require("url");
const ROOT = path.resolve(__dirname, "..");
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "cobrowser-vp9-profile-"));
app.setPath("userData", profile); app.setPath("sessionData", profile);
const browser = require("../main/browserView");
const output = process.env.COBROWSER_VIDEO_OUTPUT || path.join(os.tmpdir(), "cobrowser-vp9");
fs.mkdirSync(output, { recursive: true });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const context = { origin: "user", conversationId: "vp9-isolated-probe" };
const exec = (command, args = {}) => browser.execCommand(command, args, context);
app.whenReady().then(async () => {
  let shell, viewer;
  try {
    shell = new BrowserWindow({ show: false, width: 1600, height: 1000 });
    browser.configure({ getMainWindow: () => shell, app, appRoot: ROOT });
    const url = pathToFileURL(path.join(__dirname, "fixtures/cobrowser-video.html")).href;
    const tab = await exec("tab.new", { url });
    assert.ok(tab.ok);
    await exec("view.setBounds", { x: 0, y: 0, width: 1600, height: 1000 });
    await wait(700);
    const page = webContents.getAllWebContents().find((wc) => wc.getURL() === url);
    assert.ok(page);
    viewer = new BrowserWindow({ show: false, width: 1600, height: 1000,
      webPreferences: { backgroundThrottling: false } });
    await viewer.loadFile(path.join(ROOT, "bridge/cobrowser-codec.html"));
    const decoderCode = fs.readFileSync(path.join(ROOT, "src/lib/cobrowserVideo.js"), "utf8").replace(/export /g, "");
    await viewer.webContents.executeJavaScript(`${decoderCode}\nwindow.testCanvas=document.createElement('canvas');document.body.append(testCanvas);window.decoded=[];window.video=createRelayVideoDecoder((frame,p,ms)=>{testCanvas.width=frame.displayWidth;testCanvas.height=frame.displayHeight;testCanvas.getContext('2d').drawImage(frame,0,0);decoded.push(ms)}); void 0;`);
    const report = [];
    for (const codec of ["jpeg", "vp9"]) {
      await page.executeJavaScript("scrollTo(0,0)");
      const viewer_id = `test-${codec}`;
      const start = await exec("frame.start", { codec, viewer_id, quality: 55, maxWidth: 1600, maxHeight: 1000 });
      assert.equal(start.codec, codec, JSON.stringify(start));
      let after_seq = 0;
      const samples = [];
      const cpu = [];
      const clock = setInterval(() => cpu.push(app.getAppMetrics().reduce((sum, process) => sum + process.cpu.percentCPUUsage, 0)), 500);
      const started = performance.now();
      for (let i = 0; i < 60; i++) {
        const t = performance.now();
        await page.executeJavaScript(`scrollTo(0,${i * 24})`);
        const packet = await exec("frame.next", { codec, viewer_id, after_seq, timeout_ms: 400, transport_ms: 62 });
        if (!packet.base64) continue;
        if (codec === "vp9") {
          assert.equal(packet.codec, "vp9", JSON.stringify(packet.fallbackReason));
          await viewer.webContents.executeJavaScript(`video.decode(${JSON.stringify(packet)})`);
          after_seq = packet.seq;
        } else {
          await viewer.webContents.executeJavaScript(`new Promise((resolve,reject)=>{const img=new Image();img.onload=()=>{testCanvas.width=img.width;testCanvas.height=img.height;testCanvas.getContext('2d').drawImage(img,0,0);resolve()};img.onerror=reject;img.src='data:image/jpeg;base64,${packet.base64}'})`);
        }
        samples.push({ bytes: packet.base64.length, ms: performance.now() - t, encodeMs: packet.encodeMs, sourceDecodeMs: packet.sourceDecodeMs, codecPipelineMs: packet.codecPipelineMs, frameType: packet.frameType });
        await wait(Math.max(0, 80 - (performance.now() - t)));
      }
      clearInterval(clock);
      const elapsed = performance.now() - started;
      // Same final position; consume the settled frame before saving, without changing codec quality.
      const png = await viewer.webContents.executeJavaScript("testCanvas.toDataURL('image/png').split(',')[1]");
      fs.writeFileSync(path.join(output, `${codec}.png`), Buffer.from(png, "base64"));
      if (codec === "vp9") {
        // Lost response → after_seq mismatch: recover on the cached source even while static.
        const lost = await exec("frame.next", { codec, viewer_id, after_seq: -1, keyframe: true });
        assert.equal(lost.frameType, "key");
        await viewer.webContents.executeJavaScript(`video.decode(${JSON.stringify(lost)})`);
        const second = await exec("frame.start", { codec, viewer_id: "second" });
        assert.equal(second.codec, "vp9");
        const join = await exec("frame.next", { codec, viewer_id: "second", after_seq: 0, keyframe: true });
        assert.equal(join.frameType, "key");
        await exec("frame.stop", { viewer_id: "second" });
        const continuing = await exec("frame.next", { codec, viewer_id, after_seq: lost.seq, keyframe: true });
        assert.equal(continuing.codec, "vp9");
        assert.ok(samples.some((s) => s.frameType === "delta"));
        let idleSequence = continuing.seq;
        for (let attempt = 0; attempt < 8; attempt++) {
          const drain = await exec("frame.next", { codec, viewer_id, after_seq: idleSequence, timeout_ms: 400 });
          if (!drain.base64) break;
          idleSequence = drain.seq;
        }
        for (let attempt = 0; attempt < 5; attempt++) {
          const idle = await exec("frame.next", { codec, viewer_id, after_seq: idleSequence, timeout_ms: 400 });
          assert.ok(!idle.base64, "Static VP9 must have zero payload without an explicit keyframe request");
        }
      }
      await exec("frame.stop", { viewer_id });
      report.push({ codec, samples, elapsed, fps: samples.length * 1000 / elapsed,
        KBps: samples.reduce((sum, s) => sum + s.bytes, 0) / elapsed,
        cpu: cpu.reduce((sum, value) => sum + value, 0) / cpu.length,
        decoderMs: codec === "vp9" ? await viewer.webContents.executeJavaScript("decoded") : [] });
    }
    // A codec process loss must immediately return an independent JPEG, then stay on JPEG.
    const startCrash = await exec("frame.start", { codec: "vp9", viewer_id: "crash" });
    assert.equal(startCrash.codec, "vp9");
    const firstCrash = await exec("frame.next", { codec: "vp9", viewer_id: "crash", keyframe: true });
    require("../main/cobrowserCodec").close(firstCrash.streamId);
    const fallback = await exec("frame.next", { codec: "vp9", viewer_id: "crash", keyframe: true });
    assert.equal(fallback.codec, "jpeg");
    assert.ok(fallback.base64);
    await exec("frame.stop", { viewer_id: "crash" });
    const codecHost = require("../main/cobrowserCodec");
    const open = codecHost.open;
    codecHost.open = async () => { throw new Error("simulated unsupported encoder"); };
    try {
      const unsupported = await exec("frame.start", { codec: "vp9", viewer_id: "unsupported" });
      assert.equal(unsupported.codec, "jpeg");
      assert.match(unsupported.fallbackReason, /unsupported/);
    } finally { codecHost.open = open; await exec("frame.stop", { viewer_id: "unsupported" }); }
    const oldClient = await exec("frame.start", {});
    assert.equal(oldClient.codec, "jpeg");
    await exec("frame.stop", {});
    fs.writeFileSync(path.join(output, "report.json"), JSON.stringify(report, null, 2));
    console.log(report.map(({ samples, decoderMs, ...summary }) => summary));
    console.log("PASS: JPEG, VP9 deltas, static keyframe recovery, independent viewers; artifacts:", output);
  } catch (error) { console.error(error); process.exitCode = 1; }
  finally { browser.destroyAll(); viewer?.destroy(); shell?.destroy(); app.exit(process.exitCode || 0); }
});
