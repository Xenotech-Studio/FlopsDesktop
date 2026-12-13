"""
磁盘透镜（Disk Lens）扫描引擎。

设计对齐 docs/devdoc/disk_lens_design.md B.3/B.4/B.5：
- 常驻扫描：每个 scan_id 对应一次并行的「广度优先展开 + 子树完成即冒泡聚合」遍历。协调线程
  提交到共享线程池的一个 worker 里跑，kick off 立即返回 scan_id —— 绝不占用 WS 工具分发的
  8 个池子线程（参见 executor/remote.py 的 _EXECUTOR_POOL_MAX_WORKERS）。
- 并行分片：协调线程再开一个 per-scan 的小线程池（默认 6 个 walker），每个 walker 从共享工作
  队列里领一小批「待展开的目录」，在**锁外**做 scandir + 逐项 lstat（扫盘真正的耗时都在这里），
  只在把子节点挂上树的一小段临界区里持锁。1T 级根目录的细分因此能吃满 I/O 队列深度。
- 但多线程只在**系统调用真的会阻塞**时才划算，而且开多少个是有最优解的：目录项已经在系统缓存
  里时一次 lstat 只要 1~2μs，这时每次 syscall 前后的 GIL 释放/重拿反而成了主要开销 —— 本机实测
  6 线程扫热缓存目录比单线程慢 2 倍还多；就算是冷盘，线程开过头一样会被 GIL 吃掉收益（冷盘镜像
  上 2 线程 1.44x、4 线程 1.19x、6 线程 0.99x、8 线程起转亏）。
  所以线程池是**按需升档到算出来的档位**：协调线程先自己单线程跑一个探测窗口，无竞争地量出
  「墙钟里有多少不是本线程 CPU 时间」（=干等盘的比例），据此按 wall/cpu 定 walker 数
  （见 _walker_target），一次到位、之后不再变。热缓存 / 小目录因此完全走回单线程路径一点不亏，
  慢盘（机械盘、网络盘、外接大盘）则在头几千个目录项内就升到 _WALK_WORKERS_DEFAULT 封顶。
- 树本身由每个 scan 自己的 threading.Lock 保护：walker 持锁做节点级别的小段写，snapshot 读取
  持锁做「按 top_n/max_depth/预算裁剪」的浅拷贝，出锁后再序列化，避免长时间占锁。
- 聚合不再是遍历完之后的独立一趟 DFS：每个目录一展开（scandir 出直接子项）就把新增的
  own_size 实时加给自己和**每一级祖先**，不等子目录扫完。好处是 parent.size 任意时刻都精确
  等于 sum(children.size)——包括扫描中途；pending/complete 只用来追踪「这棵子树还有没有
  没展开到的角落」，跟 size 的冒泡彻底解耦，不会出现子目录已经报出一个数、父目录却因为
  还没「整棵子树都扫完」而显示更小的倒挂。
- focus_path：调用方每次 snapshot 都可以带一个聚焦路径，工作队列据此把该子树（及通往它的
  祖先链）提到最前，效果上等价于 SpaceSniffer 的「子扫描」而不需要单独的接口。
- 磁盘占用口径：Unix 用 st_blocks*512（对齐簇/稀疏文件的真实占地，sizeBasis="allocated_blocks"）；
  Windows 没有 st_blocks，明确口径为逻辑大小 st_size（sizeBasis="logical"），不伪装物理块释放。
- 硬链接去重与预计可释放量（Unix 与 Windows 通用）：
  - Unix 由 entry.stat(follow_symlinks=False) 直接拿到可靠的 st_blocks / st_dev / st_ino / st_nlink；
  - Windows 因 DirEntry.stat 来自 FindFirstFileW（st_dev/st_ino/st_nlink 均为 0），对普通文件额外
    调 os.lstat(path)（CPython 走 CreateFileW(FILE_READ_ATTRIBUTES | FILE_FLAG_OPEN_REPARSE_POINT)
    + GetFileInformationByHandle，不触发云文件水化）拿到真实卷序列号、文件索引与硬链接数，对目录
    仅在存在 reparse point 时判别跨卷挂载与 NTFS 目录联接（junction，按 symlink 叶子处理不递归）。
  - 仅对 st_nlink > 1 的多链接 inode 维护轻量按 inode 索引的活叶节点记录（st_nlink == 1 的普通文件
    零哈希开销），保证：
    1. 任意目录的 size 为该目录内**去重占用**（同一 inode 在目录内出现多次只计一次），结果与
       并行遍历顺序无关；
    2. 任意目录的 reclaimableSize 为**预计可释放量**（仅统计全部 st_nlink 个硬链接均落在该
       目录内的 inode，由全链接 LCA 向上冒泡），精准识别目录外硬链接；
    3. 扫描未完成、扫描失败/停止、含未统计错误、被锁/无权限导致 st_nlink/st_ino 不可得、
       扫描期间链接并发漂移、或 Windows 上存在稀疏/压缩/云端占位文件（st_size 不代表本地物理占用）时，
       一律诚实标记 reclaimableStatus="unknown" 与明确原因，绝不伪报精确释放量。
- 权限错误 / 跨设备边界 / symlink：per-entry 吸收成一个独立的叶子节点，绝不中断兄弟节点
  或整个扫描（对齐 local_delete 的 _preflight_delete_stats catch-and-continue 惯例）。
  error_count 实时向祖先冒泡，避免快照裁剪（top_n/max_depth/最小占比）把深层错误节点裁掉后
  让前端误以为统计完整。
- 删除（delete_path）：用户在透镜里右键删掉一个矩形。真删完之后就地做**树手术**（摘节点 +
  按硬链接存活情况修正祖先去重账与存活兄弟的可释放量），而不是重扫——1T 的盘重扫一次要几分钟，
  为删一个文件重来一遍不可接受。回包显式区分 removed_bytes（从视图移除的节点大小）与
  estimated_freed_bytes / freed_status（预计释放或未知），绝不把树大小伪报成实际释放量。

注册表挂在单个 RuntimeService 实例上（不是跨执行端/跨进程共享的全局单例）：执行端进程
重启，正在跑的扫描天然消失，前端靠 snapshot 返回 unknown scan_id 感知需要重开。
"""
from __future__ import annotations

import errno
import os
import shutil
import stat as stat_module
import sys
import threading
import time
import uuid
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

from .disk_volume import volume_identity

