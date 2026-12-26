#!/usr/bin/env python3
"""Nightly Android assertion (#57): parse `dumpsys gfxinfo` dumps into an
fps/draw-call log and assert frames>0 / fps>0 per page.

Usage:
    python3 scripts/nightly-assert.py --probe nightly-probe-gfxinfo.txt \
        --demo nightly-demo-gfxinfo.txt --out nightly-fps-drawcalls.log

gfxinfo aggregate format (Android 14, API 34):
    Total frames rendered: 82189
    90th percentile: 34ms
    Draw calls: 1234            (present on some builds; optional here)
fps is derived from the 90th-percentile frame time: fps = 1000 / p90_ms.
The probe page has no __lumen*__ contract (it publishes
window.__lumenCapabilities__ / CAPABILITIES_JSON in #out); the demo page
publishes window.__lumen / __lumenFps / __lumenDrawCalls every frame and
DEMO_JSON/PERF_JSON at frame 30. In the emulator there is no DOM access
via adb, so the nightly asserts the gfxinfo frame/draw-call counters
that the page's rAF loop drives, and uploads the raw dumps for review.
Exits 1 (workflow fails) on missing file, zero frames, or zero fps.
"""
import argparse
import re
import sys

def parse_gfxinfo(text):
    frames = _int(r"Total frames rendered:\s*(\d+)", text)
    # Prefer 90th percentile; fall back to 95th/99th if a build omits it.
    p_ms = None
    for label in ("90th percentile", "95th percentile", "99th percentile"):
        m = re.search(re.escape(label) + r":\s*(\d+(?:\.\d+)?)ms", text)
        if m:
            p_ms = float(m.group(1))
            break
    draw_calls = _int(r"Draw calls:\s*(\d+)", text)
    fps = (1000.0 / p_ms) if p_ms else None
    return {"frames": frames, "p_ms": p_ms, "draw_calls": draw_calls, "fps": fps}

def _int(pattern, text):
    m = re.search(pattern, text)
    return int(m.group(1)) if m else None

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--probe", required=True)
    ap.add_argument("--demo", required=True)
    ap.add_argument("--out", default="nightly-fps-drawcalls.log")
    args = ap.parse_args()
    lines, ok = [], True
    for name, path in (("probe", args.probe), ("demo", args.demo)):
        try:
            text = open(path, encoding="utf-8", errors="replace").read()
        except OSError as e:
            lines.append(f"{name}: MISSING {path} ({e})")
            ok = False
            continue
        r = parse_gfxinfo(text)
        fps_txt = f"{r['fps']:.1f}" if r["fps"] is not None else "n/a"
        lines.append(
            f"{name}: frames={r['frames']} p90_ms={r['p_ms']} "
            f"fps={fps_txt} drawCalls={r['draw_calls']}"
        )
        if not r["frames"]:
            if "Total frames rendered" not in text:
                lines.append(f"{name}: FAIL frames>0 not met (no frame section in gfxinfo — window detached before dump; see --reset in android-nightly.yml)")
            else:
                lines.append(f"{name}: FAIL frames>0 not met (Total frames rendered absent/0)")
            ok = False
        if not r["fps"]:
            lines.append(f"{name}: FAIL fps>0 not met (no 90th/95th/99th percentile in gfxinfo)")
            ok = False
    with open(args.out, "w", encoding="utf-8") as fh:
        fh.write("\n".join(lines) + "\n")
    print("\n".join(lines))
    sys.exit(0 if ok else 1)

if __name__ == "__main__":
    main()
