#!/usr/bin/env python3
"""Post the visual gate report as one PR comment (#89).

Reads a visual-check.json record plus the PNGs visual-check.mjs wrote to
--out-dir, builds a markdown report with the actual screenshot and (on
failure) the red-highlight diff image embedded as base64 data URIs, and
posts it to the PR via the GitHub API. Also reports diff ratio vs the
<0.1% threshold and the __lumen counters per lane.

Usage:
  python3 scripts/post-visual-report.py --record visual-check.json \
      --out-dir visual-check [--pr N] [--repo owner/name] \
      [--dry-run] [--out report.md]

Env: GITHUB_TOKEN (required unless --dry-run), GITHUB_REPOSITORY
(default owner/name). --pr defaults to the PR number from `gh pr view`
is NOT used; pass --pr explicitly or set PR_NUMBER.
"""
import argparse
import base64
import json
import os
import sys
import urllib.request


def data_uri(path):
    with open(path, "rb") as f:
        return "data:image/png;base64," + base64.b64encode(f.read()).decode()


def build_report(record, out_dir):
    lines = ["## Visual gate (#89) — golden screenshot diff", ""]
    if record.get("updateGolden"):
        lines.append("Mode: `--update-golden` (golden seeding / regeneration).")
        lines.append("")
    for r in record.get("results", []):
        lines.append(f"### {r['name']} — {'PASS' if r['ok'] else 'FAIL'}")
        lumen = r.get("lumen") or {}
        lines.append(
            f"- __lumen: fps={lumen.get('fps')}, drawCalls={lumen.get('drawCalls')}, "
            f"triangles={lumen.get('triangles')}, frame={lumen.get('frame')}, "
            f"shadow={lumen.get('shadow')}"
        )
        if r.get("diffRatio") is not None:
            lines.append(
                f"- diff ratio: {r['diffRatio']:.6f} ({r.get('diffPixels')}/{r.get('totalPixels')} pixels), "
                f"threshold ratio < {record.get('maxDiffRatio', 0.001)}, "
                f"pixelmatch threshold {record.get('threshold', 0.1)}, includeAA: false"
            )
        if r.get("stabilityRatio") is not None:
            lines.append(f"- two-capture stability ratio: {r['stabilityRatio']:.6f}")
        if r.get("failures"):
            lines.append("- failures:")
            for f in r["failures"]:
                lines.append(f"  - {f}")
        actual = os.path.join(out_dir, f"{r['name']}-actual.png")
        if os.path.exists(actual):
            lines.append(f"#### {r['name']} actual")
            lines.append(f"![{r['name']} actual]({data_uri(actual)})")
        diff = r.get("diff")
        if diff and os.path.exists(diff):
            lines.append(f"#### {r['name']} diff (red = differs from golden)")
            lines.append(f"![{r['name']} diff]({data_uri(diff)})")
        lines.append("")
    overall = "PASS" if record.get("ok") else "FAIL"
    lines.append(f"**Overall: {overall}**")
    return "\n".join(lines) + "\n"


def post_comment(repo, pr, body, token):
    req = urllib.request.Request(
        f"https://api.github.com/repos/{repo}/issues/{pr}/comments",
        data=json.dumps({"body": body}).encode(),
        headers={"Authorization": f"Bearer {token}",
                 "Accept": "application/vnd.github+json",
                 "Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.load(resp)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--record", default="visual-check.json")
    ap.add_argument("--out-dir", default="visual-check")
    ap.add_argument("--pr", type=int, default=int(os.environ.get("PR_NUMBER", "0")))
    ap.add_argument("--repo", default=os.environ.get("GITHUB_REPOSITORY", ""))
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--out", default="")
    args = ap.parse_args()

    with open(args.record) as f:
        record = json.load(f)
    report = build_report(record, args.out_dir)
    if args.out:
        with open(args.out, "w") as f:
            f.write(report)
    if args.dry_run:
        print(report)
        return 0
    if not args.pr:
        print("post-visual-report: no --pr / PR_NUMBER — nothing posted", file=sys.stderr)
        return 2
    token = os.environ.get("GITHUB_TOKEN")
    if not token:
        print("post-visual-report: GITHUB_TOKEN not set", file=sys.stderr)
        return 2
    result = post_comment(args.repo, args.pr, report, token)
    print(f"posted comment {result.get('id')} on PR #{args.pr}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