_TOP_N_DEFAULT = 200
_TOP_N_MAX = 1000
# 前端默认渲染 3 层嵌套矩形（对齐 SpaceSniffer 的「文件夹里直接画出子元素」），所以缺省就给到 3；
# 老前端只画一层，多出来的层它直接忽略，向后兼容。
_MAX_DEPTH_DEFAULT = 3
_MAX_DEPTH_MAX = 6
_MAX_CONCURRENT_SCANS = 4
_SCAN_POOL_WORKERS = 4
# 每次扫描的并行 walker 数**上限**（实际用几个由下面的探测算，见 _walker_target）。
# 6 是本机实测的天花板：再往上不管盘多慢都只是徒增 GIL 与锁竞争。
_WALK_WORKERS_DEFAULT = 6
_WALK_WORKERS_MAX = 32
# 探测窗口大小：攒够这么多目录项才下判断，避免被单个大目录的抖动带偏。
# 判定为「不值得并行」就清零重采，于是扫到冷区域时还有机会升档；判定为值得则一次升档到位。
_PROBE_MIN_ENTRIES = 2000
# 一个 walker 一次从队列里领多少个目录：领太多会把活揽光让同伴空转，所以按队列长度和
# walker 数分账，再压一个上限。批量领取同时也把 Condition / state.lock 的往返摊薄了。
_WALK_BATCH_MAX = 16
# 工作队列空但还有 walker 在跑时的等待步长：stop_event 由外部线程设置且不走 Condition，
# 用超时唤醒来保证取消能被及时看见（空转成本可忽略）。
_IDLE_WAIT_SECONDS = 0.2
# 一次 snapshot 最多序列化多少个节点。多层嵌套下 top_n^depth 会爆炸，这个硬预算保证
# 无论树多大，单次响应体量都是常数级；被裁掉的部分照旧折进 otherSize。
_SNAPSHOT_NODE_BUDGET = 6000
# 每深一层，单个父节点下允许展开的孩子数按此系数收敛（200 → 50 → 12 → …），
# 因为越深的矩形在屏幕上越小，画得再多也是亚像素。
_DEPTH_TOP_N_DIVISOR = 4
_MIN_TOP_N_PER_LEVEL = 8
# 小于视图根 1/20000 的节点不下发（在一块 ~700k px² 的画布上还占不到 35 px²）——
# 对齐 SpaceSniffer 的 "Minimum element size"：它同样只是不画，不是不统计。
_MIN_RENDER_FRACTION = 1.0 / 20000.0
# 前端应在 lens tab 关闭时调用 disk_scan_stop 主动释放；万一没调到（浏览器崩溃等），
# 靠这个 TTL 在下次 start() 时顺手清掉陈旧的非 scanning 记录，避免无界累积。
_STALE_RETENTION_SECONDS = 1800.0
# 沿 parent 往上找根时的步数上限（_is_detached）。真实路径深度远够不着，纯粹是防御性护栏：
# 万一哪天有人把树连成环，宁可当作「没被摘掉」照常扫，也不能把 walker 线程转死在这里。
_ANCESTOR_WALK_GUARD = 4096

# 同一 inode 的活链接数达到该阈值时，懒建 covered 祖先集合，避免 pnpm/快照等大扇出硬链接
# 在 _register_hardlink_locked 里反复扫描全量 nodes。
_COVERED_UPGRADE_THRESHOLD = 8

_SCAN_EXECUTOR = ThreadPoolExecutor(max_workers=_SCAN_POOL_WORKERS, thread_name_prefix="disk-scan")

# 本线程 CPU 时间。Linux/macOS/Windows 上 time.thread_time 都有；真缺了就退回进程级 CPU 时间
# （执行端里别的线程在忙时会把它抬高，也就是偏保守地少升档，安全方向）。
_thread_cpu_time = getattr(time, "thread_time", None) or time.process_time


def _walker_target(wall: float, cpu: float, ceiling: int) -> int:
    """探测窗口 →「开几个 walker 才划算」。

    单线程跑一个窗口，墙钟 wall 里只有 cpu 那部分在真干活，剩下的是干等盘。想把等盘的空档
    填满，需要的并发度就是 wall/cpu（Little's law 的退化形式）—— 因为 GIL 是被串行争用的那
    个资源，CPU 部分永远只能一个线程在跑。取整（向下）自带保守偏置，正好抵消线程多了以后
    GIL 交接本身多出来的开销。

    本机实测对得很准：冷盘镜像上量出 wall/cpu≈2.8 → 开 2 个，而 2 线程确实是最快的
    （1.44x；4 线程 1.19x，6 线程 0.99x，8 线程起反而更慢）。热缓存上 wall≈cpu → 保持 1 个。
    """
    if wall <= 0 or cpu <= 0:
        return 1
    return max(1, min(ceiling, int(wall / cpu)))


_WIN_ATTR_REPARSE_POINT = getattr(stat_module, "FILE_ATTRIBUTE_REPARSE_POINT", 0x0400)
_WIN_ATTR_SPARSE_FILE = getattr(stat_module, "FILE_ATTRIBUTE_SPARSE_FILE", 0x0200)
_WIN_ATTR_COMPRESSED = getattr(stat_module, "FILE_ATTRIBUTE_COMPRESSED", 0x0800)
_WIN_ATTR_OFFLINE = getattr(stat_module, "FILE_ATTRIBUTE_OFFLINE", 0x1000)
_WIN_ATTR_RECALL_ON_OPEN = 0x00040000
_WIN_ATTR_RECALL_ON_DATA_ACCESS = 0x00400000
_WIN_ATTR_NON_PHYSICAL_MASK = (
    _WIN_ATTR_SPARSE_FILE
    | _WIN_ATTR_COMPRESSED
    | _WIN_ATTR_OFFLINE
    | _WIN_ATTR_RECALL_ON_OPEN
    | _WIN_ATTR_RECALL_ON_DATA_ACCESS
)
_WIN_REPARSE_TAG_MOUNT_POINT = getattr(stat_module, "IO_REPARSE_TAG_MOUNT_POINT", 0xA0000003)
_WIN_REPARSE_TAG_SYMLINK = getattr(stat_module, "IO_REPARSE_TAG_SYMLINK", 0xA000000C)


def _supports_hardlink_accounting() -> bool:
    """Unix 通过 DirEntry.stat(follow_symlinks=False)、Windows 通过 os.lstat(path) 均可获取
    (st_dev, st_ino, st_nlink)；个别被锁文件或不支持文件系统返回 0 时按叶节点降级为 unknown。
    """
    return True


def _is_win_mount_point_reparse(st: Any) -> bool:
    attrs = int(getattr(st, "st_file_attributes", 0) or 0)
    tag = int(getattr(st, "st_reparse_tag", 0) or 0)
    return bool(attrs & _WIN_ATTR_REPARSE_POINT) and tag == _WIN_REPARSE_TAG_MOUNT_POINT


def _is_win_symlink_reparse(st: Any) -> bool:
    attrs = int(getattr(st, "st_file_attributes", 0) or 0)
    tag = int(getattr(st, "st_reparse_tag", 0) or 0)
    return bool(attrs & _WIN_ATTR_REPARSE_POINT) and tag == _WIN_REPARSE_TAG_SYMLINK


def _is_win_non_physical(st: Any) -> bool:
    """Windows 下稀疏/压缩/云端占位（OneDrive 等）文件的逻辑 st_size 与本地物理占用可能差异悬殊。"""
    attrs = int(getattr(st, "st_file_attributes", 0) or 0)
    return bool(attrs & _WIN_ATTR_NON_PHYSICAL_MASK)


def _disk_usage_bytes(st: Any) -> int:
    blocks = getattr(st, "st_blocks", None)
    if blocks is not None:
        return int(blocks) * 512
    return int(st.st_size)


def _is_under(parent: str, child: str) -> bool:
    """child 是否落在 parent 目录之下（不含相等）。跨平台按 / 和 \\ 两种分隔符判。"""
    base = parent.rstrip("/\\")
    if not base:
        return False
    return child.startswith(base + "/") or child.startswith(base + "\\")


class _Node:
    """扫描树节点。

    - size：该节点（目录）范围内的**去重占用**（Unix 取 st_blocks*512，Windows 退化为 st_size）。
      无跨子目录硬链接时恒等于 sum(child.size)；存在跨子目录硬链接时同一 inode 在父目录只计一次，
      且与并行遍历顺序无关。
    - reclaimable_size：Unix 下硬链接独占的**预计可释放量**（仅统计全部 st_nlink 个硬链接均落在该
      子树内的 inode）。扫描未完成 / error_count > 0 / hardlink_uncertain_count > 0 / Windows 平台
      对外一律标记为 unknown，不向外暴露猜测数字。
    - error_count：子树内 kind=="error" 节点总数，实时向祖先冒泡，避免快照裁剪丢掉深层错误。
    """

    __slots__ = (
        "name",
        "path",
        "kind",
        "size",
        "reclaimable_size",
        "mtime",
        "complete",
        "children",
        "error",
        "error_count",
        "hardlink_leaf_count",
        "hardlink_uncertain_count",
        "metadata_unavailable_count",
        "non_physical_count",
        "inode_id",
        "parent",
        "expanded",
        "pending",
    )

    def __init__(self, name: str, path: str, kind: str) -> None:
        self.name = name
        self.path = path
        self.kind = kind  # "file" | "dir" | "symlink" | "error"
        self.size = 0
        self.reclaimable_size = 0
        self.mtime: Optional[float] = None
        self.complete = kind != "dir"
        self.children: Dict[str, "_Node"] = {}
        self.error: Optional[str] = None
        self.error_count = 1 if kind == "error" else 0
        self.hardlink_leaf_count = 0
        self.hardlink_uncertain_count = 0
        self.metadata_unavailable_count = 0
        self.non_physical_count = 0
        self.inode_id = 0  # 非 0 仅表示这是一个 st_nlink > 1 的多链接叶子节点
        self.parent: Optional["_Node"] = None
        self.expanded = kind != "dir"  # 目录是否已经 scandir 过
        self.pending = 0  # 还欠多少个子目录完成


