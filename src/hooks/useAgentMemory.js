import { useCallback, useEffect, useRef, useState } from "react";

const SPECS = {
  soul: { file: "SOUL.md", max: 32000 },
  long: { file: "MEMORY.md", max: 32000 },
  recent: { file: "MEMORY_RECENT.md", max: 32000 },
  day: { max: 8000 },
  profile: {},
};
const emptyValue = (kind) => kind === "profile" ? { display_name: "", call_name: "" } : "";
const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function useAgentResource(coreApi, agentId, kind, date) {
  const file = kind === "day" ? `memory/${date}.md` : SPECS[kind].file;
  const key = agentId ? `${agentId}/${file || "profile"}` : "";
  const [state, setState] = useState(null);
  const [retry, setRetry] = useState(0);
  const requestRef = useRef(null);
  const initial = { key, value: emptyValue(kind), base: emptyValue(kind), max: SPECS[kind].max, status: "loading", error: "" };
  const current = state?.key === key ? state : initial;

  useEffect(() => {
    const request = { id: crypto.randomUUID(), active: true };
    requestRef.current = request;
    setState({ key, value: emptyValue(kind), base: emptyValue(kind), max: SPECS[kind].max, status: "loading", error: "" });
    if (!agentId) return () => { request.active = false; };
    let settled = false;
    const load = async () => {
      try {
        const result = kind === "profile"
          ? await (coreApi?.getAgentProfile?.({ agent_id: agentId, request_id: request.id }) ?? {})
          : await coreApi.getAgentFile({ file: `${agentId}/${file}`, request_id: request.id });
        if (result?.ok === false || result?.error) throw new Error(result.error || "加载失败");
        if (!request.active) return;
        const value = kind === "profile"
          ? { display_name: typeof result?.display_name === "string" ? result.display_name : "", call_name: typeof result?.call_name === "string" ? result.call_name : "" }
          : typeof result?.content === "string" ? result.content : "";
        const max = Number.isFinite(result?.max_chars) && result.max_chars > 0 ? Math.floor(result.max_chars) : SPECS[kind].max;
        setState({ key, value, base: value, max, status: "ready", error: "" });
      } catch (error) {
        if (request.active) setState((prev) => ({ ...prev, status: "error", error: error?.message || String(error) }));
      } finally {
        settled = true;
      }
    };
    void load();
    return () => {
      request.active = false;
      if (!settled) void coreApi?.cancelAgentRead?.({ request_id: request.id })?.catch(() => {});
    };
  }, [coreApi, agentId, kind, file, key, retry]);

  return {
    ...current,
    dirty: !!agentId && current.status === "ready" && !sameValue(current.value, current.base),
    update: (value) => setState((prev) => prev?.key === key && prev.status === "ready" ? { ...prev, value } : prev),
    reset: () => setState((prev) => prev?.key === key ? { ...prev, value: prev.base } : prev),
    retry: () => setRetry((n) => n + 1),
    snapshot: () => {
      const request = requestRef.current;
      const value = current.value;
      return {
        write: () => kind === "profile"
          ? coreApi.setAgentProfile({ agent_id: agentId, ...value })
          : coreApi.setAgentFile({ file: `${agentId}/${file}`, content: value }),
        // 保存时继续编辑、换日期或切换 agent，都不能覆盖新草稿/基线。
        accept: () => {
          if (request?.active && requestRef.current === request) {
            setState((prev) => ({ ...prev, base: value }));
          }
        },
      };
    },
  };
}

export default function useAgentMemory(coreApi, agentId, today) {
  const [daySelection, setDaySelection] = useState(null);
  const dayDate = daySelection?.agentId === agentId ? daySelection.date : today;
  const soul = useAgentResource(coreApi, agentId, "soul");
  const long = useAgentResource(coreApi, agentId, "long");
  const recent = useAgentResource(coreApi, agentId, "recent");
  const day = useAgentResource(coreApi, agentId, "day", dayDate);
  const profile = useAgentResource(coreApi, agentId, "profile");
  const resources = { soul, long, recent, day, profile };
  const [saveState, setSaveState] = useState({});
  const sessionRef = useRef(null);
  useEffect(() => {
    const session = { active: true, saving: false, timer: null };
    sessionRef.current = session;
    setSaveState({});
    setDaySelection(null);
    return () => { session.active = false; clearTimeout(session.timer); };
  }, [coreApi, agentId]);

  const save = async () => {
    const session = sessionRef.current;
    if (!agentId || !session?.active || session.saving) return;
    const writes = Object.values(resources).filter((r) => r.dirty).map((r) => r.snapshot());
    if (!writes.length) return;
    session.saving = true;
    clearTimeout(session.timer);
    setSaveState({ agentId, saving: true });
    try {
      for (const write of writes) {
        // 已点击保存的快照继续写入原 agent；仅 UI 回调受 session 生命周期约束。
        const result = await write.write();
        if (result?.ok === false || result?.error) throw new Error(result.error || "保存失败");
        write.accept();
      }
      if (session.active) {
        setSaveState({ agentId, saved: true });
        session.timer = setTimeout(() => { if (session.active) setSaveState({}); }, 1800);
      }
    } catch (error) {
      if (session.active) setSaveState({ agentId, error: error?.message || String(error) });
    } finally {
      session.saving = false;
    }
  };
  const reset = () => {
    Object.values(resources).forEach((r) => r.reset());
    setSaveState({});
  };
  return {
    resources, dayDate, save, reset,
    switchDay: useCallback((date) => setDaySelection({ agentId, date }), [agentId]),
    hasChanges: Object.values(resources).some((r) => r.dirty),
    ...(saveState.agentId === agentId ? saveState : {}),
  };
}
