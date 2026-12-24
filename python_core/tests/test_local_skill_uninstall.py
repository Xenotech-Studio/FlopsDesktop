"""Isolated security & functional tests for Core local skill uninstall and WS skill sync."""
from __future__ import annotations

import os
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest

from python_core.shared.service.runtime_service import RuntimeService


def _make_service(workspace_root: Path, *, allow_outside: bool = False) -> RuntimeService:
    svc = RuntimeService.__new__(RuntimeService)
    svc._workspace_skills_sync_lock = threading.Lock()
    svc._workspace_skills_sync_fn = None
    svc._workspace_root = lambda: workspace_root.resolve()
    svc.config_store = SimpleNamespace(
        load=lambda: {"allow_paths_outside_workspace": allow_outside}
    )
    return svc


def _create_skill(base: Path, rel_root: str, slug: str, *, with_md: bool = True) -> Path:
    d = base.joinpath(*rel_root.split("/")) / slug
    d.mkdir(parents=True, exist_ok=True)
    if with_md:
        (d / "SKILL.md").write_text(f"---\nname: {slug}\ndescription: test\n---\nbody\n", encoding="utf-8")
    (d / "artifacts").mkdir(exist_ok=True)
    (d / "artifacts" / "out.txt").write_text("generated", encoding="utf-8")
    return d


def test_resolve_and_uninstall_valid_skill_triggers_ws_sync(tmp_path: Path):
    ws = tmp_path / "ws"
    ws.mkdir()
    skill_dir = _create_skill(ws, ".flops/skills", "demo-skill")

    svc = _make_service(ws)
    sync_calls = []
    svc._set_workspace_skills_sync_trigger(lambda: sync_calls.append("synced"))

    # resolve_skill_for_local_uninstall validates WITHOUT deleting anything
    res_check = svc.resolve_skill_for_local_uninstall({
        "skill_slug": "demo-skill",
        "skill_md_relative": ".flops/skills/demo-skill/SKILL.md",
    })
    assert res_check["ok"] is True
    assert Path(res_check["skill_dir_abs"]) == skill_dir.resolve()
    assert res_check["removed_relative"] == ".flops/skills/demo-skill"
    assert skill_dir.is_dir()
    assert sync_calls == []

    # uninstall deletes directory + artifacts and immediately triggers WS sync
    res_del = svc.uninstall_skill_from_flops_workspace({
        "skill_slug": "demo-skill",
        "skill_md_relative": ".flops/skills/demo-skill/SKILL.md",
    })
    assert res_del["ok"] is True
    assert res_del["removed_relative"] == ".flops/skills/demo-skill"
    assert res_del["synced"] is True
    assert not skill_dir.exists()
    assert sync_calls == ["synced"]


def test_duplicate_slug_across_flops_and_legacy_skills_respects_relative_path(tmp_path: Path):
    ws = tmp_path / "ws"
    ws.mkdir()
    primary = _create_skill(ws, ".flops/skills", "dup")
    legacy = _create_skill(ws, "skills", "dup")

    svc = _make_service(ws)
    res = svc.uninstall_skill_from_flops_workspace({
        "skill_slug": "dup",
        "skill_md_relative": "skills/dup/SKILL.md",
    })
    assert res["ok"] is True
    assert res["removed_relative"] == "skills/dup"
    assert not legacy.exists()
    assert primary.is_dir()


