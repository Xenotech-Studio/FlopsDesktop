"""Tests for executor-side SKILL.md YAML frontmatter parsing and workspace scanning."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

FLOPS_DESKTOP_ROOT = Path(__file__).resolve().parents[2]
if str(FLOPS_DESKTOP_ROOT) not in sys.path:
    sys.path.insert(0, str(FLOPS_DESKTOP_ROOT))

from python_core.shared import workspace_skills_scan as scan
from python_core.shared.skill_invoke_prepare import parse_skill_md_frontmatter


def test_folded_block_scalar_variants():
    md_folded = """---
name: superpowers
description: >
  Spec-first, TDD, subagent-driven software development workflow. Use when:
  (1) building any new feature or app,
  (2) debugging a bug or test failure.

  NOT for: one-liner fixes.
---
# Body
"""
    desc = scan._description_from_skill_md_head(md_folded)
    assert desc != ">"
    assert desc.startswith("Spec-first, TDD, subagent-driven software development workflow. Use when: (1)")
    assert "\nNOT for: one-liner fixes." in desc

    md_folded_strip = "---\ndescription: >-\n  First line\n  second line\n---\nbody\n"
    assert scan._description_from_skill_md_head(md_folded_strip) == "First line second line"

    md_folded_keep = "---\ndescription: >+ # trailing comment\n  Line A\n  Line B\n\n---\nbody\n"
    assert scan._description_from_skill_md_head(md_folded_keep) == "Line A Line B"

    md_folded_indent = "---\ndescription: >2\n  Indented line 1\n  Indented line 2\n---\nbody\n"
    assert scan._description_from_skill_md_head(md_folded_indent) == "Indented line 1 Indented line 2"


def test_literal_block_scalar_variants():
    md_literal = """---
name: lit-skill
description: |
  Line one
  Line two
  Line three
---
# Body
"""
    desc = scan._description_from_skill_md_head(md_literal)
    assert desc == "Line one\nLine two\nLine three"

    md_literal_strip = "---\ndescription: |-\n  Alpha\n  Beta\n---\n"
    assert scan._description_from_skill_md_head(md_literal_strip) == "Alpha\nBeta"


def test_plain_multiline_and_quoted_scalars_and_legacy_single_line():
    md_plain_multi = """---
name: plain-multi
description: First sentence continues
  on the second line
  and third line.
---
body
"""
    assert scan._description_from_skill_md_head(md_plain_multi) == (
        "First sentence continues on the second line and third line."
    )

    md_single_quote = """---
name: sq
description: 'It''s a single-quoted
  multiline description.'
---
"""
    assert scan._description_from_skill_md_head(md_single_quote) == (
        "It's a single-quoted multiline description."
    )

    md_double_quote = """---
name: dq
description: "Double-quoted \\"escaped\\" text\\nsecond line"
---
"""
    assert scan._description_from_skill_md_head(md_double_quote) == (
        'Double-quoted "escaped" text\nsecond line'
    )

    # Existing single-line unquoted & quoted formats
    assert scan._description_from_skill_md_head(
        "---\nname: mineru\ndescription: 用 MinerU API 解析 PDF/Word。\n---\n"
    ) == "用 MinerU API 解析 PDF/Word。"
    assert scan._description_from_skill_md_head(
        '\ufeff---\r\nname: win\r\nDescription: "Windows CRLF + BOM"\r\n---\r\n# Body\r\n'
    ) == "Windows CRLF + BOM"


def test_yaml_safety_and_resilient_edge_cases():
    # Safe YAML: arbitrary Python tags MUST NOT execute (yaml.safe_load rejects them)
    md_unsafe = "---\ndescription: !!python/object/apply:os.system ['echo pwned']\n---\n"
    desc_unsafe = scan._description_from_skill_md_head(md_unsafe)
    assert isinstance(desc_unsafe, str)

    # Broken sibling key in third-party SKILL.md must NOT break valid description: >
    md_broken_sibling = """---
name: messy
broken_key: [unclosed: bracket
description: >
  Still extracted cleanly
  even when sibling YAML is malformed.
---
"""
    assert scan._description_from_skill_md_head(md_broken_sibling) == (
        "Still extracted cleanly even when sibling YAML is malformed."
    )

    # Unquoted colon inside single-line description falls back cleanly
    md_unquoted_colon = "---\nname: legacy\ndescription: Tool: parses PDF: fast\n---\n"
    assert scan._description_from_skill_md_head(md_unquoted_colon) == "Tool: parses PDF: fast"

    # Triple-dash inside indented block scalar or body must NOT truncate frontmatter prematurely
    md_inner_dash = """---
name: dash-in-desc
description: |
  Header
  ---
  Footer
---
# Actual body
---
more text
"""
    fm, body = scan.split_skill_md_frontmatter(md_inner_dash)
    assert fm is not None
    assert scan._description_from_skill_md_head(md_inner_dash) == "Header\n---\nFooter"
    assert body.strip().startswith("# Actual body")

    # YAML ... document end marker
    md_dots = "---\ndescription: >\n  Ended by dots\n...\n# Body\n"
    assert scan._description_from_skill_md_head(md_dots) == "Ended by dots"

    # Non-string / missing description returns empty string
    assert scan._description_from_skill_md_head("---\nname: no-desc\n---\n") == ""
    assert scan._description_from_skill_md_head("---\ndescription:\n---\n") == ""
    assert scan._description_from_skill_md_head("---\ndescription: [a, b]\n---\n") == ""
    assert scan._description_from_skill_md_head("# No frontmatter at all\n") == ""


def test_fallback_without_pyyaml(monkeypatch):
    monkeypatch.setattr(scan, "_yaml", None)
    assert scan._description_from_skill_md_head(
        "---\ndescription: >\n  Folded without PyYAML\n  second line\n---\n"
    ) == "Folded without PyYAML second line"
    assert scan._description_from_skill_md_head(
        "---\ndescription: |\n  Lit 1\n  Lit 2\n---\n"
    ) == "Lit 1\nLit 2"


def test_list_workspace_skills_manifest_and_invoke_prepare(tmp_path: Path):
    sp = tmp_path / ".flops" / "skills" / "superpowers"
    sp.mkdir(parents=True)
    (sp / "SKILL.md").write_text(
        """---
name: superpowers
description: >
  Spec-first workflow.
  Multi-line description.
flops_open_tool_packages:
  - "/tools/on_executor/basic"
  - /tools/subagent
---
# Superpowers Body
""",
        encoding="utf-8",
    )
    manifest = scan.list_workspace_skills_manifest(str(tmp_path))
    assert len(manifest) == 1
    assert manifest[0]["skill_slug"] == "superpowers"
    assert manifest[0]["description"] == "Spec-first workflow. Multi-line description."

    meta, body = parse_skill_md_frontmatter((sp / "SKILL.md").read_text(encoding="utf-8"))
    assert meta["flops_open_tool_packages"] == ["/tools/on_executor/basic", "/tools/subagent"]
    assert body.strip() == "# Superpowers Body"
