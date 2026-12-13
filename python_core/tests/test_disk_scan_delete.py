"""磁盘透镜「右键删除」（``DiskScanRegistry.delete_path``）的执行端测试。

删除有两半，两半都可能静默错：

1. **真删对不对**：目录要递归删干净，软链只能删链接本身（绝不跟随把目标也删了），
   权限不足要变成结构化错误而不是抛异常炸掉整个 WS 工具调用。
2. **树手术对不对**：删完不重扫，而是就地把节点摘掉、沿祖先链扣账。算错了 UI 上只表现为
   矩形大小不对，没有任何报错——所以这里同样用「独立写的一份递归 du」逐节点对账
   （沿用 test_disk_scan_parallel 的做法），而不是拿被测代码自己的账去验被测代码。

外加拒绝语义（扫描根 / 越界路径 / error 节点 / 不在树里）和一组并发用例：扫描还在跑的时候
删，删完等扫描自然结束，整棵树的账仍要与「删除后的磁盘现状」严丝合缝——这条是当初定的
验收标准里最硬的一条（扫描进行中删除也不能崩、不能算错）。
"""

from __future__ import annotations

import os
import shutil
import stat as stat_module
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from types import SimpleNamespace
from typing import Any, Dict, Optional
from unittest import mock

from python_core.executor.disk_scan import (
    _WIN_ATTR_SPARSE_FILE,
    DiskScanRegistry,
    _Node,
    _ParallelWalker,
    _ScanState,
)


def _usage(st: "os.stat_result") -> int:
    """与被测代码同口径、但独立写的一份占用计算。"""
    blocks = getattr(st, "st_blocks", None)
    return int(blocks) * 512 if blocks is not None else int(st.st_size)


def _du(path: str) -> int:
    """独立实现的递归 du（不跟随 symlink，不可读目录记 0）——树手术之后拿它来对账。"""
    st = os.lstat(path)
    if stat_module.S_ISLNK(st.st_mode):
        return _usage(st)
    if not stat_module.S_ISDIR(st.st_mode):
        return _usage(st)
    try:
        names = os.listdir(path)
    except OSError:
        return 0
    return sum(_du(os.path.join(path, n)) for n in names)


def _write(path: str, payload: bytes) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as fh:
        fh.write(payload)


def _build_fixture(root: str) -> None:
    """几个大小拉得开的子树 + 一个软链，够验「删一个/删一棵/删软链」三条路径。"""
    _write(os.path.join(root, "keep", "a.bin"), b"a" * 8192)
    _write(os.path.join(root, "keep", "b.bin"), b"b" * 4096)
    _write(os.path.join(root, "victim", "inner", "c.bin"), b"c" * 65536)
    _write(os.path.join(root, "victim", "inner", "d.bin"), b"d" * 16384)
    _write(os.path.join(root, "victim", "e.bin"), b"e" * 32768)
    _write(os.path.join(root, "solo.bin"), b"s" * 131072)
    if sys.platform != "win32":
        os.symlink(os.path.join(root, "solo.bin"), os.path.join(root, "link-to-solo"))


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


def _wait_done(reg: DiskScanRegistry, scan_id: str, timeout: float = 60.0) -> Dict[str, Any]:
    deadline = time.time() + timeout
    snap: Dict[str, Any] = {}
    while time.time() < deadline:
        snap = reg.snapshot(scan_id, top_n=1000, max_depth=6)
        if snap.get("status") in ("done", "error", "stopped"):
            return snap
        time.sleep(0.02)
    raise AssertionError(f"scan did not finish within {timeout}s (last={snap.get('status')})")


def _find(node: _Node, rel_parts) -> Optional[_Node]:
    n = node
    for p in rel_parts:
        if n is None:
            return None
        n = n.children.get(p)
    return n


