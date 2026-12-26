#!/usr/bin/env python3
"""Build the lumen-engine docs site (#78: Astro Starlight + TypeDoc).

The site itself is built by `pnpm --filter @lumen/docs build` (Astro
Starlight, docs/*.md synced by apps/docs/sync-content.mjs, API reference
generated from packages/*/src/*.ts by starlight-typedoc). This script
orchestrates that build, themes the 5 demo/spike pages, and validates:

1. Every internal href in every built HTML file resolves to a file in the
   output tree (with the /lumen-engine base applied).
2. Every demo/spike source exists and lands in the output tree.
3. The API reference actually contains the package exports.
4. Every export in packages/*/src/*.ts carries a JSDoc summary (TypeDoc
   renders nothing useful without one — the old shallow api.html bug).

Usage: python3 scripts/build-docs.py [--out DIR] [--check]
  --check  build into a temp dir and report; exit non-zero on any failure.
"""

from __future__ import annotations

import argparse
import html.parser
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BASE = "/lumen-engine"

# (source, destination, title, description, issue)
DEMOS = [
    ("apps/web/demo.html", "demos/smoke/index.html",
     "M1 smoke demo",
     "PBR box + glTF quad, orbit camera, forward+ plan, HDR env — the product-verification page (#46).",
     "#46"),
    ("spikes/m0/index.html", "demos/m0/capabilities.html",
     "M0 capabilities",
     "WebGPU/WebGL2, compute, HDR and MSAA detection.",
     "#2"),
    ("spikes/m0/triangle.html", "demos/m0/triangle.html",
     "M0 triangle",
     "Same triangle via raw WebGPU and raw WebGL2.",
     "#3"),
    ("spikes/m0/pyodide.html", "demos/m0/pyodide.html",
     "M0 Pyodide",
     "Real CPython in a Web Worker — the Python scripting proof.",
     "#4"),
    ("spikes/m0/perf.html", "demos/m0/perf.html",
     "M0 frame-time harness",
     "fps, p50/p95/max frame time and JS heap.",
     "#5"),
]

EXPORT_RE = re.compile(
    r"^export\s+(?:declare\s+)?(?:abstract\s+)?(interface|type|class|function|const|let|var|enum|namespace)\s+([A-Za-z_$][\w$]*)"
)


def jsdoc_summary(lines, i):
    """First prose line of the /** ... */ block directly above lines[i], else ''."""
    j = i - 1
    if j < 0:
        return ""
    s = lines[j].strip()
    if s.startswith("/**"):
        # single-line block: text between /** and */
        inner = s[3:]
        if inner.rstrip().endswith("*/"):
            return inner[:-2].strip()
        return ""
    if s.endswith("*/"):
        k = j
        while k >= 0 and "/**" not in lines[k]:
            k -= 1
        if k < 0:
            return ""
        # first prose line inside the block
        for m in range(k + 1, j + 1):
            t = lines[m].strip()
            if t.startswith("*"):
                t = t[1:].strip()
            if t and not t.endswith("*/"):
                return t
        return ""
    return ""


def parse_api():
    """{path: [(kind, name, summary), ...]} for every export in packages/*/src."""
    out = {}
    for f in sorted((ROOT / "packages").glob("*/src/*.ts")):
        if f.name.endswith(".test.ts") or f.name == "raw.d.ts":
            continue
        lines = f.read_text().splitlines()
        entries = []
        for i, line in enumerate(lines):
            m = EXPORT_RE.match(line)
            if m:
                entries.append((m.group(1), m.group(2), jsdoc_summary(lines, i)))
        out[f.relative_to(ROOT).as_posix()] = entries
    return out


def api_jsdoc_gaps():
    return [
        f"{path}: {kind} {name} has no JSDoc summary"
        for path, entries in sorted(parse_api().items())
        for kind, name, summary in entries
        if not summary
    ]


def theme_demos(out):
    """Copy demo sources verbatim but themed: shared docs CSS + dark default."""
    css = (
        "/* lumen docs theme for demo/spike pages (shared with Starlight dark default) */\n"
        "body{font:14px/1.5 system-ui;margin:2rem;background:#0d1117;color:#e6edf3}\n"
        "pre{background:#161b22;color:#e6edf3;padding:1rem;border-radius:8px;white-space:pre-wrap;word-break:break-word}\n"
        "canvas{width:960px;max-width:100%;height:auto;background:#000;display:block;margin:1rem 0;touch-action:none}\n"
        "@media (prefers-color-scheme: light){body{background:#ffffff;color:#24292f}pre{background:#f6f8fa;color:#24292f}}\n"
    )
    (out / "docs-theme.css").write_text(css)
    problems = []
    for src, dest, _title, _desc, _issue in DEMOS:
        spath = ROOT / src
        if not spath.exists():
            problems.append(f"demo source missing: {src}")
            continue
        text = spath.read_text()
        if "</head>" not in text:
            problems.append(f"demo source has no </head>: {src}")
            continue
        depth = dest.count("/")  # parent dirs to climb from dest to site root
        prefix = "../" * depth
        text = text.replace("</head>", f'<link rel="stylesheet" href="{prefix}docs-theme.css"></head>', 1)
        dpath = out / dest
        dpath.parent.mkdir(parents=True, exist_ok=True)
        dpath.write_text(text)
        # demo.html fetches suzanne.gltf (sibling fallback) when served
        # from the themed copy — copy the fixture next to it so the
        # loader resolves there too, not only from the repo root.
        if src == "apps/web/demo.html":
            for fixture_name in ("suzanne.gltf", "Suzanne.bin"):
                src_fixture = ROOT / "packages/engine/fixtures" / fixture_name
                if src_fixture.exists():
                    shutil.copyfile(src_fixture, dpath.parent / fixture_name)
    return problems


