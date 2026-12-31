"""Regression guard for #931: no direct Dependabot merges from this repo.

Promotion belongs to the independent controller only. These tests fail if
a workflow re-enables AUTO_MERGE_DEPENDABOT, if auto_ops regains an
executable REST merge call, or if the disabled entry point starts
inspecting/merging PRs again.
"""

import os
import re
import subprocess
import sys
from pathlib import Path

TESTS_DIR = Path(__file__).resolve().parent
AGA_DIR = TESTS_DIR.parents[1]  # autonomous-github-agent/
REPO_ROOT = AGA_DIR.parent
AUTO_OPS = AGA_DIR / ".github" / "scripts" / "auto_ops.py"
WORKFLOWS = REPO_ROOT / ".github" / "workflows"


def test_auto_ops_has_no_executable_merge_call():
    src = AUTO_OPS.read_text(encoding="utf-8")
    # pr.merge(...) / .merge(merge_method=...) is the removed REST path.
    assert not re.search(r"\.merge\s*\(", src), "direct merge call reintroduced"
    assert "merge_method" not in src
    assert "AUTO_MERGE_DEPENDABOT = False" in src


def test_auto_merge_entry_point_is_inert_even_when_env_enables_it():
    code = "\n".join([
        "import auto_ops",
        "assert auto_ops.AUTO_MERGE_DEPENDABOT is False",
        "class Boom:",
        "    def get_pulls(self, **kw):",
        "        raise AssertionError('inspected PRs')",
        "r = auto_ops.auto_merge_safe_dependabot(Boom())",
        "assert r['merged'] == [] and r['errors'] == [], r",
        "assert 'disabled' in r['skipped'][0]['reason'], r",
        "print('inert-ok')",
    ])
    env = dict(os.environ, AUTO_MERGE_DEPENDABOT="1")
    proc = subprocess.run(
        [sys.executable, "-c", code],
        cwd=AGA_DIR,
        env={**env, "PYTHONPATH": str(AGA_DIR / ".github" / "scripts")},
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert proc.returncode == 0, proc.stderr
    assert "inert-ok" in proc.stdout


def test_no_workflow_enables_auto_merge_dependabot():
    if not WORKFLOWS.is_dir():
        # Nested checkout without the monorepo root: nothing to scan.
        return
    enabling = re.compile(r"[:=]\s*['\"]?(1|true|yes)['\"]?\s*(#.*)?$", re.I)
    offenders = []
    for wf in sorted(WORKFLOWS.glob("*.yml")) + sorted(WORKFLOWS.glob("*.yaml")):
        lines = wf.read_text(encoding="utf-8").splitlines()
        for lineno, line in enumerate(lines, 1):
            if "AUTO_MERGE_DEPENDABOT" in line or "auto_merge_dependabot" in line:
                if enabling.search(line) or "|| '1'" in line or '|| "1"' in line:
                    offenders.append(f"{wf.name}:{lineno}: {line.strip()}")
            # The dispatch input's own default line carries neither name,
            # so check the lines following the input declaration too.
            if re.match(r"\s*auto_merge_dependabot\s*:\s*$", line):
                for follow in lines[lineno:lineno + 5]:
                    if "default:" in follow and enabling.search(follow):
                        offenders.append(f"{wf.name}: input default {follow.strip()}")
    assert not offenders, offenders

def test_privileged_agent_workflow_has_no_pull_request_trigger():
    wf = WORKFLOWS / "autonomous-agent.yml"
    if not wf.is_file():
        return
    src = wf.read_text(encoding="utf-8")
    # The trigger key itself (not the explanatory comment) must stay absent.
    assert not re.search(r"^\s{2}pull_request\s*:", src, re.M)