class _InodeRecord:
    """单个多链接 inode（st_nlink > 1）的活树追踪记录。

    按 inode 存活叶节点列表，而不是在每个祖先目录上复制一份全量 inode 字典：
    普通单链接文件完全不进表；多链接文件内存只与硬链接叶节点数成线性，不乘目录深度。
    """

    __slots__ = (
        "inode_id",
        "key",
        "size",
        "nlink",
        "nodes",
        "nodes_lca",
        "reclaim_lca",
        "conflict",
        "covered",
    )

    def __init__(self, inode_id: int, key: Tuple[int, int], size: int, nlink: int) -> None:
        self.inode_id = inode_id
        self.key = key
        self.size = size
        self.nlink = nlink
        self.nodes: List[_Node] = []
        self.nodes_lca: Optional[_Node] = None
        self.reclaim_lca: Optional[_Node] = None
        self.conflict = False
        self.covered: Optional[Set[_Node]] = None


def _ancestors_to_root(node: Optional[_Node]) -> List[_Node]:
    out: List[_Node] = []
    cur = node
    for _ in range(_ANCESTOR_WALK_GUARD):
        if cur is None:
            break
        out.append(cur)
        cur = cur.parent
    return out


def _lca_pair(a: Optional[_Node], b: Optional[_Node]) -> Optional[_Node]:
    if a is None:
        return b
    if b is None:
        return a
    if a is b:
        return a
    seen = set(_ancestors_to_root(a))
    cur: Optional[_Node] = b
    for _ in range(_ANCESTOR_WALK_GUARD):
        if cur is None:
            return None
        if cur in seen:
            return cur
        cur = cur.parent
    return None


def _lca_of_nodes(nodes: Sequence[_Node]) -> Optional[_Node]:
    if not nodes:
        return None
    cur: Optional[_Node] = nodes[0]
    for n in nodes[1:]:
        cur = _lca_pair(cur, n)
        if cur is None:
            return None
    return cur


def _bubble_uncertain_locked(leaf: _Node) -> None:
    if leaf.hardlink_uncertain_count > 0:
        return
    leaf.hardlink_uncertain_count = 1
    cur = leaf.parent
    while cur is not None:
        cur.hardlink_uncertain_count += 1
        cur = cur.parent


def _mark_inode_conflict_locked(rec: _InodeRecord) -> None:
    """同一 inode 在扫描期间观测到 st_nlink / size 漂移或发现的链接数超过 st_nlink：
    撤销其 reclaim_lca（绝不虚高可释放量）并把所有关联叶节点与祖先标为不确定。
    """
    if rec.reclaim_lca is not None:
        cur: Optional[_Node] = rec.reclaim_lca
        while cur is not None:
            cur.reclaimable_size -= rec.size
            cur = cur.parent
        rec.reclaim_lca = None
    rec.conflict = True
    for s in rec.nodes:
        _bubble_uncertain_locked(s)


def _rebuild_covered_locked(rec: _InodeRecord) -> None:
    if len(rec.nodes) < _COVERED_UPGRADE_THRESHOLD:
        rec.covered = None
        return
    covered: Set[_Node] = set()
    for s in rec.nodes:
        cur = s.parent
        while cur is not None:
            if cur in covered:
                break
            covered.add(cur)
            cur = cur.parent
    rec.covered = covered


def _register_hardlink_locked(
    state: "_ScanState", leaf: _Node, key: Tuple[int, int], nlink: int
) -> None:
    """把一个已挂上活树的多链接叶节点登记到 state.inodes，并精确增量更新祖先的
    去重 size 与全链接 LCA 的 reclaimable_size。调用方须已持有 state.lock。
    """
    iid = state.inode_key_to_id.get(key)
    if iid is None:
        iid = state.next_inode_id
        state.next_inode_id += 1
        rec = _InodeRecord(iid, key, leaf.size, nlink)
        state.inode_key_to_id[key] = iid
        state.inodes[iid] = rec
        leaf.inode_id = iid
        rec.nodes.append(leaf)
        rec.nodes_lca = leaf
        cur = leaf.parent
        while cur is not None:
            cur.size += rec.size
            cur = cur.parent
        return

    rec = state.inodes[iid]
    leaf.inode_id = iid
    if leaf.size != rec.size or nlink != rec.nlink:
        # 扫描期间并发变更：固定记账口径为 rec.size 防加减漂移，同时标为不确定。
        leaf.size = rec.size
        _mark_inode_conflict_locked(rec)

    v_ancs = _ancestors_to_root(leaf.parent)
    if rec.covered is not None:
        for a in v_ancs:
            if a in rec.covered:
                break
            a.size += rec.size
            rec.covered.add(a)
    else:
        anc_index = {a: idx for idx, a in enumerate(v_ancs)}
        cutoff = len(v_ancs)
        for s in rec.nodes:
            cur = s.parent
            while cur is not None:
                idx = anc_index.get(cur)
                if idx is not None:
                    if idx < cutoff:
                        cutoff = idx
                    break
                cur = cur.parent
            if cutoff == 0:
                break
        for a in v_ancs[:cutoff]:
            a.size += rec.size

    rec.nodes.append(leaf)
    if rec.conflict:
        _bubble_uncertain_locked(leaf)
    if rec.covered is None and len(rec.nodes) >= _COVERED_UPGRADE_THRESHOLD:
        _rebuild_covered_locked(rec)

    rec.nodes_lca = _lca_pair(rec.nodes_lca, leaf)
    if len(rec.nodes) > rec.nlink:
        _mark_inode_conflict_locked(rec)
    elif not rec.conflict and rec.reclaim_lca is None and len(rec.nodes) == rec.nlink:
        lca = rec.nodes_lca
        rec.reclaim_lca = lca
        cur = lca
        while cur is not None:
            cur.reclaimable_size += rec.size
            cur = cur.parent


def _complete_locked(node: _Node) -> None:
    """把 node 及其「刚好也满足完成条件」的祖先链标记为完成。调用方须已持有 state.lock。

    size 早已经在 _expand 里实时冒泡给祖先了，这里纯粹是完成状态的传播：父亲只有在
    「自己已经展开过」且「所有子目录都完成了」时才轮到它完成。
    """
    n = node
    while True:
        n.complete = True
        parent = n.parent
        if parent is None:
            return
        parent.pending -= 1
        if parent.pending > 0 or not parent.expanded:
            return
        n = parent


def _is_detached(node: _Node, root: _Node) -> bool:
    """node 是否已被 delete_path 从活树上摘掉（它自己或某个祖先断了链）。

    无锁读：只沿 parent 往上走。与并发删除擦肩而过时最坏情况是白扫一个刚被删掉的目录一次
    （scandir 直接 ENOENT，吸收成 error 节点挂在已经断链的子树上，不影响活树的账）——
    换来的是不必为每次目录展开去抢 state.lock。CPython 里 __slots__ 属性的读写本身是原子的。
    """
    n = node
    for _ in range(_ANCESTOR_WALK_GUARD):
        if n is root:
            return False
        parent = n.parent
        if parent is None:
            return True
        n = parent
    return False


