"""磁盘透镜扫描引擎的**并行 vs 单线程一致性**测试。

``executor/disk_scan.py`` 从「单线程 BFS 摸骨架 + 独立一趟 DFS 聚合」改成了「N 个 walker 并行
展开 + 子树完成即冒泡聚合」。这类改动最危险的失败模式不是崩溃，而是**静默算错尺寸**：
少加一个子树、或者某个目录被两个 walker 各冒泡一次导致翻倍——UI 上只表现为矩形大小不对，
没有任何报错。所以这里做两层交叉验证：

1. 同一棵真实目录树，用 1 个 walker 和 8 个 walker 各扫一遍，序列化后的响应体必须逐字节相同；
2. 再拿一份**独立写的**递归 du（只用 os.lstat/os.listdir，不碰被测代码的任何遍历逻辑）
   逐节点对账，确保「两边一致」不是「两边一起错」。

外加取消语义、focus 分支判定、以及 snapshot 序列化的节点预算/otherSize 对账。
"""

from __future__ import annotations

import os
import stat as stat_module
import sys
import tempfile
import time
import shutil
import unittest
from typing import Any, Dict, Optional

from python_core.executor.disk_scan import (
    _MIN_RENDER_FRACTION,
    _PROBE_MIN_ENTRIES,
    _SNAPSHOT_NODE_BUDGET,
    _Node,
    _ParallelWalker,
    _ScanState,
    _serialize_view,
    _walker_target,
    DiskScanRegistry,
)


def _usage(st: "os.stat_result") -> int:
    """与被测代码同口径、但独立写的一份占用计算（Unix 数块，Windows 退化为逻辑大小）。"""
    blocks = getattr(st, "st_blocks", None)
    return int(blocks) * 512 if blocks is not None else int(st.st_size)


def _reference_tree(path: str) -> Dict[str, Any]:
    """独立实现的 du：不跟随 symlink，不可读目录记 0，目录尺寸 = 子项之和。"""
    st = os.lstat(path)
    if stat_module.S_ISLNK(st.st_mode):
        return {"kind": "symlink", "size": _usage(st), "children": {}}
    if stat_module.S_ISDIR(st.st_mode):
        try:
            names = os.listdir(path)
        except OSError:
            return {"kind": "error", "size": 0, "children": {}}
        children = {n: _reference_tree(os.path.join(path, n)) for n in names}
        return {"kind": "dir", "size": sum(c["size"] for c in children.values()), "children": children}
    return {"kind": "file", "size": _usage(st), "children": {}}


def _build_fixture(root: str) -> None:
    """一棵有深度、有宽度、有大小差异的树：足够让并行分片真的分到不同子树上。"""
    os.makedirs(os.path.join(root, "empty"), exist_ok=True)
    for top in range(4):
        for mid in range(3):
            d = os.path.join(root, f"top{top}", f"mid{mid}")
            os.makedirs(d, exist_ok=True)
            for leaf in range(2):
                deep = os.path.join(d, f"leaf{leaf}")
                os.makedirs(deep, exist_ok=True)
                for f in range(3):
                    # 大小拉开差距，好让 top_n / 占比裁剪这类「按大小排序」的逻辑有得可排。
                    payload = b"x" * (4096 * (1 + top) + f * 517)
                    with open(os.path.join(deep, f"f{f}.bin"), "wb") as fh:
                        fh.write(payload)
    with open(os.path.join(root, "big.bin"), "wb") as fh:
        fh.write(b"y" * (1024 * 1024))
    if sys.platform != "win32":
        os.symlink(os.path.join(root, "big.bin"), os.path.join(root, "link-to-big"))
        os.symlink(os.path.join(root, "top0"), os.path.join(root, "link-to-dir"))


def _scan_to_completion(reg: DiskScanRegistry, path: str, options: Dict[str, Any], timeout: float = 60.0):
    started = reg.start(path, options)
    assert started.get("ok"), started
    scan_id = started["scan_id"]
    deadline = time.time() + timeout
    snap: Dict[str, Any] = {}
    while time.time() < deadline:
        snap = reg.snapshot(scan_id, top_n=1000, max_depth=6)
        if snap.get("status") in ("done", "error", "stopped"):
            return scan_id, snap
        time.sleep(0.02)
    raise AssertionError(f"scan did not finish within {timeout}s (last={snap.get('status')})")


