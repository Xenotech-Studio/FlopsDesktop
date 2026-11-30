const { randomUUID } = require("node:crypto");

function createAgyLogin({ request, getHost }) {
  let active = null;

  function close(terminal) {
    if (terminal.closing) return terminal.closing;
    terminal.unobserve();
    terminal.closing = terminal.start.catch(() => {}).then(() =>
      request({ op: "coding_agents.login_close", login_id: terminal.id })
    ).catch(() => {}).finally(() => {
      if (active === terminal) active = null;
    });
    return terminal.closing;
  }

  return async (action, payload) => {
    if (action === "start") {
      const agent = payload?.agent_id;
      if (agent !== undefined && !["agy", "claude", "codex", "cursor"].includes(agent)) {
        return { ok: false, error: "unknown_agent" };
      }
      if (active) return { ok: false, error: "login_busy" };
      const host = getHost();
      if (!host || host.isDestroyed() || !host.isVisible()) return { ok: false, error: "login_unavailable" };
      const terminal = { id: randomUUID(), host, closing: null };
      terminal.start = Promise.resolve().then(() =>
        request(agent === undefined
          ? { op: "coding_agents.login_start_native", login_id: terminal.id }
          : { op: "coding_agents.login_start_agent", login_id: terminal.id, agent_id: agent }));
      active = terminal;
      const stop = () => { void close(terminal); };
      const navigated = (event, _url, inPlace, mainFrame) => {
        if ((event.isMainFrame ?? mainFrame) && !(event.isSameDocument ?? inPlace)) stop();
      };
      host.once("closed", stop);
      host.once("hide", stop);
      host.webContents.once("render-process-gone", stop);
      host.webContents.on("did-start-navigation", navigated);
      terminal.unobserve = () => {
        host.off("closed", stop);
        host.off("hide", stop);
        if (!host.isDestroyed()) {
          host.webContents.off("render-process-gone", stop);
          host.webContents.off("did-start-navigation", navigated);
        }
      };
      const reply = await terminal.start.catch(() => ({ ok: false, error: "control_unavailable" }));
      if (terminal.closing) return { ok: false, error: "login_unavailable" };
      if (!reply.ok || reply.result?.error) {
        await close(terminal);
        return { ok: false, error: reply.error || reply.result?.error || "login_unavailable",
          ...(reply.result?.bridge ? { bridge: reply.result.bridge } : {}) };
      }
      return { ok: true, id: terminal.id, ...(reply.result?.bridge ? { bridge: reply.result.bridge } : {}) };
    }
    const terminal = active;
    if (!terminal || terminal.id !== payload?.id || terminal.closing) {
      return { ok: false, error: "login_unavailable" };
    }
    if (action === "close") {
      await close(terminal);
      return { ok: true };
    }
    if (action !== "exchange") return { ok: false, error: "unsupported_operation" };
    if (terminal.host.isDestroyed() || !terminal.host.isVisible()) {
      await close(terminal);
      return { ok: false, error: "login_unavailable" };
    }
    const { text, cols, rows } = payload;
    const reply = await request({ op: "coding_agents.login_exchange", login_id: terminal.id, text, cols, rows });
    if (active !== terminal || terminal.closing || !reply.ok) {
      return { ok: false, error: reply.error || "login_unavailable" };
    }
    const { output, written, exit_code: exitCode, bridge } = reply.result;
    if (exitCode !== null) await close(terminal);
    return { ok: true, output, written, exitCode, ...(bridge ? { bridge } : {}) };
  };
}

module.exports = { createAgyLogin };