def _collect_hardlink_leaves(root: _Node) -> Dict[int, Set[_Node]]:
    """只下钻 hardlink_leaf_count > 0 的分支，收集待摘除子树内受影响的多链接叶节点。"""
    by_inode: Dict[int, Set[_Node]] = {}
    stack: List[_Node] = [root]
    while stack:
        cur = stack.pop()
        if cur.hardlink_leaf_count <= 0:
            continue
        if cur.inode_id != 0:
            bucket = by_inode.get(cur.inode_id)
            if bucket is None:
                by_inode[cur.inode_id] = {cur}
            else:
                bucket.add(cur)
        elif cur.children:
            for child in cur.children.values():
                if child.hardlink_leaf_count > 0:
                    stack.append(child)
    return by_inode


def _detach_locked(state: "_ScanState", node: _Node) -> int:
    """把一个已经从磁盘上删掉的节点从树上摘除，并修正祖先的去重账、错误计数与存活硬链接的可释放量。
    调用方须已持有 state.lock。

    返回被摘除节点自身的视图占用大小（removed_bytes，**不是**保证释放的磁盘空间——释放量由调用方
    结合硬链接与完成态单独计算）。重复调用幂等（第二次 node.parent 为 None，直接返回 0）。
    """
    parent = node.parent
    if parent is None:
        return 0  # 已经被摘过 / 本身就是扫描根（调用方拒绝删根）
    if parent.children.get(node.name) is node:
        del parent.children[node.name]
    # 断链必须发生在改账之前：被删子树里可能还有 walker 在跑，它们展开时的冒泡沿 parent
    # 往上走，走到这里就是终点（parent=None），绝不会再加回活树上。
    node.parent = None
    pending_dir = node.kind == "dir" and not node.complete
    removed_size = max(0, int(node.size))
    removed_reclaimable = max(0, int(node.reclaimable_size))
    removed_errors = node.error_count
    removed_hl_leaves = node.hardlink_leaf_count
    removed_uncertain = node.hardlink_uncertain_count
    removed_meta_unavail = node.metadata_unavailable_count
    removed_non_physical = node.non_physical_count

    if removed_hl_leaves == 0:
        cur: Optional[_Node] = parent
        while cur is not None:
            cur.size -= removed_size
            cur.reclaimable_size -= removed_reclaimable
            cur.error_count -= removed_errors
            cur.hardlink_uncertain_count -= removed_uncertain
            cur.metadata_unavailable_count -= removed_meta_unavail
            cur.non_physical_count -= removed_non_physical
            cur = cur.parent
    else:
        removed_by_inode = _collect_hardlink_leaves(node)
        hl_dedup_sum = 0
        hl_reclaim_inside_sum = 0
        for iid in removed_by_inode:
            rec = state.inodes.get(iid)
            if rec is None:
                continue
            hl_dedup_sum += rec.size
            if rec.reclaim_lca is not None and _is_detached(rec.reclaim_lca, state.root_node):
                hl_reclaim_inside_sum += rec.size
        unique_size = max(0, removed_size - hl_dedup_sum)
        unique_reclaimable = max(0, removed_reclaimable - hl_reclaim_inside_sum)

        p_ancs = _ancestors_to_root(parent)
        for a in p_ancs:
            a.size -= unique_size
            a.reclaimable_size -= unique_reclaimable
            a.error_count -= removed_errors
            a.hardlink_leaf_count -= removed_hl_leaves
            a.hardlink_uncertain_count -= removed_uncertain
            a.metadata_unavailable_count -= removed_meta_unavail
            a.non_physical_count -= removed_non_physical

        p_anc_index = {a: idx for idx, a in enumerate(p_ancs)}
        for iid, rem_set in removed_by_inode.items():
            rec = state.inodes.get(iid)
            if rec is None:
                continue
            b = rec.size
            k_removed = len(rem_set)
            surviving = [s for s in rec.nodes if s not in rem_set]
            rec.nodes = surviving

            if not surviving:
                for a in p_ancs:
                    a.size -= b
            else:
                cutoff = len(p_ancs)
                for s in surviving:
                    cur = s.parent
                    while cur is not None:
                        idx = p_anc_index.get(cur)
                        if idx is not None:
                            if idx < cutoff:
                                cutoff = idx
                            break
                        cur = cur.parent
                    if cutoff == 0:
                        break
                for a in p_ancs[:cutoff]:
                    a.size -= b

            old_lca = rec.reclaim_lca
            rec.nlink = max(0, rec.nlink - k_removed)
            if not surviving:
                if old_lca is not None:
                    for a in p_ancs:
                        a.reclaimable_size -= b
                state.inodes.pop(iid, None)
                state.inode_key_to_id.pop(rec.key, None)
            else:
                _rebuild_covered_locked(rec)
                new_lca = _lca_of_nodes(surviving)
                rec.nodes_lca = new_lca
                if old_lca is not None:
                    # 删前全部链接都在活树内，删后剩余链接数 == 新 nlink，且都在活树内：
                    # new_lca 要么等于 old_lca，要么在其之下——从 new_lca 往上到 old_lca（不含）
                    # 的每个存活祖先（含单剩链接本身）同步晋升为可释放！
                    rec.reclaim_lca = new_lca
                    cur = new_lca
                    while cur is not None and cur is not old_lca:
                        cur.reclaimable_size += b
                        cur = cur.parent

    if pending_dir:
        parent.pending -= 1
        if parent.pending <= 0 and parent.expanded and not parent.complete:
            _complete_locked(parent)
    state.bump()
    return removed_size


def _delete_error(exc: OSError, path: str) -> Dict[str, Any]:
    """OSError → 结构化错误。reason 是给前端分类提示用的稳定码（前端不解析 errno/英文文案）。"""
    eno = getattr(exc, "errno", None)
    if eno in (errno.EACCES, errno.EPERM, errno.EROFS):
        reason = "permission"
    elif eno == errno.ENOENT:
        reason = "not_found"
    elif eno in (errno.EBUSY, errno.ETXTBSY, errno.ENOTEMPTY):
        reason = "busy"
    else:
        reason = "io"
    # 出错的可能是 rmtree 递归到的某个子路径（exc.filename），带上更有助于定位。
    failed_at = getattr(exc, "filename", None)
    out: Dict[str, Any] = {"ok": False, "reason": reason, "error": str(exc), "path": path}
    if failed_at and str(failed_at) != path:
        out["failed_at"] = str(failed_at)
    return out


