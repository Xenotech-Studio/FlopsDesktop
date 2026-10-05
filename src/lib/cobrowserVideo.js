export const VP9_CODEC = "vp09.00.10.08";
export async function supportsRelayVp9() {
  try {
    return !!globalThis.isSecureContext && typeof VideoDecoder !== "undefined" &&
      (await VideoDecoder.isConfigSupported({ codec: VP9_CODEC, optimizeForLatency: true })).supported;
  } catch { return false; }
}

/** One in-flight decode, in relay order. Never flush between frames: flush would
 * require a new keyframe and silently turn an inter-frame stream into all-intra.
 */
export function createRelayVideoDecoder(draw) {
  let decoder = null;
  let stream = null;
  let sequence = 0;
  let pending = null;
  function reset() {
    const work = pending; pending = null;
    if (work) { clearTimeout(work.timer); work.reject(new Error("VP9 decoder reset")); }
    if (decoder && decoder.state !== "closed") decoder.close();
    decoder = null; stream = null; sequence = 0;
  }
  return {
    reset,
    get sequence() { return sequence; },
    async decode(packet) {
      if (pending) throw new Error("VP9 decoder busy");
      if (packet.streamId !== stream || !decoder || decoder.state === "closed") {
        reset();
        if (packet.frameType !== "key") throw new Error("VP9 keyframe required");
        stream = packet.streamId;
        decoder = new VideoDecoder({
          output(frame) {
            const work = pending; pending = null;
            try {
              if (work) {
                clearTimeout(work.timer);
                const decodeMs = performance.now() - work.started;
                draw(frame, work.packet, decodeMs);
                sequence = work.packet.seq;
                work.resolve();
              }
            } catch (error) { work?.reject(error); }
            finally { frame.close(); }
          },
          error(error) { const work = pending; pending = null; if (work) { clearTimeout(work.timer); work.reject(error); } },
        });
        decoder.configure({ codec: VP9_CODEC, optimizeForLatency: true });
      }
      if (packet.frameType !== "key" && packet.seq !== sequence + 1) { reset(); throw new Error("VP9 sequence gap"); }
      const data = Uint8Array.from(atob(packet.base64), (c) => c.charCodeAt(0));
      return new Promise((resolve, reject) => {
        pending = { resolve, reject, packet, started: performance.now(), timer: setTimeout(reset, 2000) };
        try { decoder.decode(new EncodedVideoChunk({ type: packet.frameType, timestamp: packet.timestamp, data })); }
        catch (error) { reset(); }
      });
    },
  };
}
