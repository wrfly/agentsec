"""Tests for `bin/agentsec-agy-statusline` fast-path shell cache, invalidation,
and multi-process atomic cache writes."""
import concurrent.futures
import fcntl
import json
import os
import stat
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

from test_external_sessions import load

SL_BIN = Path(__file__).resolve().parent.parent / "bin" / "agentsec-agy-statusline"


class StatuslineFastCacheTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.agy = self.root / "agy"
        self.tmp_cache = self.root / "tmp"
        self.home.mkdir()
        self.agy.mkdir()
        self.tmp_cache.mkdir()
        self.base_env = {
            **{
                k: v
                for k, v in os.environ.items()
                if k not in ("AGENTSEC_WORKER", "AGENTSEC_BRIDGE_SOCK", "AGENTSEC_CTX_WARN_TOKENS")
            },
            "AGENTSEC_HOME": str(self.home),
            "AGY_DATA_DIR": str(self.agy),
            "TMPDIR": str(self.tmp_cache),
            "NO_COLOR": "1",
            "AGENTSEC_STATUSLINE_TTL": "5",
        }
        self.payload = {
            "conversation_id": "conv-cache-hit",
            "cycle_mode": "auto",
            "model": {"id": "gemini-4-neon-high", "display_name": "Gemini 4 Neon (High)"},
            "context_window": {"used_percentage": 18.0},
            "task_count": 1,
            "terminal_width": 140,
            "quota": {
                "gemini-5h": {"remaining_fraction": 0.72, "reset_in_seconds": 3600},
                "gemini-weekly": {"remaining_fraction": 0.61, "reset_in_seconds": 400000},
            },
        }

    def tearDown(self):
        self.tmp.cleanup()

    def _run(self, payload=None, env_overrides=None):
        env = {**self.base_env, **(env_overrides or {})}
        raw = json.dumps(self.payload if payload is None else payload)
        return subprocess.run([str(SL_BIN)], input=raw, capture_output=True, text=True, env=env)

    def test_cache_hit_skips_python3_startup_entirely(self):
        r1 = self._run()
        self.assertEqual(r1.returncode, 0, r1.stderr)
        self.assertIn("ctx 18%", r1.stdout)
        self.assertIn("72%", r1.stdout)

        # Put a failing fake python3 first in PATH; a cache hit must NOT invoke python3 at all.
        fake_bin = self.root / "fakebin"
        fake_bin.mkdir()
        fake_py = fake_bin / "python3"
        fake_py.write_text("#!/bin/sh\necho PYTHON_SHOULD_NOT_RUN >&2\nexit 99\n")
        fake_py.chmod(0o755)

        hit_env = {"PATH": f"{fake_bin}:{os.environ.get('PATH', '')}"}
        r2 = self._run(env_overrides=hit_env)
        self.assertEqual(r2.returncode, 0, r2.stderr)
        self.assertEqual(r2.stdout, r1.stdout)
        self.assertNotIn("PYTHON_SHOULD_NOT_RUN", r2.stderr)

        # Ticking unused duration_ms fields still hits the fast-path cache without invoking python3.
        p_dur1 = {**self.payload, "cost": {"total_usd": 1.25, "total_duration_ms": 1000}}
        p_dur2 = {**self.payload, "cost": {"total_usd": 1.25, "total_duration_ms": 9500}}
        rd1 = self._run(payload=p_dur1)
        self.assertEqual(rd1.returncode, 0, rd1.stderr)
        rd2 = self._run(payload=p_dur2, env_overrides=hit_env)
        self.assertEqual(rd2.returncode, 0, rd2.stderr)
        self.assertEqual(rd2.stdout, rd1.stdout)

        # Disabling cache via AGENTSEC_STATUSLINE_TTL=0 bypasses cache and hits python3.
        r_nocache = self._run(env_overrides={**hit_env, "AGENTSEC_STATUSLINE_TTL": "0"})
        self.assertEqual(r_nocache.returncode, 99)

    def test_cache_invalidates_on_watch_lock_quota_file_config_and_ttl_expiry(self):
        # 1. Watch lock state change invalidates immediately
        r_unlocked = self._run()
        self.assertEqual(r_unlocked.returncode, 0, r_unlocked.stderr)
        self.assertIn("1 task", r_unlocked.stdout)

        lock_file = self.home / "events-watch.lock"
        lock_file.write_text("999\n")
        with open(lock_file, "r+") as lf:
            fcntl.flock(lf, fcntl.LOCK_EX | fcntl.LOCK_NB)
            try:
                r_locked = self._run()
                self.assertEqual(r_locked.returncode, 0, r_locked.stderr)
                self.assertNotIn("task", r_locked.stdout)
            finally:
                fcntl.flock(lf, fcntl.LOCK_UN)

        # 2. agy-quota.json mtime update invalidates immediately when stdin omits quota
        no_q_payload = {k: v for k, v in self.payload.items() if k != "quota"}
        quota_file = self.home / "agy-quota.json"
        quota_file.write_text(json.dumps({
            "buckets": [{"id": "gemini-5h", "remaining": 0.50, "reset_time": "2099-01-01T00:00:00Z"}],
        }))
        rq1 = self._run(payload=no_q_payload)
        self.assertIn("50%", rq1.stdout)

        quota_file.write_text(json.dumps({
            "buckets": [{"id": "gemini-5h", "remaining": 0.85, "reset_time": "2099-01-01T00:00:00Z"}],
        }))
        st = quota_file.stat()
        os.utime(quota_file, ns=(st.st_atime_ns, st.st_mtime_ns + 2_000_000_000))
        rq2 = self._run(payload=no_q_payload)
        self.assertIn("85%", rq2.stdout)

        # 3. Backdating timestamp in cache file forces TTL expiry re-render
        cache_files = list(self.tmp_cache.glob("agentsec-agy-sl-*/out-*.cache"))
        self.assertTrue(cache_files)
        for cf in cache_files:
            lines = cf.read_text(encoding="utf-8").splitlines()
            cf.write_text("1000\n" + "\n".join(lines[1:]), encoding="utf-8")
        r_exp = self._run(payload=no_q_payload)
        self.assertEqual(r_exp.returncode, 0, r_exp.stderr)
        self.assertIn("85%", r_exp.stdout)

    def test_concurrent_invocations_atomic_cache_no_corruption_or_leftover_tmp(self):
        def invoke(i):
            p = {**self.payload, "context_window": {"used_percentage": 20.0 + (i % 3)}}
            r = self._run(payload=p, env_overrides={"AGENTSEC_STATUSLINE_TTL": "2"})
            return r.returncode, r.stdout, r.stderr, 20 + (i % 3)

        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(invoke, range(24)))

        for rc, out, err, expected_pct in results:
            self.assertEqual(rc, 0, err)
            self.assertIn(f"ctx {expected_pct}%", out)
            self.assertEqual(len(out.splitlines()), 2, out)

        tmp_leftovers = list(self.tmp_cache.glob("agentsec-agy-sl-*/.*.tmp"))
        self.assertEqual(tmp_leftovers, [])
        cache_files = list(self.tmp_cache.glob("agentsec-agy-sl-*/out-*.cache"))
        self.assertEqual(len(cache_files), 3)
        for cf in cache_files:
            mode = stat.S_IMODE(cf.parent.stat().st_mode)
            self.assertEqual(mode & 0o077, 0)

    def test_proc_role_prunes_sh_statusline_wrapper(self):
        cs = load(self.home)
        self.assertEqual(
            cs._proc_role("sh", ["/bin/sh", str(SL_BIN)]),
            "prune",
        )
        self.assertEqual(
            cs._proc_role("python3", ["python3", "-S", str(SL_BIN)]),
            "prune",
        )


if __name__ == "__main__":
    unittest.main()
