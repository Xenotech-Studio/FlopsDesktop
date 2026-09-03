"""卡死看门狗单测（layer-1：kind=subagent 运行中但产出心跳长时间冻结 → 判卡死）。

冻结的根因：claude 子 agent 进程活着但长时间零产出（API 挂起/死循环）→ 无任何检测 → spawner 永等、
⏳ 永挂。看门狗以 log(=claude stdout 捕获)mtime 为产出心跳（等价 transcript mtime），超阈值且进程树
空闲（典型 API 挂起）→ 杀 + 终态化 failed + 发 task_finished → 服务端正常回收 + 唤醒 spawner。

覆盖：
  1. 产出心跳读取（log mtime；无 log 回退 started_at）。
  2. 决策：stale+idle → 杀（调 stop）；stale+active → 只告警不杀；未 stale/太年轻/kind!=subagent → 不动。
  3. 端到端：真起一个零产出的 subagent（sleep），看门狗触发 → 进程被杀 + watcher 终态化 killed + 发 finished。

bg_task_registry 仅依赖标准库 + psutil → importlib 按文件加载。
"""
import importlib.util
import os
import tempfile
import threading
import time
import uuid
from pathlib import Path

_MOD = Path(__file__).resolve().parents[1] / "executor" / "bg_task_registry.py"
_spec = importlib.util.spec_from_file_location("btr_wd_standalone", _MOD)
btr = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(btr)

# 测试用低阈值（原默认 900s）
btr._SUBAGENT_OUTPUT_STALL_SECONDS = 1.0
btr._SUBAGENT_WATCHDOG_ENABLED = True

_REGS = []


class FakeProc:
    def __init__(self, poll_value=None, pid=0):
        self._pv = poll_value; self.pid = pid
    def poll(self):
        return self._pv


def _reg():
    r = btr.BgTaskRegistry(gc_interval_seconds=3600)
    _REGS.append(r)
    return r


def _cleanup():
    for r in _REGS:
        try:
            r._shutdown_event.set()
            with r._lock:
                r._tasks.clear()
        except Exception:
            pass


def _inject(reg, *, kind="subagent", log_mtime_age=None, started_age=10.0, proc=None, pid=0):
    """塞一个 running 条目。log_mtime_age=N → 造一个 mtime 在 N 秒前的 log 文件（模拟 N 秒零产出）。"""
    tid = uuid.uuid4().hex
    lp = ""
    if log_mtime_age is not None:
        fd, lp = tempfile.mkstemp(prefix="wd_log_"); os.close(fd)
        t = time.time() - log_mtime_age
        os.utime(lp, (t, t))
    reg._tasks[tid] = {
        "task_id": tid, "pid": pid, "status": "running", "kind": kind,
        "log_path": lp, "started_at_ts": time.time() - started_age,
        "exit_code": None, "ended_at": None, "runtime_seconds": None,
        "_proc": proc, "_finished_event": threading.Event(), "_finished_emitted": False,
    }
    return tid, lp


def test_output_heartbeat_reads_log_mtime():
    reg = _reg()
    tid, lp = _inject(reg, log_mtime_age=123.0)
    hb = btr._task_output_heartbeat(reg._tasks[tid])
    assert abs((time.time() - hb) - 123.0) < 3.0, "心跳应=log mtime（约 123s 前）"
    # 无 log → 回退 started_at
    tid2, _ = _inject(reg, log_mtime_age=None, started_age=50.0)
    hb2 = btr._task_output_heartbeat(reg._tasks[tid2])
    assert abs((time.time() - hb2) - 50.0) < 3.0, "无 log 应回退 started_at"
    if lp: os.unlink(lp)
    print("  heartbeat: log mtime / 回退 started_at ✓")


def test_stale_idle_kills(monkeypatch=None):
    """stale + 进程树空闲 → 判卡死，调 stop()。"""
    reg = _reg()
    btr._proc_tree_cpu_active_orig = btr._proc_tree_cpu_active
    btr._proc_tree_cpu_active = lambda pid, sample_seconds=0.4: False  # 空闲
    stopped = []
    reg.stop = lambda tid, grace_seconds=3.0: stopped.append(tid)
    try:
        tid, lp = _inject(reg, kind="subagent", log_mtime_age=10.0, started_age=10.0, proc=FakeProc(None, 1), pid=1)
        reg._liveness_audit_once()
        assert stopped == [tid], f"stale+idle 应杀（调 stop），got {stopped}"
        assert reg._tasks[tid].get("stall_reason"), "应写 stall_reason"
        if lp: os.unlink(lp)
        print("  stale+idle → 杀(stop) + stall_reason ✓")
    finally:
        btr._proc_tree_cpu_active = btr._proc_tree_cpu_active_orig