def _make_child_node(
    entry: Any,
    stay_on_device: bool,
    root_dev: Optional[int],
    hardlink_accounting: bool,
    is_windows: Optional[bool] = None,
    lstat_fn: Any = os.lstat,
    stat_fn: Any = os.stat,
) -> Tuple[_Node, Optional[Tuple[int, int]], int]:
    """把一个目录项变成节点。这里有 lstat 的系统调用开销，务必在 state.lock 之外调用。
    返回 (node, inode_key_if_multilink, st_nlink)。
    """
    win = (sys.platform == "win32") if is_windows is None else bool(is_windows)
    name = entry.name
    path = entry.path
    try:
        st = entry.stat(follow_symlinks=False)
    except OSError as e:
        n = _Node(name, path, "error")
        n.error = str(e)
        n.complete = True
        return n, None, 0
    mode = st.st_mode

    if stat_module.S_ISLNK(mode) or (win and _is_win_symlink_reparse(st)):
        # symlink 本身记一个极小叶子节点，绝不跟随、绝不递归 —— 直接规避符号链接环。
        n = _Node(name, path, "symlink")
        n.size = 0 if win else _disk_usage_bytes(st)
        n.mtime = st.st_mtime
        n.complete = True
        if not hardlink_accounting or win:
            n.reclaimable_size = 0 if win else n.reclaimable_size
            return n, None, 1 if win else 0
        nlink = int(getattr(st, "st_nlink", 0) or 0)
        ino = int(getattr(st, "st_ino", 0) or 0)
        if nlink > 1 and ino != 0:
            n.hardlink_leaf_count = 1
            return n, (int(st.st_dev), ino), nlink
        if nlink == 1:
            n.reclaimable_size = n.size
            return n, None, 1
        n.metadata_unavailable_count = 1
        return n, None, nlink

    if stat_module.S_ISDIR(mode):
        if win and _is_win_mount_point_reparse(st):
            # Windows IO_REPARSE_TAG_MOUNT_POINT 涵盖卷挂载目录与 NTFS 目录联接（junction）：
            # 跨卷挂载且 stay_on_device 时按跨设备跳过；同卷 junction 按 symlink 叶子处理，避免重复计总或死循环。
            if stay_on_device and root_dev is not None:
                try:
                    target_dev = int(getattr(stat_fn(path), "st_dev", 0) or 0)
                    if target_dev != 0 and target_dev != root_dev:
                        n = _Node(name, path, "error")
                        n.error = "cross-device mount, skipped (stay_on_device)"
                        n.complete = True
                        return n, None, 0
                except OSError:
                    pass
            n = _Node(name, path, "symlink")
            n.size = 0
            n.reclaimable_size = 0
            n.mtime = st.st_mtime
            n.complete = True
            return n, None, 1
        entry_dev = int(getattr(st, "st_dev", 0) or 0)
        # Windows 上普通子目录的 DirEntry.stat().st_dev 为 0，不能误判为跨设备。
        if stay_on_device and root_dev is not None and (not win or entry_dev != 0) and entry_dev != root_dev:
            n = _Node(name, path, "error")
            n.error = "cross-device mount, skipped (stay_on_device)"
            n.complete = True
            return n, None, 0
        n = _Node(name, path, "dir")
        n.mtime = st.st_mtime
        return n, None, 0

    n = _Node(name, path, "file")
    n.mtime = st.st_mtime
    n.complete = True

    if win and hardlink_accounting:
        # Windows DirEntry.stat() 来自 FindFirstFileW（st_dev/st_ino/st_nlink 为 0），
        # 必须调用 os.lstat(path) 通过 GetFileInformationByHandle 获取真实卷号、文件索引与硬链接数。
        try:
            st = lstat_fn(path)
        except FileNotFoundError as e:
            err = _Node(name, path, "error")
            err.error = str(e)
            err.complete = True
            return err, None, 0
        except OSError:
            # 仍保留 FindFirstFileW 拿到的逻辑大小用于 treemap 展示，但把元数据标为不可得（释放量降级未知）。
            n.size = _disk_usage_bytes(st)
            n.metadata_unavailable_count = 1
            return n, None, 0

    n.size = _disk_usage_bytes(st)
    if not hardlink_accounting:
        return n, None, 0

    non_physical = win and _is_win_non_physical(st)
    nlink = int(getattr(st, "st_nlink", 0) or 0)
    ino = int(getattr(st, "st_ino", 0) or 0)
    dev = int(getattr(st, "st_dev", 0) or 0)

    if nlink <= 0 or (win and (ino == 0 or dev == 0)) or (not win and nlink > 1 and ino == 0):
        # Windows 被锁文件回退 FindFirstFileW（st_nlink/st_ino/st_dev==0）或特殊虚拟 FS：降级未知。
        n.metadata_unavailable_count = 1
        return n, None, nlink
    if nlink > 1:
        n.hardlink_leaf_count = 1
        if non_physical:
            n.non_physical_count = 1
        return n, (dev, ino), nlink
    if non_physical:
        n.non_physical_count = 1
        return n, None, 1
    n.reclaimable_size = n.size
    return n, None, 1


def _reclaimable_meta(
    node: _Node,
    hardlink_accounting: bool,
    scan_status: str = "done",
) -> Tuple[Optional[int], str, Optional[str]]:
    """返回 (reclaimable_size, reclaimable_status, reclaimable_reason)。"""
    if node.kind == "error":
        return None, "unknown", "error_node"
    if not hardlink_accounting:
        return None, "unknown", "unsupported_platform"
    if scan_status == "error":
        return None, "unknown", "scan_error"
    if not node.complete:
        return None, "unknown", "scan_stopped" if scan_status == "stopped" else "scanning"
    if node.error_count > 0:
        return None, "unknown", "scan_errors"
    if node.metadata_unavailable_count > 0:
        return None, "unknown", "metadata_unavailable"
    if node.hardlink_uncertain_count > 0:
        return None, "unknown", "concurrent_change"
    if node.non_physical_count > 0:
        return None, "unknown", "non_physical_logical"
    return max(0, int(node.reclaimable_size)), "estimated", None


def _node_head(
    node: _Node,
    hardlink_accounting: bool = True,
    scan_status: str = "done",
) -> Dict[str, Any]:
    """节点自身的字段（不含 children）。"""
    out: Dict[str, Any] = {
        "name": node.name,
        "path": node.path,
        "kind": node.kind,
        "size": node.size,
        "complete": node.complete,
    }
    if node.mtime is not None:
        out["mtime"] = node.mtime
    if node.error is not None:
        out["error"] = node.error
    if node.error_count > 0:
        out["errorCount"] = node.error_count
    if node.kind == "dir":
        out["childCount"] = len(node.children)
    if node.hardlink_leaf_count > 0:
        out["hasHardlinks"] = True
    reclaimable, status, reason = _reclaimable_meta(node, hardlink_accounting, scan_status)
    out["reclaimableStatus"] = status
    if reclaimable is not None:
        out["reclaimableSize"] = reclaimable
        shared = max(0, int(node.size) - reclaimable)
        if shared > 0:
            out["sharedHardlinkSize"] = shared
    elif reason is not None:
        out["reclaimableReason"] = reason
    return out


def _level_cap(top_n: int, depth: int) -> int:
    if depth <= 0:
        return top_n
    cap = top_n // (_DEPTH_TOP_N_DIVISOR**depth)
    return max(_MIN_TOP_N_PER_LEVEL, cap)


def _serialize_view(
    node: _Node,
    top_n: int,
    max_depth: int,
    hardlink_accounting: bool = True,
    scan_status: str = "done",
) -> Dict[str, Any]:
    """把一棵（子）树裁剪成响应体。调用方须已持有 state.lock。

    按层展开（而不是深度优先），这样全局节点预算总是先喂饱浅层：哪怕某个巨型子树把预算吃光，
    用户第一眼看到的那一层也是完整的。被裁掉的孩子照旧折进父节点的 otherSize。
    errorCount 由 _node_head 直接从实时冒泡的 node.error_count 产出，不受裁剪影响。
    """
    out = _node_head(node, hardlink_accounting, scan_status)
    remaining = _SNAPSHOT_NODE_BUDGET
    root_total = max(0, int(node.size))
    min_size = int(root_total * _MIN_RENDER_FRACTION)
    frontier: List[Any] = [(node, out, 0)]
    while frontier and remaining > 0:
        next_frontier: List[Any] = []
        for src, dst, depth in frontier:
            if src.kind != "dir" or depth >= max_depth or not src.children:
                continue
            ordered = sorted(src.children.values(), key=lambda n: n.size, reverse=True)
            cap = _level_cap(top_n, depth)
            emitted: List[Dict[str, Any]] = []
            other = 0
            for child in ordered:
                too_small = depth > 0 and min_size > 0 and child.size < min_size
                if len(emitted) >= cap or remaining <= 0 or too_small:
                    other += child.size
                    continue
                head = _node_head(child, hardlink_accounting, scan_status)
                emitted.append(head)
                remaining -= 1
                next_frontier.append((child, head, depth + 1))
            if emitted:
                dst["children"] = emitted
            if other > 0:
                dst["otherSize"] = other
        frontier = next_frontier
    return out


