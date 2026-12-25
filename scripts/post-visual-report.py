#!/usr/bin/env python3
"""Post the visual gate report as one PR comment (#89).

Reads a visual-check.json record plus the PNGs visual-check.mjs wrote to
--out-dir, builds a markdown report and posts it to the PR via the
GitHub API. PNGs are uploaded as assets on a rolling `visual-gate`
release (PUT .../releases/{id}/assets) and embedded as https URLs:
GitHub's markdown renderer strips `data:` URIs from comments, so a
base64 data URI renders as a dead link, not a picture
(github/markup#270), and this instance has no REST issues/{n}/assets
endpoint (404). Screenshots stay out of the repo either way. The
data-URI fallback is used only when an upload fails or on --dry-run.
Also reports diff ratio vs the <0.1% threshold and the __lumen
counters per lane.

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
import subprocess
import sys
import urllib.request


def data_uri(path):
    with open(path, "rb") as f:
        return "data:image/png;base64," + base64.b64encode(f.read()).decode()


def api_request(method, url, token, data=None, headers=None):
    req = urllib.request.Request(
        url, data=data, method=method,
        headers={"Authorization": f"Bearer {token}",
                 "Accept": "application/vnd.github+json",
                 **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            raw = resp.read()
    except urllib.error.HTTPError as e:
        try:
            detail = e.read().decode()
        except Exception:
            detail = ""
        raise RuntimeError(f"api_request {method} {url} HTTP {e.code}: {detail}") from e
    if not raw:
        return {}
    return json.loads(raw)


def get_release_id(repo, token, tag="visual-gate"):
    try:
        rel = api_request("GET", f"https://api.github.com/repos/{repo}/releases/tags/{tag}", token)
        return rel["id"]
    except Exception:
        pass
    target = os.environ.get("GITHUB_SHA") or "main"
    rel = api_request("POST", f"https://api.github.com/repos/{repo}/releases", token,
                      data=json.dumps({"tag_name": tag, "name": "visual-gate screenshots",
                                       "body": "Rolling release for visual-gate screenshots "
                                               "(not committed to the repo).",
                                       "prerelease": True, "target_commitish": target}).encode())
    return rel["id"]


def upload_asset(repo, pr, path, token, release_id=None):
    """Upload one PNG to the rolling release; return its https url."""
    if release_id is None:
        release_id = get_release_id(repo, token)
    name = f"{pr}-{os.path.basename(path)}"
    # Rolling release: a second PUT with the same asset name 422s
    # ("already exists") — the 12:16Z run fell back to data URIs for
    # desktop/phone-actual, whose 11:55Z assets still existed. Delete
    # any existing asset with this name first (best effort: a list
    # failure must not block the upload).
    try:
        assets = api_request(
            "GET", f"https://api.github.com/repos/{repo}/releases/{release_id}/assets",
            token)
        # List endpoint returns a bare array (not {"assets": [...]});
        # the 2cb1ddf run hit that and never deleted, so all four 422'd.
        if isinstance(assets, dict):
            assets = assets.get("assets", [])
        for existing in assets:
            if existing.get("name") == name:
                api_request("DELETE",
                            f"https://api.github.com/repos/{repo}/releases/assets/{existing['id']}",
                            token)
    except Exception:
        pass
    with open(path, "rb") as f:
        data = f.read()
    asset = api_request(
        "PUT", f"https://uploads.github.com/repos/{repo}/releases/{release_id}/assets?name={name}",
        token, data=data, headers={"Content-Type": "image/png"})
    url = asset.get("browser_download_url") or asset.get("url")
    if not url:
        raise RuntimeError(f"asset upload for {path} returned no url: {asset}")
    return url


def image_line(alt, path, uploader):
    """Markdown image line; upload first, data URI only as fallback."""
    if uploader is not None:
        try:
            return f"![{alt}]({uploader(path)})"
        except Exception as e:
            print(f"post-visual-report: asset upload failed for {path}: {e} "
                  "(falling back to data URI — renders as dead link)", file=sys.stderr)
    return f"![{alt}]({data_uri(path)})"


def build_report(record, out_dir, uploader=None):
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
            lines.append(image_line(f"{r['name']} actual", actual, uploader))
        diff = r.get("diff")
        diff_path = diff if diff and os.path.exists(diff) else (
            os.path.join(out_dir, os.path.basename(diff)) if diff and
            os.path.exists(os.path.join(out_dir, os.path.basename(diff))) else None)
        if diff_path:
            lines.append(f"#### {r['name']} diff (red = differs from golden)")
            lines.append(image_line(f"{r['name']} diff", diff_path, uploader))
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
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.load(resp)
    except urllib.error.HTTPError as e:
        # Surface the API's own message — a bare 422 hides whether the
        # body was too long, invalid markdown, or an auth issue.
        try:
            detail = e.read().decode()
        except Exception:
            detail = ""
        raise RuntimeError(f"post_comment HTTP {e.code}: {detail}") from e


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
    if args.dry_run:
        print("post-visual-report: --dry-run embeds data URIs (preview only — "
              "GitHub strips them in posted comments)", file=sys.stderr)
        report = build_report(record, args.out_dir)
        if args.out:
            with open(args.out, "w") as f:
                f.write(report)
        print(report)
        return 0
    if not args.pr:
        print("post-visual-report: no --pr / PR_NUMBER — nothing posted", file=sys.stderr)
        return 2
    if not args.repo:
        print("post-visual-report: no --repo / GITHUB_REPOSITORY", file=sys.stderr)
        return 2
    token = os.environ.get("GITHUB_TOKEN")
    if not token:
        try:
            token = subprocess.check_output(["gh", "auth", "token"],
                                            text=True).strip()
        except Exception:
            token = ""
    if not token:
        print("post-visual-report: GITHUB_TOKEN not set (and `gh auth token` failed)",
              file=sys.stderr)
        return 2
    uploader = lambda p: upload_asset(args.repo, args.pr, p, token,  # noqa: E731
                                      release_id=get_release_id(args.repo, token))
    report = build_report(record, args.out_dir, uploader=uploader)
    if args.out:
        with open(args.out, "w") as f:
            f.write(report)
    result = post_comment(args.repo, args.pr, report, token)
    print(f"posted comment {result.get('id')} on PR #{args.pr}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
