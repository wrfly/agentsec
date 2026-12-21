"""Automated tests for scripts/migrate-from-claudesec.sh.

Uses an isolated temporary HOME plus strict PATH stubs for ALL process/session/SSH
commands (`tmux`, `ps`, `kill`, `pkill`, `pgrep`, `ssh`) — NEVER touches real host
tmux sessions, processes, or SSH connections — to verify:
- --dry-run makes zero filesystem mutations
- first migration moves directories, creates backups (dir 700, files 600),
  rewrites JSON/text/plugins/hooks/symlinks cleanly without touching git repo paths
- repeated execution is idempotent (0 changes, byte-identical valid JSON, no redundant backup)
- --no-symlink skips fallback symlinks
- active legacy tmux sessions and legacy `claudesec` background processes refuse hot
  migration without --stop and are precisely stopped with --stop (including SIGTERM ->
  SIGKILL escalation, exact tmux `=name` matching, and ignoring unrelated/other-user procs)
- conflict (both ~/.claudesec and ~/.agentsec real dirs) and malformed JSON abort safely
- --remote mode streams and executes cleanly against a remote host layout (~/.claudesec-remote)
"""
import json
import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
SCRIPT = REPO / "scripts" / "migrate-from-claudesec.sh"


def _write_exec(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    os.chmod(path, 0o755)


def _install_isolated_stubs(
    bin_dir: Path,
    tmux_state: Path,
    tmux_log: Path,
    ps_state: Path,
    kill_log: Path,
) -> None:
    """Install PATH stubs for tmux, ps, kill, and hard-fail traps for pkill/pgrep/ssh."""
    _write_exec(
        bin_dir / "tmux",
        f"""#!/usr/bin/env python3
import json, pathlib, sys
sf = pathlib.Path({str(tmux_state)!r})
lf = pathlib.Path({str(tmux_log)!r})
args = sys.argv[1:]
with lf.open("a", encoding="utf-8") as fh:
    fh.write(json.dumps(args) + "\\n")
lines = [l.strip() for l in sf.read_text().splitlines() if l.strip()] if sf.exists() else []
if args[:1] == ["list-sessions"]:
    if not lines:
        sys.exit(1)
    print("\\n".join(lines))
    sys.exit(0)
if args[:1] == ["kill-session"] and "-t" in args:
    raw_target = args[args.index("-t") + 1]
    exact = raw_target.startswith("=")
    target = raw_target[1:] if exact else raw_target
    if exact:
        remaining = [l for l in lines if l != target]
    else:
        remaining = [l for l in lines if not l.startswith(target)]
    sf.write_text("\\n".join(remaining) + ("\\n" if remaining else ""))
    sys.exit(0)
sys.exit(0)
""",
    )

    _write_exec(
        bin_dir / "ps",
        f"""#!/usr/bin/env python3
import json, os, pathlib, sys
sf = pathlib.Path({str(ps_state)!r})
procs = json.loads(sf.read_text(encoding="utf-8")) if sf.exists() else []
args = " ".join(sys.argv[1:])
if "ppid=" in args:
    for p in procs:
        print(f"{{p['pid']}} {{p.get('ppid', 1)}}")
    sys.exit(0)
if "uid=" in args:
    for p in procs:
        print(f"{{p.get('uid', os.getuid())}} {{p['pid']}} {{p['args']}}")
    sys.exit(0)
for p in procs:
    print(f"{{p['pid']}} {{p['args']}}")
""",
    )

    _write_exec(
        bin_dir / "kill",
        f"""#!/usr/bin/env python3
import json, pathlib, sys
sf = pathlib.Path({str(ps_state)!r})
lf = pathlib.Path({str(kill_log)!r})
args = sys.argv[1:]
sig = "TERM"
pids = []
for a in args:
    if a.startswith("-"):
        sig = a.lstrip("-").upper()
        if sig.startswith("SIG"):
            sig = sig[3:]
    elif a.isdigit():
        pids.append(int(a))
procs = json.loads(sf.read_text(encoding="utf-8")) if sf.exists() else []
by_pid = {{p["pid"]: p for p in procs}}
rc = 0
for pid in pids:
    with lf.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps({{"sig": sig, "pid": pid}}) + "\\n")
    entry = by_pid.get(pid)
    if entry is None:
        print(f"kill: ({{pid}}) - No such process", file=sys.stderr)
        rc = 1
        continue
    if entry.get("deny_perm"):
        print(f"kill: ({{pid}}) - Operation not permitted", file=sys.stderr)
        rc = 1
        continue
    if sig in ("KILL", "9") or not entry.get("ignore_term"):
        procs = [p for p in procs if p["pid"] != pid]
        by_pid.pop(pid, None)
sf.write_text(json.dumps(procs), encoding="utf-8")
sys.exit(rc)
""",
    )

    for forbidden in ("pkill", "pgrep", "ssh"):
        _write_exec(
            bin_dir / forbidden,
            f"""#!/usr/bin/env sh
echo "FORBIDDEN: real {forbidden} must never be invoked by migrate tests (args: $*)" >&2
exit 99
""",
        )


class MigrateScriptTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.home.mkdir(mode=0o700)
        self.fake_bin = self.root / "fake-bin"
        self.fake_bin.mkdir()
        self.tmux_state = self.root / "tmux-sessions.txt"
        self.tmux_state.write_text("", encoding="utf-8")
        self.tmux_log = self.root / "tmux-calls.jsonl"
        self.ps_state = self.root / "ps-state.json"
        self.ps_state.write_text("[]", encoding="utf-8")
        self.kill_log = self.root / "kill-calls.jsonl"
        _install_isolated_stubs(
            self.fake_bin,
            self.tmux_state,
            self.tmux_log,
            self.ps_state,
            self.kill_log,
        )

        # Fake repo checkout containing bin/agentsec & plugins/telegram
        self.fake_repo = self.root / "github" / "claudesec"
        (self.fake_repo / "bin").mkdir(parents=True)
        _write_exec(self.fake_repo / "bin" / "agentsec", "#!/usr/bin/env python3\nprint('ok')\n")
        _write_exec(self.fake_repo / "bin" / "agentsec-agy-statusline", "#!/usr/bin/env python3\n")
        (self.fake_repo / "plugins" / "telegram").mkdir(parents=True)
        (self.fake_repo / "plugins" / "telegram" / "plugin.py").write_text("# telegram plugin\n", encoding="utf-8")

    def tearDown(self):
        self.tmp.cleanup()

    def _read_jsonl(self, path: Path) -> list:
        if not path.exists():
            return []
        return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]

    def _env(self, home: Path | None = None, extra: dict | None = None) -> dict[str, str]:
        env = os.environ.copy()
        for k in list(env):
            if k.startswith(("CLAUDESEC_", "AGENTSEC_", "ANTIGRAVITY_")):
                env.pop(k, None)
        env["HOME"] = str(home or self.home)
        env["PATH"] = f"{self.fake_bin}:{env.get('PATH', '/usr/bin:/bin')}"
        if extra:
            env.update(extra)
        return env

    def _run(self, *args: str, home: Path | None = None, extra_env: dict | None = None) -> subprocess.CompletedProcess:
        return subprocess.run(
            ["bash", str(SCRIPT), *args],
            env=self._env(home=home, extra=extra_env),
            capture_output=True,
            text=True,
            check=False,
        )

    def _populate_legacy_home(self, home: Path | None = None) -> Path:
        h = home or self.home
        old = h / ".claudesec"
        old.mkdir(parents=True, exist_ok=True)

        # registry.json with both /.claudesec/ and /.claudesec-remote/ plus repo path that must NOT be broken
        (old / "registry.json").write_text(
            json.dumps(
                {
                    "focus": "w1",
                    "workers": {
                        "w1": {
                            "status": "SHELVED",
                            "dir": f"{h}/.claudesec/work/w1",
                            "repo": str(self.fake_repo),
                        },
                        "w2": {
                            "status": "SHELVED",
                            "dir": "/home/dev/.claudesec-remote/work/w2",
                            "host": "syd",
                        },
                    },
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )

        # config.json
        (old / "config.json").write_text(
            json.dumps(
                {
                    "tmux_session": "claudesec",
                    "codex_args": ["-s", "workspace-write", "--add-dir", "~/.claudesec"],
                    "hosts": {
                        "syd": {"ssh": "dev@51.161.160.169", "tmux_session": "claudesec-remote"},
                        "legacy": {"ssh": "dev@10.0.0.2", "tmux_session": "claudesec"},
                        "custom": {"ssh": "dev@10.0.0.3", "tmux_session": "work-sess"},
                    },
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )

        # agy-secretary-settings.json
        (old / "agy-secretary-settings.json").write_text(
            json.dumps(
                {
                    "hideActiveItems": True,
                    "statusLine": {
                        "type": "command",
                        "command": f"{self.fake_repo}/bin/claudesec-agy-statusline",
                        "enabled": True,
                    },
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )

        # GEMINI.md static pointer
        (old / "GEMINI.md").write_text(
            "# ClaudeSec Secretary Pointer (Static — do not edit mid-session)\n\n"
            f"- Long-term memory index: `{h}/.claudesec/memory/INDEX.md`.\n"
            f"- Live working notes: `{h}/.claudesec/secretary-notes.md`.\n",
            encoding="utf-8",
        )

        # Sensitive telegram.json (mode 600)
        tg = old / "telegram.json"
        tg.write_text(
            json.dumps({"bot_token": "secret", "chat_id": -100, "allow_private": ["~/.claudesec/secrets/qr"]}, indent=2) + "\n",
            encoding="utf-8",
        )
        os.chmod(tg, 0o600)

        # Plugins: local agentlodge plugin + repo telegram symlink + state-dir symlink
        pdir = old / "plugins"
        (pdir / "agentlodge").mkdir(parents=True)
        (pdir / "agentlodge" / "plugin.py").write_text(
            'import os\nHOME_ENV = os.environ.get("CLAUDESEC_HOME", "~/.claudesec")\n'
            'CMD = "claudesec plugin agentlodge check"\n',
            encoding="utf-8",
        )
        os.symlink(str(self.fake_repo / "plugins" / "telegram"), str(pdir / "telegram"))
        (old / "extra" / "custom").mkdir(parents=True)
        os.symlink(f"{h}/.claudesec/extra/custom", str(pdir / "custom-link"))

        # ~/.gemini/antigravity-cli/settings.json
        agy_settings = h / ".gemini" / "antigravity-cli" / "settings.json"
        agy_settings.parent.mkdir(parents=True, exist_ok=True)
        agy_settings.write_text(
            json.dumps(
                {
                    "toolPermission": {
                        "allow": [
                            "command(claudesec)",
                            "command(claudesec *)",
                            f"command({self.fake_repo}/bin/claudesec)",
                            "command(git status)",
                        ],
                    },
                    "trustedWorkspaces": [
                        str(self.fake_repo),
                        f"{h}/.claudesec/work/w1",
                        f"{h}/.claudesec-remote/work/w2",
                    ],
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )

        # ~/.gemini/config/hooks.json
        agy_hooks = h / ".gemini" / "config" / "hooks.json"
        agy_hooks.parent.mkdir(parents=True, exist_ok=True)
        agy_hooks.write_text(
            json.dumps(
                {
                    "user-custom": {"Stop": [{"type": "command", "command": "echo hi"}]},
                    "claudesec-secretary": {
                        "SessionStart": [
                            {
                                "type": "command",
                                "command": f'[ -z "${{CLAUDESEC_SECRETARY:-}}" ] || {self.fake_repo}/bin/claudesec hook agy-secretary-session-start',
                            }
                        ]
                    },
                    "claudesec-worker": {
                        "Stop": [
                            {
                                "type": "command",
                                "command": f'[ -z "${{CLAUDESEC_WORKER:-}}" ] || {h}/.claudesec-remote/bin/claudesec hook agent-stop agy',
                            }
                        ]
                    },
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )

        # ~/.claude/settings.json
        claude_settings = h / ".claude" / "settings.json"
        claude_settings.parent.mkdir(parents=True, exist_ok=True)
        claude_settings.write_text(
            json.dumps(
                {
                    "permissions": {
                        "allow": [
                            "Bash(claudesec *)",
                            "Bash(claudesec:status)",
                            "Bash(claudesec)",
                            "Read(~/.claudesec/**)",
                            "Bash(git status)",
                        ]
                    }
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )

        # ~/.cursor/hooks.json & ~/.codex/hooks.json
        for sub, fname in ((".cursor", "hooks.json"), (".codex", "hooks.json")):
            hp = h / sub / fname
            hp.parent.mkdir(parents=True, exist_ok=True)
            hp.write_text(
                json.dumps(
                    {
                        "hooks": {
                            "stop": [
                                {"command": f'[ -z "${{CLAUDESEC_WORKER:-}}" ] || {self.fake_repo}/bin/claudesec hook agent-stop {sub[1:]}'}
                            ]
                        }
                    },
                    indent=2,
                )
                + "\n",
                encoding="utf-8",
            )

        # ~/.local/bin symlinks (claudesec + iptv-token pointing into ~/.claudesec)
        lbin = h / ".local" / "bin"
        lbin.mkdir(parents=True, exist_ok=True)
        os.symlink(str(self.fake_repo / "bin" / "claudesec"), str(lbin / "claudesec"))
        (old / "bin").mkdir(parents=True, exist_ok=True)
        _write_exec(old / "bin" / "iptv-token", "#!/bin/sh\necho token\n")
        os.symlink(f"{h}/.claudesec/bin/iptv-token", str(lbin / "iptv-token"))

        return old

    def test_dry_run_makes_no_changes(self):
        self._populate_legacy_home()
        bdir = self.root / "backup-dry"
        before_reg = (self.home / ".claudesec" / "registry.json").read_text()
        before_agy = (self.home / ".gemini" / "antigravity-cli" / "settings.json").read_text()
        before_claude = (self.home / ".claude" / "settings.json").read_text()

        res = self._run("--dry-run", "--repo", str(self.fake_repo), "--backup-dir", str(bdir))
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("[DRY-RUN]", res.stdout)
        self.assertTrue((self.home / ".claudesec").is_dir())
        self.assertFalse((self.home / ".claudesec").is_symlink())
        self.assertFalse((self.home / ".agentsec").exists())
        self.assertFalse(bdir.exists())
        self.assertEqual((self.home / ".claudesec" / "registry.json").read_text(), before_reg)
        self.assertEqual((self.home / ".gemini" / "antigravity-cli" / "settings.json").read_text(), before_agy)
        self.assertEqual((self.home / ".claude" / "settings.json").read_text(), before_claude)
        self.assertTrue((self.home / ".local" / "bin" / "claudesec").is_symlink())
        self.assertFalse((self.home / ".local" / "bin" / "agentsec").exists())

    def test_first_migration_and_idempotent_rerun(self):
        self._populate_legacy_home()
        bdir1 = self.root / "backup-1"

        res1 = self._run("--repo", str(self.fake_repo), "--backup-dir", str(bdir1))
        self.assertEqual(res1.returncode, 0, res1.stdout + res1.stderr)
        self.assertIn("Migration complete", res1.stdout)

        # Directory moved + fallback symlink created
        new_home = self.home / ".agentsec"
        old_home = self.home / ".claudesec"
        self.assertTrue(new_home.is_dir() and not new_home.is_symlink())
        self.assertTrue(old_home.is_symlink())
        self.assertEqual(Path(os.readlink(old_home)), new_home)

        # Backup directory has 700 and sensitive files have 600
        self.assertTrue(bdir1.is_dir())
        self.assertEqual(stat.S_IMODE(bdir1.stat().st_mode), 0o700)
        bak_reg = bdir1 / ".claudesec" / "registry.json"
        bak_tg = bdir1 / ".claudesec" / "telegram.json"
        bak_agy = bdir1 / ".gemini" / "antigravity-cli" / "settings.json"
        for bf in (bak_reg, bak_tg, bak_agy):
            self.assertTrue(bf.is_file(), f"missing backup {bf}")
            self.assertEqual(stat.S_IMODE(bf.stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(bf.parent.stat().st_mode), 0o700)

        # registry.json valid JSON and paths updated (while repo path untouched)
        reg = json.loads((new_home / "registry.json").read_text())
        self.assertEqual(reg["workers"]["w1"]["dir"], f"{self.home}/.agentsec/work/w1")
        self.assertEqual(reg["workers"]["w1"]["repo"], str(self.fake_repo))
        self.assertEqual(reg["workers"]["w2"]["dir"], "/home/dev/.agentsec-remote/work/w2")

        # config.json updated
        cfg = json.loads((new_home / "config.json").read_text())
        self.assertEqual(cfg["tmux_session"], "agentsec")
        self.assertEqual(cfg["hosts"]["syd"]["tmux_session"], "agentsec-remote")
        self.assertEqual(cfg["hosts"]["legacy"]["tmux_session"], "agentsec")
        self.assertEqual(cfg["hosts"]["custom"]["tmux_session"], "work-sess")
        self.assertIn("~/.agentsec", cfg["codex_args"])

        # agy-secretary-settings.json updated
        agy_sec = json.loads((new_home / "agy-secretary-settings.json").read_text())
        self.assertEqual(agy_sec["statusLine"]["command"], f"{self.fake_repo}/bin/agentsec-agy-statusline")

        # GEMINI.md updated
        gemini_md = (new_home / "GEMINI.md").read_text()
        self.assertIn("# AgentSec Secretary Pointer", gemini_md)
        self.assertIn(f"{self.home}/.agentsec/memory/INDEX.md", gemini_md)
        self.assertNotIn("claudesec", gemini_md.lower())

        # telegram.json updated & mode 600 preserved
        tg_path = new_home / "telegram.json"
        self.assertEqual(stat.S_IMODE(tg_path.stat().st_mode), 0o600)
        tg = json.loads(tg_path.read_text())
        self.assertEqual(tg["allow_private"], ["~/.agentsec/secrets/qr"])

        # plugins updated (local agentlodge rewritten + valid Python, telegram symlink preserved, state link relinked)
        al_py = (new_home / "plugins" / "agentlodge" / "plugin.py").read_text()
        self.assertIn("AGENTSEC_HOME", al_py)
        self.assertIn("~/.agentsec", al_py)
        self.assertIn("agentsec plugin agentlodge check", al_py)
        compile(al_py, "agentlodge/plugin.py", "exec")
        self.assertEqual(os.readlink(new_home / "plugins" / "telegram"), str(self.fake_repo / "plugins" / "telegram"))
        self.assertEqual(os.readlink(new_home / "plugins" / "custom-link"), f"{self.home}/.agentsec/extra/custom")

        # ~/.gemini/antigravity-cli/settings.json
        agy_s = json.loads((self.home / ".gemini" / "antigravity-cli" / "settings.json").read_text())
        self.assertEqual(
            agy_s["toolPermission"]["allow"],
            [
                "command(agentsec)",
                "command(agentsec *)",
                f"command({self.fake_repo}/bin/agentsec)",
                "command(git status)",
            ],
        )
        self.assertEqual(
            agy_s["trustedWorkspaces"],
            [str(self.fake_repo), f"{self.home}/.agentsec/work/w1", f"{self.home}/.agentsec-remote/work/w2"],
        )

        # ~/.gemini/config/hooks.json
        agy_h = json.loads((self.home / ".gemini" / "config" / "hooks.json").read_text())
        self.assertIn("user-custom", agy_h)
        self.assertIn("agentsec-secretary", agy_h)
        self.assertIn("agentsec-worker", agy_h)
        self.assertNotIn("claudesec-secretary", agy_h)
        self.assertNotIn("claudesec-worker", agy_h)
        self.assertIn("AGENTSEC_SECRETARY", agy_h["agentsec-secretary"]["SessionStart"][0]["command"])
        self.assertIn("bin/agentsec hook", agy_h["agentsec-secretary"]["SessionStart"][0]["command"])
        self.assertIn("AGENTSEC_WORKER", agy_h["agentsec-worker"]["Stop"][0]["command"])
        self.assertIn(".agentsec-remote/bin/agentsec", agy_h["agentsec-worker"]["Stop"][0]["command"])

        # ~/.claude/settings.json
        cs = json.loads((self.home / ".claude" / "settings.json").read_text())
        self.assertEqual(
            cs["permissions"]["allow"],
            ["Bash(agentsec *)", "Bash(agentsec:status)", "Bash(agentsec)", "Read(~/.agentsec/**)", "Bash(git status)"],
        )

        # ~/.cursor/hooks.json & ~/.codex/hooks.json
        for sub in (".cursor", ".codex"):
            hd = json.loads((self.home / sub / "hooks.json").read_text())
            cmd = hd["hooks"]["stop"][0]["command"]
            self.assertIn("AGENTSEC_WORKER", cmd)
            self.assertIn("bin/agentsec hook agent-stop", cmd)

        # ~/.local/bin symlinks
        lbin = self.home / ".local" / "bin"
        self.assertTrue((lbin / "agentsec").is_symlink())
        self.assertEqual(Path(os.readlink(lbin / "agentsec")), self.fake_repo / "bin" / "agentsec")
        self.assertFalse((lbin / "claudesec").exists() or (lbin / "claudesec").is_symlink())
        self.assertEqual(os.readlink(lbin / "iptv-token"), f"{self.home}/.agentsec/bin/iptv-token")

        # Snapshot key files and run a second time (idempotency!)
        snap = {
            p: p.read_text()
            for p in (
                new_home / "registry.json",
                new_home / "config.json",
                new_home / "agy-secretary-settings.json",
                new_home / "GEMINI.md",
                self.home / ".gemini" / "antigravity-cli" / "settings.json",
                self.home / ".gemini" / "config" / "hooks.json",
                self.home / ".claude" / "settings.json",
            )
        }
        bdir2 = self.root / "backup-2"
        res2 = self._run("--repo", str(self.fake_repo), "--backup-dir", str(bdir2))
        self.assertEqual(res2.returncode, 0, res2.stdout + res2.stderr)
        self.assertIn("Already migrated: 0 changes needed", res2.stdout)
        self.assertFalse(bdir2.exists())
        for p, expected in snap.items():
            self.assertEqual(p.read_text(), expected)
            if p.suffix == ".json":
                json.loads(p.read_text())

    def test_no_symlink_option(self):
        self._populate_legacy_home()
        res = self._run("--no-symlink", "--repo", str(self.fake_repo), "--backup-dir", str(self.root / "bak-nosym"))
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertTrue((self.home / ".agentsec").is_dir())
        self.assertFalse((self.home / ".claudesec").exists())
        self.assertFalse((self.home / ".claudesec").is_symlink())

        # Re-run with --no-symlink stays clean and creates no symlink
        res2 = self._run("--no-symlink", "--repo", str(self.fake_repo), "--backup-dir", str(self.root / "bak-nosym2"))
        self.assertEqual(res2.returncode, 0, res2.stdout + res2.stderr)
        self.assertIn("Already migrated: 0 changes needed", res2.stdout)
        self.assertFalse((self.home / ".claudesec").is_symlink())

    def test_refuses_active_tmux_and_stops_with_flag(self):
        self._populate_legacy_home()
        # Include `claudesec-custom` to verify exact `=claudesec` match never prefix-kills it
        self.tmux_state.write_text("claudesec\nclaudesec-custom\nother-session\n", encoding="utf-8")

        # Without --stop: must refuse and leave files + tmux untouched
        res = self._run("--repo", str(self.fake_repo))
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("Refusing hot migration", res.stderr)
        self.assertIn("--stop", res.stderr)
        self.assertTrue((self.home / ".claudesec").is_dir() and not (self.home / ".claudesec").is_symlink())
        self.assertFalse((self.home / ".agentsec").exists())
        kill_calls = [c for c in self._read_jsonl(self.tmux_log) if c[:1] == ["kill-session"]]
        self.assertEqual(kill_calls, [])

        # With --stop: kills exact `=claudesec` session, keeps `claudesec-custom` & `other-session`, and migrates
        res2 = self._run("--stop", "--repo", str(self.fake_repo), "--backup-dir", str(self.root / "bak-stop"))
        self.assertEqual(res2.returncode, 0, res2.stdout + res2.stderr)
        self.assertEqual(self.tmux_state.read_text().splitlines(), ["claudesec-custom", "other-session"])
        kill_calls = [c for c in self._read_jsonl(self.tmux_log) if c[:1] == ["kill-session"]]
        self.assertEqual(kill_calls, [["kill-session", "-t", "=claudesec"]])
        self.assertTrue((self.home / ".agentsec").is_dir())

    def test_refuses_active_reminders_process_and_stops_with_flag(self):
        self._populate_legacy_home()
        uid = os.getuid()
        # Populate isolated fake process table (zero real host ps/kill calls!)
        fake_procs = [
            # Real legacy claudesec background processes (MUST be stopped)
            {"uid": uid, "pid": 40001, "ppid": 1, "args": "/home/dev/.local/bin/claudesec lifecycle reminders 999"},
            {"uid": uid, "pid": 40002, "ppid": 1, "args": "python3 /home/dev/.claudesec-remote/bin/claudesec watch"},
            {
                "uid": uid,
                "pid": 40003,
                "ppid": 1,
                "args": "/usr/bin/python3.14 /repo/bin/claudesec daemon start --foreground",
                "ignore_term": True,  # verify SIGTERM -> SIGKILL escalation
            },
            # Unrelated / non-target processes (MUST NEVER be flagged or killed!)
            {
                "uid": uid,
                "pid": 40004,
                "ppid": 1,
                "args": 'bash -c "agy -i hi; /home/dev/.claudesec-remote/bin/claudesec hook agent-exit w1"',
            },
            {
                "uid": uid,
                "pid": 40005,
                "ppid": 1,
                "args": 'agy --mode auto -i "check claudesec watch"',
            },
            {
                "uid": uid + 1,
                "pid": 40006,
                "ppid": 1,
                "args": "/usr/local/bin/claudesec lifecycle reminders 888",
            },
            {
                "uid": uid,
                "pid": 40007,
                "ppid": 1,
                "args": "python3 /repo/bin/agentsec watch",
            },
            {
                "uid": uid,
                "pid": 40008,
                "ppid": 1,
                "args": 'python3 -c "print(\'claudesec daemon\')"',
            },
        ]
        self.ps_state.write_text(json.dumps(fake_procs), encoding="utf-8")

        # Without --stop: refuses hot migration, does not signal any PID
        res = self._run("--repo", str(self.fake_repo))
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("Refusing hot migration", res.stderr)
        self.assertIn("pid=40001", res.stderr)
        self.assertIn("pid=40002", res.stderr)
        self.assertIn("pid=40003", res.stderr)
        for untouched in ("40004", "40005", "40006", "40007", "40008"):
            self.assertNotIn(untouched, res.stderr)
        self.assertEqual(self._read_jsonl(self.kill_log), [])
        self.assertFalse((self.home / ".agentsec").exists())

        # With --stop: stops 40001/40002 with TERM, escalates 40003 to KILL, never touches 40004-40008
        res2 = self._run(
            "--stop",
            "--repo",
            str(self.fake_repo),
            "--backup-dir",
            str(self.root / "bak-proc"),
            extra_env={"AGENTSEC_MIGRATE_STOP_TIMEOUT": "0.15"},
        )
        self.assertEqual(res2.returncode, 0, res2.stdout + res2.stderr)
        kills = self._read_jsonl(self.kill_log)
        self.assertIn({"sig": "TERM", "pid": 40001}, kills)
        self.assertIn({"sig": "TERM", "pid": 40002}, kills)
        self.assertIn({"sig": "TERM", "pid": 40003}, kills)
        self.assertIn({"sig": "KILL", "pid": 40003}, kills)
        signaled_pids = {k["pid"] for k in kills}
        self.assertEqual(signaled_pids, {40001, 40002, 40003})
        remaining_pids = {p["pid"] for p in json.loads(self.ps_state.read_text(encoding="utf-8"))}
        self.assertEqual(remaining_pids, {40004, 40005, 40006, 40007, 40008})
        self.assertTrue((self.home / ".agentsec").is_dir())

    def test_conflict_when_both_real_dirs_exist(self):
        self._populate_legacy_home()
        (self.home / ".agentsec").mkdir()
        res = self._run("--repo", str(self.fake_repo))
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("Conflict", res.stderr)

    def test_malformed_registry_json_aborts_safely(self):
        old = self._populate_legacy_home()
        (old / "registry.json").write_text("{broken json", encoding="utf-8")
        res = self._run("--repo", str(self.fake_repo), "--backup-dir", str(self.root / "bak-bad"))
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("Invalid JSON", res.stderr)
        # Original broken file was not overwritten
        self.assertEqual((self.home / ".agentsec" / "registry.json").read_text(), "{broken json")

    def test_remote_mode_via_mock_ssh(self):
        remote_home = self.root / "remote-home"
        remote_home.mkdir(mode=0o700)
        remote_bin = self.root / "remote-fake-bin"
        remote_bin.mkdir()
        remote_tmux_state = self.root / "remote-tmux.txt"
        remote_tmux_state.write_text("claudesec-remote\nuser-work\n", encoding="utf-8")
        remote_tmux_log = self.root / "remote-tmux-calls.jsonl"
        remote_ps_state = self.root / "remote-ps.json"
        remote_ps_state.write_text(
            json.dumps(
                [
                    {
                        "uid": os.getuid(),
                        "pid": 50001,
                        "ppid": 1,
                        "args": f"python3 {remote_home}/.claudesec-remote/bin/claudesec watch",
                    },
                    {
                        "uid": os.getuid(),
                        "pid": 50002,
                        "ppid": 1,
                        "args": "bash -c 'sleep 10; claudesec hook agent-exit w1'",
                    },
                ]
            ),
            encoding="utf-8",
        )
        remote_kill_log = self.root / "remote-kill-calls.jsonl"
        _install_isolated_stubs(
            remote_bin,
            remote_tmux_state,
            remote_tmux_log,
            remote_ps_state,
            remote_kill_log,
        )

        # Populate remote ~/.claudesec-remote and ~/.claudesec
        rdir = remote_home / ".claudesec-remote"
        (rdir / "bin").mkdir(parents=True)
        _write_exec(
            rdir / "bin" / "claudesec",
            '#!/usr/bin/env python3\nimport os\nSOCK = os.environ.get("CLAUDESEC_BRIDGE_SOCK")\n',
        )
        _write_exec(
            rdir / "bin" / "claudesec-agy-statusline",
            '#!/usr/bin/env python3\nCACHE = "claudesec-agy-sl-0"\nHOME = "~/.claudesec-remote"\n',
        )
        (rdir / "w1").mkdir(parents=True)
        (rdir / "w1" / "agy-settings.json").write_text(
            json.dumps({"statusLine": {"command": f"{remote_home}/.claudesec-remote/bin/claudesec-agy-statusline"}}) + "\n",
            encoding="utf-8",
        )
        (remote_home / ".claudesec").mkdir()
        (remote_home / ".claudesec" / "config.json").write_text('{"tmux_session": "claudesec"}\n', encoding="utf-8")
        (remote_home / ".gemini" / "config").mkdir(parents=True)
        (remote_home / ".gemini" / "config" / "hooks.json").write_text(
            json.dumps(
                {
                    "claudesec-worker": {
                        "SessionStart": [
                            {
                                "type": "command",
                                "command": f'[ -z "${{CLAUDESEC_WORKER:-}}" ] || {remote_home}/.claudesec-remote/bin/claudesec hook agent-start agy',
                            }
                        ]
                    }
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )
        (remote_home / ".local" / "bin").mkdir(parents=True)
        os.symlink(str(self.fake_repo / "bin" / "claudesec"), str(remote_home / ".local" / "bin" / "claudesec"))

        # Mock ssh that verifies `--` precedes target and runs the remote command locally under remote_home + remote_bin
        mock_ssh = self.root / "mock-ssh"
        _write_exec(
            mock_ssh,
            f"""#!/usr/bin/env bash
set -euo pipefail
if [ "$1" != "--" ]; then
  echo "expected -- before ssh target, got: $1" >&2
  exit 97
fi
shift
target="$1"
shift
export HOME={str(remote_home)!r}
export PATH={str(remote_bin)!r}":$PATH"
exec bash -c "$1"
""",
        )

        res = self._run(
            "--remote",
            "dev@51.161.160.169",
            "--stop",
            "--repo",
            str(self.fake_repo),
            "--backup-dir",
            str(self.root / "remote-bak"),
            extra_env={"AGENTSEC_MIGRATE_SSH": str(mock_ssh)},
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(remote_tmux_state.read_text().strip(), "user-work")
        self.assertEqual(
            [k["pid"] for k in self._read_jsonl(remote_kill_log)],
            [50001],
        )
        self.assertEqual(
            [p["pid"] for p in json.loads(remote_ps_state.read_text(encoding="utf-8"))],
            [50002],
        )
        self.assertTrue((remote_home / ".agentsec-remote").is_dir())
        self.assertTrue((remote_home / ".claudesec-remote").is_symlink())
        self.assertTrue((remote_home / ".agentsec").is_dir())
        self.assertTrue((remote_home / ".claudesec").is_symlink())
        self.assertTrue((remote_home / ".agentsec-remote" / "bin" / "agentsec").is_file())
        self.assertIn("AGENTSEC_BRIDGE_SOCK", (remote_home / ".agentsec-remote" / "bin" / "agentsec").read_text())
        self.assertTrue((remote_home / ".agentsec-remote" / "bin" / "agentsec-agy-statusline").is_file())
        self.assertIn("agentsec-agy-sl-", (remote_home / ".agentsec-remote" / "bin" / "agentsec-agy-statusline").read_text())

        w1_set = json.loads((remote_home / ".agentsec-remote" / "w1" / "agy-settings.json").read_text())
        self.assertEqual(w1_set["statusLine"]["command"], f"{remote_home}/.agentsec-remote/bin/agentsec-agy-statusline")

        rhooks = json.loads((remote_home / ".gemini" / "config" / "hooks.json").read_text())
        self.assertIn("agentsec-worker", rhooks)
        self.assertNotIn("claudesec-worker", rhooks)
        self.assertIn("AGENTSEC_WORKER", rhooks["agentsec-worker"]["SessionStart"][0]["command"])

        self.assertEqual(
            Path(os.readlink(remote_home / ".local" / "bin" / "agentsec")),
            self.fake_repo / "bin" / "agentsec",
        )
        self.assertFalse((remote_home / ".local" / "bin" / "claudesec").is_symlink())

        # Re-run remote migration: idempotent
        res2 = self._run(
            "--remote",
            "dev@51.161.160.169",
            "--stop",
            "--repo",
            str(self.fake_repo),
            "--backup-dir",
            str(self.root / "remote-bak2"),
            extra_env={"AGENTSEC_MIGRATE_SSH": str(mock_ssh)},
        )
        self.assertEqual(res2.returncode, 0, res2.stdout + res2.stderr)
        self.assertIn("Already migrated: 0 changes needed", res2.stdout)

    def test_remote_ssh_passes_double_dash_before_dash_prefixed_target(self):
        argv_log = self.root / "ssh-argv.json"
        mock_ssh = self.root / "mock-ssh-argv"
        _write_exec(
            mock_ssh,
            f"""#!/usr/bin/env python3
import json, pathlib, sys
pathlib.Path({str(argv_log)!r}).write_text(json.dumps(sys.argv[1:]), encoding="utf-8")
""",
        )
        res = self._run(
            "--remote=-oProxyCommand=evil",
            "--dry-run",
            extra_env={"AGENTSEC_MIGRATE_SSH": str(mock_ssh)},
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        argv = json.loads(argv_log.read_text(encoding="utf-8"))
        self.assertEqual(argv[:2], ["--", "-oProxyCommand=evil"])
        self.assertTrue(argv[2].startswith("bash -s --"))


if __name__ == "__main__":
    unittest.main()
