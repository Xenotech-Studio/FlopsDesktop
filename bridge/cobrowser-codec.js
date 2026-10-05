/* Local sandboxed renderer: no Node, network, page scripts or preload. */
(() => {
  const codec = "vp09.00.10.08";
  const sessions = new Map();
  const config = (width, height, bitrate) => ({ codec, width, height, bitrate, framerate: 30,
    latencyMode: "realtime", bitrateMode: "variable", scalabilityMode: "L1T1" });
  function close(id) {
    const state = sessions.get(id);
    sessions.delete(id);
    if (state) { state.pending?.reject(new Error("VP9 session closed")); if (state.encoder.state !== "closed") state.encoder.close(); }
  }
  window.cobrowserCodec = {
    async supported() {
      if (!isSecureContext || typeof VideoEncoder === "undefined") return false;
      return (await VideoEncoder.isConfigSupported(config(1600, 900, 2500000))).supported;
    },
    close,
    async encode(id, base64, options) {
      const start = performance.now();
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
      const sourceDecodeMs = performance.now() - start;
      let state = sessions.get(id);
      const signature = `${bitmap.width}:${bitmap.height}:${options.bitrate}`;
      if (!state || state.signature !== signature || state.encoder.state === "closed") {
        close(id);
        state = { signature, pending: null, count: 0 };
        state.encoder = new VideoEncoder({
          output(chunk) {
            const pending = state.pending;
            state.pending = null;
            if (!pending) return;
            const data = new Uint8Array(chunk.byteLength);
            chunk.copyTo(data);
            let binary = "";
            for (let i = 0; i < data.length; i += 16384) binary += String.fromCharCode(...data.subarray(i, i + 16384));
            pending.resolve({ base64: btoa(binary), frameType: chunk.type, timestamp: chunk.timestamp,
              width: pending.width, height: pending.height, sourceDecodeMs: pending.sourceDecodeMs, encodeMs: performance.now() - pending.started });
          },
          error(error) { const pending = state.pending; state.pending = null; pending?.reject(error); },
        });
        state.encoder.configure(config(bitmap.width, bitmap.height, options.bitrate));
        sessions.set(id, state);
      }
      try {
        if (state.pending) throw new Error("Concurrent VP9 encode");
        const frame = new VideoFrame(bitmap, { timestamp: options.timestamp, duration: 33333 });
        try {
          return await new Promise((resolve, reject) => {
            state.pending = { resolve, reject, started: performance.now(), width: bitmap.width, height: bitmap.height, sourceDecodeMs };
            try { const periodicKey = state.count++ % 120 === 0; state.encoder.encode(frame, { keyFrame: !!options.keyframe || periodicKey }); }
            catch (error) { state.pending = null; reject(error); }
          });
        } finally { frame.close(); }
      } finally { bitmap.close(); }
    },
  };
})();