class HrefParser(html.parser.HTMLParser):
    def __init__(self):
        super().__init__()
        self.hrefs = []

    def handle_starttag(self, tag, attrs):
        for k, v in attrs:
            if k == "href" and v:
                self.hrefs.append(v)


def resolve_href(page_path, href, out):
    """Resolve an href against the output tree; return a Path or None if external."""
    if href.startswith(("http://", "https://", "mailto:", "#", "data:")):
        return None
    target = href.split("#", 1)[0].split("?", 1)[0]
    if not target:
        return None
    if target.startswith("/"):
        # base-prefixed absolute: strip the base and root at the output dir
        if target.startswith(BASE + "/"):
            rel = target[len(BASE) + 1:]
        elif target == BASE or target == BASE + "/":
            rel = ""
        else:
            rel = target.lstrip("/")
    else:
        rel = str(Path(page_path).parent / target)
    p = Path(os.path.normpath(rel)) if rel else Path(".")
    candidate = out / p
    if candidate.is_dir():
        candidate = candidate / "index.html"
    return candidate


def validate_site(out):
    """Every internal href resolves; every demo landed; reference covers exports."""
    problems = []
    for html_file in sorted(out.rglob("*.html")):
        parser = HrefParser()
        try:
            parser.feed(html_file.read_text())
        except Exception as e:
            problems.append(f"{html_file.relative_to(out)}: parse error {e}")
            continue
        for href in parser.hrefs:
            resolved = resolve_href(html_file, href, out)
            if resolved is not None and not resolved.exists():
                problems.append(
                    f"{html_file.relative_to(out)}: href {href!r} -> missing {resolved.relative_to(out)}"
                )
    for _src, dest, _t, _d, _i in DEMOS:
        if not (out / dest).exists():
            problems.append(f"demo missing from output: {dest}")
    ref_pages = list((out / "reference").rglob("*.html")) if (out / "reference").is_dir() else []
    if not ref_pages:
        problems.append("no reference/ pages built")
    else:
        blob = "".join(p.read_text(errors="ignore") for p in ref_pages)
        for needle in ("ENGINE_VERSION", "OrbitCamera", "PhysicsWorld", "PYTHON_MODULE"):
            if needle not in blob:
                problems.append(f"API reference missing export {needle}")
    return problems


def main(argv=None):
    ap = argparse.ArgumentParser(description="Build the lumen-engine docs site.")
    ap.add_argument("--out", default="_site", help="output directory (default: _site)")
    ap.add_argument("--check", action="store_true", help="build to a temp dir and validate")
    args = ap.parse_args(argv)

    if args.check:
        # Keep the check dir on the same filesystem as apps/docs: in the
        # docker CI job /tmp is a separate mount from the /work bind, and
        # Astro's prerender asset rename() then fails with EXDEV.
        out = Path(tempfile.mkdtemp(prefix="lumen-docs-", dir=ROOT))
    else:
        out = ROOT / args.out
        if out.exists():
            shutil.rmtree(out)
    out.mkdir(parents=True, exist_ok=True)

    env = {**os.environ, "DOCS_OUT": str(out)}
    result = subprocess.run(
        ["pnpm", "--filter", "@lumen/docs", "build"],
        cwd=ROOT, env=env, capture_output=True, text=True,
    )
    if result.returncode != 0:
        sys.stdout.write(result.stdout)
        sys.stderr.write(result.stderr)
        print("astro build failed", file=sys.stderr)
        return 1

    problems = []
    problems += theme_demos(out)
    problems += validate_site(out)
    problems += api_jsdoc_gaps()

    pages = len(list(out.rglob("*.html")))
    print(f"built {pages} pages + {len(DEMOS)} demos -> {out}" + (" (check)" if args.check else ""))
    if problems:
        for p in problems:
            print(f"  ! {p}")
        return 1

    if not args.check:
        import json
        (out / "site.json").write_text(json.dumps({
            "site": "https://bradylangdale.github.io/lumen-engine/",
            "builtAt": __import__("datetime").datetime.now(__import__("datetime").timezone.utc).isoformat(),
            "pages": pages,
        }, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