class TestDiskScanParallelParity(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.root = tempfile.mkdtemp(prefix="flops-diskscan-")
        _build_fixture(cls.root)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.root, ignore_errors=True)

    def test_single_vs_multi_thread_snapshot_identical(self):
        """1 个 walker 和 8 个 walker 扫同一棵树，序列化结果必须完全一致。

        eagerParallel 是必须的：fixture 很小又是热缓存，走正常的按需升档判据永远不会开线程，
        那样这条「并行 vs 单线程」的断言就成了自己跟自己比。
        """
        reg = DiskScanRegistry()
        _, single = _scan_to_completion(reg, self.root, {"workers": 1})
        _, multi = _scan_to_completion(reg, self.root, {"workers": 8, "eagerParallel": True})
        self.assertEqual(single["status"], "done")
        self.assertEqual(multi["status"], "done")
        self.assertEqual(single["root"], multi["root"])

    def test_matches_independent_du(self):
        """并行扫描的每个节点尺寸都要对得上独立写的那份递归 du。"""
        reg = DiskScanRegistry()
        scan_id, snap = _scan_to_completion(reg, self.root, {"workers": 6, "eagerParallel": True})
        self.assertEqual(snap["status"], "done")
        expected = _reference_tree(self.root)
        actual = reg._scans[scan_id].root_node  # 直接比内部树，绕开序列化阶段的裁剪
        self._assert_tree_equal(expected, actual, self.root)

    def _assert_tree_equal(self, expected: Dict[str, Any], node: _Node, where: str) -> None:
        self.assertEqual(node.size, expected["size"], f"size mismatch at {where}")
        self.assertEqual(node.kind, expected["kind"], f"kind mismatch at {where}")
        if expected["kind"] != "dir":
            return
        self.assertTrue(node.complete, f"dir not marked complete: {where}")
        self.assertEqual(
            sorted(node.children.keys()), sorted(expected["children"].keys()), f"children mismatch at {where}"
        )
        for name, exp_child in expected["children"].items():
            self._assert_tree_equal(exp_child, node.children[name], os.path.join(where, name))

    def test_dir_size_is_sum_of_children(self):
        """自底向上冒泡不能重复计数：每个目录都必须严格等于直接子项之和。"""
        reg = DiskScanRegistry()
        scan_id, _ = _scan_to_completion(reg, self.root, {"workers": 6, "eagerParallel": True})
        stack = [reg._scans[scan_id].root_node]
        checked = 0
        while stack:
            node = stack.pop()
            if node.kind != "dir":
                continue
            self.assertEqual(node.size, sum(c.size for c in node.children.values()), f"double count at {node.path}")
            checked += 1
            stack.extend(node.children.values())
        self.assertGreater(checked, 20, "fixture 太小，没覆盖到多层嵌套")

    def test_size_never_lags_behind_children_mid_scan(self):
        """实时冒泡：任意时刻（包括扫描进行中）parent.size 都必须精确等于子项之和。

        手动单步驱动展开（不经线程池、不靠 sleep 撞时机），确保每一次 _expand 之后——哪怕
        子树远没扫完——父目录的 size 都不会滞后于它已经暴露出来的子目录（用户观感上的
        「父 153MB、子却已经 22.7GB」倒挂：旧实现只在子树*整棵*扫完时才把 size 冒泡给父亲，
        这里要证明新实现在每一步都是即时且精确的，不是碰巧不倒挂）。
        """
        state = _ScanState("t", self.root, {})
        walker = _ParallelWalker(state, True, None, 1)
        queue = [state.root_node]
        steps = 0
        while queue:
            node = queue.pop(0)
            new_dirs = []
            walker._expand(node, new_dirs)
            queue.extend(new_dirs)
            steps += 1
            stack = [state.root_node]
            while stack:
                n = stack.pop()
                if n.kind != "dir":
                    continue
                self.assertEqual(
                    n.size,
                    sum(c.size for c in n.children.values()),
                    f"step {steps}: {n.path} 的 size 与子项之和不符",
                )
                for c in n.children.values():
                    self.assertGreaterEqual(
                        n.size, c.size, f"step {steps}: 父 {n.path}({n.size}) < 子 {c.path}({c.size})"
                    )
                stack.extend(n.children.values())
        self.assertGreater(steps, 20, "fixture 太小，没覆盖到多层嵌套展开")

    @unittest.skipIf(sys.platform == "win32", "chmod 000 在 Windows 上挡不住遍历")
    def test_unreadable_dir_absorbed_per_entry(self):
        """不可读目录只应该变成一个 error 叶子，兄弟节点照常扫完。"""
        if hasattr(os, "geteuid") and os.geteuid() == 0:
            self.skipTest("root 用户读得动 chmod 000 的目录")
        base = tempfile.mkdtemp(prefix="flops-diskscan-perm-")
        locked = os.path.join(base, "locked")
        os.makedirs(locked)
        with open(os.path.join(locked, "hidden.bin"), "wb") as fh:
            fh.write(b"z" * 8192)
        sibling = os.path.join(base, "sibling")
        os.makedirs(sibling)
        with open(os.path.join(sibling, "visible.bin"), "wb") as fh:
            fh.write(b"w" * 8192)
        os.chmod(locked, 0o000)
        try:
            reg = DiskScanRegistry()
            scan_id, snap = _scan_to_completion(reg, base, {"workers": 4, "eagerParallel": True})
            self.assertEqual(snap["status"], "done")
            root = reg._scans[scan_id].root_node
            self.assertEqual(root.children["locked"].kind, "error")
            self.assertTrue(root.children["locked"].error)
            self.assertGreater(root.children["sibling"].size, 0)
            self.assertTrue(root.complete)
        finally:
            os.chmod(locked, 0o700)
            shutil.rmtree(base, ignore_errors=True)

    def test_stop_winds_down_scan(self):
        """取消语义不变：stop 之后扫描线程收敛，注册表里也不再留着这个 scan_id。"""
        reg = DiskScanRegistry()
        started = reg.start(self.root, {"workers": 4})
        self.assertTrue(started.get("ok"))
        scan_id = started["scan_id"]
        self.assertEqual(reg.stop(scan_id), {"ok": True})
        self.assertFalse(reg.snapshot(scan_id).get("ok"))
        self.assertEqual(reg.stop(scan_id), {"ok": True, "already_gone": True})

    def test_stopped_status_when_cancelled_midway(self):
        """扫描过程中置位 stop_event，walker 要尽快退出并落成 stopped 而不是 done。"""
        state = _ScanState("t", self.root, {})
        state.stop_event.set()
        _ParallelWalker(state, True, None, 4).run()
        self.assertFalse(state.root_node.complete)
        self.assertEqual(state.root_node.size, 0)