class _ScanState:
    def __init__(
        self,
        scan_id: str,
        root_path: str,
        options: Dict[str, Any],
        hardlink_accounting: Optional[bool] = None,
        is_windows: Optional[bool] = None,
        size_basis: Optional[str] = None,
    ) -> None:
        self.scan_id = scan_id
        self.root_path = root_path
        self.options = options
        self.is_windows = (sys.platform == "win32") if is_windows is None else bool(is_windows)
        self.hardlink_accounting = (
            _supports_hardlink_accounting() if hardlink_accounting is None else bool(hardlink_accounting)
        )
        if size_basis is not None:
            self.size_basis = size_basis
        else:
            self.size_basis = "logical" if (self.is_windows or not hasattr(os.stat_result, "st_blocks")) else "allocated_blocks"
        self.lock = threading.Lock()
        self.status = "scanning"  # scanning | done | error | stopped
        self.error: Optional[str] = None
        self.generation = 0
        self.focus_path: Optional[str] = None
        self.stop_event = threading.Event()
        base_name = os.path.basename(root_path.rstrip("/\\")) or root_path
        self.root_node = _Node(base_name, root_path, "dir")
        # 仅追踪 st_nlink > 1 的多链接 inode，由 self.lock 保护。
        self.next_inode_id = 1
        self.inode_key_to_id: Dict[Tuple[int, int], int] = {}
        self.inodes: Dict[int, _InodeRecord] = {}
        # 正在删除中的路径（delete_path 的占位），由 self.lock 保护。两个客户端同时删同一棵
        # 子树时，慢的那个会在半路撞上快的那个正在删的目录，报出一个「删了一半」的假故障 ——
        # 有这个占位就能提前把它挡成一句「正在删除中」。
        self.deleting: set = set()
        self.created_at = time.time()
        self.last_touch = self.created_at

    def bump(self) -> None:
        """调用方须已持有 self.lock。"""
        self.generation += 1
        self.last_touch = time.time()