class TestDeleteTreeSurgery(unittest.TestCase):
    """删完之后，内存树必须与「磁盘现状」逐节点对得上。"""

    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="flops-diskdel-")
        _build_fixture(self.root)
        self.reg = DiskScanRegistry()
        self.scan_id, snap = _scan_to_completion(self.reg, self.root, {"workers": 4, "eagerParallel": True})
        self.assertEqual(snap["status"], "done")
        self.state = self.reg._scans[self.scan_id]

    def tearDown(self):
        self.reg.stop(self.scan_id)
        shutil.rmtree(self.root, ignore_errors=True)

    def _assert_tree_matches_disk(self):
        """整棵树的每个目录节点都要等于独立 du 出来的现状，且等于自己直接子项之和。"""
        stack = [self.state.root_node]
        while stack:
            node = stack.pop()
            if node.kind != "dir":
                continue
            self.assertEqual(node.size, _du(node.path), f"size drifted from disk at {node.path}")
            self.assertEqual(
                node.size,
                sum(c.size for c in node.children.values()),
                f"node size != sum(children) at {node.path}",
            )
            stack.extend(node.children.values())

    def test_delete_file_updates_ancestor_sizes(self):
        """删一个文件：磁盘上没了、树里摘了、每一级祖先都刚好少了这么多。"""
        target = os.path.join(self.root, "victim", "inner", "c.bin")
        node = _find(self.state.root_node, ["victim", "inner", "c.bin"])
        self.assertIsNotNone(node)
        before_root = self.state.root_node.size
        before_victim = _find(self.state.root_node, ["victim"]).size
        before_inner = _find(self.state.root_node, ["victim", "inner"]).size
        freed = node.size
        self.assertGreater(freed, 0)

        res = self.reg.delete_path(self.scan_id, target)
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(res.get("kind"), "file")
        self.assertEqual(res.get("freed_bytes"), freed)

        self.assertFalse(os.path.lexists(target))
        self.assertIsNone(_find(self.state.root_node, ["victim", "inner", "c.bin"]))
        self.assertEqual(_find(self.state.root_node, ["victim", "inner"]).size, before_inner - freed)
        self.assertEqual(_find(self.state.root_node, ["victim"]).size, before_victim - freed)
        self.assertEqual(self.state.root_node.size, before_root - freed)
        self._assert_tree_matches_disk()

    def test_delete_directory_is_recursive(self):
        """删一个目录：整棵子树从磁盘和树上一起消失，祖先扣的正是这棵子树的总和。"""
        target = os.path.join(self.root, "victim")
        node = _find(self.state.root_node, ["victim"])
        freed = node.size
        before_root = self.state.root_node.size

        res = self.reg.delete_path(self.scan_id, target)
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(res.get("kind"), "dir")
        self.assertEqual(res.get("freed_bytes"), freed)

        self.assertFalse(os.path.exists(target))
        self.assertIsNone(_find(self.state.root_node, ["victim"]))
        self.assertEqual(self.state.root_node.size, before_root - freed)
        self.assertEqual(self.state.root_node.size, _du(self.root))
        self._assert_tree_matches_disk()

    @unittest.skipIf(sys.platform == "win32", "symlink 语义与 POSIX 不同")
    def test_delete_symlink_does_not_follow(self):
        """删软链只能删掉链接本身——目标文件必须完好无损。"""
        link = os.path.join(self.root, "link-to-solo")
        target = os.path.join(self.root, "solo.bin")
        target_size = _find(self.state.root_node, ["solo.bin"]).size

        res = self.reg.delete_path(self.scan_id, link)
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(res.get("kind"), "symlink")

        self.assertFalse(os.path.lexists(link))
        self.assertTrue(os.path.isfile(target), "跟随软链把目标也删了")
        self.assertEqual(_find(self.state.root_node, ["solo.bin"]).size, target_size)
        self.assertIsNone(_find(self.state.root_node, ["link-to-solo"]))
        self._assert_tree_matches_disk()

    def test_delete_twice_is_idempotent(self):
        """同一个路径删两次（双击 / 两个客户端）不能把账扣两遍。"""
        target = os.path.join(self.root, "solo.bin")
        node = _find(self.state.root_node, ["solo.bin"])
        freed = node.size
        before_root = self.state.root_node.size

        first = self.reg.delete_path(self.scan_id, target)
        self.assertTrue(first.get("ok"), first)
        self.assertEqual(self.state.root_node.size, before_root - freed)

        # 第二次：节点已经不在树里了 —— 拒掉，且账不能再动一分。
        second = self.reg.delete_path(self.scan_id, target)
        self.assertFalse(second.get("ok"))
        self.assertEqual(second.get("reason"), "not_in_tree")
        self.assertEqual(self.state.root_node.size, before_root - freed)
        self._assert_tree_matches_disk()

    def test_already_gone_on_disk_still_detaches(self):
        """磁盘上已经被别处删掉了：不算失败，照旧把节点从树上摘掉让视图追上，但不伪报释放空间。"""
        target = os.path.join(self.root, "keep", "b.bin")
        removed = _find(self.state.root_node, ["keep", "b.bin"]).size
        before_root = self.state.root_node.size
        os.unlink(target)  # 绕过被测接口，模拟「别的进程删的」

        res = self.reg.delete_path(self.scan_id, target)
        self.assertTrue(res.get("ok"), res)
        self.assertTrue(res.get("already_gone"))
        self.assertEqual(res.get("removed_bytes"), removed)
        self.assertIsNone(res.get("estimated_freed_bytes"))
        self.assertIsNone(res.get("freed_bytes"))
        self.assertEqual(res.get("freed_status"), "already_gone")
        self.assertIsNone(_find(self.state.root_node, ["keep", "b.bin"]))
        self.assertEqual(self.state.root_node.size, before_root - removed)
        self._assert_tree_matches_disk()

    def test_snapshot_generation_advances(self):
        """删完 generation 必须往前走，否则前端那一拍会被「没变化」过滤掉、视图不刷新。"""
        before = self.reg.snapshot(self.scan_id)["generation"]
        self.reg.delete_path(self.scan_id, os.path.join(self.root, "keep", "a.bin"))
        after = self.reg.snapshot(self.scan_id)
        self.assertGreater(after["generation"], before)