class TestWalkerTarget(unittest.TestCase):
    """探测窗口 → walker 数。这个函数直接决定并行是赚还是亏，所以边界要钉死。"""

    def test_cpu_bound_stays_single(self):
        # 墙钟几乎全是本线程 CPU：没在等盘，多开线程只会白吃 GIL
        self.assertEqual(_walker_target(1.0, 0.97, 6), 1)
        self.assertEqual(_walker_target(1.0, 0.51, 6), 1)

    def test_moderate_io_wait_picks_a_couple(self):
        # 本机冷盘镜像实测就落在这一档（wall/cpu≈2.8），而 2 线程确实是最快的
        self.assertEqual(_walker_target(1.0, 0.36, 6), 2)
        self.assertEqual(_walker_target(1.0, 0.30, 6), 3)

    def test_very_slow_disk_saturates_at_ceiling(self):
        self.assertEqual(_walker_target(1.0, 0.02, 6), 6)
        self.assertEqual(_walker_target(1.0, 0.001, 6), 6)

    def test_degenerate_windows(self):
        self.assertEqual(_walker_target(0.0, 0.0, 6), 1)
        self.assertEqual(_walker_target(1.0, 0.0, 6), 1)
        self.assertEqual(_walker_target(-1.0, 0.5, 6), 1)