class _ParallelWalker:
    """一次扫描的并行遍历：N 个 walker 共享一个「待展开目录」队列。

    队列分成 focus / main 两条：focus 里是聚焦子树及其祖先链上的目录，永远先出队。
    main 保持先进先出，于是浅层目录先被展开 —— 前端几秒内就能看到根下面那一层的大致结构。
    """

    def __init__(
        self,
        state: _ScanState,
        stay_on_device: bool,
        root_dev: Optional[int],
        workers: int,
        eager_parallel: bool = False,
    ) -> None:
        self._state = state
        self._stay_on_device = stay_on_device
        self._root_dev = root_dev
        self._workers = workers
        self._eager_parallel = eager_parallel
        self._cv = threading.Condition()
        self._main: deque = deque()
        self._focus: deque = deque()
        self._active = 0  # 正在展开目录的 walker 数
        self._focus_key: Optional[str] = None
        self._fatal: Optional[BaseException] = None
        self._pool: Optional[ThreadPoolExecutor] = None
        self._running = 1  # 在跑的 walker 数（协调线程自己算一个）
        # 升档探测（只有协调线程会碰，单线程期间无竞争，所以不用加锁）
        self._probe_entries = 0
        self._probe_wall = 0.0
        self._probe_cpu = 0.0

    def run(self) -> None:
        with self._cv:
            self._main.append(self._state.root_node)
        try:
            if self._eager_parallel:
                self._escalate(self._workers)
            # 协调线程自己就是 0 号 walker：单线程期间它也是那把无竞争的探测尺。
            self._walk(coordinator=True)
        finally:
            if self._pool is not None:
                self._pool.shutdown(wait=True)
                self._pool = None
        if self._fatal is not None:
            raise self._fatal

    def _escalate(self, target: int) -> None:
        """把 walker 数拉到 target。只会发生一次，之后不再变（升档后的测量已被 GIL 竞争污染，
        再拿它做判断只会自我强化）。"""
        if self._pool is not None or target <= 1:
            return
        extra = min(target, self._workers) - 1
        if extra <= 0:
            return
        self._pool = ThreadPoolExecutor(max_workers=extra, thread_name_prefix="disk-walk")
        self._running = extra + 1
        for _ in range(extra):
            self._pool.submit(self._walk, False)

    def _note_probe(self, entries: int, wall: float, cpu: float) -> None:
        """单线程期间累计「有多少时间是干等盘」，够一个窗口就算出该开几个 walker。"""
        if self._pool is not None or self._workers <= 1 or entries <= 0:
            return
        self._probe_entries += entries
        self._probe_wall += wall
        self._probe_cpu += cpu
        if self._probe_entries < _PROBE_MIN_ENTRIES:
            return
        target = _walker_target(self._probe_wall, self._probe_cpu, self._workers)
        if target > 1:
            self._escalate(target)
        else:
            self._probe_entries = 0
            self._probe_wall = 0.0
            self._probe_cpu = 0.0

    # ---- 队列 ----

    def _is_focus_branch(self, path: str) -> bool:
        key = self._focus_key
        if not key:
            return False
        # 聚焦节点本身、它的子孙（子扫描的正题）、以及通往它的祖先（不先展开就够不着）。
        return key == path or _is_under(key, path) or _is_under(path, key)

    def _repartition_locked(self) -> None:
        """focus_path 变了就重排一次队列。调用方须已持有 self._cv。

        focus_path 是无锁读的：CPython 里引用赋值是原子的，而这里只影响遍历顺序这个纯启发式，
        读到上一拍的值最多让优先级晚一个 snapshot 生效 —— 换来的是不必在 _cv 里嵌套 state.lock。
        """
        focus = self._state.focus_path
        key = str(focus) if focus else None
        if key == self._focus_key:
            return
        self._focus_key = key
        merged = list(self._focus) + list(self._main)
        self._focus.clear()
        self._main.clear()
        for n in merged:
            (self._focus if self._is_focus_branch(n.path) else self._main).append(n)

    def _pop_batch(self) -> List[_Node]:
        with self._cv:
            while True:
                if self._state.stop_event.is_set() or self._fatal is not None:
                    return []
                self._repartition_locked()
                queue = self._focus or self._main
                if queue:
                    # 按在跑的 walker 数分账再压上限：既别把活揽光，也别一个一个领导致全在抢锁。
                    want = max(1, min(len(queue) // self._running, _WALK_BATCH_MAX))
                    batch = [queue.popleft() for _ in range(min(want, len(queue)))]
                    self._active += 1
                    return batch
                if self._active == 0:
                    # 队列空且没人在跑 —— 整棵树走完了，把还在等的同伴一起放出去。
                    self._cv.notify_all()
                    return []
                self._cv.wait(_IDLE_WAIT_SECONDS)

    def _push_done(self, new_dirs: List[_Node]) -> None:
        with self._cv:
            for n in new_dirs:
                (self._focus if self._is_focus_branch(n.path) else self._main).append(n)
            self._active -= 1
            self._cv.notify_all()

    # ---- 展开 ----

    def _walk(self, coordinator: bool) -> None:
        while True:
            batch = self._pop_batch()
            if not batch:
                return
            try:
                wall0 = time.perf_counter()
                cpu0 = _thread_cpu_time()
                entries_seen = 0
                new_dirs: List[_Node] = []
                for node in batch:
                    entries_seen += self._expand(node, new_dirs)
                if coordinator:
                    self._note_probe(entries_seen, time.perf_counter() - wall0, _thread_cpu_time() - cpu0)
            except BaseException as e:  # noqa: BLE001 —— walker 里的任何异常都要落到协调线程，不能被池吞掉
                with self._cv:
                    if self._fatal is None:
                        self._fatal = e
                    self._active -= 1
                    self._cv.notify_all()
                return
            self._push_done(new_dirs)

    def _expand(self, node: _Node, new_dirs: List[_Node]) -> int:
        """展开一个目录：把新发现的子目录追加进 new_dirs，返回处理了多少个目录项。"""
        state = self._state
        # 队列里可能躺着刚被用户删掉的整棵子树：别再花 scandir 去证实它没了。
        if _is_detached(node, state.root_node):
            return 0
        try:
            with os.scandir(node.path) as it:
                entries = list(it)
        except OSError as e:
            with state.lock:
                if _is_detached(node, state.root_node):
                    return 0
                node.kind = "error"
                node.error = str(e)
                node.expanded = True
                node.pending = 0
                if node.error_count == 0:
                    node.error_count = 1
                    ancestor = node.parent
                    while ancestor is not None:
                        ancestor.error_count += 1
                        ancestor = ancestor.parent
                _complete_locked(node)
                state.bump()
            return 0
        # scandir + 逐项 lstat 都在锁外：这是整个扫描里唯一值钱的部分，必须能真并行。
        hl_on = state.hardlink_accounting
        is_win = state.is_windows
        built = [
            _make_child_node(entry, self._stay_on_device, self._root_dev, hl_on, is_windows=is_win)
            for entry in entries
        ]
        own_dirs: List[_Node] = []
        unique_size = 0
        unique_reclaimable = 0
        own_errors = 0
        own_hl_leaves = 0
        own_uncertain = 0
        own_meta_unavail = 0
        own_non_physical = 0
        hl_items: List[Tuple[_Node, Tuple[int, int], int]] = []
        for child, ino_key, nlink in built:
            if child.kind == "dir":
                own_dirs.append(child)
            elif ino_key is not None:
                hl_items.append((child, ino_key, nlink))
                own_hl_leaves += 1
                own_non_physical += child.non_physical_count
            else:
                unique_size += child.size
                unique_reclaimable += child.reclaimable_size
                own_errors += child.error_count
                own_uncertain += child.hardlink_uncertain_count
                own_meta_unavail += child.metadata_unavailable_count
                own_non_physical += child.non_physical_count

        with state.lock:
            # 持锁后再复核一次是否已断链，防止并发 delete_path 摘除祖先之后把死叶节点注册进 state.inodes。
            if _is_detached(node, state.root_node):
                return len(entries)
            for child, _, _ in built:
                child.parent = node
                node.children[child.name] = child
            if (
                unique_size
                or unique_reclaimable
                or own_errors
                or own_hl_leaves
                or own_uncertain
                or own_meta_unavail
                or own_non_physical
            ):
                cur: Optional[_Node] = node
                while cur is not None:
                    cur.size += unique_size
                    cur.reclaimable_size += unique_reclaimable
                    cur.error_count += own_errors
                    cur.hardlink_leaf_count += own_hl_leaves
                    cur.hardlink_uncertain_count += own_uncertain
                    cur.metadata_unavailable_count += own_meta_unavail
                    cur.non_physical_count += own_non_physical
                    cur = cur.parent
            for leaf, ino_key, nlink in hl_items:
                _register_hardlink_locked(state, leaf, ino_key, nlink)
            node.expanded = True
            node.pending = len(own_dirs)
            if not own_dirs:
                _complete_locked(node)
            state.bump()
        new_dirs.extend(own_dirs)
        return len(entries)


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
        遍历早已在推进，这里只是换一个序列化起点）。缺省仍是扫描根。
        找不到该节点（还没被遍历摸到 / 路径不对）时退化为返回扫描根，附 view_path_missing 提示。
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
            root_dict = _serialize_view(
                view_node,
                tn,
                md,
                hardlink_accounting=state.hardlink_accounting,
                scan_status=state.status,
            )
            out: Dict[str, Any] = {
                "ok": True,
                "status": state.status,
                "generation": state.generation,
                "sizeBasis": state.size_basis,
                "hardlinkAccounting": state.hardlink_accounting,
                "root": root_dict,
            }
            if view_missing:
                out["view_path_missing"] = True
            if state.error:
                out["error"] = state.error
            volume_path = view_node.path if not view_missing and view_node.kind == "dir" else None
        if volume_path is not None:
            try:
                # The OS reports the containing volume even for a nested directory.
                # Query the selected path so mount points and Windows mounted folders work.
                usage = shutil.disk_usage(volume_path)
                if 0 <= usage.used <= usage.total and usage.total > 0:
                    volume: Dict[str, Any] = {"used_bytes": usage.used, "total_bytes": usage.total}
                    label, mount_point = volume_identity(volume_path)
                    if label:
                        volume["label"] = label
                    if mount_point:
                        volume["mount_point"] = mount_point
                    out["volume_usage"] = volume
            except OSError:
                pass  # An unmounted or inaccessible volume must not break the scan view.
        return out

    def stop(self, scan_id: str) -> Dict[str, Any]:
        with self._lock:
            state = self._scans.pop(scan_id, None)
        if state is None:
            return {"ok": True, "already_gone": True}
        state.stop_event.set()
        return {"ok": True}

    def delete_path(self, scan_id: str, path: str) -> Dict[str, Any]:
        """永久删除扫描树里的一个节点：文件/软链 os.unlink（不跟随），目录 shutil.rmtree。

        这是**用户在磁盘透镜里右键点删除**的落点，不是模型工具：不走 local_delete 那套
        「云端复核 + __double_check_approved」链（人自己点的，UI 上另有一次确认弹窗），
        但 local_delete 的另外两条硬约束原样保留：
        - 目标必须落在扫描根**之下**（严格子树；扫描根自己拒删，对齐 delete_workspace_path 的
          "Refusing to delete workspace root directory" —— 根没了这次扫描也就没有根了）；
        - 一切 OSError 吸收成结构化 {"ok": False, "reason": ...} 返回，绝不上抛。

        与扫描本身不同，删除是同步跑完才回包的（调用方要等结果），因此**会**占住一个 WS 工具
        分发线程直到 rmtree 结束 —— 与 local_delete 同惯例，用户手动触发、频次极低，可接受。

        并发（扫描仍在跑时删）：真正的 unlink/rmtree 在**锁外**做（rmtree 一棵大树可能要几秒，
        持锁会把所有 walker 一起堵死），删完再持锁做树手术，且届时**重读**节点的
        complete/size —— 所以「walker 恰好在我们删的同时把这个目录标成完成/error 并冒泡了」
        这类竞态天然被吸收：手术看到的是那一刻的真实账。反过来，walker 在被删子树里
        scandir 撞 ENOENT 也只是在一棵马上要断链的子树里记个 error 叶子，不污染活树。
        """
        with self._lock:
            state = self._scans.get(scan_id)
        if state is None:
            return {"ok": False, "reason": "unknown_scan", "error": f"unknown scan_id: {scan_id}"}
        target = str(path or "").strip()
        if not target:
            return {"ok": False, "reason": "bad_request", "error": "path is required"}

        with state.lock:
            node = self._find_node_locked(state, target)
            if node is state.root_node:
                return {
                    "ok": False,
                    "reason": "is_scan_root",
                    "error": "refusing to delete the scan root; 换一个扫描目标再删",
                    "path": target,
                }
            if node is None:
                # 越界（不在扫描根之下）和「还没扫到 / 已经不在树里」要分开报：前者是安全边界，
                # 后者只是时序，前端提示完全不同。
                if not _is_under(state.root_path, target):
                    return {
                        "ok": False,
                        "reason": "outside_scan_root",
                        "error": f"path is outside the scan root: {target}",
                        "path": target,
                    }
                return {
                    "ok": False,
                    "reason": "not_in_tree",
                    "error": f"path is not in the current scan tree: {target}",
                    "path": target,
                }
            if node.kind == "error":
                # 权限不足扫不到 / 跨设备挂载点：树里连尺寸都不准，更不该在这里递归删。
                return {
                    "ok": False,
                    "reason": "unsupported_node",
                    "error": "这个节点扫描时就没能读取（权限或挂载点），不支持在透镜里删除",
                    "path": target,
                }
            kind = node.kind
            name = node.name
            # 往下一律用树里的规范路径（就是前端右键那个节点的 path），而不是入参那串：
            # 校验过的是它，删的也该是它。
            target = node.path
            conflict = any(
                d == target or _is_under(d, target) or _is_under(target, d) for d in state.deleting
            )
            if conflict:
                # 同一棵子树上已经有一次删除在跑（另一个客户端 / 另一个窗口）。让它删完就是了 ——
                # 两个 rmtree 撞在一起只会让慢的那个在半路撞上 ENOENT，报出一个假的「删了一半」。
                return {"ok": False, "reason": "in_progress", "error": "该路径正在删除中", "path": target}
            state.deleting.add(target)

        try:
            return self._delete_resolved(state, node, target, kind, name)
        finally:
            with state.lock:
                state.deleting.discard(target)

    @staticmethod
    def _delete_resolved(state: _ScanState, node: _Node, target: str, kind: str, name: str) -> Dict[str, Any]:
        """delete_path 校验通过之后的后半段：锁外真删 + 持锁做树手术。"""
        try:
            st = os.lstat(target)
        except FileNotFoundError:
            # 磁盘上早就没了（别处删过 / 上一次删除只是回包丢了）：不算失败，照旧做树手术让视图追上；
            # 但本次并未真实释放空间，绝不把 removed_bytes 伪报成 freed_bytes。
            with state.lock:
                removed = _detach_locked(state, node)
            return {
                "ok": True,
                "already_gone": True,
                "path": target,
                "name": name,
                "kind": kind,
                "removed_bytes": removed,
                "estimated_freed_bytes": None,
                "freed_bytes": None,
                "freed_status": "already_gone",
                "freed_reason": "already_gone",
            }
        except OSError as e:
            return _delete_error(e, target)

        mode = st.st_mode
        is_win = state.is_windows
        is_win_link_dir = is_win and stat_module.S_ISDIR(mode) and (
            _is_win_mount_point_reparse(st) or _is_win_symlink_reparse(st)
        )
        actual = (
            "symlink"
            if (stat_module.S_ISLNK(mode) or is_win_link_dir)
            else ("dir" if stat_module.S_ISDIR(mode) else "file")
        )
        if actual != kind:
            # 扫描之后类型变了（目录被换成软链等）。宁可让用户重扫一次，也不能拿「树里是文件」
            # 的心智去 rmtree 一棵现在才出现的目录。
            return {
                "ok": False,
                "reason": "type_changed",
                "error": f"磁盘上的类型已变化（树里是 {kind}，现在是 {actual}），请重新扫描后再删",
                "path": target,
            }

        try:
            if actual == "dir":
                # rmtree 拒绝对软链动手（且 POSIX 上走 fd-based 递归），上面的 lstat 判型只是
                # 让错误更早、更好读，真正的防线在 rmtree 自己。
                shutil.rmtree(target)
            elif actual == "symlink" and is_win and stat_module.S_ISDIR(mode):
                # Windows 目录软链与 NTFS 目录联接（junction）必须用 os.rmdir 仅删除链接本身，绝不跟随目标。
                os.rmdir(target)
            else:
                os.unlink(target)  # 文件/POSIX软链/Windows文件软链：删链接本身，绝不跟随到目标
        except OSError as e:
            if os.path.lexists(target):
                # 目录删了一半失败（典型：里面某个子目录没权限）——树里的尺寸随之失真，
                # 但**不做**手术：此刻没有任何可靠依据算得出还剩多少，交给用户重扫。
                out = _delete_error(e, target)
                out["partial"] = actual == "dir"
                return out
            # 报了错但目标其实已经没了：按成功走完手术。

        estimated_freed: Optional[int] = None
        freed_status = "unknown"
        freed_reason: Optional[str] = None
        shared_bytes = 0

        with state.lock:
            hardlink_accounting = state.hardlink_accounting
            size_basis = state.size_basis
            if actual == "dir":
                reclaimable, r_status, r_reason = _reclaimable_meta(node, hardlink_accounting, state.status)
                node_size = max(0, int(node.size))
                removed = _detach_locked(state, node)
                if r_status == "estimated" and reclaimable is not None:
                    estimated_freed = reclaimable
                    freed_status = "estimated"
                    shared_bytes = max(0, node_size - reclaimable)
                    if shared_bytes > 0 and estimated_freed == 0:
                        freed_reason = "shared_hardlink"
                    elif shared_bytes > 0:
                        freed_reason = "partial_hardlink"
                else:
                    freed_status = "unknown"
                    freed_reason = "incomplete_scan" if r_reason == "scanning" else (r_reason or "unknown")
            else:
                removed = _detach_locked(state, node)
                if not hardlink_accounting:
                    freed_status = "unknown"
                    freed_reason = "unsupported_platform"
                elif actual == "symlink" and is_win:
                    estimated_freed = 0
                    freed_status = "estimated"
                else:
                    live_nlink = int(getattr(st, "st_nlink", 0) or 0)
                    live_ino = int(getattr(st, "st_ino", 0) or 0)
                    live_dev = int(getattr(st, "st_dev", 0) or 0)
                    live_usage = _disk_usage_bytes(st)
                    if live_nlink <= 0 or (is_win and (live_ino == 0 or live_dev == 0)) or (not is_win and live_nlink > 1 and live_ino == 0):
                        freed_status = "unknown"
                        freed_reason = "metadata_unavailable"
                    elif is_win and _is_win_non_physical(st):
                        freed_status = "unknown"
                        freed_reason = "non_physical_logical"
                    elif live_nlink == 1:
                        estimated_freed = live_usage
                        freed_status = "estimated"
                    else:
                        estimated_freed = 0
                        freed_status = "estimated"
                        freed_reason = "shared_hardlink"
                        shared_bytes = live_usage

        res: Dict[str, Any] = {
            "ok": True,
            "path": target,
            "name": name,
            "kind": kind,
            "removed_bytes": removed,
            "estimated_freed_bytes": estimated_freed,
            "freed_bytes": estimated_freed,
            "freed_status": freed_status,
            "size_basis": size_basis,
        }
        if freed_reason is not None:
            res["freed_reason"] = freed_reason
        if shared_bytes > 0:
            res["shared_hardlink_bytes"] = shared_bytes
        return res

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

    @staticmethod
    def _resolve_workers(raw: Any) -> int:
        try:
            n = int(raw)
        except (TypeError, ValueError):
            return _WALK_WORKERS_DEFAULT
        if n <= 0:
            return _WALK_WORKERS_DEFAULT
        return max(1, min(n, _WALK_WORKERS_MAX))

    def _run_scan(self, state: _ScanState) -> None:
        try:
            stay_on_device = bool(state.options.get("stayOnDevice", True))
            workers = self._resolve_workers(state.options.get("workers"))
            # eagerParallel：跳过探测直接开满线程。给测试和压测用，正常客户端不传。
            eager = bool(state.options.get("eagerParallel", False))
            root_dev = None
            try:
                root_dev = os.stat(state.root_path).st_dev
            except OSError:
                pass
            _ParallelWalker(state, stay_on_device, root_dev, workers, eager_parallel=eager).run()
            with state.lock:
                state.status = "stopped" if state.stop_event.is_set() else "done"
                state.bump()
        except Exception as e:  # noqa: BLE001 —— 扫描线程内的任何异常都不能上抛到线程池吞掉，落成 error 态
            with state.lock:
                state.status = "error"
                state.error = str(e)
                state.bump()
