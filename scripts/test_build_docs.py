#!/usr/bin/env python3
"""Tests for scripts/build-docs.py — run: python3 -m unittest scripts.test_build_docs"""
import importlib.util
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("build_docs", ROOT / "scripts" / "build-docs.py")
bd = importlib.util.module_from_spec(spec)
sys.modules["build_docs"] = bd
spec.loader.exec_module(bd)


class TestBuildDocs(unittest.TestCase):
    def test_slug_and_rewrite(self):
        self.assertEqual(bd.slug("README.md"), "index")
        self.assertEqual(bd.slug("docs/SCOPE.md"), "scope")
        self.assertEqual(bd.rewrite_link("docs/SCOPE.md"), "scope.html")
        self.assertEqual(bd.rewrite_link("README.md"), "index.html")
        self.assertEqual(bd.rewrite_link("https://example.com/x"), "https://example.com/x")

    def test_demo_sources_exist(self):
        for src, *_ in bd.DEMOS:
            self.assertTrue((ROOT / src).is_file(), f"demo source missing: {src}")

    def test_parse_api_covers_packages(self):
        pkgs = bd.parse_api()
        names = {p for p, _, _ in pkgs}
        self.assertIn("engine", names)
        self.assertIn("physics", names)
        self.assertIn("python-bridge", names)
        flat = [(kind, name) for _, _, entries in pkgs for kind, name, *_ in entries]
        self.assertIn(("const", "ENGINE_VERSION"), flat)
        self.assertIn(("class", "OrbitCamera"), flat)
        self.assertIn(("interface", "PhysicsWorld"), flat)
        self.assertIn(("const", "PYTHON_MODULE"), flat)
        # test files must not leak into the public surface
        self.assertFalse(any(name.endswith("Test") for _, name in flat))

    def test_render_api_and_demos_link(self):
        api = bd.render_api(bd.parse_api())
        self.assertIn("ENGINE_VERSION", api)
        self.assertIn("OrbitCamera", api)
        demos = bd.render_demos()
        self.assertIn('href="demos/smoke/index.html"', demos)
        self.assertIn('href="demos/m0/pyodide.html"', demos)
        hero = bd.homepage_hero()
        self.assertIn('href="demos/smoke/index.html"', hero)
        self.assertIn('href="api.html"', hero)

    def test_full_build_validates(self):
        import tempfile
        out = Path(tempfile.mkdtemp())
        # run main() against a real temp dir via subprocess-free path
        sys.argv = ["build-docs.py", "--out", str(out)]
        try:
            self.assertEqual(bd.main(), 0)
        finally:
            sys.argv = sys.argv[:1]
        self.assertEqual(bd.validate_site(out), [])
        self.assertTrue((out / "demos" / "smoke" / "index.html").is_file())


if __name__ == "__main__":
    unittest.main()
