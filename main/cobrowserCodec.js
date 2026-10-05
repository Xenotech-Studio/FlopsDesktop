// A sandboxed, local-file renderer owns WebCodecs; browser pages never receive IPC privileges.
const { BrowserWindow } = require("electron");
const path = require("path");
let host = null;
let ready = null;
const sessions = new Set();

function isCodecWindow(window) { return !!host && window === host; }
async function call(method, args) {
  if (!host || host.isDestroyed()) {
    host = new BrowserWindow({ show: false, width: 1, height: 1, skipTaskbar: true,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    const current = host;
    current.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    current.webContents.on("will-navigate", (event) => event.preventDefault());
    ready = current.loadFile(path.join(__dirname, "../bridge/cobrowser-codec.html"));
    current.on("closed", () => { if (host === current) { host = null; ready = null; } });
  }
  await ready;
  const current = host;
  let timer;
  try {
    return await Promise.race([
      current.webContents.executeJavaScript(`window.cobrowserCodec.${method}(...${JSON.stringify(args)})`),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("VP9 codec timed out")), 3000); }),
    ]);
  } finally { clearTimeout(timer); }
}
async function open(id) {
  sessions.add(id);
  try {
    if (!await call("supported", [])) throw new Error("VP9 encoder unavailable");
  } catch (error) { close(id); throw error; }
}
function close(id) {
  sessions.delete(id);
  if (!sessions.size) {
    if (host && !host.isDestroyed()) host.destroy();
    host = null; ready = null;
  } else if (host && !host.isDestroyed()) {
    void host.webContents.executeJavaScript(`window.cobrowserCodec.close(${JSON.stringify(id)})`).catch(() => {});
  }
}
async function encode(id, source, options) {
  if (!sessions.has(id)) throw new Error("VP9 session closed");
  const started = performance.now();
  const result = await call("encode", [id, source, options]);
  return { ...result, codecPipelineMs: performance.now() - started };
}
module.exports = { open, close, encode, isCodecWindow };
