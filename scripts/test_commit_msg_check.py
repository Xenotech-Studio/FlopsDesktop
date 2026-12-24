#!/usr/bin/env python3
"""Exercise the shared local/CI policy and CI commit-range resolver using disposable Git objects."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

SCRIPTS_DIR = Path(__file__).resolve().parent
CHECKER = SCRIPTS_DIR / 'git-hooks/lib/commit_msg_check.sh'
RANGE_RESOLVER = SCRIPTS_DIR / 'ci_commit_range.py'
ZERO_SHA = '0' * 40
AI_NAMES = 'claude cursor codex copilot chatgpt gemini codeium windsurf aider devin tabnine cody'.split()


class CommitMessagePolicyTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='flops-commit-policy-')
        self.addCleanup(self.temp.cleanup)
        self.repo = Path(self.temp.name)
        self.env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
        self.env.update(GIT_AUTHOR_NAME='Alex Developer', GIT_AUTHOR_EMAIL='alex@example.com',
                        GIT_COMMITTER_NAME='Robin Maintainer', GIT_COMMITTER_EMAIL='robin@example.com')
        self.git('init', '-q')
        self.tree = self.git('mktree', input='').stdout.strip()
        self.msg = self.repo / 'message'

    def git(self, *args, input=None, env=None):
        return subprocess.run(['git', *args], cwd=self.repo, env=env or self.env,
                              input=input, text=True, capture_output=True, check=True)

    def check_message(self, message, accepted=True, identities=None, parents=()):
        env = dict(self.env, **(identities or {}))
        self.msg.write_text(message)
        parent_args = [arg for parent in parents for arg in ('-p', parent)]
        sha = self.git('commit-tree', self.tree, *parent_args, input=message, env=env).stdout.strip()
        # Cached mode reads pending identities; CI must read the object's identities
        # even though the runner itself has the ordinary human identity above.
        for mode, args, check_env in [('cached', ['--cached'], env),
                                      ('commit', ['--commit', sha], self.env)]:
            if parents and mode == 'cached':
                continue
            with self.subTest(mode=mode, message=message, identities=identities):
                result = subprocess.run(['bash', str(CHECKER), str(self.msg), *args],
                                        cwd=self.repo, env=check_env, text=True, capture_output=True)
                self.assertEqual(result.returncode, 0 if accepted else 1, result.stderr)
        return sha

    def test_product_mentions_and_human_attribution(self):
        self.check_message('feat: add Codex login\n\nCodex 用量说明；支持 Claude、Cursor 和 Copilot。\n')
        self.check_message('docs: describe attribution\n\nExplain Co-authored-by: Codex without adding a signature.\n')
        self.check_message('fix: preserve human credits\n\nCo-authored-by: Taylor Example <taylor@example.com>\nSigned-off-by: Alex Developer <alex@example.com>\n')
        self.check_message('feat: add Codex login\n\nProduct: Codex\n')

    def test_ai_author_and_committer(self):
        for name in AI_NAMES:
            for role in ('AUTHOR', 'COMMITTER'):
                self.check_message('fix: valid title\n', False, {f'GIT_{role}_NAME': name.upper()})
        for email in ('noreply@anthropic.com', 'cursoragent@cursor.com', 'copilot@github.com'):
            for role in ('AUTHOR', 'COMMITTER'):
                self.check_message('fix: valid title\n', False, {f'GIT_{role}_EMAIL': email})

    def test_ai_signature_trailers(self):
        for name in AI_NAMES:
            self.check_message(f'fix: valid title\n\nCo-authored-by: {name} <agent@example.com>\n', False)
        self.check_message('fix: valid title\n\ncO-AuThOrEd-By: CODEX <agent@example.com>\n', False)
        self.check_message('fix: valid title\n\nCo-authored-by: Agent\n <noreply@anthropic.com>\n', False)
        self.check_message('fix: valid title\n\nReviewed-by: Copilot <agent@example.com>\n', False)
        self.check_message('fix: valid title\n\nGenerated with [Claude Code](https://example.com)\n', False)

    def test_existing_title_and_breaking_change_rules(self):
        for title in (
            'bad title',
            'Feat: uppercase',
            'Security: uppercase',
            'security:missing space',
            'security!: missing explanation',
            'feat:add Codex login',
            'feat:  extra space',
            'fix!: missing explanation',
        ):
            self.check_message(title + '\n', False)
        self.check_message('security: harden parser\n')
        self.check_message('security(flops-chat-ui): block unverified card excerpts\n')
        self.check_message('security(api)!: tighten verification\n\nBREAKING CHANGE: reject unsigned tokens\n')
        self.check_message('feat(api)!: add Codex login\n\nBREAKING CHANGE: requires login\n')
        self.check_message('chore(release): bump version\n')

    def test_merge_exemption_still_checks_identity(self):
        first = self.git('commit-tree', self.tree, input='first').stdout.strip()
        second = self.git('commit-tree', self.tree, '-p', first, input='second').stdout.strip()
        self.check_message('Merge topic\n', parents=(first, second))
        self.check_message('Merge topic\n', False, {'GIT_AUTHOR_NAME': 'Codex'}, parents=(first, second))

    def test_gitlink_bump_requires_trailing_parentheses(self):
        old_link = '92b5b648b61790670a896b9b29aa0d2c116a8562'
        new_link = '0d58e53ff596ab28c928229baa9f90503c722d5c'
        tree_a = self.git('mktree', input=f'160000 commit {old_link}\tflops-chat-ui\n').stdout.strip()
        tree_b = self.git('mktree', input=f'160000 commit {new_link}\tflops-chat-ui\n').stdout.strip()
        parent = self.git('commit-tree', tree_a, input='chore: init\n').stdout.strip()

        bad_msg = 'chore(devices): bump flops-chat-ui → 0d58e53 and test IME Enter guard\n'
        bad_sha = self.git('commit-tree', tree_b, '-p', parent, input=bad_msg).stdout.strip()
        self.msg.write_text(bad_msg)
        bad_res = subprocess.run(
            ['bash', str(CHECKER), str(self.msg), '--commit', bad_sha],
            cwd=self.repo, env=self.env, text=True, capture_output=True,
        )
        self.assertEqual(bad_res.returncode, 1)
        self.assertIn('标题末尾缺少括号说明', bad_res.stderr)

        good_msg = 'chore(devices): bump flops-chat-ui → 0d58e53 (IME Enter guard)\n'
        good_sha = self.git('commit-tree', tree_b, '-p', parent, input=good_msg).stdout.strip()
        self.msg.write_text(good_msg)
        good_res = subprocess.run(
            ['bash', str(CHECKER), str(self.msg), '--commit', good_sha],
            cwd=self.repo, env=self.env, text=True, capture_output=True,
        )
        self.assertEqual(good_res.returncode, 0, good_res.stderr)


class CICommitRangeTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='flops-ci-range-')
        self.addCleanup(self.temp.cleanup)
        self.repo = Path(self.temp.name)
        self.env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
        self.env.update(
            GIT_AUTHOR_NAME='Alex Developer',
            GIT_AUTHOR_EMAIL='alex@example.com',
            GIT_COMMITTER_NAME='Robin Maintainer',
            GIT_COMMITTER_EMAIL='robin@example.com',
        )
        self.git('init', '-q')
        self.tree = self.git('mktree', input='').stdout.strip()
        self.event_file = self.repo / 'event.json'

    def git(self, *args, input=None):
        return subprocess.run(
            ['git', *args],
            cwd=self.repo,
            env=self.env,
            input=input,
            text=True,
            capture_output=True,
            check=True,
        )

    def make_commit(self, message, parents=()):
        parent_args = [arg for p in parents for arg in ('-p', p)]
        return self.git('commit-tree', self.tree, *parent_args, input=message).stdout.strip()

    def set_ref(self, ref, sha):
        self.git('update-ref', ref, sha)

    def run_resolver(self, env_overrides, event_payload=None):
        run_env = dict(self.env)
        for key in (
            'EVENT_NAME', 'GITHUB_EVENT_NAME', 'EVENT_REF', 'GITHUB_REF',
            'EVENT_REF_TYPE', 'GITHUB_REF_TYPE', 'HEAD_SHA', 'GITHUB_SHA',
            'BEFORE_SHA', 'AFTER_SHA', 'EVENT_CREATED', 'EVENT_DELETED',
            'EVENT_FORCED', 'PR_BASE', 'PR_HEAD', 'DEFAULT_BRANCH',
            'PUSH_COMMITS', 'CI_COMMIT_PAYLOAD_LIMIT', 'GITHUB_EVENT_PATH',
        ):
            run_env.pop(key, None)
        run_env.update(env_overrides)
        cmd = ['python3', str(RANGE_RESOLVER), '--repo', str(self.repo)]
        if event_payload is not None:
            self.event_file.write_text(json.dumps(event_payload), encoding='utf-8')
            cmd.extend(['--event-path', str(self.event_file)])
        res = subprocess.run(cmd, cwd=self.repo, env=run_env, text=True, capture_output=True)
        commits = [line.strip() for line in res.stdout.splitlines() if line.strip()]
        return res.returncode, commits, res.stderr

    def test_pull_request_range_and_fail_closed_on_missing_refs(self):
        old_bad = self.make_commit('Bad historical title\n')
        base = self.make_commit('feat: base commit\n', parents=(old_bad,))
        c1 = self.make_commit('fix: first pr commit\n', parents=(base,))
        c2 = self.make_commit('test: second pr commit\n', parents=(c1,))
        self.set_ref('refs/remotes/origin/master', base)

        rc, commits, stderr = self.run_resolver(
            {'EVENT_NAME': 'pull_request', 'PR_BASE': base, 'PR_HEAD': c2},
            event_payload={'pull_request': {'base': {'sha': base}, 'head': {'sha': c2}}},
        )
        self.assertEqual(rc, 0, stderr)
        self.assertEqual(commits, [c2, c1])

        rc_bad, _, stderr_bad = self.run_resolver(
            {'EVENT_NAME': 'pull_request', 'PR_BASE': '1' * 40, 'PR_HEAD': c2},
            event_payload={},
        )
        self.assertNotEqual(rc_bad, 0)
        self.assertIn('::error::', stderr_bad)

    def test_normal_push_default_branch_ignores_payload_truncation(self):
        old_bad = self.make_commit('Bad historical title\n')
        before = self.make_commit('chore: previous tip\n', parents=(old_bad,))
        cur = before
        added = []
        for idx in range(6):
            cur = self.make_commit(f'feat: commit {idx}\n', parents=(cur,))
            added.append(cur)
        self.set_ref('refs/remotes/origin/master', cur)

        # Simulate severely truncated event.commits (only 2 of 6 commits present)
        payload = {
            'ref': 'refs/heads/master',
            'before': before,
            'after': cur,
            'created': False,
            'deleted': False,
            'forced': False,
            'size': 6,
            'commits': [{'id': added[-2]}, {'id': added[-1]}],
            'repository': {'default_branch': 'master'},
        }
        rc, commits, stderr = self.run_resolver(
            {'EVENT_NAME': 'push', 'EVENT_REF': 'refs/heads/master', 'HEAD_SHA': cur},
            event_payload=payload,
        )
        self.assertEqual(rc, 0, stderr)
        self.assertEqual(commits, list(reversed(added)))
        self.assertNotIn(old_bad, commits)

    def test_feature_branch_merging_master_excludes_old_master_commits(self):
        root = self.make_commit('chore: root\n')
        old_bad = self.make_commit('Bad historical master commit\n', parents=(root,))
        master_tip = self.make_commit('fix: later master commit\n', parents=(old_bad,))
        feat_old = self.make_commit('feat: initial branch commit\n', parents=(root,))
        feat_merge = self.make_commit('Merge branch master into feat\n', parents=(feat_old, master_tip))
        feat_new = self.make_commit('feat: follow up on branch\n', parents=(feat_merge,))

        self.set_ref('refs/remotes/origin/master', master_tip)
        self.set_ref('refs/remotes/origin/feat/x', feat_new)

        payload = {
            'ref': 'refs/heads/feat/x',
            'before': feat_old,
            'after': feat_new,
            'created': False,
            'deleted': False,
            'forced': False,
            'commits': [{'id': feat_merge}, {'id': feat_new}],
            'repository': {'default_branch': 'master'},
        }
        rc, commits, stderr = self.run_resolver(
            {'EVENT_NAME': 'push', 'EVENT_REF': 'refs/heads/feat/x', 'HEAD_SHA': feat_new},
            event_payload=payload,
        )
        self.assertEqual(rc, 0, stderr)
        self.assertEqual(commits, [feat_new, feat_merge])
        self.assertNotIn(old_bad, commits)

    def test_new_branch_at_master_skips_historical_rescan(self):
        old_bad = self.make_commit('Bad historical title\n')
        master_tip = self.make_commit('fix: latest master\n', parents=(old_bad,))
        self.set_ref('refs/remotes/origin/master', master_tip)
        self.set_ref('refs/remotes/origin/feat/copy', master_tip)

        payload = {
            'ref': 'refs/heads/feat/copy',
            'before': ZERO_SHA,
            'after': master_tip,
            'created': True,
            'deleted': False,
            'forced': False,
            'commits': [],
            'repository': {'default_branch': 'master'},
        }
        rc, commits, stderr = self.run_resolver(
            {'EVENT_NAME': 'push', 'EVENT_REF': 'refs/heads/feat/copy', 'HEAD_SHA': master_tip},
            event_payload=payload,
        )
        self.assertEqual(rc, 0, stderr)
        self.assertEqual(commits, [])

    def test_new_branch_with_commits_beyond_truncated_payload(self):
        old_bad = self.make_commit('Bad historical title\n')
        master_tip = self.make_commit('fix: latest master\n', parents=(old_bad,))
        cur = master_tip
        new_commits = []
        for idx in range(5):
            cur = self.make_commit(f'feat: branch work {idx}\n', parents=(cur,))
            new_commits.append(cur)
        self.set_ref('refs/remotes/origin/master', master_tip)
        self.set_ref('refs/remotes/origin/feat/new', cur)

        payload = {
            'ref': 'refs/heads/feat/new',
            'before': ZERO_SHA,
            'after': cur,
            'created': True,
            'deleted': False,
            'forced': False,
            'commits': [{'id': new_commits[-1]}],
            'repository': {'default_branch': 'master'},
        }
        rc, commits, stderr = self.run_resolver(
            {'EVENT_NAME': 'push', 'EVENT_REF': 'refs/heads/feat/new', 'HEAD_SHA': cur},
            event_payload=payload,
        )
        self.assertEqual(rc, 0, stderr)
        self.assertEqual(commits, list(reversed(new_commits)))
        self.assertNotIn(old_bad, commits)

    def test_tag_push_on_master_skips_and_unbranched_tag_audits(self):
        old_bad = self.make_commit('Bad historical title\n')
        master_tip = self.make_commit('chore(release): prepare 1.0.0\n', parents=(old_bad,))
        self.set_ref('refs/remotes/origin/master', master_tip)
        self.git('tag', '-a', 'v1.0.0', '-m', 'Release 1.0.0', master_tip)
        tag_obj = self.git('rev-parse', 'refs/tags/v1.0.0').stdout.strip()

        # Annotated tag pointing to master_tip -> 0 new commits (no historical rescan)
        payload = {
            'ref': 'refs/tags/v1.0.0',
            'before': ZERO_SHA,
            'after': tag_obj,
            'created': True,
            'deleted': False,
            'forced': False,
            'commits': [],
            'repository': {'default_branch': 'master'},
        }
        rc, commits, stderr = self.run_resolver(
            {'EVENT_NAME': 'push', 'EVENT_REF': 'refs/tags/v1.0.0', 'EVENT_REF_TYPE': 'tag', 'HEAD_SHA': master_tip},
            event_payload=payload,
        )
        self.assertEqual(rc, 0, stderr)
        self.assertEqual(commits, [])

        # Tag pointing to 2 unbranched commits -> audits those exact 2 commits
        u1 = self.make_commit('feat: unbranched 1\n', parents=(master_tip,))
        u2 = self.make_commit('feat: unbranched 2\n', parents=(u1,))
        self.git('tag', 'v1.0.1-unbranched', u2)
        payload['ref'] = 'refs/tags/v1.0.1-unbranched'
        payload['after'] = u2
        rc2, commits2, stderr2 = self.run_resolver(
            {'EVENT_NAME': 'push', 'EVENT_REF': 'refs/tags/v1.0.1-unbranched', 'EVENT_REF_TYPE': 'tag', 'HEAD_SHA': u2},
            event_payload=payload,
        )
        self.assertEqual(rc2, 0, stderr2)
        self.assertEqual(commits2, [u2, u1])

    def test_tag_push_without_remote_branches_fails_closed(self):
        c1 = self.make_commit('chore: root\n')
        self.git('tag', 'v0.0.1', c1)
        rc, _, stderr = self.run_resolver(
            {
                'EVENT_NAME': 'push',
                'EVENT_REF': 'refs/tags/v0.0.1',
                'EVENT_REF_TYPE': 'tag',
                'BEFORE_SHA': ZERO_SHA,
                'AFTER_SHA': c1,
                'HEAD_SHA': c1,
            },
            event_payload={'commits': []},
        )
        self.assertNotEqual(rc, 0)
        self.assertIn('::error::', stderr)

    def test_branch_and_tag_deletion_skip(self):
        c1 = self.make_commit('chore: root\n')
        payload = {
            'ref': 'refs/heads/feat/old',
            'before': c1,
            'after': ZERO_SHA,
            'created': False,
            'deleted': True,
            'forced': False,
            'commits': [],
        }
        rc, commits, stderr = self.run_resolver(
            {'EVENT_NAME': 'push', 'EVENT_REF': 'refs/heads/feat/old', 'HEAD_SHA': c1},
            event_payload=payload,
        )
        self.assertEqual(rc, 0, stderr)
        self.assertEqual(commits, [])

    def test_force_push_reachable_before_rewind_and_rewrite(self):
        old_bad = self.make_commit('Bad historical title\n')
        base = self.make_commit('chore: base\n', parents=(old_bad,))
        prev_tip = self.make_commit('feat: before amend\n', parents=(base,))
        rewritten = self.make_commit('feat: after amend\n', parents=(base,))
        self.set_ref('refs/remotes/origin/master', rewritten)

        # Pure rewind (target is ancestor of before) -> 0 commits
        rc_rewind, commits_rewind, stderr_rewind = self.run_resolver(
            {
                'EVENT_NAME': 'push',
                'EVENT_REF': 'refs/heads/master',
                'BEFORE_SHA': prev_tip,
                'AFTER_SHA': base,
                'HEAD_SHA': base,
                'EVENT_FORCED': 'true',
                'DEFAULT_BRANCH': 'master',
            },
            event_payload={'commits': []},
        )
        self.assertEqual(rc_rewind, 0, stderr_rewind)
        self.assertEqual(commits_rewind, [])

        # Rewrite with reachable before -> exact rewritten commit, no old_bad
        rc_rw, commits_rw, stderr_rw = self.run_resolver(
            {
                'EVENT_NAME': 'push',
                'EVENT_REF': 'refs/heads/master',
                'BEFORE_SHA': prev_tip,
                'AFTER_SHA': rewritten,
                'HEAD_SHA': rewritten,
                'EVENT_FORCED': 'true',
                'DEFAULT_BRANCH': 'master',
            },
            event_payload={'commits': []},
        )
        self.assertEqual(rc_rw, 0, stderr_rw)
        self.assertEqual(commits_rw, [rewritten])

    def test_force_push_unreachable_before_feature_branch_uses_other_remote_refs(self):
        old_bad = self.make_commit('Bad historical title\n')
        master_tip = self.make_commit('fix: master tip\n', parents=(old_bad,))
        f1 = self.make_commit('feat: branch 1\n', parents=(master_tip,))
        f2 = self.make_commit('feat: branch 2\n', parents=(f1,))
        f3 = self.make_commit('feat: branch 3\n', parents=(f2,))
        self.set_ref('refs/remotes/origin/master', master_tip)
        self.set_ref('refs/remotes/origin/feat/rebased', f3)

        dangling_before = 'a' * 40
        payload = {
            'ref': 'refs/heads/feat/rebased',
            'before': dangling_before,
            'after': f3,
            'forced': True,
            'commits': [{'id': f3}],  # truncated payload, still gets all 3 via git graph
            'repository': {'default_branch': 'master'},
        }
        rc, commits, stderr = self.run_resolver(
            {'EVENT_NAME': 'push', 'EVENT_REF': 'refs/heads/feat/rebased', 'HEAD_SHA': f3},
            event_payload=payload,
        )
        self.assertEqual(rc, 0, stderr)
        self.assertEqual(commits, [f3, f2, f1])
        self.assertNotIn(old_bad, commits)

    def test_force_push_unreachable_before_default_branch_payload_and_boundaries(self):
        old_bad = self.make_commit('Bad historical title\n')
        base = self.make_commit('chore: base\n', parents=(old_bad,))
        c1 = self.make_commit('feat: rewritten 1\n', parents=(base,))
        c2 = self.make_commit('feat: rewritten 2\n', parents=(c1,))
        c3 = self.make_commit('feat: rewritten 3\n', parents=(c2,))
        self.set_ref('refs/remotes/origin/master', c3)
        dangling_before = 'b' * 40

        common_env = {
            'EVENT_NAME': 'push',
            'EVENT_REF': 'refs/heads/master',
            'BEFORE_SHA': dangling_before,
            'AFTER_SHA': c3,
            'HEAD_SHA': c3,
            'EVENT_FORCED': 'true',
            'DEFAULT_BRANCH': 'master',
        }

        # Valid non-truncated payload (also closes interior DAG gap c2 between c1 and c3)
        rc, commits, stderr = self.run_resolver(
            common_env,
            event_payload={'commits': [{'id': c1}, {'id': c3}], 'forced': True},
        )
        self.assertEqual(rc, 0, stderr)
        self.assertEqual(commits, [c3, c2, c1])
        self.assertNotIn(old_bad, commits)

        # Missing payload -> fail-closed
        rc_missing, _, err_missing = self.run_resolver(common_env, event_payload={})
        self.assertNotEqual(rc_missing, 0)
        self.assertIn('::error::', err_missing)

        # Declared size > len(commits) truncation -> fail-closed
        rc_size, _, err_size = self.run_resolver(
            common_env,
            event_payload={'size': 5, 'commits': [{'id': c1}, {'id': c2}, {'id': c3}], 'forced': True},
        )
        self.assertNotEqual(rc_size, 0)
        self.assertIn('截断', err_size)

        # Hitting CI_COMMIT_PAYLOAD_LIMIT truncation cap -> fail-closed
        rc_cap, _, err_cap = self.run_resolver(
            dict(common_env, CI_COMMIT_PAYLOAD_LIMIT='3'),
            event_payload={'commits': [{'id': c1}, {'id': c2}, {'id': c3}], 'forced': True},
        )
        self.assertNotEqual(rc_cap, 0)
        self.assertIn('截断阈值', err_cap)

        # Missing target commit in payload -> fail-closed
        rc_notarget, _, err_notarget = self.run_resolver(
            common_env,
            event_payload={'commits': [{'id': c1}, {'id': c2}], 'forced': True},
        )
        self.assertNotEqual(rc_notarget, 0)
        self.assertIn('未包含目标提交', err_notarget)

        # Unresolvable commit SHA in payload -> fail-closed
        rc_ghost, _, err_ghost = self.run_resolver(
            common_env,
            event_payload={'commits': [{'id': 'c' * 40}, {'id': c3}], 'forced': True},
        )
        self.assertNotEqual(rc_ghost, 0)
        self.assertIn('不可解析', err_ghost)

        # forced=false + empty commits + unreachable before -> fail-closed
        non_force_env = dict(common_env, EVENT_FORCED='false')
        rc_nf_empty, _, err_nf_empty = self.run_resolver(
            non_force_env,
            event_payload={'commits': [], 'forced': False},
        )
        self.assertNotEqual(rc_nf_empty, 0)
        self.assertIn('::error::', err_nf_empty)

        # forced=true + explicit empty commits [] -> documented pure-rewind warning boundary
        rc_rewind, commits_rewind, err_rewind = self.run_resolver(
            common_env,
            event_payload={'commits': [], 'forced': True},
        )
        self.assertEqual(rc_rewind, 0, err_rewind)
        self.assertEqual(commits_rewind, [])
        self.assertIn('::warning::', err_rewind)

    def test_initial_repo_push_without_other_refs(self):
        c1 = self.make_commit('chore: initial commit\n')
        c2 = self.make_commit('feat: second commit\n', parents=(c1,))
        self.set_ref('refs/remotes/origin/master', c2)

        rc, commits, stderr = self.run_resolver(
            {
                'EVENT_NAME': 'push',
                'EVENT_REF': 'refs/heads/master',
                'BEFORE_SHA': ZERO_SHA,
                'AFTER_SHA': c2,
                'HEAD_SHA': c2,
                'EVENT_CREATED': 'true',
                'DEFAULT_BRANCH': 'master',
            },
            event_payload={'commits': [{'id': c1}, {'id': c2}]},
        )
        self.assertEqual(rc, 0, stderr)
        self.assertEqual(commits, [c2, c1])

        # Without commits payload and without other remote refs -> fail-closed
        rc_empty, _, err_empty = self.run_resolver(
            {
                'EVENT_NAME': 'push',
                'EVENT_REF': 'refs/heads/master',
                'BEFORE_SHA': ZERO_SHA,
                'AFTER_SHA': c2,
                'HEAD_SHA': c2,
                'EVENT_CREATED': 'true',
                'DEFAULT_BRANCH': 'master',
            },
            event_payload={'commits': []},
        )
        self.assertNotEqual(rc_empty, 0)
        self.assertIn('::error::', err_empty)


if __name__ == '__main__':
    unittest.main()
