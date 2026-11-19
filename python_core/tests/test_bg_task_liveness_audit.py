"""P2 PID 存活审计 + P3 有界等待 单测。

冻结修复的根因：子进程死亡但 watcher 没能把 `_tasks` 条目终态化（proc.wait 无 timeout 卡死 / 线程异常）
→ 条目永卡 status=running → 每次重连被 `_reemit_running_started` 重申 → 服务端假 ⏳。

覆盖：
  1. 审计线程把「proc 已死但没终态化」的 running 条目强制收尾（定稿 + 发 task_finished）。
  2. 审计对「进程确实还活着」的条目**不动**（纯 PID 存活语义不误杀 —— 也说明 6f2bb2d9 那种
     "登录 shell 被 7 天前台孙进程拖住、PID 仍活"的变体不在本审计覆盖内，需绝对时龄兜底，见交付说明）。
  3. proc 句柄缺失 / poll 恒 None 时，靠 `_pid_alive()` 兜底判死。
  4. 正常完成路径（spawn → _watch_proc → _wait_proc_bounded → _finalize）不受影响，退出码/发送照常。
  5. 定稿幂等：watcher 与审计并发只定稿一次、只发一条 task_finished。
  6. `_pid_alive()` 跨平台助手的判死方向（保守：宁可判活）。

bg_task_registry 仅依赖标准库 → 用 importlib 按文件加载，绕开 executor 包的重依赖链。跑完即清。
"""
import importlib.util
import os
import subprocess
import sys
import threading
import time
import uuid

import pytest
from pathlib import Path

_HERE = Path(__file__).resolve()
_MOD_PATH = _HERE.parents[1] / "executor" / "bg_task_registry.py"
_spec = importlib.util.spec_from_file_location("bg_task_registry_standalone", _MOD_PATH)
btr = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(btr)


class FakeProc:
    """最小 proc：poll() 返回可控值，pid 可控。模拟 _PtyJob/subprocess 句柄。"""
    def __init__(self, poll_value, pid=0):
        self._poll_value = poll_value
        self.pid = pid

    def poll(self):
        return self._poll_value


_REGS = []


def _new_registry():
    # 大间隔 + 首扫延迟：后台 gc/audit 线程在快测里不会自行触发，逐案手动调 _liveness_audit_once。
    reg = btr.BgTaskRegistry(gc_interval_seconds=3600)
    _REGS.append(reg)
    return reg


def _cleanup_all():
    """清掉所有测试注册表的残留 running 条目——否则解释器退出时 atexit→shutdown()→stop() 会对
    注入的假 pid（含 os.getpid()）做 killpg，误杀测试进程组本身。清空 _tasks 即让 shutdown 无事可做。"""
    for reg in _REGS:
        try:
            reg._shutdown_event.set()
            with reg._lock:
                reg._tasks.clear()
        except Exception:
            pass


@pytest.fixture(autouse=True)
def _clean_registries():
    # Under pytest the __main__ loop below never runs, so clean up here too.
    yield
    _cleanup_all()


def _inject_running(reg, *, proc, pid=None, started_ago=1.0):
    """往注册表塞一个"泄漏的 running 条目"（未 _finalized），模拟 watcher 没能终态化。"""
    if pid is None:
        pid = int(getattr(proc, "pid", 0) or 0)
    tid = uuid.uuid4().hex
    reg._tasks[tid] = {
        "task_id": tid, "pid": pid, "status": "running", "exit_code": None,
        "started_at_ts": time.time() - started_ago, "ended_at": None,
        "runtime_seconds": None, "log_path": "", "kind": "command",
        "_proc": proc, "_finished_event": threading.Event(), "_finished_emitted": False,
    }
    return tid


def _capture(reg):
    events = []
    reg._async_event_sender = lambda p: events.append(p)  # 直接注入，避开 set_* 的 reemit 副作用
    return events


def _finished_ids(events):
    return [e.get("task_id") for e in events if e.get("type") == "task_finished"]


def test_audit_finalizes_dead_proc_not_terminalized():
    """P2 核心：proc.poll() 已给退出码（进程死了）但条目还卡 running → 审计强制收尾 + 发 finish。"""
    reg = _new_registry()
    events = _capture(reg)
    tid = _inject_running(reg, proc=FakeProc(poll_value=0, pid=os.getpid()))
    reg._liveness_audit_once()
    r = reg._tasks[tid]
    assert r["status"] == "exited", f"应终态化为 exited, got {r['status']}"
    assert r["exit_code"] == 0
    assert r.get("_finalized") is True
    assert tid in _finished_ids(events), "应发一条 task_finished"
    print("  dead-proc audit: status=exited, finished emitted ✓")