class TestDeleteRefusals(unittest.TestCase):
    """该拒的必须拒，而且 reason 要能分辨（前端按 reason 出不同提示）。"""

    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="flops-diskdel-refuse-")
        _build_fixture(self.root)
        self.reg = DiskScanRegistry()
        self.scan_id, _ = _scan_to_completion(self.reg, self.root, {"workers": 2, "eagerParallel": True})
        self.state = self.reg._scans[self.scan_id]

    def tearDown(self):
        self.reg.stop(self.scan_id)
        shutil.rmtree(self.root, ignore_errors=True)

    def test_refuses_scan_root(self):
        res = self.reg.delete_path(self.scan_id, self.root)
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "is_scan_root")
        self.assertTrue(os.path.isdir(self.root))

    def test_refuses_path_outside_scan_root(self):
        """越界删是安全边界，必须与「树里没有」分开报。"""
        outside = tempfile.mkdtemp(prefix="flops-diskdel-outside-")
        victim = os.path.join(outside, "precious.bin")
        _write(victim, b"p" * 1024)
        try:
            res = self.reg.delete_path(self.scan_id, victim)
            self.assertFalse(res.get("ok"))
            self.assertEqual(res.get("reason"), "outside_scan_root")
            self.assertTrue(os.path.isfile(victim), "越界路径被真删了")
            # 拿 ../ 拼一条「看着像在根下」的路径，同样不能穿出去。
            escaped = os.path.join(self.root, "..", os.path.basename(outside), "precious.bin")
            res2 = self.reg.delete_path(self.scan_id, escaped)
            self.assertFalse(res2.get("ok"))
            self.assertTrue(os.path.isfile(victim))
        finally:
            shutil.rmtree(outside, ignore_errors=True)

    def test_refuses_unknown_scan(self):
        res = self.reg.delete_path("nope", os.path.join(self.root, "solo.bin"))
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "unknown_scan")
        self.assertTrue(os.path.isfile(os.path.join(self.root, "solo.bin")))

    def test_refuses_empty_path(self):
        res = self.reg.delete_path(self.scan_id, "   ")
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "bad_request")

    def test_refuses_node_not_in_tree(self):
        """磁盘上有、树里没有（还没扫到 / 扫描后新建的）：拒，别拿不确定的东西开刀。"""
        fresh = os.path.join(self.root, "keep", "created-after-scan.bin")
        _write(fresh, b"n" * 2048)
        res = self.reg.delete_path(self.scan_id, fresh)
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "not_in_tree")
        self.assertTrue(os.path.isfile(fresh))

    @unittest.skipIf(sys.platform == "win32", "chmod 000 在 Windows 上挡不住遍历")
    def test_refuses_error_node(self):
        """扫描时就没读进去的节点（权限/挂载点）：树里尺寸都不准，不给删。"""
        if hasattr(os, "geteuid") and os.geteuid() == 0:
            self.skipTest("root 用户读得动 chmod 000 的目录")
        base = tempfile.mkdtemp(prefix="flops-diskdel-perm-")
        locked = os.path.join(base, "locked")
        os.makedirs(locked)
        _write(os.path.join(locked, "hidden.bin"), b"z" * 8192)
        os.chmod(locked, 0o000)
        try:
            reg = DiskScanRegistry()
            scan_id, _ = _scan_to_completion(reg, base, {"workers": 2, "eagerParallel": True})
            node = reg._scans[scan_id].root_node.children.get("locked")
            self.assertIsNotNone(node)
            self.assertEqual(node.kind, "error")
            res = reg.delete_path(scan_id, locked)
            self.assertFalse(res.get("ok"))
            self.assertEqual(res.get("reason"), "unsupported_node")
            self.assertTrue(os.path.isdir(locked))
            reg.stop(scan_id)
        finally:
            os.chmod(locked, 0o700)
            shutil.rmtree(base, ignore_errors=True)

    @unittest.skipIf(sys.platform == "win32", "chmod 在 Windows 上不挡删除")
    def test_permission_error_is_structured(self):
        """删不动要变成 {ok:false, reason:"permission"}，不能抛异常炸掉整个工具调用。"""
        if hasattr(os, "geteuid") and os.geteuid() == 0:
            self.skipTest("root 用户删得动只读目录里的文件")
        target = os.path.join(self.root, "keep", "a.bin")
        parent = os.path.dirname(target)
        os.chmod(parent, 0o500)  # 目录不可写 → 里面的文件删不掉
        try:
            res = self.reg.delete_path(self.scan_id, target)
            self.assertFalse(res.get("ok"))
            self.assertEqual(res.get("reason"), "permission")
            self.assertTrue(os.path.isfile(target))
            # 失败不能动树：节点还在，尺寸不变。
            self.assertIsNotNone(_find(self.state.root_node, ["keep", "a.bin"]))
            self.assertEqual(self.state.root_node.size, _du(self.root))
        finally:
            os.chmod(parent, 0o700)

    @unittest.skipIf(sys.platform == "win32", "symlink 语义与 POSIX 不同")
    def test_type_changed_since_scan(self):
        """扫完之后目录被换成了软链：宁可让用户重扫，也不能按旧心智去 rmtree。"""
        victim = os.path.join(self.root, "victim")
        shutil.rmtree(victim)
        os.symlink(os.path.join(self.root, "keep"), victim)
        res = self.reg.delete_path(self.scan_id, victim)
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "type_changed")
        self.assertTrue(os.path.islink(victim), "软链被删了")
        self.assertTrue(os.path.isfile(os.path.join(self.root, "keep", "a.bin")), "跟随软链删到了目标目录")


