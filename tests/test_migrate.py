"""Automated tests for scripts/migrate-from-agentsec.sh.

Uses an isolated temporary HOME plus strict PATH stubs for ALL process/session/SSH
commands (`tmux`, `ps`, `kill`, `pkill`, `pgrep`, `ssh`) — NEVER touches real host
tmux sessions, processes, or SSH connections — to verify:
- --dry-run makes zero filesystem mutations
- first migration moves ~/.agentsec -> ~/.curia, creates backups (dir 700, files 600),
  creates compatibility symlinks (~/.agentsec -> ~/.curia, agentsec -> curia,
  agentsec-desktop -> curia-desktop), repoints legacy ~/.claudesec symlink to ~/.curia,
  rewrites JSON/text/plugins/hooks/desktop .desktop files/symlinks cleanly without
  touching git repo paths
- repeated execution is idempotent (0 changes, byte-identical valid JSON, no redundant backup)
- --no-symlink skips fallback/compatibility symlinks
- active legacy tmux sessions and legacy `agentsec` background processes refuse hot
  migration without --stop and are precisely stopped with --stop (including SIGTERM ->
  SIGKILL escalation, exact tmux `=name` matching, and ignoring unrelated/other-user procs)
- conflict (both ~/.agentsec and ~/.curia real dirs) and malformed JSON abort safely
- --remote mode streams and executes cleanly against a remote host layout (~/.agentsec-remote)
"""
import json
import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
SCRIPT = REPO / "scripts" / "migrate-from-agentsec.sh"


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

        # Fake repo checkout containing bin/curia & plugins/telegram
        self.fake_repo = self.root / "github" / "agentsec"
        (self.fake_repo / "bin").mkdir(parents=True)
        _write_exec(self.fake_repo / "bin" / "curia", "#!/usr/bin/env python3\nprint('ok')\n")
        _write_exec(self.fake_repo / "bin" / "curia-agy-statusline", "#!/usr/bin/env python3\n")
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
            if k.startswith(("CLAUDESEC_", "AGENTSEC_", "CURIA_", "ANTIGRAVITY_")):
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
        old = h / ".agentsec"
        old.mkdir(parents=True, exist_ok=True)

        # Legacy ~/.claudesec symlink pointing to ~/.agentsec (must be repointed to ~/.curia!)
        os.symlink(str(old), str(h / ".claudesec"))

        # registry.json with both /.agentsec/ and /.agentsec-remote/ plus repo path that must NOT be broken
        (old / "registry.json").write_text(
            json.dumps(
                {
                    "focus": "w1",
                    "workers": {
                        "w1": {
                            "status": "SHELVED",
                            "dir": f"{h}/.agentsec/work/w1",
                            "repo": str(self.fake_repo),
                        },
                        "w2": {
                            "status": "SHELVED",
                            "dir": "/home/dev/.agentsec-remote/work/w2",
                            "remote_agentsec_bin": "/home/dev/.agentsec-remote/bin/agentsec",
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
                    "tmux_session": "agentsec",
                    "codex_args": ["-s", "workspace-write", "--add-dir", "~/.agentsec"],
                    "hosts": {
                        "syd": {"ssh": "dev@51.161.160.169", "tmux_session": "agentsec-remote"},
                        "legacy": {"ssh": "dev@10.0.0.2", "tmux_session": "agentsec"},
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
                        "command": f"{self.fake_repo}/bin/agentsec-agy-statusline",
                        "enabled": True,
                    },
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )

        # GEMINI.md static pointer (includes repo path ~/github/agentsec that MUST be preserved)
        (old / "GEMINI.md").write_text(
            "# AgentSec Secretary Pointer (Static — do not edit mid-session)\n\n"
            f"- Long-term memory index: `{h}/.agentsec/memory/INDEX.md`.\n"
            f"- Live working notes: `{h}/.agentsec/secretary-notes.md`.\n"
            f"- Source checkout: `{self.fake_repo}` (run `agentsec status` to inspect).\n",
            encoding="utf-8",
        )

        # Sensitive telegram.json (mode 600)
        tg = old / "telegram.json"
        tg.write_text(
            json.dumps({"bot_token": "secret", "chat_id": -100, "allow_private": ["~/.agentsec/secrets/qr"]}, indent=2) + "\n",
            encoding="utf-8",
        )
        os.chmod(tg, 0o600)

        # Plugins: local agentlodge plugin (referencing ~/github/agentsec repo path!) + repo telegram symlink + state-dir symlink
        pdir = old / "plugins"
        (pdir / "agentlodge").mkdir(parents=True)
        (pdir / "agentlodge" / "plugin.py").write_text(
            'import os\nHOME_ENV = os.environ.get("AGENTSEC_HOME", "~/.agentsec")\n'
            f'REPO_DIR = "{self.fake_repo}"\n'
            'CMD = "agentsec plugin agentlodge check"\n',
            encoding="utf-8",
        )
        os.symlink(str(self.fake_repo / "plugins" / "telegram"), str(pdir / "telegram"))
        (old / "extra" / "custom").mkdir(parents=True)
        os.symlink(f"{h}/.agentsec/extra/custom", str(pdir / "custom-link"))

        # ~/.gemini/antigravity-cli/settings.json
        agy_settings = h / ".gemini" / "antigravity-cli" / "settings.json"
        agy_settings.parent.mkdir(parents=True, exist_ok=True)
        agy_settings.write_text(
            json.dumps(
                {
                    "toolPermission": {
                        "allow": [
                            "command(agentsec)",
                            "command(agentsec *)",
                            f"command({self.fake_repo}/bin/agentsec)",
                            "command(git status)",
                        ],
                    },
                    "trustedWorkspaces": [
                        str(self.fake_repo),
                        f"{h}/.agentsec/work/w1",
                        f"{h}/.agentsec-remote/work/w2",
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
                    "agentsec-secretary": {
                        "SessionStart": [
                            {
                                "type": "command",
                                "command": f'[ -z "${{AGENTSEC_SECRETARY:-}}" ] || {self.fake_repo}/bin/agentsec hook agy-secretary-session-start',
                            }
                        ]
                    },
                    "agentsec-worker": {
                        "Stop": [
                            {
                                "type": "command",
                                "command": f'[ -z "${{AGENTSEC_WORKER:-}}" ] || {h}/.agentsec-remote/bin/agentsec hook agent-stop agy',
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
                            "Bash(agentsec *)",
                            "Bash(agentsec:status)",
                            "Bash(agentsec)",
                            "Read(~/.agentsec/**)",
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
                                {"command": f'[ -z "${{AGENTSEC_WORKER:-}}" ] || {self.fake_repo}/bin/agentsec hook agent-stop {sub[1:]}'}
                            ]
                        }
                    },
                    indent=2,
                )
                + "\n",
                encoding="utf-8",
            )

        # Linux .desktop file & desktop userData (both packaged `AgentSec` and dev `agentsec-desktop`)
        apps_dir = h / ".local" / "share" / "applications"
        apps_dir.mkdir(parents=True, exist_ok=True)
        (apps_dir / "agentsec-desktop.desktop").write_text(
            "[Desktop Entry]\n"
            "Name=AgentSec Desktop\n"
            "Comment=AgentSec Workbench\n"
            f"Exec={h}/.local/bin/agentsec-desktop %U\n"
            f"Path={self.fake_repo}/desktop\n"
            "StartupWMClass=agentsec-desktop\n"
            "X-AppId=dev.agentsec.desktop\n",
            encoding="utf-8",
        )

        desk_cfg = h / ".config" / "agentsec-desktop"
        desk_cfg.mkdir(parents=True, exist_ok=True)
        (desk_cfg / "servers.json").write_text(
            json.dumps(
                [
                    {
                        "id": "syd",
                        "name": "Sydney",
                        "kind": "ssh",
                        "ssh": {"hostName": "51.161.160.169", "remoteAgentSecHome": "$HOME/.agentsec"},
                    }
                ],
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )

        # Packaged Electron userData (`~/.config/AgentSec`) using `{"profiles": [...]}` object shape
        pkg_desk_cfg = h / ".config" / "AgentSec"
        pkg_desk_cfg.mkdir(parents=True, exist_ok=True)
        (pkg_desk_cfg / "servers.json").write_text(
            json.dumps(
                {
                    "profiles": [
                        {
                            "id": "prod",
                            "name": "Prod",
                            "kind": "ssh",
                            "ssh": {"hostName": "10.0.0.9", "remoteAgentSecHome": "$HOME/.agentsec"},
                        }
                    ]
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )

        # ~/.local/bin symlinks & desktop wrapper script (referencing ~/github/agentsec repo path)
        lbin = h / ".local" / "bin"
        lbin.mkdir(parents=True, exist_ok=True)
        os.symlink(str(self.fake_repo / "bin" / "agentsec"), str(lbin / "agentsec"))
        os.symlink(str(self.fake_repo / "bin" / "agentsec-agy-statusline"), str(lbin / "agentsec-agy-statusline"))
        _write_exec(
            lbin / "agentsec-desktop",
            f"#!/bin/sh\nexport AGENTSEC_HOME={h}/.agentsec\nexec {self.fake_repo}/desktop/node_modules/.bin/electron {self.fake_repo}/desktop/out/electron/main.cjs \"$@\"\n",
        )
        (old / "bin").mkdir(parents=True, exist_ok=True)
        _write_exec(old / "bin" / "iptv-token", "#!/bin/sh\necho token\n")
        os.symlink(f"{h}/.agentsec/bin/iptv-token", str(lbin / "iptv-token"))

        return old

    def test_dry_run_makes_no_changes(self):
        self._populate_legacy_home()
        bdir = self.root / "backup-dry"
        before_reg = (self.home / ".agentsec" / "registry.json").read_text()
        before_agy = (self.home / ".gemini" / "antigravity-cli" / "settings.json").read_text()
        before_claude = (self.home / ".claude" / "settings.json").read_text()

        res = self._run("--dry-run", "--repo", str(self.fake_repo), "--backup-dir", str(bdir))
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("[DRY-RUN]", res.stdout)
        # Dry-run must not emit false regular-file warning for agentsec-desktop planned for migration
        self.assertNotIn("[WARN]", res.stderr)
        self.assertTrue((self.home / ".agentsec").is_dir())
        self.assertFalse((self.home / ".agentsec").is_symlink())
        self.assertFalse((self.home / ".curia").exists())
        self.assertEqual(os.readlink(self.home / ".claudesec"), str(self.home / ".agentsec"))
        self.assertFalse(bdir.exists())
        self.assertEqual((self.home / ".agentsec" / "registry.json").read_text(), before_reg)
        self.assertEqual((self.home / ".gemini" / "antigravity-cli" / "settings.json").read_text(), before_agy)
        self.assertEqual((self.home / ".claude" / "settings.json").read_text(), before_claude)
        self.assertTrue((self.home / ".local" / "bin" / "agentsec").is_symlink())
        self.assertFalse((self.home / ".local" / "bin" / "curia").exists())
        self.assertTrue((self.home / ".local" / "share" / "applications" / "agentsec-desktop.desktop").is_file())
        self.assertFalse((self.home / ".local" / "share" / "applications" / "curia-desktop.desktop").exists())

    def test_first_migration_and_idempotent_rerun(self):
        self._populate_legacy_home()
        bdir1 = self.root / "backup-1"

        res1 = self._run("--repo", str(self.fake_repo), "--backup-dir", str(bdir1))
        self.assertEqual(res1.returncode, 0, res1.stdout + res1.stderr)
        self.assertIn("Migration complete", res1.stdout)

        # Directory moved + compatibility symlink created + legacy ~/.claudesec symlink repointed
        new_home = self.home / ".curia"
        old_home = self.home / ".agentsec"
        legacy_claudesec = self.home / ".claudesec"
        self.assertTrue(new_home.is_dir() and not new_home.is_symlink())
        self.assertTrue(old_home.is_symlink())
        self.assertEqual(Path(os.readlink(old_home)), new_home)
        self.assertTrue(legacy_claudesec.is_symlink())
        self.assertEqual(Path(os.readlink(legacy_claudesec)), new_home)

        # Backup directory has 700 and sensitive files have 600
        self.assertTrue(bdir1.is_dir())
        self.assertEqual(stat.S_IMODE(bdir1.stat().st_mode), 0o700)
        bak_reg = bdir1 / ".agentsec" / "registry.json"
        bak_tg = bdir1 / ".agentsec" / "telegram.json"
        bak_agy = bdir1 / ".gemini" / "antigravity-cli" / "settings.json"
        bak_desk = bdir1 / ".local" / "share" / "applications" / "agentsec-desktop.desktop"
        for bf in (bak_reg, bak_tg, bak_agy, bak_desk):
            self.assertTrue(bf.is_file(), f"missing backup {bf}")
            self.assertEqual(stat.S_IMODE(bf.stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(bf.parent.stat().st_mode), 0o700)

        # registry.json valid JSON and paths updated (while repo path untouched)
        reg = json.loads((new_home / "registry.json").read_text())
        self.assertEqual(reg["workers"]["w1"]["dir"], f"{self.home}/.curia/work/w1")
        self.assertEqual(reg["workers"]["w1"]["repo"], str(self.fake_repo))
        self.assertEqual(reg["workers"]["w2"]["dir"], "/home/dev/.curia-remote/work/w2")
        self.assertEqual(reg["workers"]["w2"]["remote_curia_bin"], "/home/dev/.curia-remote/bin/curia")
        self.assertNotIn("remote_agentsec_bin", reg["workers"]["w2"])

        # config.json updated
        cfg = json.loads((new_home / "config.json").read_text())
        self.assertEqual(cfg["tmux_session"], "curia")
        self.assertEqual(cfg["hosts"]["syd"]["tmux_session"], "curia-remote")
        self.assertEqual(cfg["hosts"]["legacy"]["tmux_session"], "curia")
        self.assertEqual(cfg["hosts"]["custom"]["tmux_session"], "work-sess")
        self.assertIn("~/.curia", cfg["codex_args"])

        # agy-secretary-settings.json updated
        agy_sec = json.loads((new_home / "agy-secretary-settings.json").read_text())
        self.assertEqual(agy_sec["statusLine"]["command"], f"{self.fake_repo}/bin/curia-agy-statusline")

        # GEMINI.md updated while preserving git repo checkout path (~/github/agentsec)
        gemini_md = (new_home / "GEMINI.md").read_text()
        self.assertIn("# Curia Secretary Pointer", gemini_md)
        self.assertIn(f"{self.home}/.curia/memory/INDEX.md", gemini_md)
        self.assertIn(f"`{self.fake_repo}`", gemini_md)
        self.assertIn("`curia status`", gemini_md)

        # telegram.json updated & mode 600 preserved
        tg_path = new_home / "telegram.json"
        self.assertEqual(stat.S_IMODE(tg_path.stat().st_mode), 0o600)
        tg = json.loads(tg_path.read_text())
        self.assertEqual(tg["allow_private"], ["~/.curia/secrets/qr"])

        # plugins updated (local agentlodge rewritten + valid Python + repo path preserved, telegram symlink preserved, state link relinked)
        al_py = (new_home / "plugins" / "agentlodge" / "plugin.py").read_text()
        self.assertIn("CURIA_HOME", al_py)
        self.assertIn("~/.curia", al_py)
        self.assertIn(f'REPO_DIR = "{self.fake_repo}"', al_py)
        self.assertIn("curia plugin agentlodge check", al_py)
        compile(al_py, "agentlodge/plugin.py", "exec")
        self.assertEqual(os.readlink(new_home / "plugins" / "telegram"), str(self.fake_repo / "plugins" / "telegram"))
        self.assertEqual(os.readlink(new_home / "plugins" / "custom-link"), f"{self.home}/.curia/extra/custom")

        # ~/.gemini/antigravity-cli/settings.json
        agy_s = json.loads((self.home / ".gemini" / "antigravity-cli" / "settings.json").read_text())
        self.assertEqual(
            agy_s["toolPermission"]["allow"],
            [
                "command(curia)",
                "command(curia *)",
                f"command({self.fake_repo}/bin/curia)",
                "command(git status)",
            ],
        )
        self.assertEqual(
            agy_s["trustedWorkspaces"],
            [str(self.fake_repo), f"{self.home}/.curia/work/w1", f"{self.home}/.curia-remote/work/w2"],
        )

        # ~/.gemini/config/hooks.json
        agy_h = json.loads((self.home / ".gemini" / "config" / "hooks.json").read_text())
        self.assertIn("user-custom", agy_h)
        self.assertIn("curia-secretary", agy_h)
        self.assertIn("curia-worker", agy_h)
        self.assertNotIn("agentsec-secretary", agy_h)
        self.assertNotIn("agentsec-worker", agy_h)
        self.assertIn("CURIA_SECRETARY", agy_h["curia-secretary"]["SessionStart"][0]["command"])
        self.assertIn("bin/curia hook", agy_h["curia-secretary"]["SessionStart"][0]["command"])
        self.assertIn("CURIA_WORKER", agy_h["curia-worker"]["Stop"][0]["command"])
        self.assertIn(".curia-remote/bin/curia", agy_h["curia-worker"]["Stop"][0]["command"])

        # ~/.claude/settings.json
        cs = json.loads((self.home / ".claude" / "settings.json").read_text())
        self.assertEqual(
            cs["permissions"]["allow"],
            ["Bash(curia *)", "Bash(curia:status)", "Bash(curia)", "Read(~/.curia/**)", "Bash(git status)"],
        )

        # ~/.cursor/hooks.json & ~/.codex/hooks.json
        for sub in (".cursor", ".codex"):
            hd = json.loads((self.home / sub / "hooks.json").read_text())
            cmd = hd["hooks"]["stop"][0]["command"]
            self.assertIn("CURIA_WORKER", cmd)
            self.assertIn("bin/curia hook agent-stop", cmd)

        # Linux .desktop file migrated (preserving git repo checkout path!)
        apps_dir = self.home / ".local" / "share" / "applications"
        self.assertFalse((apps_dir / "agentsec-desktop.desktop").exists())
        desk_text = (apps_dir / "curia-desktop.desktop").read_text()
        self.assertIn("Name=Curia Workbench", desk_text)
        self.assertIn("Comment=Curia Workbench", desk_text)
        self.assertIn(f"Exec={self.home}/.local/bin/curia-desktop %U", desk_text)
        self.assertIn(f"Path={self.fake_repo}/desktop", desk_text)
        self.assertIn("StartupWMClass=curia-desktop", desk_text)
        self.assertIn("X-AppId=work.curia.desktop", desk_text)

        # Dev desktop userData config migrated (array servers.json)
        self.assertTrue((self.home / ".config" / "curia-desktop").is_dir())
        self.assertFalse((self.home / ".config" / "agentsec-desktop").exists())
        servers = json.loads((self.home / ".config" / "curia-desktop" / "servers.json").read_text())
        self.assertEqual(servers[0]["ssh"]["remoteCuriaHome"], "$HOME/.curia")
        self.assertNotIn("remoteAgentSecHome", servers[0]["ssh"])

        # Packaged Electron userData config migrated (`AgentSec` -> `Curia Workbench`, object `{"profiles": [...]}`)
        self.assertTrue((self.home / ".config" / "Curia Workbench").is_dir())
        self.assertFalse((self.home / ".config" / "AgentSec").exists())
        pkg_servers = json.loads((self.home / ".config" / "Curia Workbench" / "servers.json").read_text())
        self.assertEqual(pkg_servers["profiles"][0]["ssh"]["remoteCuriaHome"], "$HOME/.curia")
        self.assertNotIn("remoteAgentSecHome", pkg_servers["profiles"][0]["ssh"])

        # ~/.local/bin symlinks: curia + compat agentsec -> curia, curia-desktop + compat agentsec-desktop -> curia-desktop
        lbin = self.home / ".local" / "bin"
        self.assertTrue((lbin / "curia").is_symlink())
        self.assertEqual(Path(os.readlink(lbin / "curia")), self.fake_repo / "bin" / "curia")
        self.assertTrue((lbin / "agentsec").is_symlink())
        self.assertEqual(os.readlink(lbin / "agentsec"), "curia")
        self.assertTrue((lbin / "curia-agy-statusline").is_symlink())
        self.assertEqual(os.readlink(lbin / "agentsec-agy-statusline"), "curia-agy-statusline")
        self.assertTrue((lbin / "curia-desktop").is_file() and not (lbin / "curia-desktop").is_symlink())
        desk_wrapper = (lbin / "curia-desktop").read_text()
        self.assertIn(f"CURIA_HOME={self.home}/.curia", desk_wrapper)
        self.assertIn(f"{self.fake_repo}/desktop/out/electron/main.cjs", desk_wrapper)
        self.assertTrue((lbin / "agentsec-desktop").is_symlink())
        self.assertEqual(os.readlink(lbin / "agentsec-desktop"), "curia-desktop")
        self.assertEqual(os.readlink(lbin / "iptv-token"), f"{self.home}/.curia/bin/iptv-token")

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
                apps_dir / "curia-desktop.desktop",
                self.home / ".config" / "curia-desktop" / "servers.json",
                self.home / ".config" / "Curia Workbench" / "servers.json",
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
        self.assertTrue((self.home / ".curia").is_dir())
        self.assertFalse((self.home / ".agentsec").exists())
        self.assertFalse((self.home / ".agentsec").is_symlink())
        # Legacy ~/.claudesec -> ~/.agentsec must be removed rather than left dangling
        self.assertFalse((self.home / ".claudesec").exists())
        self.assertFalse((self.home / ".claudesec").is_symlink())
        lbin = self.home / ".local" / "bin"
        self.assertTrue((lbin / "curia").is_symlink())
        self.assertFalse((lbin / "agentsec").exists() or (lbin / "agentsec").is_symlink())
        self.assertTrue((lbin / "curia-desktop").is_file())
        self.assertFalse((lbin / "agentsec-desktop").exists() or (lbin / "agentsec-desktop").is_symlink())

        # Re-run with --no-symlink stays clean and creates no symlink
        res2 = self._run("--no-symlink", "--repo", str(self.fake_repo), "--backup-dir", str(self.root / "bak-nosym2"))
        self.assertEqual(res2.returncode, 0, res2.stdout + res2.stderr)
        self.assertIn("Already migrated: 0 changes needed", res2.stdout)
        self.assertFalse((self.home / ".agentsec").is_symlink())

    def test_conflict_when_destination_is_broken_symlink(self):
        self._populate_legacy_home()
        os.symlink("/nonexistent/target", str(self.home / ".curia"))
        res = self._run("--repo", str(self.fake_repo))
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("Conflict", res.stderr)
        self.assertTrue((self.home / ".agentsec").is_dir())

    def test_desktop_userdata_conflict_warns_explicitly(self):
        self._populate_legacy_home()
        (self.home / ".config" / "Curia Workbench").mkdir(parents=True)
        res = self._run("--repo", str(self.fake_repo), "--backup-dir", str(self.root / "bak-ud-conflict"))
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn("Both desktop config directories exist", res.stderr)
        self.assertTrue((self.home / ".config" / "AgentSec").is_dir())

    def test_refuses_active_tmux_and_stops_with_flag(self):
        self._populate_legacy_home()
        # Include `agentsec-custom` to verify exact `=agentsec` match never prefix-kills it
        self.tmux_state.write_text("agentsec\nagentsec-custom\nother-session\n", encoding="utf-8")

        # Without --stop: must refuse and leave files + tmux untouched
        res = self._run("--repo", str(self.fake_repo))
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("Refusing hot migration", res.stderr)
        self.assertIn("--stop", res.stderr)
        self.assertTrue((self.home / ".agentsec").is_dir() and not (self.home / ".agentsec").is_symlink())
        self.assertFalse((self.home / ".curia").exists())
        kill_calls = [c for c in self._read_jsonl(self.tmux_log) if c[:1] == ["kill-session"]]
        self.assertEqual(kill_calls, [])

        # With --stop: kills exact `=agentsec` session, keeps `agentsec-custom` & `other-session`, and migrates
        res2 = self._run("--stop", "--repo", str(self.fake_repo), "--backup-dir", str(self.root / "bak-stop"))
        self.assertEqual(res2.returncode, 0, res2.stdout + res2.stderr)
        self.assertEqual(self.tmux_state.read_text().splitlines(), ["agentsec-custom", "other-session"])
        kill_calls = [c for c in self._read_jsonl(self.tmux_log) if c[:1] == ["kill-session"]]
        self.assertEqual(kill_calls, [["kill-session", "-t", "=agentsec"]])
        self.assertTrue((self.home / ".curia").is_dir())

    def test_refuses_active_reminders_process_and_stops_with_flag(self):
        self._populate_legacy_home()
        uid = os.getuid()
        # Populate isolated fake process table (zero real host ps/kill calls!)
        fake_procs = [
            # Real legacy agentsec background processes (MUST be stopped)
            {"uid": uid, "pid": 40001, "ppid": 1, "args": "/home/dev/.local/bin/agentsec lifecycle reminders 999"},
            {"uid": uid, "pid": 40002, "ppid": 1, "args": "env -u FOO BAR=1 python3 /home/dev/.agentsec-remote/bin/agentsec watch"},
            {
                "uid": uid,
                "pid": 40003,
                "ppid": 1,
                "args": "/usr/bin/python3.14 /repo/bin/agentsec daemon start --foreground",
                "ignore_term": True,  # verify SIGTERM -> SIGKILL escalation
            },
            {"uid": uid, "pid": 40011, "ppid": 1, "args": "/home/dev/.local/bin/agentsec remote-bridge w1"},
            {"uid": uid, "pid": 40012, "ppid": 1, "args": "/home/dev/.local/bin/agentsec remote-view syd"},
            {"uid": uid, "pid": 40013, "ppid": 1, "args": "/home/dev/.local/bin/agentsec wait w1"},
            {"uid": uid, "pid": 40014, "ppid": 1, "args": "/opt/AgentSec/agentsec-desktop --ozone-platform-hint=auto"},
            {"uid": uid, "pid": 40015, "ppid": 1, "args": "/Applications/AgentSec.app/Contents/MacOS/AgentSec"},
            # Unrelated / non-target processes (MUST NEVER be flagged or killed!)
            {
                "uid": uid,
                "pid": 40004,
                "ppid": 1,
                "args": 'bash -c "agy -i hi; /home/dev/.agentsec-remote/bin/agentsec hook agent-exit w1"',
            },
            {
                "uid": uid,
                "pid": 40005,
                "ppid": 1,
                "args": 'agy --mode auto -i "check agentsec watch and agentsec-desktop"',
            },
            {
                "uid": uid + 1,
                "pid": 40006,
                "ppid": 1,
                "args": "/usr/local/bin/agentsec lifecycle reminders 888",
            },
            {
                "uid": uid,
                "pid": 40007,
                "ppid": 1,
                "args": "python3 /repo/bin/curia watch",
            },
            {
                "uid": uid,
                "pid": 40008,
                "ppid": 1,
                "args": 'python3 -c "print(\'agentsec daemon\')"',
            },
            {
                "uid": uid,
                "pid": 40009,
                "ppid": 1,
                "args": "/usr/bin/curia-desktop --ozone-platform-hint=auto",
            },
        ]
        self.ps_state.write_text(json.dumps(fake_procs), encoding="utf-8")

        # Without --stop: refuses hot migration, does not signal any PID
        res = self._run("--repo", str(self.fake_repo))
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("Refusing hot migration", res.stderr)
        for target_pid in ("40001", "40002", "40003", "40011", "40012", "40013", "40014", "40015"):
            self.assertIn(f"pid={target_pid}", res.stderr)
        for untouched in ("40004", "40005", "40006", "40007", "40008", "40009"):
            self.assertNotIn(untouched, res.stderr)
        self.assertEqual(self._read_jsonl(self.kill_log), [])
        self.assertFalse((self.home / ".curia").exists())

        # With --stop: stops all 8 targets (escalating 40003 to KILL), never touches 40004-40009
        res2 = self._run(
            "--stop",
            "--repo",
            str(self.fake_repo),
            "--backup-dir",
            str(self.root / "bak-proc"),
            extra_env={"CURIA_MIGRATE_STOP_TIMEOUT": "0.15"},
        )
        self.assertEqual(res2.returncode, 0, res2.stdout + res2.stderr)
        kills = self._read_jsonl(self.kill_log)
        for target_pid in (40001, 40002, 40003, 40011, 40012, 40013, 40014, 40015):
            self.assertIn({"sig": "TERM", "pid": target_pid}, kills)
        self.assertIn({"sig": "KILL", "pid": 40003}, kills)
        signaled_pids = {k["pid"] for k in kills}
        self.assertEqual(signaled_pids, {40001, 40002, 40003, 40011, 40012, 40013, 40014, 40015})
        remaining_pids = {p["pid"] for p in json.loads(self.ps_state.read_text(encoding="utf-8"))}
        self.assertEqual(remaining_pids, {40004, 40005, 40006, 40007, 40008, 40009})
        self.assertTrue((self.home / ".curia").is_dir())

    def test_conflict_when_both_real_dirs_exist(self):
        self._populate_legacy_home()
        (self.home / ".curia").mkdir()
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
        self.assertEqual((self.home / ".curia" / "registry.json").read_text(), "{broken json")

    def test_remote_mode_via_mock_ssh(self):
        remote_home = self.root / "remote-home"
        remote_home.mkdir(mode=0o700)
        remote_bin = self.root / "remote-fake-bin"
        remote_bin.mkdir()
        remote_tmux_state = self.root / "remote-tmux.txt"
        remote_tmux_state.write_text("agentsec-remote\nuser-work\n", encoding="utf-8")
        remote_tmux_log = self.root / "remote-tmux-calls.jsonl"
        remote_ps_state = self.root / "remote-ps.json"
        remote_ps_state.write_text(
            json.dumps(
                [
                    {
                        "uid": os.getuid(),
                        "pid": 50001,
                        "ppid": 1,
                        "args": f"python3 {remote_home}/.agentsec-remote/bin/agentsec watch",
                    },
                    {
                        "uid": os.getuid(),
                        "pid": 50002,
                        "ppid": 1,
                        "args": "bash -c 'sleep 10; agentsec hook agent-exit w1'",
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

        # Populate remote ~/.agentsec-remote and ~/.agentsec (plus legacy ~/.claudesec-remote symlink)
        rdir = remote_home / ".agentsec-remote"
        (rdir / "bin").mkdir(parents=True)
        os.symlink(str(rdir), str(remote_home / ".claudesec-remote"))
        _write_exec(
            rdir / "bin" / "agentsec",
            '#!/usr/bin/env python3\nimport os\nSOCK = os.environ.get("AGENTSEC_BRIDGE_SOCK")\n',
        )
        _write_exec(
            rdir / "bin" / "agentsec-agy-statusline",
            '#!/usr/bin/env python3\nCACHE = "agentsec-agy-sl-0"\nHOME = "~/.agentsec-remote"\n',
        )
        (rdir / "w1").mkdir(parents=True)
        (rdir / "w1" / "agy-settings.json").write_text(
            json.dumps({"statusLine": {"command": f"{remote_home}/.agentsec-remote/bin/agentsec-agy-statusline"}}) + "\n",
            encoding="utf-8",
        )
        (remote_home / ".agentsec").mkdir()
        (remote_home / ".agentsec" / "config.json").write_text('{"tmux_session": "agentsec"}\n', encoding="utf-8")
        (remote_home / ".gemini" / "config").mkdir(parents=True)
        (remote_home / ".gemini" / "config" / "hooks.json").write_text(
            json.dumps(
                {
                    "agentsec-worker": {
                        "SessionStart": [
                            {
                                "type": "command",
                                "command": f'[ -z "${{AGENTSEC_WORKER:-}}" ] || {remote_home}/.agentsec-remote/bin/agentsec hook agent-start agy',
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
        os.symlink(str(self.fake_repo / "bin" / "agentsec"), str(remote_home / ".local" / "bin" / "agentsec"))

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
            extra_env={"CURIA_MIGRATE_SSH": str(mock_ssh)},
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
        self.assertTrue((remote_home / ".curia-remote").is_dir())
        self.assertTrue((remote_home / ".agentsec-remote").is_symlink())
        self.assertEqual(Path(os.readlink(remote_home / ".claudesec-remote")), remote_home / ".curia-remote")
        self.assertTrue((remote_home / ".curia").is_dir())
        self.assertTrue((remote_home / ".agentsec").is_symlink())
        self.assertTrue((remote_home / ".curia-remote" / "bin" / "curia").is_file())
        self.assertEqual(os.readlink(remote_home / ".curia-remote" / "bin" / "agentsec"), "curia")
        self.assertIn("CURIA_BRIDGE_SOCK", (remote_home / ".curia-remote" / "bin" / "curia").read_text())
        self.assertTrue((remote_home / ".curia-remote" / "bin" / "curia-agy-statusline").is_file())
        self.assertIn("curia-agy-sl-", (remote_home / ".curia-remote" / "bin" / "curia-agy-statusline").read_text())

        w1_set = json.loads((remote_home / ".curia-remote" / "w1" / "agy-settings.json").read_text())
        self.assertEqual(w1_set["statusLine"]["command"], f"{remote_home}/.curia-remote/bin/curia-agy-statusline")

        rhooks = json.loads((remote_home / ".gemini" / "config" / "hooks.json").read_text())
        self.assertIn("curia-worker", rhooks)
        self.assertNotIn("agentsec-worker", rhooks)
        self.assertIn("CURIA_WORKER", rhooks["curia-worker"]["SessionStart"][0]["command"])

        self.assertEqual(
            Path(os.readlink(remote_home / ".local" / "bin" / "curia")),
            self.fake_repo / "bin" / "curia",
        )
        self.assertEqual(os.readlink(remote_home / ".local" / "bin" / "agentsec"), "curia")

        # Re-run remote migration: idempotent
        res2 = self._run(
            "--remote",
            "dev@51.161.160.169",
            "--stop",
            "--repo",
            str(self.fake_repo),
            "--backup-dir",
            str(self.root / "remote-bak2"),
            extra_env={"CURIA_MIGRATE_SSH": str(mock_ssh)},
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
            extra_env={"CURIA_MIGRATE_SSH": str(mock_ssh)},
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        argv = json.loads(argv_log.read_text(encoding="utf-8"))
        self.assertEqual(argv[:2], ["--", "-oProxyCommand=evil"])
        self.assertTrue(argv[2].startswith("bash -s --"))


if __name__ == "__main__":
    unittest.main()