def test_stale_active_warns_not_kill():
    """stale + 进程树在算 → 只告警不杀。"""
    reg = _reg()
    orig = btr._proc_tree_cpu_active
    btr._proc_tree_cpu_active = lambda pid, sample_seconds=0.4: True  # 在算
    stopped = []
    reg.stop = lambda tid, grace_seconds=3.0: stopped.append(tid)
    try:
        tid, lp = _inject(reg, kind="subagent", log_mtime_age=10.0, started_age=10.0, proc=FakeProc(None, 1), pid=1)
        reg._liveness_audit_once()
        assert stopped == [], "stale+active 不该杀（只告警）"
        assert reg._tasks[tid].get("status") == "running", "仍 running"
        if lp: os.unlink(lp)
        print("  stale+active → 只告警不杀 ✓")
    finally:
        btr._proc_tree_cpu_active = orig


def test_not_stale_and_command_and_young_no_action():
    reg = _reg()
    orig = btr._proc_tree_cpu_active
    btr._proc_tree_cpu_active = lambda *a, **k: (_ for _ in ()).throw(AssertionError("不该走到 CPU 检查"))
    stopped = []
    reg.stop = lambda tid, grace_seconds=3.0: stopped.append(tid)
    try:
        # 未 stale（心跳很新）
        t1, l1 = _inject(reg, kind="subagent", log_mtime_age=0.1, started_age=10.0, proc=FakeProc(None, 1), pid=1)
        # kind=command（非 subagent）即使 stale 也不看门狗
        t2, l2 = _inject(reg, kind="command", log_mtime_age=10.0, started_age=10.0, proc=FakeProc(None, 1), pid=1)
        # 太年轻（age < 阈值）
        t3, l3 = _inject(reg, kind="subagent", log_mtime_age=10.0, started_age=0.2, proc=FakeProc(None, 1), pid=1)
        reg._liveness_audit_once()
        assert stopped == [], f"三种情况都不该杀，got {stopped}"
        for l in (l1, l2, l3):
            if l: os.unlink(l)
        print("  未stale / kind=command / 太年轻 → 不动（不触 CPU 检查）✓")
    finally:
        btr._proc_tree_cpu_active = orig


def test_end_to_end_real_stalled_subagent():
    """端到端：真起一个零产出进程（sleep），标 kind=subagent + log 陈旧 → 看门狗杀 → watcher 终态化 killed + 发 finished。"""
    reg = _reg()
    events = []
    reg._async_event_sender = lambda p: events.append(p)
    # 用 spawn 起真进程 + 真 watcher（kind=command），随后改成 subagent + 造陈旧 log
    info = reg.spawn(command="sleep 600", cwd=os.getcwd(), conversation_id="c", user_id="u", device_id="d")
    tid = info["task_id"]
    with reg._lock:
        r = reg._tasks[tid]
        r["kind"] = "subagent"
        r["started_at_ts"] = time.time() - 10.0
        # 造陈旧 log mtime（sleep 无产出，log 本就空；显式回拨 mtime 到 10s 前确保 stale）
        lp = r.get("log_path")
    if lp and os.path.exists(lp):
        t = time.time() - 10.0; os.utime(lp, (t, t))
    ev = reg._tasks[tid]["_finished_event"]
    reg._liveness_audit_once()          # sleep 空闲 → CPU idle → 看门狗杀
    assert ev.wait(timeout=10.0), "看门狗杀后 watcher 应在 10s 内终态化"
    st = reg._tasks[tid]["status"]
    assert st in ("killed", "exited"), f"应终态化(killed)，got {st}"
    # 等 finished 发送落地
    deadline = time.time() + 3.0
    while not any(e.get("type") == "task_finished" and e.get("task_id") == tid for e in events) and time.time() < deadline:
        time.sleep(0.05)
    fin = [e for e in events if e.get("type") == "task_finished" and e.get("task_id") == tid]
    assert fin, "应发 task_finished"
    print(f"  端到端: 看门狗杀停滞 subagent → status={st} + task_finished 发出 ✓")


if __name__ == "__main__":
    try:
        for fn in [
            test_output_heartbeat_reads_log_mtime,
            test_stale_idle_kills,
            test_stale_active_warns_not_kill,
            test_not_stale_and_command_and_young_no_action,
            test_end_to_end_real_stalled_subagent,
        ]:
            fn(); _cleanup(); print("PASS", fn.__name__)
        print("ALL PASS")
    finally:
        _cleanup()