class TestDeleteDuringScan(unittest.TestCase):
    """扫描还在跑的时候删：不能崩，也不能把账算错。"""

    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="flops-diskdel-race-")
        # 铺得足够大，删除发生时扫描多半还没走完这几棵子树。
        for top in range(6):
            for mid in range(6):
                for f in range(6):
                    _write(os.path.join(self.root, f"t{top}", f"m{mid}", f"f{f}.bin"), b"x" * (4096 + f * 311))
        self.reg = DiskScanRegistry()

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def _wait_for_node(self, state, parts, timeout: float = 20.0):
        """等到某个节点被扫进树里（删除只能作用于树里已有的节点）。"""
        deadline = time.time() + timeout
        while time.time() < deadline:
            with state.lock:
                node = _find(state.root_node, parts)
            if node is not None:
                return node
            time.sleep(0.005)
        raise AssertionError(f"节点迟迟没被扫到: {parts}")

    def test_delete_mid_scan_keeps_accounting_exact(self):
        """扫描途中删掉两棵子树，等扫完，整棵树仍要与磁盘现状严丝合缝。"""
        started = self.reg.start(self.root, {"workers": 6, "eagerParallel": True})
        self.assertTrue(started.get("ok"), started)
        scan_id = started["scan_id"]
        state = self.reg._scans[scan_id]
        try:
            for parts in (["t0"], ["t3", "m2"]):
                self._wait_for_node(state, parts)
                res = self.reg.delete_path(scan_id, os.path.join(self.root, *parts))
                self.assertTrue(res.get("ok"), res)
                self.assertFalse(os.path.exists(os.path.join(self.root, *parts)))

            snap = _wait_done(self.reg, scan_id)
            self.assertEqual(snap["status"], "done", "删除把扫描弄挂了")
            self.assertTrue(state.root_node.complete, "祖先的 pending 没归零，整棵树到不了 done")

            # 扫描结束后的树 = 删除之后的磁盘现状，逐节点对账。
            stack = [state.root_node]
            while stack:
                node = stack.pop()
                if node.kind != "dir":
                    continue
                self.assertEqual(node.size, _du(node.path), f"size drifted at {node.path}")
                self.assertEqual(node.size, sum(c.size for c in node.children.values()), f"double count at {node.path}")
                stack.extend(node.children.values())
        finally:
            self.reg.stop(scan_id)

    def test_delete_incomplete_dir_reports_removed_bytes_and_unknown_freed(self):
        """删「仍在扫描、但已经有部分数据」的目录：
        - removed_bytes 必须是正数（树里已经扣掉的已知部分，且树账仍自洽）；
        - 但扫描未完成无法确定实际释放量（既可能还有未扫到的文件，也可能含硬链接），
          因此 estimated_freed_bytes / freed_bytes 必须为 None，freed_status 为 unknown。
        """
        scan_id = "manual-incomplete-delete"
        state = _ScanState(scan_id, self.root, {})
        self.reg._scans[scan_id] = state
        walker = _ParallelWalker(state, True, None, 1)
        queue = [state.root_node]
        found = False
        while queue:
            node = queue.pop(0)
            new_dirs: list = []
            walker._expand(node, new_dirs)
            queue.extend(new_dirs)
            t0 = _find(state.root_node, ["t0"])
            if t0 is not None and t0.kind == "dir" and not t0.complete and t0.size > 0:
                found = True
                break
        self.assertTrue(found, "没等到一个「仍在扫描但已有部分数据」的目录")

        try:
            res = self.reg.delete_path(scan_id, os.path.join(self.root, "t0"))
            self.assertTrue(res.get("ok"), res)
            self.assertEqual(res.get("kind"), "dir")
            self.assertGreater(res.get("removed_bytes"), 0, "未完成目录的 removed_bytes 应反映已从树扣减的已知部分")
            self.assertIsNone(res.get("estimated_freed_bytes"))
            self.assertIsNone(res.get("freed_bytes"))
            self.assertEqual(res.get("freed_status"), "unknown")
            self.assertEqual(res.get("freed_reason"), "incomplete_scan")

            self.assertIsNone(_find(state.root_node, ["t0"]))
            stack = [state.root_node]
            while stack:
                n = stack.pop()
                if n.kind != "dir":
                    continue
                self.assertEqual(n.size, sum(c.size for c in n.children.values()), f"double count at {n.path}")
                stack.extend(n.children.values())

            # 手动跑完剩下的队列（含 t0 子树里残留的、已经断链的节点——应当被 _is_detached
            # 静默吸收，不touch 磁盘），验证收尾后整棵树仍与「删除后的磁盘现状」严丝合缝。
            while queue:
                node = queue.pop(0)
                new_dirs = []
                walker._expand(node, new_dirs)
                queue.extend(new_dirs)
            self.assertEqual(state.root_node.size, _du(self.root))
        finally:
            self.reg.stop(scan_id)

    def test_concurrent_deletes_do_not_corrupt_tree(self):
        """多个线程同时删不同子树（外加重复删同一个）：不崩、不重复扣账。"""
        started = self.reg.start(self.root, {"workers": 6, "eagerParallel": True})
        self.assertTrue(started.get("ok"), started)
        scan_id = started["scan_id"]
        state = self.reg._scans[scan_id]
        try:
            targets = [["t1"], ["t2"], ["t2"], ["t4", "m0"], ["t5", "m5"]]
            for parts in targets:
                self._wait_for_node(state, parts)
            results: list = []
            lock = threading.Lock()

            def worker(parts):
                r = self.reg.delete_path(scan_id, os.path.join(self.root, *parts))
                with lock:
                    results.append((tuple(parts), r))

            threads = [threading.Thread(target=worker, args=(p,)) for p in targets]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=60)
            self.assertEqual(len(results), len(targets))
            for parts, r in results:
                if not r.get("ok"):
                    # 重复删同一个路径时，后到的那次只有两种下场：撞上还在跑的那次（in_progress），
                    # 或者晚到一步、树里已经没有了（not_in_tree）。绝不能是「删了一半」那种假故障：
                    # 两个 rmtree 撞在一条子树上，慢的那个会在半路撞 ENOENT。
                    self.assertIn(r.get("reason"), ("not_in_tree", "in_progress"), (parts, r))
                    self.assertFalse(r.get("partial"), (parts, r))
                self.assertFalse(os.path.exists(os.path.join(self.root, *parts)))

            snap = _wait_done(self.reg, scan_id)
            self.assertEqual(snap["status"], "done")
            self.assertEqual(state.root_node.size, _du(self.root))
        finally:
            self.reg.stop(scan_id)


