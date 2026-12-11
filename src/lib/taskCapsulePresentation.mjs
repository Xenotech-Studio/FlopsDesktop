const SUBAGENT_KIND_LABELS = {
  agy: "Antigravity CLI",
  codex: "Codex CLI",
  claude: "Claude Code",
  cursor: "Cursor",
  flops: "Flops 对话",
  grok: "Grok · X研究",
};

const INTERNAL_TRANSPORT_DESCRIPTIONS = new Set([
  "antigravity acp",
  "antigravity acp recovery",
]);

function cleanText(value) {
  return typeof value === "string" ? value.trim() : "";
}

export function isUsableTaskTitle(value) {
  const text = cleanText(value);
  return Boolean(text && text !== "[encrypted title]");
}

export function isInternalTransportDescription(value) {
  return INTERNAL_TRANSPORT_DESCRIPTIONS.has(cleanText(value).toLowerCase());
}

export function subagentKindFallbackLabel(task) {
  const kind = cleanText(task?.subagent_kind || task?.agent_type).toLowerCase();
  return SUBAGENT_KIND_LABELS[kind] || "子 Agent";
}

export function taskCapsuleLabel(task) {
  const subagent = task?.kind === "subagent" || Boolean(task?.agent_type);
  const title = cleanText(task?.title);
  if (isUsableTaskTitle(title)) return title;

  const description = cleanText(task?.description);
  if (description && !(subagent && isInternalTransportDescription(description))) {
    return description;
  }

  const command = cleanText(task?.command);
  if (!subagent && command) return command;

  return subagent ? subagentKindFallbackLabel(task) : "后台任务";
}

export function taskCapsuleTooltip(task, cloudStatus) {
  const label = taskCapsuleLabel(task);
  if (cloudStatus) {
    return [label, cloudStatus.label, cloudStatus.detail].filter(Boolean).join(" · ");
  }
  const subagent = task?.kind === "subagent" || Boolean(task?.agent_type);
  if (subagent && !isUsableTaskTitle(task?.title)) {
    const description = cleanText(task?.description);
    const sidShort = cleanText(task?.session_id).slice(0, 8);
    if (sidShort && (!description || isInternalTransportDescription(description))) {
      return `${label} · 会话 ${sidShort}`;
    }
  }
  return label;
}
