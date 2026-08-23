"""S3A 验收脚本（手动跑，需本机装了 claude CLI）：CLI 子 agent 异步 spawn 端到端。

验证：
1. background=True 时 run_claude_agent 立即返回（不等 CLI 跑完）+ 必带 task_id
2. 返回里尽量带上 session_id（实测 claude 首行 system/init 约 2.15s 到）
3. 进程在 bg_task_registry 托管、脱离调用方继续跑
4. 完成时 task_finished 带 conversation_id(=spawner) / session_id / kind=subagent / 结论摘要

跑法：python -m python_core.tests._manual_subagent_bg_probe（在 FlopsDesktop 根目录）
"""
from __future__ import annotations

import json
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path

from ..executor.bg_task_registry import get_registry
from ..shared.storage import AppConfigStore, SessionStore
from ..shared.service.runtime_service import RuntimeService

CONV_ID = "conv_spawner_probe"


def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="flops-subagent-bg-"))
    cfg_file = tmp / "config.json"
    ses_file = tmp / "session.json"
    cfg_file.write_text(
        json.dumps({"workspace_root": str(tmp), "allow_paths_outside_workspace": True,
                    "device_id": "dev_probe", "device_name": "probe"}),
        encoding="utf-8",
    )
    svc = RuntimeService(store=SessionStore(ses_file), config_store=AppConfigStore(cfg_file))

    events: list = []
    got_finished = threading.Event()

    def _sender(payload):
        events.append(payload)
        t = payload.get("type")
        print(f"  [event] {t} task={payload.get('task_id')} "
              f"session_id={payload.get('session_id')!r} kind={payload.get('kind')!r} "
              f"conv={payload.get('conversation_id')!r} status={payload.get('status')!r}")
        if t == "task_finished":
            got_finished.set()

    get_registry().set_async_event_sender(_sender)

    tid = "probe_" + uuid.uuid4().hex[:8]
    print(f"[probe] cwd={tmp}\n[probe] task_id={tid}\n[probe] spawning background claude agent...")
    t0 = time.time()
    res = svc.run_claude_agent(
        {
            "prompt": "只回答两个字：收到。不要做任何其它事。",
            "cwd": str(tmp),
            "background": True,
            "_conversation_id": CONV_ID,
        },
        task_context={"task_id": tid, "user_id": "u_probe", "device_id": "dev_probe",
                      "conversation_id": CONV_ID},
        task_id=tid,
    )
    spawn_elapsed = time.time() - t0
    print(f"\n[probe] 返回耗时 {spawn_elapsed:.3f}s\n[probe] 返回: {json.dumps(res, ensure_ascii=False, indent=2)}\n")

    ok = True

    def check(name, cond, detail=""):
        nonlocal ok
        print(f"  [{'PASS' if cond else 'FAIL'}] {name}{(' — ' + detail) if detail else ''}")
        if not cond:
            ok = False

    check("立即返回（<25s，未等 CLI 跑完）", spawn_elapsed < 25.0, f"{spawn_elapsed:.2f}s")
    check("返回带 task_id（S3B 对齐点 1）", bool(res.get("task_id")), str(res.get("task_id")))
    check("返回标记 background", res.get("background") is True)
    check("spawn 早期拿到 session_id（S3B 对齐点 3）", bool(res.get("session_id")),
          str(res.get("session_id") or "未拿到 → 退回 task_id 方案"))

    live = get_registry().get_task(tid) or {}
    check("进程在 bg_task_registry 托管且 running", live.get("status") == "running",
          f"status={live.get('status')} pid={live.get('pid')}")
    check("注册表记录 kind=subagent", live.get("kind") == "subagent")
    check("注册表记录 subagent_kind=claude", live.get("subagent_kind") == "claude")

    started = [e for e in events if e.get("type") == "task_started"]
    check("发过 task_started", bool(started), f"{len(started)} 条")
    check("task_started 带 session_id（S3A.2）",
          any(e.get("session_id") for e in started),
          str([e.get("session_id") for e in started]))
    check("task_started 带 kind=subagent", any(e.get("kind") == "subagent" for e in started))

    print("\n[probe] 等待后台任务自然结束（最多 180s）...")
    got_finished.wait(timeout=180)
    fin = next((e for e in events if e.get("type") == "task_finished"), None)
    check("收到 task_finished", fin is not None)
    if fin:
        print(f"\n[probe] task_finished: {json.dumps({k: v for k, v in fin.items() if k != 'log_tail'}, ensure_ascii=False, indent=2)}\n")
        check("task_finished 带 conversation_id=spawner（S3B 对齐点 2）",
              fin.get("conversation_id") == CONV_ID, str(fin.get("conversation_id")))
        check("task_finished 带 task_id", fin.get("task_id") == tid)
        check("task_finished 带 session_id", bool(fin.get("session_id")), str(fin.get("session_id")))
        check("task_finished 带 kind=subagent", fin.get("kind") == "subagent")
        check("task_finished 带结论摘要 result_text", bool(fin.get("result_text")),
              repr((fin.get("result_text") or "")[:80]))
        check("task_finished 标 agent_ok", fin.get("agent_ok") is True, f"exit_code={fin.get('exit_code')}")

    sid = res.get("session_id") or (fin or {}).get("session_id")
    if sid:
        idx = tmp / ".flops" / "claude_sessions.jsonl"
        check("会话已落 .flops 索引（find_sessions 可见）",
              idx.exists() and sid in idx.read_text(encoding="utf-8"), str(idx))

    get_registry().set_async_event_sender(None)
    print(f"\n[probe] === {'全部 PASS' if ok else '有 FAIL'} ===")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