def test_audit_leaves_genuinely_alive_proc():
    """安全边界：poll 恒 None + PID 真活（用本进程 pid）→ 审计不动。也印证纯 PID 语义不杀活树。"""
    reg = _new_registry()
    events = _capture(reg)
    tid = _inject_running(reg, proc=FakeProc(poll_value=None, pid=os.getpid()))
    reg._liveness_audit_once()
    assert reg._tasks[tid]["status"] == "running", "活着的任务不该被终态化"
    assert not reg._tasks[tid].get("_finalized")
    assert tid not in _finished_ids(events)
    print("  alive-proc audit: 保持 running（不误杀活树）✓")


def test_audit_finalizes_when_pid_gone():
    """P2 兜底：proc 句柄缺失，靠 _pid_alive(已死 pid)==False 判死。"""
    reg = _new_registry()
    events = _capture(reg)
    p = subprocess.Popen(["true"]); p.wait()  # reap 掉 → pid 已死（短窗内不会复用）
    tid = _inject_running(reg, proc=None, pid=p.pid)
    reg._liveness_audit_once()
    assert reg._tasks[tid]["status"] == "exited"
    assert reg._tasks[tid].get("_finalized") is True
    assert tid in _finished_ids(events)
    print("  pid-gone audit (proc=None): finalized via _pid_alive ✓")


def test_normal_completion_end_to_end():
    """P3 回归：真起一个秒退命令，watcher 有界等待 → 正常定稿，退出码 0，发 finish。不受审计改动影响。"""
    reg = _new_registry()
    events = _capture(reg)
    info = reg.spawn(command="echo hi", cwd=os.getcwd(), conversation_id="c", user_id="u", device_id="d")
    tid = info["task_id"]
    ev = reg._tasks[tid]["_finished_event"]
    assert ev.wait(timeout=10.0), "任务应在 10s 内定稿"
    r = reg._tasks[tid]
    assert r["status"] == "exited" and r["exit_code"] == 0, f"got status={r['status']} code={r['exit_code']}"
    # ev.set() 先于 _emit_finished（同一 watcher 线程的下一行）——轮询等发送落地，避开竞态
    deadline = time.time() + 3.0
    while tid not in _finished_ids(events) and time.time() < deadline:
        time.sleep(0.02)
    assert tid in _finished_ids(events), "正常完成应发 task_finished"
    print("  normal spawn end-to-end: exited(0), finished emitted ✓")


def test_finalize_idempotent():
    """watcher 与审计并发只定稿一次：第二次 _finalize 返回 False，只发一条 finish。"""
    reg = _new_registry()
    events = _capture(reg)
    tid = _inject_running(reg, proc=FakeProc(poll_value=0, pid=os.getpid()))
    first = reg._finalize_running_task(tid, 0)
    second = reg._finalize_running_task(tid, 0, forced=True)
    assert first is True and second is False, f"应只定稿一次 (first={first}, second={second})"
    assert _finished_ids(events).count(tid) == 1, "只应发一条 task_finished"
    print("  finalize idempotent: 单次定稿单条 finish ✓")


def test_pid_alive_helper():
    """跨平台助手判死方向（保守：宁可判活）。"""
    assert btr._pid_alive(os.getpid()) is True, "本进程必活"
    assert btr._pid_alive(-1) is True and btr._pid_alive(0) is True, "非法 pid 保守判活"
    p = subprocess.Popen(["true"]); p.wait()
    assert btr._pid_alive(p.pid) is False, "已 reap 的 pid 应判死"
    print("  _pid_alive: self=alive, reaped=dead, illegal=conservative-alive ✓")


if __name__ == "__main__":
    try:
        for fn in [
            test_audit_finalizes_dead_proc_not_terminalized,
            test_audit_leaves_genuinely_alive_proc,
            test_audit_finalizes_when_pid_gone,
            test_normal_completion_end_to_end,
            test_finalize_idempotent,
            test_pid_alive_helper,
        ]:
            fn()
            _cleanup_all()   # 每案跑完即清残留 running 条目，避免 atexit stop() 误杀
            print("PASS", fn.__name__)
        print("ALL PASS")
    finally:
        _cleanup_all()
