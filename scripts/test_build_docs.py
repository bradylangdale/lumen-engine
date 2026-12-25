import importlib
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
bd = importlib.import_module("scripts.build-docs")

import tempfile
import unittest


class TestBuildDocs(unittest.TestCase):
    def test_demo_sources_exist(self):
        for src, _dest, *_ in bd.DEMOS:
            self.assertTrue((bd.ROOT / src).exists(), f"missing demo source {src}")

    def test_parse_api_covers_packages(self):
        api = bd.parse_api()
        self.assertIn("packages/engine/src/index.ts", api)
        self.assertIn("packages/physics/src/index.ts", api)
        self.assertIn("packages/python-bridge/src/index.ts", api)
        flat = [(k, n) for entries in api.values() for k, n, _ in entries]
        self.assertIn(("const", "ENGINE_VERSION"), flat)
        self.assertIn(("class", "OrbitCamera"), flat)
        self.assertIn(("interface", "PhysicsWorld"), flat)
        self.assertIn(("const", "PYTHON_MODULE"), flat)
        self.assertNotIn(("interface", "OrbitCameraTest"), flat)
        self.assertFalse(any(n.endswith("Test") for _, n in flat))

    def test_every_export_has_jsdoc_summary(self):
        self.assertEqual(bd.api_jsdoc_gaps(), [])

    def test_full_build_validates(self):
        with tempfile.TemporaryDirectory() as d:
            rc = bd.main(["--out", d])
            self.assertEqual(rc, 0)
            self.assertTrue((Path(d) / "demos/smoke/index.html").exists())
            self.assertTrue((Path(d) / "reference").is_dir())
            self.assertEqual(bd.validate_site(Path(d)), [])


if __name__ == "__main__":
    unittest.main()
