"""Project run-summary detection from README/docs and file layout."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, Dict, List, Optional

from ..shared.config import RuntimeErrorResponse


def parse_json_line(data_line: str) -> Optional[Dict[str, Any]]:
    data_line = data_line.strip()
    if not data_line:
        return None
    try:
        return json.loads(data_line)
    except json.JSONDecodeError:
        return None


def extract_repo_url(text: str) -> Optional[str]:
    http_match = re.search(r"https?://[^\s\"'>]+", text)
    if http_match:
        return http_match.group(0).rstrip(").,")
    ssh_match = re.search(r"git@[^\s\"'>]+:[^\s\"'>]+", text)
    if ssh_match:
        return ssh_match.group(0).rstrip(").,")
    return None


def repo_name_from_url(repo_url: str) -> str:
    normalized = repo_url.strip().rstrip("/")
    if normalized.endswith(".git"):
        normalized = normalized[: -len(".git")]
    if ":" in normalized and "://" not in normalized and normalized.startswith("git@"):
        normalized = normalized.split(":")[-1]
    name = normalized.split("/")[-1]
    name = name.strip()
    if not name:
        raise RuntimeErrorResponse(400, "Cannot infer repository name from URL")
    return name


def safe_read_text(path: Path, max_bytes: int = 200_000) -> str:
    # 只读 max_bytes，不整文件读进来再切片：切片版本在一个 4GB 的日志/二进制上会先分配 4GB。
    with path.open("rb") as fh:
        data = fh.read(max_bytes)
    return data.decode("utf-8", errors="ignore")


def count_text_lines(path: Path) -> int:
    """流式统计文件行数（按换行符 +1），不把整文件读进内存。空文件返回 0。"""
    newlines = 0
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(1 << 20)
            if not chunk:
                break
            newlines += chunk.count(b"\n")
    try:
        size = path.stat().st_size
    except OSError:
        size = 0
    return (newlines + 1) if size else 0


def safe_read_text_head_tail(path: Path, max_bytes: int = 200_000):
    """读整文件；超 max_bytes 时头尾各留一段、中间省略（而非只留开头）。

    对只增不减的日志尤其重要：纯留开头会让读取者把"开头的截断点"误当成最新进度，
    保留尾部才能看到真正的末尾。头 60% / 尾 40%，两端在换行处裁齐避免半行。
    返回 (content, truncated, total_lines)。

    【内存】不整文件读进内存：先 stat 拿大小，小文件才整读；超 max_bytes 时只 seek 读头尾两段，
    行数交给流式的 count_text_lines。旧实现无条件 `path.read_bytes()`，点开一个 4GB 的视频/日志
    就是执行端上一次 4GB 分配（Cocoder 打开任意文件都会走到这里）。
    """
    try:
        total = path.stat().st_size
    except OSError:
        total = 0

    if total <= max_bytes:
        with path.open("rb") as fh:
            raw = fh.read(max_bytes + 1)
        # stat 与真实读取之间文件可能被改大；以实际读到的字节为准，超了就落到下面的头尾分支。
        if len(raw) <= max_bytes:
            total_lines = (raw.count(b"\n") + 1) if raw else 0
            return raw.decode("utf-8", errors="ignore"), False, total_lines
        total = max(total, len(raw))

    head_budget = (max_bytes * 3) // 5
    tail_budget = max_bytes - head_budget
    with path.open("rb") as fh:
        head_bytes = fh.read(head_budget)
        fh.seek(0, 2)
        total = fh.tell()  # 以打开那一刻的真实大小为准（stat 之后可能已变）
        fh.seek(max(0, total - tail_budget))
        tail_bytes = fh.read(tail_budget)
    total_lines = count_text_lines(path)
    head = head_bytes.decode("utf-8", errors="ignore")
    tail = tail_bytes.decode("utf-8", errors="ignore")
    # 头部丢掉结尾残行，尾部丢掉开头残行
    nl = head.rfind("\n")
    if nl != -1:
        head = head[:nl]
    nl = tail.find("\n")
    if nl != -1:
        tail = tail[nl + 1:]
    omitted = total - head_budget - tail_budget
    marker = (
        "\n\n"
        "===== ⚠ 文件过长，中间已省略（这不是文件的真实结尾邻近处）=====\n"
        f"全文共 {total_lines} 行 / 约 {total} 字节；本次只回传了【开头 {head_budget} 字节】"
        f"+【结尾 {tail_budget} 字节】，中间约 {omitted} 字节未包含。\n"
        "上方是文件开头、下方是文件真正的结尾（含最后几行）。\n"
        "如果你在看日志/进度，请以【下方结尾部分】为准，不要把上方开头的最后一行当成最新状态。\n"
        f"需要中间内容：用 offset（起始行，1-based，全文共 {total_lines} 行）配合 limit 分页读取。\n"
        "===== ⬇ 以下为文件结尾部分 ⬇ =====\n\n"
    )
    return head + marker + tail, True, total_lines


def collect_candidate_files(project_path: Path) -> List[Path]:
    candidates: List[Path] = []
    root_candidates = [
        "README.md", "README.MD", "README", "readme.md", "Readme.md",
        "CONTRIBUTING.md", "docs/README.md", "docs/readme.md", "docs/getting-started.md",
        "docs/quickstart.md", "package.json", "pyproject.toml", "requirements.txt",
        "Pipfile", "Makefile", "docker-compose.yml", "docker-compose.yaml",
    ]
    for rel in root_candidates:
        p = project_path / rel
        if p.exists() and p.is_file():
            candidates.append(p)
    return candidates


def extract_run_steps_from_text(text: str) -> List[str]:
    patterns = [
        r"\bnpm install\b", r"\bnpm run dev\b", r"\bnpm run start\b", r"\bnpm start\b",
        r"\bpnpm install\b", r"\bpnpm dev\b", r"\bpnpm start\b",
        r"\byarn install\b", r"\byarn dev\b", r"\byarn start\b",
        r"\bpip install -r requirements\.txt\b", r"\bpip install\b", r"\bpython -m venv\b",
        r"\bpython3? [\w./-]+\.py\b", r"\buvicorn [^\n`]+", r"\bpoetry install\b",
        r"\bpoetry run [^\n`]+", r"\bmake\b", r"\bdocker compose up\b", r"\bdocker-compose up\b",
        r"\bgo run [^\n`]+",
    ]
    steps: List[str] = []
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        line = line.lstrip("-*0123456789. ").strip()
        for pattern in patterns:
            if re.search(pattern, line):
                steps.append(line)
                break
    seen = set()
    deduped = []
    for step in steps:
        key = step.lower()
        if key in seen:
            continue
        seen.add(key)
        deduped.append(step)
    return deduped


def fallback_steps_by_files(project_path: Path) -> List[str]:
    steps: List[str] = []
    if (project_path / "package.json").exists():
        steps.extend(["npm install", "npm run dev"])
    if (project_path / "requirements.txt").exists():
        steps.extend(["python -m venv .venv", "pip install -r requirements.txt"])
    if (project_path / "pyproject.toml").exists():
        steps.extend(["poetry install", "poetry run <entry-command>"])
    if (project_path / "docker-compose.yml").exists() or (project_path / "docker-compose.yaml").exists():
        steps.append("docker compose up")
    if (project_path / "Makefile").exists():
        steps.append("make")
    seen = set()
    deduped = []
    for item in steps:
        if item not in seen:
            seen.add(item)
            deduped.append(item)
    return deduped


def build_run_summary(project_path: Path) -> Dict[str, Any]:
    candidates = collect_candidate_files(project_path)
    evidence_files = [str(p.relative_to(project_path)) for p in candidates]
    extracted_steps: List[str] = []
    for file_path in candidates:
        try:
            content = safe_read_text(file_path)
            extracted_steps.extend(extract_run_steps_from_text(content))
        except Exception:
            continue
    seen = set()
    run_steps = []
    for step in extracted_steps:
        key = step.lower()
        if key in seen:
            continue
        seen.add(key)
        run_steps.append(step)
    if not run_steps:
        run_steps = fallback_steps_by_files(project_path)
    confidence = "high" if run_steps and evidence_files else "low"
    if run_steps and not evidence_files:
        confidence = "medium"
    notes = []
    if not run_steps:
        notes.append("未在 README/docs 中提取到明确运行命令，请手动查看项目文档。")
    if not evidence_files:
        notes.append("未找到常见文档或清单文件，推断信息有限。")
    return {
        "run_steps": run_steps,
        "evidence_files": evidence_files,
        "confidence": confidence,
        "notes": notes,
    }