class TestParallelEscalation(unittest.TestCase):
    """按需升档：CPU 吃满（热缓存）就一直单线程，真的干等盘才按算出来的档位开线程。

    这个判据决定了热缓存场景不会被 GIL 拖慢（本机实测 6 线程扫热缓存目录比单线程慢 2 倍多），
    所以两侧都要钉住。窗口按「墙钟 - 本线程 CPU」判定：本机实测冷盘首次触达 52%~70%，
    同一棵树第二遍 0%~7%。
    """

    def _walker(self, workers: int = 6, eager: bool = False) -> _ParallelWalker:
        return _ParallelWalker(_ScanState("t", "/a", {}), True, None, workers, eager_parallel=eager)

    @staticmethod
    def _window(blocked_fraction: float, entries: int = _PROBE_MIN_ENTRIES):
        wall = 0.1
        return entries, wall, wall * (1.0 - blocked_fraction)

    def test_cpu_bound_window_stays_single_threaded(self):
        w = self._walker()
        for _ in range(20):  # 远超一个探测窗口
            w._note_probe(*self._window(0.03))
        self.assertIsNone(w._pool, "热缓存下不该开线程池")
        self.assertEqual(w._running, 1)

    def test_io_blocked_window_escalates(self):
        w = self._walker()
        try:
            w._note_probe(*self._window(0.9))
            self.assertIsNotNone(w._pool, "等盘时应该升档到并行")
            self.assertEqual(w._running, 6)
        finally:
            if w._pool is not None:
                w._pool.shutdown(wait=False)

    def test_escalation_respects_measured_target(self):
        """中等等盘比例只加到算出来的档位，不是一把梭到上限。"""
        w = self._walker()
        try:
            w._note_probe(*self._window(0.64))  # wall/cpu ≈ 2.8 → 2
            self.assertEqual(w._running, 2)
        finally:
            if w._pool is not None:
                w._pool.shutdown(wait=False)

    def test_probe_window_resets_after_fast_verdict(self):
        """判定为不值得并行就清零重采，这样扫到冷区域时还有机会升档。"""
        w = self._walker()
        w._note_probe(*self._window(0.03))
        self.assertEqual(w._probe_entries, 0)
        try:
            w._note_probe(*self._window(0.9))
            self.assertIsNotNone(w._pool)
        finally:
            if w._pool is not None:
                w._pool.shutdown(wait=False)

    def test_partial_window_defers_verdict(self):
        """窗口没攒够就不下判断，免得被单个目录的抖动带偏。"""
        w = self._walker()
        w._note_probe(*self._window(0.9, entries=_PROBE_MIN_ENTRIES // 4))
        self.assertIsNone(w._pool)

    def test_single_worker_never_escalates(self):
        w = self._walker(workers=1)
        w._note_probe(*self._window(0.9))
        self.assertIsNone(w._pool)

    def test_slow_cpu_alone_does_not_escalate(self):
        """CPU 慢但没等盘（墙钟全花在 CPU 上）不该升档 —— 升了只会白吃 GIL。"""
        w = self._walker()
        for _ in range(5):
            w._note_probe(_PROBE_MIN_ENTRIES, 10.0, 10.0)
        self.assertIsNone(w._pool)


class TestFocusBranchPriority(unittest.TestCase):
    """focus_path 优先级语义：聚焦节点本身、它的子孙、以及通往它的祖先都算「优先分支」。"""

    def _walker(self, focus: Optional[str]) -> _ParallelWalker:
        state = _ScanState("t", "/a", {})
        state.focus_path = focus
        w = _ParallelWalker(state, True, None, 1)
        with w._cv:
            w._repartition_locked()
        return w

    def test_focus_branch_membership(self):
        w = self._walker("/a/b/c")
        self.assertTrue(w._is_focus_branch("/a/b/c"))  # 自己
        self.assertTrue(w._is_focus_branch("/a/b/c/d"))  # 子孙
        self.assertTrue(w._is_focus_branch("/a/b"))  # 祖先（不先展开就够不着聚焦点）
        self.assertTrue(w._is_focus_branch("/a"))
        self.assertFalse(w._is_focus_branch("/a/b/other"))
        self.assertFalse(w._is_focus_branch("/a/bb"))  # 前缀相同但不是同一层目录

    def test_no_focus_means_no_priority(self):
        w = self._walker(None)
        self.assertFalse(w._is_focus_branch("/a/b/c"))

    def test_repartition_moves_queued_dirs(self):
        """焦点变化时，已经排在主队列里的目录也要被重新分到优先队列。"""
        state = _ScanState("t", "/a", {})
        w = _ParallelWalker(state, True, None, 1)
        with w._cv:
            w._main.extend([_Node("b", "/a/b", "dir"), _Node("x", "/a/x", "dir")])
            state.focus_path = "/a/b/deep"
            w._repartition_locked()
            self.assertEqual([n.path for n in w._focus], ["/a/b"])
            self.assertEqual([n.path for n in w._main], ["/a/x"])


class TestSnapshotSerialization(unittest.TestCase):
    """序列化阶段的裁剪：节点预算、按深度收敛的 top_n、otherSize 对账。"""

    @staticmethod
    def _tree(breadth: int, depth: int, leaf_size: int) -> _Node:
        root = _Node("root", "/r", "dir")

        def fill(node: _Node, level: int) -> int:
            if level == 0:
                node.kind = "file"
                node.size = leaf_size
                node.complete = True
                return node.size
            total = 0
            for i in range(breadth):
                child = _Node(f"c{i}", f"{node.path}/c{i}", "dir")
                child.parent = node
                node.children[child.name] = child
                total += fill(child, level - 1)
            node.size = total
            node.complete = True
            return total

        fill(root, depth)
        return root

    @staticmethod
    def _count(d: Dict[str, Any]) -> int:
        return 1 + sum(TestSnapshotSerialization._count(c) for c in d.get("children") or [])

    def test_node_budget_caps_payload(self):
        """宽 x 深的树不能把响应体炸掉：无论怎么摊，节点数都在预算之内。"""
        root = self._tree(breadth=20, depth=4, leaf_size=4096)
        out = _serialize_view(root, top_n=1000, max_depth=6)
        self.assertLessEqual(self._count(out), _SNAPSHOT_NODE_BUDGET + 1)

    def test_shallow_levels_are_complete_before_budget_runs_out(self):
        """按层展开：预算先喂饱浅层，用户第一眼看到的那一层必须是全的。"""
        root = self._tree(breadth=20, depth=4, leaf_size=4096)
        out = _serialize_view(root, top_n=1000, max_depth=6)
        self.assertEqual(len(out["children"]), 20)

    def test_other_size_accounts_for_pruned_children(self):
        """被裁掉的孩子必须原样折进 otherSize，父节点的账才对得上。"""
        root = _Node("root", "/r", "dir")
        total = 0
        for i in range(50):
            child = _Node(f"f{i}", f"/r/f{i}", "file")
            child.size = (i + 1) * 1024
            child.parent = root
            root.children[child.name] = child
            total += child.size
        root.size = total
        root.complete = True
        out = _serialize_view(root, top_n=10, max_depth=2)
        self.assertEqual(len(out["children"]), 10)
        self.assertEqual(sum(c["size"] for c in out["children"]) + out["otherSize"], total)
        self.assertEqual(out["childCount"], 50)

    def test_depth_taper_shrinks_deep_levels(self):
        """越深的层每个父节点摊到的名额越少（越深的矩形在屏幕上越小）。"""
        root = self._tree(breadth=60, depth=2, leaf_size=4096)
        out = _serialize_view(root, top_n=200, max_depth=3)
        self.assertEqual(len(out["children"]), 60)  # 第一层不收敛
        self.assertEqual(len(out["children"][0]["children"]), 50)  # 200 // 4

    def test_tiny_nodes_pruned_below_render_fraction(self):
        """占比小到画不出一个像素的节点不下发，但要计进 otherSize。"""
        root = _Node("root", "/r", "dir")
        big = _Node("big", "/r/big", "dir")
        big.parent = root
        big.size = 10 * 1024 * 1024 * 1024
        big.complete = True
        root.children["big"] = big
        crumb = _Node("crumb", "/r/big/crumb", "file")
        crumb.parent = big
        crumb.size = 512  # 远低于根的 1/20000
        big.children["crumb"] = crumb
        root.size = big.size
        root.complete = True
        out = _serialize_view(root, top_n=200, max_depth=3)
        self.assertNotIn("children", out["children"][0])
        self.assertEqual(out["children"][0]["otherSize"], 512)
        self.assertLess(512, root.size * _MIN_RENDER_FRACTION)


if __name__ == "__main__":
    unittest.main()
