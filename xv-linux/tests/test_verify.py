"""Unit tests for scripts/verify.py and the shipped configuration."""
import subprocess
import sys
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import verify  # noqa: E402


class PackageListTests(unittest.TestCase):
    def setUp(self):
        self.packages = verify.parse_packages(verify.PACKAGE_LIST)

    def test_no_duplicates(self):
        self.assertEqual(len(self.packages), len(set(self.packages)))

    def test_required_packages_present(self):
        missing = verify.REQUIRED_PACKAGES - set(self.packages)
        self.assertEqual(missing, set(), f"missing: {sorted(missing)}")

    def test_no_forbidden_packages(self):
        self.assertEqual(verify.forbidden_packages(self.packages), [])

    def test_32bit_and_sysvinit_config(self):
        text = verify.AUTO_CONFIG.read_text(encoding="utf-8")
        self.assertEqual(verify.check_auto_config(text), [])

    def test_estimated_size_in_target_window(self):
        estimates = verify.load_estimates()
        est_iso, _ = verify.estimate_image_mb(self.packages, estimates)
        self.assertGreaterEqual(est_iso, verify.TARGET_MIN_MB)
        self.assertLessEqual(est_iso, verify.TARGET_MAX_MB)


class HelperTests(unittest.TestCase):
    def test_forbidden_detection(self):
        bad = verify.forbidden_packages(
            ["openbox", "libreoffice-core", "plasma-desktop", "gnome-shell", "snapd"]
        )
        self.assertEqual(sorted(bad), ["gnome-shell", "libreoffice-core", "plasma-desktop", "snapd"])

    def test_estimate_grows_with_packages(self):
        estimates = {"a": 100}
        small, _ = verify.estimate_image_mb(["a"], estimates)
        big, _ = verify.estimate_image_mb(["a", "unknown-pkg"], estimates)
        self.assertGreater(big, small)

    def test_parse_packages_ignores_comments(self):
        import tempfile
        with tempfile.NamedTemporaryFile("w", suffix=".list", delete=False) as fh:
            fh.write("# comment\n\nfirefox-esr\n  openbox  \n#xv\n")
            name = fh.name
        self.assertEqual(verify.parse_packages(Path(name)), ["firefox-esr", "openbox"])


class ShippedFileTests(unittest.TestCase):
    def test_required_files_exist(self):
        missing = [rel for rel in verify.REQUIRED_FILES if not (ROOT / rel).exists()]
        self.assertEqual(missing, [])

    def test_xml_configs_parse(self):
        for xml_file in verify.XML_FILES:
            ET.parse(xml_file)  # raises on error

    def test_shell_syntax(self):
        self.assertEqual(verify.run_syntax_checks(), [])

    def test_installer_is_bash_and_guards_live_session(self):
        script = (ROOT / "config/includes.chroot/usr/local/lib/xv/install-to-disk.sh").read_text(encoding="utf-8")
        self.assertTrue(script.startswith("#!/bin/bash"))
        self.assertIn("session_type", script)
        self.assertIn("filesystem.squashfs", script)
        self.assertIn("extlinux --install", script)

    def test_openbox_theme_referenced_by_rc(self):
        rc = (ROOT / "config/includes.chroot/etc/skel/.config/openbox/rc.xml").read_text(encoding="utf-8")
        self.assertIn("<name>XV</name>", rc)
        autostart = (ROOT / "config/includes.chroot/etc/skel/.config/openbox/autostart").read_text(encoding="utf-8")
        self.assertIn("tint2", autostart)
        self.assertIn("nitrogen", autostart)

    def test_zram_script_auto_sizes(self):
        script = (ROOT / "config/includes.chroot/etc/init.d/xv-zram").read_text(encoding="utf-8")
        self.assertIn("SIZE_MB", script)
        self.assertIn("comp_algorithm", script)
        self.assertIn("swapon", script)


class AssetGeneratorTests(unittest.TestCase):
    def test_png_writer_roundtrip(self):
        import importlib.util
        spec = importlib.util.spec_from_file_location(
            "genassets", ROOT / "scripts" / "generate-assets.py"
        )
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "t.png"
            mod.write_png(out, 4, 2, bytes([255, 0, 0, 255] * 8))
            data = out.read_bytes()
            self.assertTrue(data.startswith(b"\x89PNG\r\n\x1a\n"))
            self.assertIn(b"IEND", data[-16:])

    def test_verify_script_passes(self):
        result = subprocess.run(
            [sys.executable, str(ROOT / "scripts" / "verify.py")],
            capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


if __name__ == "__main__":
    unittest.main()
