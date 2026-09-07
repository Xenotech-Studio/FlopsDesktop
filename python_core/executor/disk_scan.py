"""
磁盘透镜（Disk Lens）扫描引擎。

设计对齐 docs/disk_lens_design.md B.3/B.4/B.5：
- 常驻扫描：每个 scan_id 对应一次「BFS 摸骨架 -> 优先级 DFS 聚合定尺寸」的两阶段扫描，
  提交到共享线程池的一个 worker 线程里跑，kick off 立即返回 scan_id —— 绝不占用 WS 工具
  分发的 8 个池子线程（参见 executor/remote.py 的 _EXECUTOR_POOL_MAX_WORKERS）。
- 树本身由每个 scan 自己的 threading.Lock 保护：worker 线程持锁做节点级别的小段写，
  snapshot 读取持锁做「按 top_n/max_depth 裁剪」的浅拷贝，出锁后再序列化，避免长时间占锁。
- focus_path：调用方每次 snapshot 都可以带一个聚焦路径，工作线程在聚合阶段据此提升
  该子树的遍历优先级，效果上等价于 SpaceSniffer 的「子扫描」而不需要单独的接口。
- 磁盘占用口径：Unix 用 st_blocks*512（对齐簇/稀疏文件的真实占地），Windows 没有
  st_blocks，退化为逻辑大小 st_size。
- 权限错误 / 跨设备边界 / symlink：per-entry 吸收成一个独立的叶子节点，绝不中断兄弟节点
  或整个扫描（对齐 local_delete 的 _preflight_delete_stats catch-and-continue 惯例）。

注册表挂在单个 RuntimeService 实例上（不是跨执行端/跨进程共享的全局单例）：执行端进程
重启，正在跑的扫描天然消失，前端靠 snapshot 返回 unknown scan_id 感知需要重开。
"""
from __future__ import annotations

import os
import stat as stat_module
import threading
import time
import uuid
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

_TOP_N_DEFAULT = 200
_TOP_N_MAX = 1000
_MAX_DEPTH_DEFAULT = 2
_MAX_DEPTH_MAX = 6
_MAX_CONCURRENT_SCANS = 4
_SCAN_POOL_WORKERS = 4
# 前端应在 lens tab 关闭时调用 disk_scan_stop 主动释放；万一没调到（浏览器崩溃等），
# 靠这个 TTL 在下次 start() 时顺手清掉陈旧的非 scanning 记录，避免无界累积。
_STALE_RETENTION_SECONDS = 1800.0

_SCAN_EXECUTOR = ThreadPoolExecutor(max_workers=_SCAN_POOL_WORKERS, thread_name_prefix="disk-scan")


def _disk_usage_bytes(st: "os.stat_result") -> int:
    blocks = getattr(st, "st_blocks", None)
    if blocks is not None:
        return int(blocks) * 512
    return int(st.st_size)


class _Node:
    """扫描树节点。dir 节点的 size 在 complete=True 之前会持续增长（聚合阶段自底向上累加）。"""

    __slots__ = ("name", "path", "kind", "size", "mtime", "complete", "children", "error")

    def __init__(self, name: str, path: str, kind: str) -> None:
        self.name = name
        self.path = path
        self.kind = kind  # "file" | "dir" | "symlink" | "error"
        self.size = 0
        self.mtime: Optional[float] = None
        self.complete = kind != "dir"
        self.children: Dict[str, "_Node"] = {}
        self.error: Optional[str] = None

    def to_dict(self, top_n: int, max_depth: int, depth: int = 0) -> Dict[str, Any]:
        out: Dict[str, Any] = {
            "name": self.name,
            "path": self.path,
            "kind": self.kind,
            "size": self.size,
            "complete": self.complete,
        }
        if self.mtime is not None:
            out["mtime"] = self.mtime
        if self.error is not None:
            out["error"] = self.error
        if self.kind != "dir":
            return out
        out["childCount"] = len(self.children)
        if depth >= max_depth:
            return out
        ordered = sorted(self.children.values(), key=lambda n: n.size, reverse=True)
        top = ordered[:top_n]
        rest = ordered[top_n:]
        out["children"] = [c.to_dict(top_n, max_depth, depth + 1) for c in top]
        if rest:
            out["otherSize"] = sum(c.size for c in rest)
        return out