class TestDeleteHardlinksAndUncertainty(unittest.TestCase):
    """硬链接删除手术与不确定释放量诚实上报测试（Unix 与 Windows NTFS 通用）。"""

    def setUp(self):
        self.base = tempfile.mkdtemp(prefix="flops-diskdel-hl-")
        self.reg = DiskScanRegistry()

    def tearDown(self):
        shutil.rmtree(self.base, ignore_errors=True)

    def test_delete_dir_with_external_hardlink_reports_only_unique_reclaimable(self):
        """复现真实场景：目录含外部硬链接共享大文件 + 少量独占文件，删除只预计释放独占部分。"""
        ext = os.path.join(self.base, "external")
        scan_root = os.path.join(self.base, "workspace")
        target = os.path.join(scan_root, "victim")
        os.makedirs(ext)
        os.makedirs(target)

        shared_ext = os.path.join(ext, "shared.bin")
        shared_in = os.path.join(target, "shared.bin")
        unique_in = os.path.join(target, "unique.bin")
        _write(shared_ext, b"S" * (2 * 1024 * 1024))
        os.link(shared_ext, shared_in)
        _write(unique_in, b"U" * (64 * 1024))

        shared_bytes = _usage(os.lstat(shared_ext))
        unique_bytes = _usage(os.lstat(unique_in))

        scan_id, snap = _scan_to_completion(self.reg, scan_root, {"workers": 4, "eagerParallel": True})
        try:
            victim_snap = next(c for c in snap["root"]["children"] if c["name"] == "victim")
            self.assertEqual(victim_snap["size"], shared_bytes + unique_bytes)
            self.assertEqual(victim_snap["reclaimableStatus"], "estimated")
            self.assertEqual(victim_snap["reclaimableSize"], unique_bytes)
            self.assertEqual(victim_snap["sharedHardlinkSize"], shared_bytes)

            res = self.reg.delete_path(scan_id, target)
            self.assertTrue(res["ok"], res)
            self.assertEqual(res["removed_bytes"], shared_bytes + unique_bytes)
            self.assertEqual(res["estimated_freed_bytes"], unique_bytes)
            self.assertEqual(res["freed_bytes"], unique_bytes)
            self.assertEqual(res["freed_status"], "estimated")
            self.assertEqual(res["freed_reason"], "partial_hardlink")
            self.assertEqual(res["shared_hardlink_bytes"], shared_bytes)
            self.assertTrue(os.path.isfile(shared_ext))
            self.assertEqual(os.lstat(shared_ext).st_nlink, 1)
            self.assertEqual(self.reg._scans[scan_id].root_node.size, 0)
            self.assertEqual(self.reg._scans[scan_id].root_node.reclaimable_size, 0)
        finally:
            self.reg.stop(scan_id)

    def test_delete_sibling_hardlink_dir_keeps_parent_dedup_and_promotes_survivor(self):
        """同扫描根下 dirA 与 dirB 共享硬链接：
        - 删前 parent 去重为 1 份且可释放 1 份，dirA/dirB 各自可释放 0；
        - 删 dirA 后：预计释放 0，parent 大小保持 1 份，dirB 及其文件自动晋升为可释放 1 份；
        - 再删 dirB 后：预计释放 1 份，parent 归零。
        """
        dir_a = os.path.join(self.base, "dirA")
        dir_b = os.path.join(self.base, "dirB")
        os.makedirs(dir_a)
        os.makedirs(dir_b)
        fa = os.path.join(dir_a, "data.bin")
        fb = os.path.join(dir_b, "data.bin")
        _write(fa, b"D" * (512 * 1024))
        os.link(fa, fb)
        b = _usage(os.lstat(fa))

        scan_id, _ = _scan_to_completion(self.reg, self.base, {"workers": 4, "eagerParallel": True})
        state = self.reg._scans[scan_id]
        try:
            self.assertEqual(state.root_node.size, b)
            self.assertEqual(state.root_node.reclaimable_size, b)
            self.assertEqual(state.root_node.children["dirA"].size, b)
            self.assertEqual(state.root_node.children["dirA"].reclaimable_size, 0)
            self.assertEqual(state.root_node.children["dirB"].size, b)
            self.assertEqual(state.root_node.children["dirB"].reclaimable_size, 0)

            res_a = self.reg.delete_path(scan_id, dir_a)
            self.assertTrue(res_a["ok"], res_a)
            self.assertEqual(res_a["removed_bytes"], b)
            self.assertEqual(res_a["estimated_freed_bytes"], 0)
            self.assertEqual(res_a["freed_status"], "estimated")
            self.assertEqual(res_a["freed_reason"], "shared_hardlink")
            self.assertEqual(res_a["shared_hardlink_bytes"], b)

            # parent 去重占用不变，存活的 dirB 与 dirB/data.bin 晋升为可释放
            self.assertEqual(state.root_node.size, b)
            self.assertEqual(state.root_node.reclaimable_size, b)
            node_b = state.root_node.children["dirB"]
            self.assertEqual(node_b.size, b)
            self.assertEqual(node_b.reclaimable_size, b)
            self.assertEqual(node_b.children["data.bin"].reclaimable_size, b)

            res_b = self.reg.delete_path(scan_id, dir_b)
            self.assertTrue(res_b["ok"], res_b)
            self.assertEqual(res_b["estimated_freed_bytes"], b)
            self.assertEqual(res_b["freed_status"], "estimated")
            self.assertNotIn("freed_reason", res_b)
            self.assertEqual(state.root_node.size, 0)
            self.assertEqual(state.root_node.reclaimable_size, 0)
            self.assertEqual(len(state.inodes), 0)
        finally:
            self.reg.stop(scan_id)

    def test_delete_single_file_detects_post_scan_concurrent_hardlink(self):
        """扫完后外部并发新建了硬链接：删单文件时实时 lstat 发现 st_nlink > 1，不能伪报释放。"""
        scan_root = os.path.join(self.base, "root")
        ext = os.path.join(self.base, "ext")
        os.makedirs(scan_root)
        os.makedirs(ext)
        f = os.path.join(scan_root, "solo.bin")
        _write(f, b"Z" * (128 * 1024))
        b = _usage(os.lstat(f))

        scan_id, _ = _scan_to_completion(self.reg, scan_root, {"workers": 2, "eagerParallel": True})
        try:
            # 扫描完成后在目录外新建硬链接
            os.link(f, os.path.join(ext, "late-link.bin"))
            res = self.reg.delete_path(scan_id, f)
            self.assertTrue(res["ok"], res)
            self.assertEqual(res["removed_bytes"], b)
            self.assertEqual(res["estimated_freed_bytes"], 0)
            self.assertEqual(res["freed_status"], "estimated")
            self.assertEqual(res["freed_reason"], "shared_hardlink")
            self.assertEqual(res["shared_hardlink_bytes"], b)
        finally:
            self.reg.stop(scan_id)

    def test_unsupported_platform_degrades_reclaimable_and_delete_to_unknown(self):
        """关闭硬链接统计（hardlink_accounting=False）时：快照与删除均诚实上报 unknown，不伪造释放量。"""
        f = os.path.join(self.base, "sub", "item.bin")
        _write(f, b"W" * (64 * 1024))
        scan_id = "win-degrade"
        state = _ScanState(scan_id, self.base, {}, hardlink_accounting=False)
        self.reg._scans[scan_id] = state
        _ParallelWalker(state, True, None, 1).run()
        state.status = "done"
        try:
            snap = self.reg.snapshot(scan_id)
            self.assertFalse(snap["hardlinkAccounting"])
            self.assertEqual(snap["root"]["reclaimableStatus"], "unknown")
            self.assertEqual(snap["root"]["reclaimableReason"], "unsupported_platform")
            self.assertNotIn("reclaimableSize", snap["root"])

            res = self.reg.delete_path(scan_id, os.path.join(self.base, "sub"))
            self.assertTrue(res["ok"], res)
            self.assertGreater(res["removed_bytes"], 0)
            self.assertIsNone(res["estimated_freed_bytes"])
            self.assertIsNone(res["freed_bytes"])
            self.assertEqual(res["freed_status"], "unknown")
            self.assertEqual(res["freed_reason"], "unsupported_platform")
        finally:
            self.reg.stop(scan_id)

    def test_windows_logical_delete_reports_logical_basis_and_degrades_on_sparse_or_missing_meta(self):
        """模拟 Windows 逻辑口径删除：
        - 正常单文件返回 size_basis="logical" + estimated；
        - 稀疏/云端占位文件返回 unknown (non_physical_logical)；
        - 被锁回退 st_nlink==0 文件返回 unknown (metadata_unavailable)。
        """
        f_normal = os.path.join(self.base, "normal.bin")
        f_sparse = os.path.join(self.base, "sparse.bin")
        f_locked = os.path.join(self.base, "locked.bin")
        for p in (f_normal, f_sparse, f_locked):
            _write(p, b"X" * 8192)

        scan_id = "win-del-sim"
        state = _ScanState(scan_id, self.base, {}, hardlink_accounting=True, is_windows=True, size_basis="logical")
        self.reg._scans[scan_id] = state
        for name, p in (("normal.bin", f_normal), ("sparse.bin", f_sparse), ("locked.bin", f_locked)):
            n = _Node(name, p, "file")
            n.size = 8192
            n.reclaimable_size = 8192
            n.parent = state.root_node
            state.root_node.children[name] = n
            state.root_node.size += 8192
            state.root_node.reclaimable_size += 8192
        state.root_node.complete = True
        state.status = "done"

        def fake_lstat(path):
            if path == f_normal:
                return SimpleNamespace(st_mode=stat_module.S_IFREG | 0o644, st_size=8192, st_dev=1, st_ino=10, st_nlink=1, st_file_attributes=0x20, st_reparse_tag=0)
            if path == f_sparse:
                return SimpleNamespace(st_mode=stat_module.S_IFREG | 0o644, st_size=8192, st_dev=1, st_ino=11, st_nlink=1, st_file_attributes=_WIN_ATTR_SPARSE_FILE, st_reparse_tag=0)
            return SimpleNamespace(st_mode=stat_module.S_IFREG | 0o644, st_size=8192, st_dev=0, st_ino=0, st_nlink=0, st_file_attributes=0x20, st_reparse_tag=0)

        try:
            with mock.patch("os.lstat", side_effect=fake_lstat):
                r_norm = self.reg.delete_path(scan_id, f_normal)
                self.assertTrue(r_norm["ok"], r_norm)
                self.assertEqual(r_norm["size_basis"], "logical")
                self.assertEqual(r_norm["freed_status"], "estimated")
                self.assertEqual(r_norm["estimated_freed_bytes"], 8192)

                r_sparse = self.reg.delete_path(scan_id, f_sparse)
                self.assertTrue(r_sparse["ok"], r_sparse)
                self.assertEqual(r_sparse["size_basis"], "logical")
                self.assertEqual(r_sparse["freed_status"], "unknown")
                self.assertEqual(r_sparse["freed_reason"], "non_physical_logical")
                self.assertIsNone(r_sparse["estimated_freed_bytes"])

                r_locked = self.reg.delete_path(scan_id, f_locked)
                self.assertTrue(r_locked["ok"], r_locked)
                self.assertEqual(r_locked["freed_status"], "unknown")
                self.assertEqual(r_locked["freed_reason"], "metadata_unavailable")
                self.assertIsNone(r_locked["estimated_freed_bytes"])
        finally:
            self.reg.stop(scan_id)

    @unittest.skipUnless(sys.platform == "win32", "Windows 真机 NTFS junction 联接测试")
    def test_windows_real_ntfs_junction_not_traversed_and_delete_preserves_target(self):
        """Windows 真机验证：mklink /J 目录联接不重复计总，删除联接只删联接点不伤目标目录。"""
        target = os.path.join(self.base, "real_target")
        scan_root = os.path.join(self.base, "scan_root")
        os.makedirs(target)
        os.makedirs(scan_root)
        precious = os.path.join(target, "precious.bin")
        _write(precious, b"P" * (256 * 1024))
        junction = os.path.join(scan_root, "junc_to_target")
        subprocess.check_call(["cmd", "/c", "mklink", "/J", junction, target], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        scan_id, snap = _scan_to_completion(self.reg, scan_root, {"workers": 2})
        try:
            j_node = next(c for c in snap["root"]["children"] if c["name"] == "junc_to_target")
            self.assertEqual(j_node["kind"], "symlink")
            self.assertEqual(j_node["size"], 0)
            self.assertEqual(snap["root"]["size"], 0)

            res = self.reg.delete_path(scan_id, junction)
            self.assertTrue(res["ok"], res)
            self.assertFalse(os.path.lexists(junction))
            self.assertTrue(os.path.isfile(precious), "删除 NTFS junction 时误删了目标文件！")
        finally:
            self.reg.stop(scan_id)


if __name__ == "__main__":
    unittest.main()
