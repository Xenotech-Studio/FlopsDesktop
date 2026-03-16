export function parseCursorAgentArgs(block) {
  const raw = block.arguments;
  if (raw == null || raw === "") return { prompt: "", cwd: "", isResumed: false };
  try {
    const obj = typeof raw === "string" ? JSON.parse(raw) : raw;
    const resumeId = String(obj.resume_session_id ?? "").trim();
    return {
      prompt: String(obj.prompt ?? "").trim(),
      cwd: String(obj.cwd ?? "").trim(),
      isResumed: Boolean(resumeId),
    };
  } catch (_e) {
    return { prompt: String(raw).slice(0, 500), cwd: "", isResumed: false };
  }
}

export function getToolPackageNavLabel(name, argsStr) {
  let paths = [];
  try {
    const obj = typeof argsStr === "string" ? JSON.parse(argsStr || "{}") : argsStr || {};
    paths = Array.isArray(obj.package_paths) ? obj.package_paths : [];
  } catch (_) {}
  const list = paths.map((p) => (typeof p === "string" ? p : String(p))).filter(Boolean);
  const isOpen = name === "open_tool_packages";
  if (list.length === 0) return isOpen ? "工具包已激活" : "工具包已关闭";
  if (list.length === 1) return `${list[0]} 工具包已${isOpen ? "激活" : "关闭"}`;
  return `${list[0]} 等 ${list.length} 个工具包已${isOpen ? "激活" : "关闭"}`;
}

export function tryParsePartialToolArgs(rawStr) {
  const out = {
    path: "",
    file_path: "",
    content: "",
    old_string: "",
    oldText: "",
    new_string: "",
    newText: "",
  };
  if (typeof rawStr !== "string" || !rawStr.trim()) return out;
  const s = rawStr.trim();
  const keys = ["path", "file_path", "content", "old_string", "oldText", "new_string", "newText"];
  for (const key of keys) {
    const quoted = `"${key}"`;
    const idx = s.indexOf(quoted);
    if (idx === -1) continue;
    const afterKey = s.slice(idx + quoted.length);
    const colonMatch = afterKey.match(/^\s*:\s*"/);
    if (!colonMatch) continue;
    let i = colonMatch[0].length;
    let value = "";
    while (i < afterKey.length) {
      const c = afterKey[i];
      if (c === "\\" && i + 1 < afterKey.length) {
        const next = afterKey[i + 1];
        if (next === "n") value += "\n";
        else if (next === "r") value += "\r";
        else if (next === "t") value += "\t";
        else if (next === '"') value += '"';
        else if (next === "\\") value += "\\";
        else value += next;
        i += 2;
        continue;
      }
      if (c === '"') break;
      value += c;
      i += 1;
    }
    if (key in out) out[key] = value;
  }
  return out;
}

export function parseFileToolArgs(block) {
  const empty = { pathDisplay: "", oldString: "", newString: "", content: "" };
  if (
    !block ||
    (block.tool_name !== "local_edit_file" && block.tool_name !== "local_write_file")
  )
    return empty;
  const raw = block.arguments;
  let obj = {};
  try {
    obj = typeof raw === "string" ? JSON.parse(raw || "{}") : raw || {};
  } catch (_) {
    obj = tryParsePartialToolArgs(typeof raw === "string" ? raw : "");
  }
  const pathDisplay =
    [obj.path, obj.file_path].find((p) => typeof p === "string" && p.trim())?.trim() || "";
  if (block.tool_name === "local_edit_file") {
    const oldString = [obj.old_string, obj.oldText].find((s) => typeof s === "string") ?? "";
    const newString = [obj.new_string, obj.newText].find((s) => typeof s === "string") ?? "";
    return { pathDisplay, oldString, newString, content: "" };
  }
  const content = typeof obj.content === "string" ? obj.content : "";
  return { pathDisplay, oldString: "", newString: "", content };
}

export function getDefaultToolCardViewMode(toolName) {
  return toolName === "local_edit_file" || toolName === "local_write_file"
    ? "preview"
    : "collapsed";
}
