#!/usr/bin/env python3
"""Deterministic signature of Brady comments for cron monitor mode.

Prints one sorted line per Brady comment (issue comments, PR review
comments, PR reviews) on open issues/PRs, plus one line per unread
notification on the bradylangdale-agent account. No timestamps,
no state — identical output on unchanged ticks means the monitor
skips the agent.
"""
import json, subprocess
from pathlib import Path

REPO = "bradylangdale/lumen-engine"
GH = str(Path.home() / "AppData/Local/hermes/bin/gh.exe")


def api(*args):
    out = subprocess.run([GH, "api", *args], capture_output=True, text=True)
    if out.returncode != 0:
        raise SystemExit(f"gh api {' '.join(args)}: {out.stderr.strip()}")
    return json.loads(out.stdout)


def role_suffix(body):
    """Dual mention: @bradylangdale-agent @lumen-<role> — role token routes ingestion."""
    for role in ("lumen-pm", "lumen-reviewer", "lumen-worker"):
        if f"@{role}" in (body or ""):
            return f":mention:{role}"
    return ""


def main() -> int:
    lines = []
    for issue in api(f"repos/{REPO}/issues?state=open", "--paginate"):
        num = issue["number"]
        # Work-state lines: change when an issue/PR opens, closes, is
        # labelled/milestoned, or gets a comment — so finishing a PR
        # (merge) or opening a new issue wakes the next agent even
        # with no Brady comment.
        labels = ",".join(sorted(l["name"] for l in issue.get("labels", [])))
        milestone = issue.get("milestone", {}).get("title", "-") if issue.get("milestone") else "-"
        comments = api(f"repos/{REPO}/issues/{num}/comments", "--paginate")
        triaged = any("PM triage:" in (c.get("body") or "") for c in comments)
        lines.append(f"issue:{num}:labels={labels}:milestone={milestone}:comments={len(comments)}:triaged={int(triaged)}")
        if issue.get("pull_request"):
            pr = api(f"repos/{REPO}/pulls/{num}")
            lines.append(f"pr:{num}:head={pr['head']['sha'][:7]}:decision={pr.get('reviewDecision') or '-'}:comments={len(comments)}")
        for c in comments:
            if c["user"]["login"] == "bradylangdale":
                lines.append(f"{num}:issue-comment:{c['id']}{role_suffix(c.get('body'))}")
        if issue.get("pull_request"):
            for c in api(f"repos/{REPO}/pulls/{num}/comments", "--paginate"):
                if c["user"]["login"] == "bradylangdale":
                    lines.append(f"{num}:review-comment:{c['id']}{role_suffix(c.get('body'))}")
            for r in api(f"repos/{REPO}/pulls/{num}/reviews", "--paginate"):
                if r["user"]["login"] == "bradylangdale" and r.get("body"):
                    lines.append(f"{num}:review:{r['id']}{role_suffix(r.get('body'))}")
    # agent notifications (unread) — GitHub auto-subscribes the author,
    # so Brady comments / reviews on agent PRs show up here too.
    for n in api("notifications?unread=true", "--paginate"):
        if n.get("unread"):
            lines.append(f"notif:{n['id']}:{n['reason']}:{n['subject']['type']}")
    for line in sorted(lines):
        print(line)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
