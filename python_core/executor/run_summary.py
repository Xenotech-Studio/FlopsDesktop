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
    data = path.read_bytes()[:max_bytes]
    return data.decode("utf-8", errors="ignore")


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
