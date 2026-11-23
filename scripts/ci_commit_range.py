#!/usr/bin/env python3
"""Resolve the exact list of commits to audit in GitHub Actions commit-message CI.

Design goals:
- Never weaken normal push / pull_request commit auditing.
- Never fall back to arbitrary historical rescans (such as ``HEAD -n 50``) on new
  branch pushes, tag pushes, deletions, or force-pushes.
- Avoid GitHub push payload truncation wherever Git graph topology can compute the
  exact range directly (fast-forward/merge pushes, PRs, new branches, tags, and
  feature-branch force-pushes).
- Fail closed (non-zero exit with a clear ``::error::`` diagnostic) whenever an
  unreachable ``before`` commit and a missing/truncated payload prevent safely
  determining the full set of newly introduced commits.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
from typing import Any

ZERO_SHA = '0' * 40
DEFAULT_PAYLOAD_LIMIT = 2048


class RangeError(RuntimeError):
    """Raised when the commit range cannot be determined safely (fail-closed)."""


def _git(cwd: Path, *args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ['git', *args],
        cwd=cwd,
        text=True,
        capture_output=True,
        check=check,
    )


def _resolve_commit(cwd: Path, ref: str) -> str | None:
    if not ref or ref == ZERO_SHA:
        return None
    proc = _git(cwd, 'rev-parse', '-q', '--verify', f'{ref}^{{commit}}', check=False)
    if proc.returncode != 0:
        return None
    sha = proc.stdout.strip()
    return sha or None


def _is_ancestor(cwd: Path, ancestor: str, descendant: str) -> bool:
    proc = _git(cwd, 'merge-base', '--is-ancestor', ancestor, descendant, check=False)
    return proc.returncode == 0


def _rev_list(cwd: Path, include: str, excludes: list[str]) -> list[str]:
    args = ['rev-list', include]
    if excludes:
        args.append('--not')
        args.extend(excludes)
    proc = _git(cwd, *args, check=True)
    return [line.strip() for line in proc.stdout.splitlines() if line.strip()]


def _commit_parents(cwd: Path, sha: str) -> list[str]:
    proc = _git(cwd, 'rev-list', '--parents', '-n', '1', sha, check=True)
    parts = proc.stdout.strip().split()
    return parts[1:] if len(parts) > 1 else []


def _remote_branch_refs(cwd: Path) -> list[str]:
    proc = _git(
        cwd,
        'for-each-ref',
        '--format=%(refname)',
        'refs/remotes/origin',
        check=False,
    )
    if proc.returncode != 0:
        return []
    refs = []
    for line in proc.stdout.splitlines():
        ref = line.strip()
        if not ref or ref == 'refs/remotes/origin/HEAD':
            continue
        refs.append(ref)
    return refs


def _detect_default_branch(cwd: Path, explicit: str, event: dict[str, Any]) -> str | None:
    if explicit:
        return explicit
    repo = event.get('repository')
    if isinstance(repo, dict):
        default_branch = repo.get('default_branch')
        if isinstance(default_branch, str) and default_branch.strip():
            return default_branch.strip()
    proc = _git(cwd, 'symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD', check=False)
    if proc.returncode == 0:
        sym = proc.stdout.strip()
        if sym.startswith('origin/'):
            return sym[len('origin/'):]
    for candidate in ('master', 'main'):
        if _resolve_commit(cwd, f'refs/remotes/origin/{candidate}'):
            return candidate
    return None


def _parse_bool(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        return value.strip().lower() == 'true'
    return False


def _load_event(event_path: str | None) -> dict[str, Any]:
    if not event_path:
        return {}
    path = Path(event_path)
    if not path.is_file():
        raise RangeError(f'GITHUB_EVENT_PATH 不存在或不是常规文件：{event_path}')
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
    except Exception as exc:
        raise RangeError(f'无法解析事件载荷 JSON（{event_path}）：{exc}') from exc
    if not isinstance(data, dict):
        raise RangeError(f'事件载荷根节点不是 JSON 对象：{event_path}')
    return data


def _extract_payload_commits(
    event: dict[str, Any],
    env_push_commits: str | None,
) -> tuple[bool, list[dict[str, Any]], int | None]:
    """Return (present, commit_dicts, declared_size).

    ``present=False`` means no usable ``commits`` array was provided at all
    (distinct from an explicit empty array ``[]``).
    """
    declared_size = event.get('size') if isinstance(event.get('size'), int) else None
    raw: Any = None
    if 'commits' in event:
        raw = event.get('commits')
    elif env_push_commits is not None and env_push_commits.strip() != '':
        try:
            raw = json.loads(env_push_commits)
        except Exception as exc:
            raise RangeError(f'PUSH_COMMITS 不是合法 JSON：{exc}') from exc
    else:
        return False, [], declared_size

    if raw is None:
        return False, [], declared_size
    if not isinstance(raw, list):
        raise RangeError('push 事件中的 commits 字段不是数组，无法安全确定提交范围')

    items: list[dict[str, Any]] = []
    for entry in raw:
        if not isinstance(entry, dict):
            raise RangeError('push 事件 commits 数组中存在非对象元素')
        items.append(entry)
    return True, items, declared_size


def _resolve_from_payload(
    cwd: Path,
    target_commit: str,
    payload_present: bool,
    payload_items: list[dict[str, Any]],
    declared_size: int | None,
    payload_limit: int,
    forced: bool,
    reason: str,
    warn_stream,
) -> list[str]:
    if not payload_present:
        raise RangeError(
            f'{reason}，且缺少有效的 push commits 事件载荷，无法安全确定待校验提交范围（拒绝静默跳过）。'
        )

    if len(payload_items) == 0:
        if forced:
            print(
                f'::warning::{reason}，且事件标记 forced=true、commits 载荷显式为空列表 []'
                '（典型于分支历史回退）；本地仓库已无旧起点对象，无法从 Git 图独立反证，按无新增提交处理。',
                file=warn_stream,
            )
            return []
        raise RangeError(
            f'{reason}，且 forced!=true 时 commits 载荷为空列表 []，存在漏检风险，拒绝静默跳过。'
        )

    if declared_size is not None and declared_size > len(payload_items):
        raise RangeError(
            f'{reason}，且 push 事件载荷被截断（size={declared_size} > commits={len(payload_items)}），'
            '无法安全覆核全部新增提交。'
        )

    if len(payload_items) >= payload_limit:
        raise RangeError(
            f'{reason}，且 push 事件 commits 数量达到截断阈值（{len(payload_items)} >= {payload_limit}），'
            '无法确认是否截断漏检，拒绝静默跳过。'
        )

    resolved_ids: list[str] = []
    seen: set[str] = set()
    for item in payload_items:
        raw_id = item.get('id')
        if not isinstance(raw_id, str) or not raw_id.strip():
            raise RangeError(f'{reason}，push 事件 commits 中存在缺少 id 的项。')
        resolved = _resolve_commit(cwd, raw_id.strip())
        if not resolved:
            raise RangeError(
                f'{reason}，push 事件 commits 中的提交 {raw_id.strip()} 在本地仓库中不可解析（可能为浅克隆或历史已改写）。'
            )
        if resolved not in seen:
            seen.add(resolved)
            resolved_ids.append(resolved)

    if target_commit not in seen:
        raise RangeError(
            f'{reason}，push 事件 commits 载荷未包含目标提交 {target_commit}（疑似截断或载荷异常），拒绝静默跳过。'
        )

    # Close any interior DAG gaps between target_commit and the payload boundary parents
    # without walking past the lower-boundary parents of the payload set into older history.
    # A parent that is a descendant of another commit in the payload is an interior gap,
    # not a lower boundary.
    boundary_parents: list[str] = []
    boundary_seen: set[str] = set()
    for sha in resolved_ids:
        for parent in _commit_parents(cwd, sha):
            if parent in seen or parent in boundary_seen:
                continue
            if any(_is_ancestor(cwd, other, parent) for other in resolved_ids):
                continue
            boundary_seen.add(parent)
            boundary_parents.append(parent)

    closure = _rev_list(cwd, target_commit, boundary_parents)
    closure_set = set(closure)
    for sha in resolved_ids:
        if sha not in closure_set:
            closure.append(sha)
            closure_set.add(sha)
    return closure


def resolve_commit_range(
    cwd: Path,
    env: dict[str, str],
    event: dict[str, Any],
    warn_stream=sys.stderr,
) -> list[str]:
    event_name = (env.get('EVENT_NAME') or env.get('GITHUB_EVENT_NAME') or '').strip()
    if not event_name:
        raise RangeError('缺少 EVENT_NAME / GITHUB_EVENT_NAME。')

    if event_name in ('pull_request', 'pull_request_target'):
        pr = event.get('pull_request') if isinstance(event.get('pull_request'), dict) else {}
        base_obj = pr.get('base') if isinstance(pr.get('base'), dict) else {}
        head_obj = pr.get('head') if isinstance(pr.get('head'), dict) else {}
        pr_base = (env.get('PR_BASE') or base_obj.get('sha') or '').strip()
        pr_head = (env.get('PR_HEAD') or head_obj.get('sha') or '').strip()
        base_commit = _resolve_commit(cwd, pr_base)
        head_commit = _resolve_commit(cwd, pr_head)
        if not base_commit or not head_commit:
            raise RangeError(
                f'PR 提交区间无法解析（base={pr_base or "<empty>"}, head={pr_head or "<empty>"}）。'
            )
        return _rev_list(cwd, head_commit, [base_commit])

    if event_name != 'push':
        raise RangeError(f'不支持的事件类型：{event_name}')

    deleted = _parse_bool(env.get('EVENT_DELETED')) or _parse_bool(event.get('deleted'))
    created = _parse_bool(env.get('EVENT_CREATED')) or _parse_bool(event.get('created'))
    forced = _parse_bool(env.get('EVENT_FORCED')) or _parse_bool(event.get('forced'))

    before_sha = (env.get('BEFORE_SHA') or str(event.get('before') or '')).strip()
    after_sha = (env.get('AFTER_SHA') or str(event.get('after') or '')).strip()
    head_sha = (env.get('HEAD_SHA') or env.get('GITHUB_SHA') or '').strip()
    ref = (env.get('EVENT_REF') or str(event.get('ref') or '') or env.get('GITHUB_REF') or '').strip()
    ref_type = (env.get('EVENT_REF_TYPE') or env.get('GITHUB_REF_TYPE') or '').strip()

    if not ref_type:
        if ref.startswith('refs/tags/'):
            ref_type = 'tag'
        elif ref.startswith('refs/heads/'):
            ref_type = 'branch'

    if deleted or after_sha == ZERO_SHA or head_sha == ZERO_SHA:
        print('本次 push 为分支/标签删除，无新增提交，跳过校验。', file=warn_stream)
        return []

    target_raw = after_sha or head_sha
    target_commit = _resolve_commit(cwd, target_raw)
    if not target_commit:
        raise RangeError(f'目标提交不可解析（after={after_sha or "<empty>"}, head={head_sha or "<empty>"}）。')

    limit_raw = (env.get('CI_COMMIT_PAYLOAD_LIMIT') or '').strip()
    try:
        payload_limit = int(limit_raw) if limit_raw else DEFAULT_PAYLOAD_LIMIT
    except ValueError as exc:
        raise RangeError(f'非法的 CI_COMMIT_PAYLOAD_LIMIT：{limit_raw}') from exc
    if payload_limit < 1:
        raise RangeError(f'CI_COMMIT_PAYLOAD_LIMIT 必须 >= 1：{payload_limit}')

    payload_present, payload_items, declared_size = _extract_payload_commits(
        event, env.get('PUSH_COMMITS')
    )

    remote_refs = _remote_branch_refs(cwd)
    default_branch = _detect_default_branch(cwd, (env.get('DEFAULT_BRANCH') or '').strip(), event)
    default_remote_ref = f'refs/remotes/origin/{default_branch}' if default_branch else None
    if default_remote_ref and default_remote_ref not in remote_refs:
        default_remote_ref = None

    # 1. Tag push: check only commits not reachable from any remote branch.
    if ref_type == 'tag' or ref.startswith('refs/tags/'):
        if remote_refs:
            return _rev_list(cwd, target_commit, remote_refs)
        raise RangeError(
            f'标签推送（{ref or target_commit}）时本地缺少 refs/remotes/origin/* 分支引用，'
            '无法验证标签提交是否已纳入主线审计（请确认 actions/checkout 使用 fetch-depth: 0）。'
        )

    branch_name = ref[len('refs/heads/'):] if ref.startswith('refs/heads/') else ''
    self_remote_ref = f'refs/remotes/origin/{branch_name}' if branch_name else None
    other_remote_refs = [r for r in remote_refs if r != self_remote_ref]
    is_default_branch = bool(default_branch and branch_name == default_branch)

    # 2. New branch push (before is all zeros or created=true with zero/empty before).
    if before_sha == ZERO_SHA or (created and not before_sha):
        if other_remote_refs:
            return _rev_list(cwd, target_commit, other_remote_refs)
        # Initial repository push (no other remote branches exist): safe only if the
        # repo history is bounded by root commits or verified non-truncated payload.
        if payload_present and len(payload_items) > 0:
            return _resolve_from_payload(
                cwd=cwd,
                target_commit=target_commit,
                payload_present=payload_present,
                payload_items=payload_items,
                declared_size=declared_size,
                payload_limit=payload_limit,
                forced=forced,
                reason='新分支首推且仓库中不存在其他远端分支参照',
                warn_stream=warn_stream,
            )
        raise RangeError(
            '新分支首推且仓库中不存在其他远端分支参照，同时缺少非空 commits 载荷，'
            '无法区分「首次建仓」与「未拉取远端分支引用」，拒绝静默跳过。'
        )

    # 3. Existing branch update (non-zero before_sha).
    before_commit = _resolve_commit(cwd, before_sha)
    if before_commit:
        if before_commit == target_commit:
            return []
        if _is_ancestor(cwd, target_commit, before_commit):
            print('本次 push 为分支历史回退（目标提交是起点祖先），无新增提交，跳过校验。', file=warn_stream)
            return []
        excludes = [before_commit]
        # On non-default branches (e.g., merging or rebasing master into a feature
        # branch), exclude origin/<default_branch> so historical commits already on
        # master are not rescanned while every commit new to the feature branch is
        # still audited.
        if not is_default_branch and default_remote_ref:
            excludes.append(default_remote_ref)
        return _rev_list(cwd, target_commit, excludes)

    # 4. Existing branch update where before_sha is unreachable (dangling after force-push).
    if not is_default_branch and other_remote_refs:
        print(
            f'::warning::起点提交 {before_sha} 在本地仓库不可解析（force-push/rebase 后悬空），'
            '已改为对比其他远端分支计算本分支全部独有提交。',
            file=warn_stream,
        )
        return _rev_list(cwd, target_commit, other_remote_refs)

    return _resolve_from_payload(
        cwd=cwd,
        target_commit=target_commit,
        payload_present=payload_present,
        payload_items=payload_items,
        declared_size=declared_size,
        payload_limit=payload_limit,
        forced=forced,
        reason=f'起点提交 {before_sha or "<empty>"} 在本地仓库不可解析且无其他远端分支界定基线',
        warn_stream=warn_stream,
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='Resolve CI commit-message check range.')
    parser.add_argument('--event-path', default='', help='Path to GitHub Actions event JSON file.')
    parser.add_argument('--repo', default='.', help='Path to git repository.')
    args = parser.parse_args(argv)

    cwd = Path(args.repo).resolve()
    try:
        event = _load_event(args.event_path or None)
        commits = resolve_commit_range(cwd, dict(os.environ), event, warn_stream=sys.stderr)
    except RangeError as exc:
        print(f'::error::{exc}', file=sys.stderr)
        return 2

    for sha in commits:
        print(sha)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
