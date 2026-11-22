"""共享执行端：别的账号的对话密钥（K_conv）在本机的暂存生命周期。

覆盖：
  1. register(k_conv_escrow=...) 只进下划线私字段：list_tasks / get_task / started/finished 快照都看不到。
  2. 完成事件用 escrow_wrapper 把 K_conv 包成 k_conv_wire；包好后明文立刻清掉、wire 缓存。
  3. 重连重发（再次 build finished）复用缓存 wire，不再需要明文。
  4. forget_conv_keys 清掉明文与 wire，之后完成事件不带钥匙。
  5. 已有 K_user blob 路径（自己的任务）优先，escrow 不干扰。
  6. 包失败时只打异常类型，不打密钥；明文保留待重试。

bg_task_registry 仅依赖标准库 → importlib 按文件加载。
"""
import base64
import importlib.util
import os
import threading
import time
import uuid
from pathlib import Path

import pytest

_MOD_PATH = Path(__file__).resolve().parents[1] / "executor" / "bg_task_registry.py"
_spec = importlib.util.spec_from_file_location("bg_task_registry_escrow_test", _MOD_PATH)
btr = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(btr)

_REGS = []
KCONV = bytes(range(32))
KCONV_B64 = base64.b64encode(KCONV).decode("ascii")


@pytest.fixture(autouse=True)
def _clean():
    yield
    for reg in _REGS:
        reg._shutdown_event.set()
        with reg._lock:
            reg._tasks.clear()


def _reg():
    reg = btr.BgTaskRegistry(gc_interval_seconds=3600)
    _REGS.append(reg)
    return reg


def _inject(reg, *, escrow="", blob="", status="exited"):
    tid = uuid.uuid4().hex
    reg._tasks[tid] = {
        "task_id": tid, "pid": 0, "status": status, "exit_code": 0,
        "started_at_ts": time.time() - 1, "ended_at": "", "runtime_seconds": 1,
        "log_path": "", "kind": "command", "conversation_id": "c1", "user_id": "owner",
        "device_id": "dev_1", "_k_conv_blob": blob, "_k_agent_blob": "",
        "_k_conv_escrow": escrow, "_k_conv_escrow_wire": "",
        "_proc": None, "_finished_event": threading.Event(), "_finished_emitted": False,
    }
    return tid


def test_register_keeps_escrow_private():
    reg = _reg()

    class P:
        pid = 0

        def poll(self):
            return None

    info = reg.register(task_id="t-priv", proc=P(), log_path=os.devnull, conversation_id="c1",
                        k_conv_escrow=KCONV_B64, emit_started=False)
    assert info["task_id"] == "t-priv"
    assert reg._tasks["t-priv"]["_k_conv_escrow"] == KCONV_B64
    for view in (reg.list_tasks(), [reg.get_task("t-priv")]):
        for t in view:
            assert KCONV_B64 not in repr(t)
            assert not any(k.startswith("_") for k in t)
    started = reg._build_started_payload("t-priv")
    assert started is not None and KCONV_B64 not in repr(started)
    with reg._lock:
        reg._tasks["t-priv"]["_proc"] = None
        reg._tasks["t-priv"]["status"] = "exited"


def test_finished_wraps_then_drops_plaintext():
    reg = _reg()
    seen = []
    reg.set_escrow_wrapper(lambda k: seen.append(k) or "WIRE-" + k.hex()[:8])
    tid = _inject(reg, escrow=KCONV_B64)
    p = reg._build_finished_payload(tid)
    assert p["k_conv_wire"] == "WIRE-" + KCONV.hex()[:8]
    assert seen == [KCONV]
    assert reg._tasks[tid]["_k_conv_escrow"] == ""  # 明文已丢
    assert KCONV_B64 not in repr(p)
    # 重连重发：复用缓存 wire，不再调用 wrapper
    p2 = reg._build_finished_payload(tid)
    assert p2["k_conv_wire"] == p["k_conv_wire"]
    assert len(seen) == 1


def test_forget_clears_key_and_wire():
    reg = _reg()
    reg.set_escrow_wrapper(lambda k: "WIRE")
    a = _inject(reg, escrow=KCONV_B64)
    b = _inject(reg, escrow=KCONV_B64)
    reg._build_finished_payload(b)  # b 已算出 wire
    assert reg.forget_conv_keys([a, b, "nope"]) == 2
    assert reg._tasks[a]["_k_conv_escrow"] == "" and reg._tasks[b]["_k_conv_escrow_wire"] == ""
    assert "k_conv_wire" not in reg._build_finished_payload(a)
    assert "k_conv_wire" not in reg._build_finished_payload(b)


def test_concurrent_tasks_isolated():
    reg = _reg()
    reg.set_escrow_wrapper(lambda k: "W" + k.hex())
    k2 = bytes(reversed(range(32)))
    a = _inject(reg, escrow=KCONV_B64)
    b = _inject(reg, escrow=base64.b64encode(k2).decode())
    assert reg._build_finished_payload(a)["k_conv_wire"] == "W" + KCONV.hex()
    assert reg._build_finished_payload(b)["k_conv_wire"] == "W" + k2.hex()
    reg.forget_conv_keys([a])
    assert reg._tasks[b]["_k_conv_escrow_wire"] == "W" + k2.hex()


def test_own_blob_path_wins():
    reg = _reg()
    reg.set_wire_provider(lambda kcb, kab: {"k_conv_wire": "OWN"})
    reg.set_escrow_wrapper(lambda k: "ESCROW")
    tid = _inject(reg, blob="BLOB")
    assert reg._build_finished_payload(tid)["k_conv_wire"] == "OWN"


def test_wrap_failure_does_not_leak(capsys):
    reg = _reg()

    def boom(k):
        raise RuntimeError("secret " + k.hex())

    reg.set_escrow_wrapper(boom)
    tid = _inject(reg, escrow=KCONV_B64)
    p = reg._build_finished_payload(tid)
    assert "k_conv_wire" not in p
    err = capsys.readouterr().err
    assert KCONV.hex() not in err and KCONV_B64 not in err and "RuntimeError" in err
    assert reg._tasks[tid]["_k_conv_escrow"] == KCONV_B64  # 留待重试


def test_bad_length_rejected():
    reg = _reg()
    reg.set_escrow_wrapper(lambda k: "W")
    tid = _inject(reg, escrow=base64.b64encode(b"short").decode())
    assert "k_conv_wire" not in reg._build_finished_payload(tid)


def test_core_proxy_marks_shared_device_names():
    import ast
    src = (Path(__file__).resolve().parents[1] / "shared" / "service" / "runtime_service.py").read_text()
    node = next(n for n in ast.parse(src).body if isinstance(n, ast.FunctionDef) and n.name == "_mark_shared_device_names")
    scope = {"Any": object}
    exec(compile(ast.Module(body=[node], type_ignores=[]), "runtime_service", "exec"), scope)
    mark = scope["_mark_shared_device_names"]
    out = mark({"devices": [{"device_id": "a", "device_name": "Mine"},
                            {"device_id": "b@shared:o", "device_name": "Theirs", "shared": True}]})
    assert [d["device_name"] for d in out["devices"]] == ["Mine", "Theirs · shared"]
    assert mark(out)["devices"][1]["device_name"] == "Theirs · shared"  # 幂等
    assert mark(None) is None