@pytest.mark.parametrize(
    "payload",
    [
        {"skill_md_relative": "../outside/SKILL.md"},
        {"skill_md_relative": ".flops/skills/../../outside/SKILL.md"},
        {"skill_md_relative": "/etc/passwd"},
        {"skill_md_relative": "~/something/SKILL.md"},
        {"skill_md_relative": "C:\\temp\\SKILL.md"},
        {"skill_md_relative": ".flops/skills"},
        {"skill_md_relative": "skills"},
        {"skill_md_relative": ".flops/skills/a/nested/SKILL.md"},
        {"skill_md_relative": "skills/a/nested/SKILL.md"},
        {"skill_md_relative": ".flops/skills/.hidden/SKILL.md"},
        {"skill_slug": "../escape"},
        {"skill_slug": "a/b"},
        {"skill_slug": ".hidden"},
        {"skill_slug": "real", "skill_md_relative": ".flops/skills/other/SKILL.md"},
        {"skill_slug": "bad\x00slug"},
    ],
)
def test_rejects_traversal_nested_root_hidden_and_mismatched_paths(tmp_path: Path, payload: dict):
    ws = tmp_path / "ws"
    ws.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "SKILL.md").write_text("outside", encoding="utf-8")
    _create_skill(ws, ".flops/skills", "other")
    nested = ws / ".flops" / "skills" / "a" / "nested"
    nested.mkdir(parents=True)
    (nested / "SKILL.md").write_text("nested", encoding="utf-8")
    hidden = ws / ".flops" / "skills" / ".hidden"
    hidden.mkdir(parents=True)
    (hidden / "SKILL.md").write_text("hidden", encoding="utf-8")

    # Even with allow_paths_outside_workspace=True, skill uninstall MUST stay strictly bounded
    svc = _make_service(ws, allow_outside=True)
    res = svc.resolve_skill_for_local_uninstall(payload)
    assert res["ok"] is False
    assert outside.is_dir()
    assert (ws / ".flops" / "skills" / "other").is_dir()
    assert nested.is_dir()
    assert hidden.is_dir()


def test_rejects_directory_without_first_level_skill_md(tmp_path: Path):
    ws = tmp_path / "ws"
    ws.mkdir()
    no_md = _create_skill(ws, ".flops/skills", "not-a-skill", with_md=False)

    svc = _make_service(ws)
    res = svc.uninstall_skill_from_flops_workspace({
        "skill_slug": "not-a-skill",
        "skill_md_relative": ".flops/skills/not-a-skill/SKILL.md",
    })
    assert res["ok"] is False
    assert "SKILL.md" in res["error"]
    assert no_md.is_dir()


def test_refuses_symlinks_outside_sibling_and_symlinked_skill_root(tmp_path: Path):
    ws = tmp_path / "ws"
    ws.mkdir()
    real_skill = _create_skill(ws, ".flops/skills", "real-skill")
    outside_skill = tmp_path / "external-skill"
    outside_skill.mkdir()
    (outside_skill / "SKILL.md").write_text("external", encoding="utf-8")

    skills_root = ws / ".flops" / "skills"
    sym_out = skills_root / "sym-out"
    os.symlink(outside_skill, sym_out)
    sym_sibling = skills_root / "sym-sibling"
    os.symlink(real_skill, sym_sibling)

    svc = _make_service(ws, allow_outside=True)

    # Symlink to outside workspace refused; target preserved
    r1 = svc.uninstall_skill_from_flops_workspace({
        "skill_slug": "sym-out",
        "skill_md_relative": ".flops/skills/sym-out/SKILL.md",
    })
    assert r1["ok"] is False
    assert "symlink" in r1["error"].lower()
    assert outside_skill.is_dir()
    assert (outside_skill / "SKILL.md").is_file()

    # Symlink to sibling real skill refused; real-skill preserved!
    r2 = svc.uninstall_skill_from_flops_workspace({
        "skill_slug": "sym-sibling",
        "skill_md_relative": ".flops/skills/sym-sibling/SKILL.md",
    })
    assert r2["ok"] is False
    assert "symlink" in r2["error"].lower()
    assert real_skill.is_dir()
    assert (real_skill / "SKILL.md").is_file()

    # Symlinked legacy `skills` root refused; real target preserved!
    real_legacy_target = ws / "important_project_dir"
    real_legacy_target.mkdir()
    proj_skill = real_legacy_target / "my-proj"
    proj_skill.mkdir()
    (proj_skill / "SKILL.md").write_text("project", encoding="utf-8")
    os.symlink(real_legacy_target, ws / "skills")

    r3 = svc.uninstall_skill_from_flops_workspace({
        "skill_slug": "my-proj",
        "skill_md_relative": "skills/my-proj/SKILL.md",
    })
    assert r3["ok"] is False
    assert "symlink" in r3["error"].lower()
    assert proj_skill.is_dir()
