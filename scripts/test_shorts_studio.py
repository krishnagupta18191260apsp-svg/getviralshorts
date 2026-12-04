import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from PIL import Image

SCRIPT = Path(__file__).with_name("shorts_studio.py")
SPEC = importlib.util.spec_from_file_location("shorts_studio", SCRIPT)
shorts_studio = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(shorts_studio)


class ShortsStudioTests(unittest.TestCase):
    def test_preview_manifest_contains_all_layouts_and_full_resolution_images(self):
        source = Image.new("RGB", (320, 240), "blue").tobytes()
        cam = (32, 24, 80, 60)
        with tempfile.TemporaryDirectory() as folder, patch.object(shorts_studio, "run", return_value=source):
            shorts_studio.make_previews("unused.mp4", 320, 240, 20, cam, folder, None)

            manifest = json.loads((Path(folder) / "preview.json").read_text())
            self.assertEqual(set(manifest["formats"]), {
                "split_top", "split_bottom", "bubble", "card", "dynamic",
            })
            for preview_path in manifest["files"].values():
                with Image.open(preview_path) as image:
                    self.assertEqual(image.size, (1080, 1920))

    def test_no_face_cam_preview_is_gameplay_only_at_full_resolution(self):
        source = Image.new("RGB", (320, 240), "blue").tobytes()
        with tempfile.TemporaryDirectory() as folder, patch.object(shorts_studio, "run", return_value=source):
            shorts_studio.make_previews("unused.mp4", 320, 240, 20, None, folder, None)

            manifest = json.loads((Path(folder) / "preview.json").read_text())
            self.assertEqual(set(manifest["formats"]), {"gameplay"})
            with Image.open(manifest["files"]["gameplay"]) as image:
                self.assertEqual(image.size, (1080, 1920))

    def test_candidate_selection_supports_three_shorts(self):
        candidates = [(1.0, 100 + index * 25) for index in range(5)]
        with (
            patch.object(shorts_studio, "loud_candidates", return_value=candidates) as loud,
            patch.object(shorts_studio, "load_model", return_value=None),
            patch.object(shorts_studio, "transcribe_window", return_value=[]),
            patch.object(shorts_studio, "grab", return_value=None),
            patch.object(shorts_studio, "fingerprint", return_value=shorts_studio.np.zeros(576)),
        ):
            plan = shorts_studio.select_moments("unused.mp4", 1000, 3, 1, None, set())

        self.assertEqual(len(plan), 3)
        self.assertEqual(loud.call_args.args, ("unused.mp4", 1000, 12))

    def test_duration_limit_is_exactly_three_hours(self):
        self.assertEqual(shorts_studio.MAX_DURATION_SECONDS, 3 * 60 * 60)

    def test_range_validation_rejects_invalid_times(self):
        shorts_studio.validate_range(0, 120, 120)
        for start, end in [(-1, 120), (90, 60), (0, 29), (0, 121)]:
            with self.subTest(start=start, end=end), self.assertRaises(ValueError):
                shorts_studio.validate_range(start, end, 120)

    def test_analysis_results_are_cached(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "source.mp4"
            source.write_bytes(b"fixture")
            compute = Mock(return_value=[1, 2, 3])
            with patch.object(shorts_studio, "CACHE", os.path.join(folder, "cache")):
                self.assertEqual(shorts_studio.cached(str(source), "words", compute), [1, 2, 3])
                self.assertEqual(shorts_studio.cached(str(source), "words", compute), [1, 2, 3])

            compute.assert_called_once()

    def test_cli_rejects_more_than_three_shorts(self):
        result = subprocess.run(
            [sys.executable, str(SCRIPT), "missing.mp4", "--shorts", "4"],
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("1-3", result.stderr)

    def test_face_cam_detection_skips_failed_samples_and_uses_bounded_reads(self):
        cv2 = types.SimpleNamespace(
            data=types.SimpleNamespace(haarcascades="/unused/"),
            CascadeClassifier=lambda _path: types.SimpleNamespace(
                empty=lambda: False,
                detectMultiScale=lambda *_args, **_kwargs: [],
            )
        )
        calls = []

        def read_sample(command, timeout=None, **_kwargs):
            calls.append(timeout)
            if len(calls) == 1:
                raise subprocess.TimeoutExpired(command, timeout)
            return types.SimpleNamespace(stdout=bytes(28 * 4))

        with patch.object(shorts_studio.subprocess, "run", side_effect=read_sample), patch.dict(sys.modules, {"cv2": cv2}):
            self.assertIsNone(shorts_studio.find_cam("unused.mp4", 4, 28, 120))

        self.assertEqual(calls, [30] * 16)


if __name__ == "__main__":
    unittest.main()