class _ScanState:
    def __init__(self, scan_id: str, root_path: str, options: Dict[str, Any]) -> None:
        self.scan_id = scan_id
        self.root_path = root_path
        self.options = options
        self.lock = threading.Lock()
        self.status = "scanning"  # scanning | done | error | stopped
        self.error: Optional[str] = None
        self.generation = 0
        self.focus_path: Optional[str] = None
        self.stop_event = threading.Event()
        base_name = os.path.basename(root_path.rstrip("/\\")) or root_path
        self.root_node = _Node(base_name, root_path, "dir")
        self.created_at = time.time()
        self.last_touch = self.created_at

    def bump(self) -> None:
        """调用方须已持有 self.lock。"""
        self.generation += 1
        self.last_touch = time.time()


class DiskScanRegistry:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._scans: Dict[str, _ScanState] = {}

    # ---- 对应 local_disk_scan_start / _snapshot / _stop 三个工具 ----

    def start(self, resolved_path: str, options: Optional[Dict[str, Any]]) -> Dict[str, Any]:
        p = Path(resolved_path)
        if not p.exists():
            return {"ok": False, "error": f"path not found: {resolved_path}"}
        if not p.is_dir():
            return {"ok": False, "error": f"not a directory: {resolved_path}"}
        with self._lock:
            self._sweep_stale_locked()
            active = sum(1 for s in self._scans.values() if s.status == "scanning")
            if active >= _MAX_CONCURRENT_SCANS:
                return {
                    "ok": False,
                    "error": f"too many concurrent disk scans on this executor (max {_MAX_CONCURRENT_SCANS}); close some 磁盘透镜 tabs first",
                }
            scan_id = uuid.uuid4().hex
            state = _ScanState(scan_id, str(p), dict(options or {}))
            self._scans[scan_id] = state
        _SCAN_EXECUTOR.submit(self._run_scan, state)
        return {"ok": True, "scan_id": scan_id, "status": "scanning"}

    def snapshot(
        self,
        scan_id: str,
        focus_path: Optional[str] = None,
        top_n: Optional[int] = None,
        max_depth: Optional[int] = None,
        view_path: Optional[str] = None,
    ) -> Dict[str, Any]:
        """view_path：下钻时把返回树的「根」换成扫描树里已存在的某个内部节点（导航，不重扫——
        BFS 早已摸过全树骨架，聚合也在持续推进，这里只是换一个序列化起点）。缺省仍是扫描根。
        找不到该节点（还没被 BFS 摸到 / 路径不对）时退化为返回扫描根，附 view_path_missing 提示。
        """
        with self._lock:
            state = self._scans.get(scan_id)
        if state is None:
            return {"ok": False, "error": f"unknown scan_id: {scan_id}"}
        tn = min(int(top_n), _TOP_N_MAX) if top_n else _TOP_N_DEFAULT
        md = min(int(max_depth), _MAX_DEPTH_MAX) if max_depth else _MAX_DEPTH_DEFAULT
        tn = max(1, tn)
        md = max(0, md)
        with state.lock:
            if focus_path:
                state.focus_path = str(focus_path)
            view_node = state.root_node
            view_missing = False
            if view_path:
                found = self._find_node_locked(state, str(view_path))
                if found is not None:
                    view_node = found
                else:
                    view_missing = True
            root_dict = view_node.to_dict(tn, md)
            out: Dict[str, Any] = {
                "ok": True,
                "status": state.status,
                "generation": state.generation,
                "root": root_dict,
            }
            if view_missing:
                out["view_path_missing"] = True
            if state.error:
                out["error"] = state.error
        return out

    def stop(self, scan_id: str) -> Dict[str, Any]:
        with self._lock:
            state = self._scans.pop(scan_id, None)
        if state is None:
            return {"ok": True, "already_gone": True}
        state.stop_event.set()
        return {"ok": True}

    # ---- 内部 ----

    @staticmethod
    def _find_node_locked(state: _ScanState, target_path: str) -> Optional[_Node]:
        """调用方须已持有 state.lock。按路径分量从扫描根往下走到目标节点；none 表示还不在树里。"""
        root_path = state.root_path
        if target_path == root_path:
            return state.root_node
        try:
            rel = os.path.relpath(target_path, root_path)
        except ValueError:
            return None
        if rel in (os.curdir, ""):
            return state.root_node
        if rel.startswith(".."):
            return None  # target 不在扫描根之下
        node = state.root_node
        for part in rel.split(os.sep):
            if not part or part == os.curdir:
                continue
            if node.kind != "dir":
                return None
            child = node.children.get(part)
            if child is None:
                return None
            node = child
        return node

    def _sweep_stale_locked(self) -> None:
        """调用方须已持有 self._lock。清掉 30 分钟以上没被 snapshot/stop 碰过的终态扫描。"""
        now = time.time()
        stale = [
            sid
            for sid, s in self._scans.items()
            if s.status != "scanning" and (now - s.last_touch) > _STALE_RETENTION_SECONDS
        ]
        for sid in stale:
            self._scans.pop(sid, None)

    def _run_scan(self, state: _ScanState) -> None:
        try:
            stay_on_device = bool(state.options.get("stayOnDevice", True))
            root_dev = None
            try:
                root_dev = os.stat(state.root_path).st_dev
            except OSError:
                pass
            self._bfs_skeleton(state, stay_on_device, root_dev)
            if not state.stop_event.is_set():
                self._aggregate(state, state.root_node)
            with state.lock:
                state.status = "stopped" if state.stop_event.is_set() else "done"
                state.bump()
        except Exception as e:  # noqa: BLE001 —— 扫描线程内的任何异常都不能上抛到线程池吞掉，落成 error 态
            with state.lock:
                state.status = "error"
                state.error = str(e)
                state.bump()

    def _bfs_skeleton(self, state: _ScanState, stay_on_device: bool, root_dev: Optional[int]) -> None:
        """第一阶段：广度优先摸出整棵树的骨架（文件当场定 size，目录先占位）。"""
        queue: deque = deque([state.root_node])
        while queue and not state.stop_event.is_set():
            node = queue.popleft()
            try:
                with os.scandir(node.path) as it:
                    entries = list(it)
            except OSError as e:
                with state.lock:
                    node.kind = "error"
                    node.error = str(e)
                    node.complete = True
                    state.bump()
                continue
            new_dirs: List[_Node] = []
            with state.lock:
                for entry in entries:
                    child = self._make_child_node(entry, stay_on_device, root_dev)
                    node.children[entry.name] = child
                    if child.kind == "dir":
                        new_dirs.append(child)
                state.bump()
            queue.extend(new_dirs)

    @staticmethod
    def _make_child_node(entry: "os.DirEntry", stay_on_device: bool, root_dev: Optional[int]) -> _Node:
        name = entry.name
        path = entry.path
        try:
            st = entry.stat(follow_symlinks=False)
        except OSError as e:
            n = _Node(name, path, "error")
            n.error = str(e)
            n.complete = True
            return n
        if stat_module.S_ISLNK(st.st_mode):
            # symlink 本身记一个极小叶子节点，绝不跟随、绝不递归 —— 直接规避符号链接环。
            n = _Node(name, path, "symlink")
            n.size = _disk_usage_bytes(st)
            n.mtime = st.st_mtime
            n.complete = True
            return n
        try:
            is_dir = entry.is_dir(follow_symlinks=False)
        except OSError:
            is_dir = False
        if is_dir:
            if stay_on_device and root_dev is not None and st.st_dev != root_dev:
                n = _Node(name, path, "error")
                n.error = "cross-device mount, skipped (stay_on_device)"
                n.complete = True
                return n
            n = _Node(name, path, "dir")
            n.mtime = st.st_mtime
            return n
        n = _Node(name, path, "file")
        n.size = _disk_usage_bytes(st)
        n.mtime = st.st_mtime
        n.complete = True
        return n

    def _aggregate(self, state: _ScanState, node: _Node) -> int:
        """第二阶段：优先级深度优先聚合，自底向上把子树总和冒泡上来。

        聚焦路径（若有）所在子树优先展开；否则按当前已知权重（文件 size 或已探明子项总和）
        降序展开——两者都只是启发式排序，不是正确性依赖。
        """
        if state.stop_event.is_set():
            return node.size
        if node.kind != "dir":
            return node.size
        with state.lock:
            children = list(node.children.values())
            focus = state.focus_path

        def _priority(n: _Node) -> Tuple[int, int]:
            is_focus_branch = 0
            if focus and (focus == n.path or focus.startswith(n.path.rstrip("/\\") + os.sep)):
                is_focus_branch = 1
            known_weight = n.size if (n.kind != "dir" or n.complete) else sum(c.size for c in n.children.values())
            return (-is_focus_branch, -known_weight)

        children.sort(key=_priority)
        total = 0
        for child in children:
            if state.stop_event.is_set():
                break
            total += self._aggregate(state, child)
        with state.lock:
            node.size = total
            node.complete = True
            state.bump()
        return total
