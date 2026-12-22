"""Unit tests for core.attachments (AttachmentService & remote SSH/SCP sync)."""
from __future__ import annotations

import base64
import hashlib
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest

REPO = Path(__file__).resolve().parent.parent
if str(REPO) not in sys.path:
    sys.path.insert(0, str(REPO))

from core.attachments import AttachmentService, sanitize_filename, validate_ssh_host


# Minimal valid 1x1 PNG bytes
PNG_1X1 = (
    b"\x89PNG\r\n\x1a\n"
    b"\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x02\x00\x00\x00\x90wS\xde"
    b"\x00\x00\x00\x0cIDATx\x9cc`\x00\x00\x00\x02\x00\x01H\xaf\xa4q"
    b"\x00\x00\x00\x00IEND\xaeB`\x82"
)


class TestAttachmentService(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state_dir = Path(self.tmp.name) / "state"
        self.svc = AttachmentService(self.state_dir)

    def tearDown(self):
        self.tmp.cleanup()

    def test_sanitize_filename_strips_traversal_and_shell_chars(self):
        cleaned_evil = sanitize_filename("../../evil; rm -rf /.png")
        self.assertTrue(cleaned_evil.endswith(".png"))
        self.assertNotIn("/", cleaned_evil)
        self.assertNotIn("..", cleaned_evil)
        self.assertNotIn(";", cleaned_evil)

        cleaned = sanitize_filename("../../dir\\my shot (1);`id`.PNG")
        self.assertNotIn("/", cleaned)
        self.assertNotIn("\\", cleaned)
        self.assertNotIn("..", cleaned)
        self.assertNotIn(";", cleaned)
        self.assertNotIn("`", cleaned)
        self.assertTrue(cleaned.endswith(".png"))

        self.assertEqual(sanitize_filename("..."), "attachment.png")

    def test_save_png_attachment_layout_permissions_and_lookup(self):
        rec = self.svc.save_attachment(PNG_1X1, filename="../../Screenshot 2026.png", content_type="image/png")
        self.assertTrue(rec["id"].startswith("att-"))
        self.assertEqual(rec["content_type"], "image/png")
        self.assertEqual(rec["size"], len(PNG_1X1))
        self.assertEqual(rec["sha256"], hashlib.sha256(PNG_1X1).hexdigest())
        self.assertTrue(rec["filename"].endswith(".png"))
        self.assertNotIn("..", rec["filename"])

        dest = Path(rec["path"])
        self.assertTrue(dest.is_file())
        self.assertEqual(dest.read_bytes(), PNG_1X1)
        self.assertEqual(stat.S_IMODE(dest.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(dest.parent.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(self.svc.attachments_dir.stat().st_mode), 0o700)
        # Layout: <state_dir>/attachments/YYYY-MM/<att_id>-<clean_name>
        self.assertRegex(dest.parent.name, r"^\d{4}-\d{2}$")
        self.assertTrue(dest.name.startswith(rec["id"] + "-"))

        looked_up = self.svc.get_attachment(rec["id"])
        self.assertIsNotNone(looked_up)
        self.assertEqual(looked_up["path"], rec["path"])

    def test_save_from_base64_data_uri(self):
        uri = "data:image/png;base64," + base64.b64encode(PNG_1X1).decode("ascii")
        rec = self.svc.save_from_base64(uri, filename="clipboard")
        self.assertEqual(rec["content_type"], "image/png")
        self.assertTrue(rec["filename"].endswith(".png"))
        self.assertEqual(Path(rec["path"]).read_bytes(), PNG_1X1)

    def test_validation_rejects_oversized_empty_executables_and_bad_mime(self):
        with self.assertRaises(ValueError):
            self.svc.save_attachment(b"", filename="empty.png", content_type="image/png")

        with self.assertRaises(ValueError):
            self.svc.save_attachment(PNG_1X1, filename="big.png", content_type="image/png", max_bytes=10)

        # Executable ELF disguised as .png
        with self.assertRaises(ValueError):
            self.svc.save_attachment(b"\x7fELF\x02\x01\x01\x00" + b"\x00" * 32, filename="fake.png", content_type="image/png")

        # Disallowed MIME / extension
        with self.assertRaises(ValueError):
            self.svc.save_attachment(b"#!/bin/sh\necho pwn\n", filename="run.sh", content_type="application/x-sh")

        with self.assertRaises(ValueError):
            self.svc.save_attachment(b"hello", filename="script.exe")

        # Magic mismatch: PNG bytes declared as PDF
        with self.assertRaises(ValueError):
            self.svc.save_attachment(PNG_1X1, filename="doc.pdf", content_type="application/pdf")

    def test_text_plain_for_markdown_upload_allowed(self):
        rec = self.svc.save_attachment(b"# Notes\nhello\n", filename="notes.md", content_type="text/plain")
        self.assertEqual(rec["content_type"], "text/markdown")
        self.assertEqual(rec["filename"], "notes.md")

    def test_sync_to_remote_mock_ssh_and_scp(self):
        rec = self.svc.save_attachment(PNG_1X1, filename="ui-bug.png", content_type="image/png")
        calls: list[list[str]] = []

        def fake_runner(argv, *, capture_output=True, text=True, timeout=30.0, check=False):
            calls.append(list(argv))
            if argv[0] == "ssh":
                ym = Path(rec["path"]).parent.name
                return subprocess.CompletedProcess(
                    argv, 0, stdout=f"/home/remoteuser/.agentsec/attachments/{ym}\n", stderr=""
                )
            if argv[0] == "scp":
                return subprocess.CompletedProcess(argv, 0, stdout="", stderr="")
            raise AssertionError(f"unexpected command: {argv}")

        sync_res = self.svc.sync_to_remote(
            rec["id"],
            ssh_host="remoteuser@gpu-box-1",
            remote_state_dir="~/.agentsec",
            runner=fake_runner,
        )

        self.assertTrue(sync_res["synced"])
        self.assertEqual(sync_res["ssh_host"], "remoteuser@gpu-box-1")
        self.assertTrue(sync_res["remote_path"].startswith("/home/remoteuser/.agentsec/attachments/"))
        self.assertTrue(sync_res["remote_path"].endswith(Path(rec["path"]).name))
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0][0], "ssh")
        self.assertIn("--", calls[0])
        self.assertIn('"$HOME"/.agentsec', calls[0][-1])
        self.assertEqual(calls[1][0], "scp")
        self.assertIn("-p", calls[1])
        self.assertEqual(calls[1][-1], f"remoteuser@gpu-box-1:{sync_res['remote_path']}")

        # Verify remote path cached in index and exposed via build_attachments_map
        att_map = self.svc.build_attachments_map([rec["id"]], ssh_host="remoteuser@gpu-box-1")
        self.assertEqual(att_map[rec["id"]]["remote_path"], sync_res["remote_path"])

    def test_sync_to_remote_rejects_bad_host_and_handles_ssh_failure(self):
        rec = self.svc.save_attachment(PNG_1X1, filename="shot.png", content_type="image/png")

        for bad_host in ("-oProxyCommand=evil", "host;rm -rf /", "host name", ""):
            with self.subTest(bad_host=bad_host):
                with self.assertRaises(ValueError):
                    validate_ssh_host(bad_host)

        with self.assertRaises(ValueError):
            self.svc.sync_to_remote(rec["id"], "-oProxyCommand=evil", runner=lambda *a, **kw: None)

        with self.assertRaises(ValueError):
            self.svc.sync_to_remote(rec["id"], "good-host", remote_state_dir="/tmp/../etc", runner=lambda *a, **kw: None)

        def fail_ssh(argv, **kwargs):
            return subprocess.CompletedProcess(argv, 255, stdout="", stderr="Permission denied")

        with self.assertRaises(RuntimeError):
            self.svc.sync_to_remote(rec["id"], "good-host", runner=fail_ssh)

        def fail_scp(argv, **kwargs):
            if argv[0] == "ssh":
                return subprocess.CompletedProcess(argv, 0, stdout="/var/lib/agentsec/attachments/2026-12\n", stderr="")
            return subprocess.CompletedProcess(argv, 1, stdout="", stderr="No space left on device")

        with self.assertRaises(RuntimeError):
            self.svc.sync_to_remote(rec["id"], "good-host", remote_state_dir="/var/lib/agentsec", runner=fail_scp)

    def test_glob_fallback_when_index_deleted_and_pe_rejection(self):
        rec = self.svc.save_attachment(PNG_1X1, filename="fallback.png", content_type="image/png")
        # Remove index.json to verify filesystem glob fallback
        self.svc.index_path.unlink()
        found = self.svc.get_attachment(rec["id"])
        self.assertIsNotNone(found)
        self.assertEqual(found["path"], rec["path"])

        # Windows PE header disguised as txt
        with self.assertRaises(ValueError):
            self.svc.save_attachment(b"MZ\x90\x00\x03\x00", filename="notes.txt", content_type="text/plain")


if __name__ == "__main__":
    unittest.main()
