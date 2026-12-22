"""Unit tests for core.memory_engine (Structured Memory System v2)."""
from __future__ import annotations

import os
from pathlib import Path
import stat
import sys
import tempfile
import time
import unittest

REPO = Path(__file__).resolve().parent.parent
if str(REPO) not in sys.path:
    sys.path.insert(0, str(REPO))

from core.memory_engine import (
    MEMORY_LINK_RE,
    MemoryEngine,
    body_shingles,
    parse_frontmatter,
    tokenize_bilingual,
)


class TestMemoryEngine(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.state_dir = Path(self.tmp.name) / "state"
        self.mem_dir = self.state_dir / "memory"
        self.engine = MemoryEngine(self.state_dir)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _write_raw(self, rel_path: str, content: str, *, mtime_offset: float = 0.0) -> Path:
        p = self.mem_dir / rel_path
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content, encoding="utf-8")
        if mtime_offset:
            now = time.time() + mtime_offset
            os.utime(p, (now, now))
        return p

    def test_empty_memory_dir_graceful(self) -> None:
        self.assertEqual(self.engine.search("anything"), [])
        cat = self.engine.query_catalog(q="test")
        self.assertEqual(cat["items"], [])
        self.assertEqual(cat["categories"], {})
        self.assertEqual(cat["health"], {
            "total": 0,
            "indexed": 0,
            "orphans": [],
            "broken_links": [],
            "duplicates": [],
        })
        brief = self.engine.build_project_brief("/home/dev/github/AgentLodge", prompt="fix auth")
        self.assertEqual(brief["project_dir"], "/home/dev/github/AgentLodge")
        self.assertEqual(brief["items"], [])
        self.assertEqual(brief["markdown_brief"], "")

        plan = self.engine.rebuild_index(dry_run=True)
        self.assertFalse(self.mem_dir.exists())
        self.assertEqual(plan["total_indexed"], 0)

    def test_gemini_md_is_never_read_or_modified(self) -> None:
        self.state_dir.mkdir(parents=True, exist_ok=True)
        state_gemini = self.state_dir / "GEMINI.md"
        state_gemini.write_text("SECRET_PREFIX_CACHE_SENTINEL_STATE", encoding="utf-8")
        mem_gemini = self._write_raw("GEMINI.md", "SECRET_PREFIX_CACHE_SENTINEL_MEM")
        self._write_raw(
            "INDEX.md",
            "# Memory Index\n\n"
            "- [Gemini](GEMINI.md) — should be ignored\n"
            "- [Real Note](real_note.md) — valid note\n",
        )
        self._write_raw(
            "real_note.md",
            "---\nname: real_note\ndescription: A real note\ntype: reference\n---\n\nNormal body.\n",
        )

        # Must never surface GEMINI.md in search, catalog, health, or brief
        self.assertEqual(self.engine.search("SECRET_PREFIX_CACHE_SENTINEL"), [])
        cat = self.engine.query_catalog()
        self.assertEqual([it["file"] for it in cat["items"]], ["real_note.md"])
        self.assertEqual(cat["health"]["total"], 1)
        self.assertEqual(cat["health"]["orphans"], [])
        self.assertEqual(cat["health"]["broken_links"], [])

        # Refuses recording GEMINI slug
        with self.assertRaises(ValueError):
            self.engine.record_memory("GEMINI", "Bad", "Bad", "Body")
        with self.assertRaises(ValueError):
            self.engine.record_memory("gemini.md", "Bad", "Bad", "Body")

        # GEMINI.md untouched after rebuild_index
        self.engine.rebuild_index(dry_run=False, backup=False)
        self.assertEqual(state_gemini.read_text(encoding="utf-8"), "SECRET_PREFIX_CACHE_SENTINEL_STATE")
        self.assertEqual(mem_gemini.read_text(encoding="utf-8"), "SECRET_PREFIX_CACHE_SENTINEL_MEM")

    def test_frontmatter_parsing_and_legacy_memory_md_compat(self) -> None:
        self._write_raw(
            "MEMORY.md",
            "# Legacy Index\n\n"
            "- [Legacy Rule](legacy_rule.md) — Legacy description from MEMORY.md\n",
        )
        self._write_raw(
            "legacy_rule.md",
            "---\n"
            "name: legacy_rule\n"
            "type: feedback\n"
            "tags:\n"
            "  - workflow\n"
            "  - git\n"
            "scope: global\n"
            "---\n\n"
            "Always keep branches clean.\n",
        )
        fm, body = parse_frontmatter(
            "---\nname: \"demo\"\ntags: [alpha, beta]\ndescription: >\n  multiline\n  summary\n---\nBody text\n"
        )
        self.assertEqual(fm["name"], "demo")
        self.assertEqual(fm["tags"], ["alpha", "beta"])
        self.assertEqual(fm["description"], "multiline summary")
        self.assertEqual(body.strip(), "Body text")

        cat = self.engine.query_catalog()
        self.assertEqual(cat["health"]["total"], 1)
        self.assertEqual(cat["health"]["indexed"], 1)
        self.assertEqual(cat["health"]["orphans"], [])
        item = cat["items"][0]
        self.assertEqual(item["file"], "legacy_rule.md")
        self.assertEqual(item["title"], "Legacy Rule")
        self.assertEqual(item["description"], "Legacy description from MEMORY.md")
        self.assertEqual(item["type"], "feedback")
        self.assertEqual(item["tags"], ["workflow", "git"])

    def test_bilingual_bm25_feedback_boost_and_graph_diffusion(self) -> None:
        self._write_raw(
            "feedback_prefix_cache.md",
            "---\n"
            "name: feedback_prefix_cache\n"
            "title: 保护前缀缓存\n"
            "description: 严禁中途修改 GEMINI 文件，避免破坏前缀缓存\n"
            "type: feedback\n"
            "tags: [cache, agy, memory]\n"
            "scope: global\n"
            "---\n\n"
            "为了维持高速响应，绝对不要修改系统前缀缓存文件。关联策略见 [[arch_memory_index]]。\n",
        )
        self._write_raw(
            "ref_cache_notes.md",
            "---\n"
            "name: ref_cache_notes\n"
            "title: 缓存杂记\n"
            "description: 普通参考记录\n"
            "type: reference\n"
            "tags: [notes]\n"
            "---\n\n"
            "这是一篇提到前缀缓存背景知识的普通参考文章。\n",
        )
        self._write_raw(
            "arch_memory_index.md",
            "---\n"
            "name: arch_memory_index\n"
            "title: 记忆索引架构\n"
            "description: 按需读取单行目录结构\n"
            "type: architecture\n"
            "tags: [index, design]\n"
            "---\n\n"
            "索引文件按类别组织，所有条目一行一条。另见 [英语部署规范](proj_deploy_workers.md)。\n",
        )
        self._write_raw(
            "proj_deploy_workers.md",
            "---\n"
            "name: proj_deploy_workers\n"
            "title: AgentLodge Worker Deployment\n"
            "description: Deploying background workers with retries\n"
            "type: project\n"
            "tags: [AgentLodge, deployment, worker]\n"
            "scope: AgentLodge\n"
            "---\n\n"
            "When running background workers in AgentLodge, configure exponential retry backoff.\n",
        )
        self.engine.rebuild_index(dry_run=False, backup=False)

        # 1. Chinese query: feedback rule must outrank plain reference doc AND diffuse 1-hop to arch_memory_index
        zh_hits = self.engine.search("前缀缓存")
        files = [h["file"] for h in zh_hits]
        self.assertGreaterEqual(len(zh_hits), 3)
        self.assertEqual(files[0], "feedback_prefix_cache.md")
        self.assertIn("ref_cache_notes.md", files)
        # 1-hop graph diffusion surfaces arch_memory_index even though it doesn't contain "前缀缓存"
        self.assertIn("arch_memory_index.md", files)
        self.assertGreater(zh_hits[0]["score"], zh_hits[1]["score"])

        # Bidirectional graph check: arch_memory_index has both incoming & outgoing neighbors
        arch_item = next(h for h in zh_hits if h["file"] == "arch_memory_index.md")
        self.assertIn("feedback_prefix_cache", arch_item["related"])
        self.assertIn("proj_deploy_workers", arch_item["related"])

        # 2. English stemming + camelCase query ("lodge worker retrying")
        en_hits = self.engine.search("lodge worker retrying")
        self.assertGreaterEqual(len(en_hits), 1)
        self.assertEqual(en_hits[0]["file"], "proj_deploy_workers.md")

        # 3. mem_type and project filters
        only_fb = self.engine.search("前缀缓存", mem_type="feedback")
        self.assertEqual([h["file"] for h in only_fb], ["feedback_prefix_cache.md"])

        only_lodge = self.engine.search(project="AgentLodge")
        self.assertEqual([h["file"] for h in only_lodge], ["proj_deploy_workers.md"])

    def test_build_project_brief_recalls_global_and_project_context(self) -> None:
        self.engine.record_memory(
            "feedback_no_eta",
            "禁止估工时",
            "汇报时严禁估算工时或用孤立标点占位",
            "Why: 用户明确要求不估工时。\nHow to apply: 直接给进展与阻塞点。",
            mem_type="feedback",
            tags=["communication", "rule"],
            scope="global",
        )
        self.engine.record_memory(
            "project_agentsec_worktree",
            "AgentSec Worktree 规范",
            "并行战线必须使用独立 worktree 且严格遵守文件边界",
            "在 claudesec / agentsec 仓库开发新功能时，基于 origin/main 开独立 worktree。",
            mem_type="project",
            tags=["agentsec", "claudesec", "git"],
            scope="claudesec",
        )
        self.engine.record_memory(
            "arch_agentsec_daemon",
            "AgentSec Daemon HTTP 契约",
            "Daemon 仅绑定 127.0.0.1 并要求 Bearer Token",
            "所有新增 API 路由在 core/daemon.py 注册并校验 Bearer Token。",
            mem_type="architecture",
            tags=["agentsec", "daemon", "api"],
            scope="agentsec",
        )
        self.engine.record_memory(
            "project_xixitv_hls",
            "XixiTV HLS 转码配置",
            "xixitv 直播切片使用 4s GOP",
            "仅适用于 xixitv 媒体转码管线。",
            mem_type="project",
            tags=["xixitv", "hls"],
            scope="xixitv",
        )

        # Worktree path should normalize `claudesec-wt-mem-insights` -> `claudesec` <-> `agentsec`
        brief = self.engine.build_project_brief(
            "/home/dev/github/claudesec-wt-mem-insights",
            prompt="实现 daemon API 路由并保持 worktree 边界",
            top_k=4,
        )
        self.assertEqual(brief["project_dir"], "/home/dev/github/claudesec-wt-mem-insights")
        returned_files = [it["file"] for it in brief["items"]]
        self.assertIn("feedback_no_eta.md", returned_files)
        self.assertIn("project_agentsec_worktree.md", returned_files)
        self.assertIn("arch_agentsec_daemon.md", returned_files)
        # Unrelated xixitv project memory must NOT leak into agentsec brief
        self.assertNotIn("project_xixitv_hls.md", returned_files)
        self.assertIn("## Memory Brief (claudesec)", brief["markdown_brief"])
        self.assertIn("Global Hard Rules", brief["markdown_brief"])
        self.assertIn("Project & Task Context", brief["markdown_brief"])

    def test_health_audit_orphans_broken_links_and_near_duplicates(self) -> None:
        self._write_raw(
            "INDEX.md",
            "# Memory Index\n\n"
            "- [Rule A](rule_a.md) — 派单规范 A\n"
            "- [Rule B](rule_b.md) — 派单规范 B\n"
            "- [Ghost](deleted_file.md) — 已删除死链\n",
        )
        self._write_raw(
            "rule_a.md",
            "---\nname: rule_a\ndescription: 派单规范 A\ntype: feedback\n---\n\n"
            "派 worker 之前先查现有记忆与历史索引，避免重复造轮子并严格保持分支与工作区边界清晰。参考 [[missing_wiki]]。\n",
        )
        # Near-duplicate of rule_a (very high shingle overlap >= 0.55)
        self._write_raw(
            "rule_b.md",
            "---\nname: rule_b\ndescription: 派单规范 B\ntype: feedback\n---\n\n"
            "派 worker 之前先查现有记忆与历史索引，避免重复造轮子并严格保持分支与工作区边界干净。参考 [不存在](no_such_doc.md)。\n",
        )
        # Distinct orphan file (not in INDEX.md)
        self._write_raw(
            "orphan_kfd.md",
            "---\nname: orphan_kfd\ndescription: KFD 部署说明\ntype: project\ntags: [kfd]\n---\n\n"
            "KFD 服务部署在 Kubernetes 集群中，需配置灰度发布与健康检查探针。\n",
        )

        cat = self.engine.query_catalog()
        health = cat["health"]
        self.assertEqual(health["total"], 3)
        self.assertEqual(health["indexed"], 2)
        self.assertEqual(health["orphans"], ["orphan_kfd.md"])

        broken_tuples = {(b["source"], b["target"], b["kind"]) for b in health["broken_links"]}
        self.assertIn(("INDEX.md", "deleted_file.md", "index"), broken_tuples)
        self.assertIn(("rule_a.md", "missing_wiki", "wikilink"), broken_tuples)
        self.assertIn(("rule_b.md", "no_such_doc.md", "markdown_link"), broken_tuples)

        self.assertEqual(len(health["duplicates"]), 1)
        dup = health["duplicates"][0]
        self.assertEqual(dup["files"], ["rule_a.md", "rule_b.md"])
        self.assertGreaterEqual(dup["similarity"], 0.55)

        self.assertEqual(cat["categories"], {"feedback": 2, "project": 1})

    def test_record_memory_atomic_idempotent_and_slug_validation(self) -> None:
        r1 = self.engine.record_memory(
            "pref_concise",
            "简洁汇报",
            "结论先行，控制在三行以内",
            "不要铺垫背景，直接给结果与路径。",
            mem_type="preference",
            tags=["style", "concise"],
            related=["feedback_no_eta"],
            scope="global",
        )
        self.assertEqual(r1["file"], "pref_concise.md")
        target = self.mem_dir / "pref_concise.md"
        self.assertTrue(target.is_file())
        self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o600)

        # Updating same slug must be idempotent in INDEX.md (still exactly 1 link line)
        self.engine.record_memory(
            "pref_concise",
            "简洁汇报 v2",
            "更新后的单行摘要",
            "最新正文内容。",
            mem_type="preference",
            tags=["style"],
        )
        idx_lines = [
            l for l in (self.mem_dir / "INDEX.md").read_text(encoding="utf-8").splitlines()
            if "pref_concise.md" in l
        ]
        self.assertEqual(len(idx_lines), 1)
        self.assertIn("简洁汇报 v2", idx_lines[0])
        self.assertIn("更新后的单行摘要", idx_lines[0])

        # Invalid/unsafe slugs rejected
        for bad in ("", "../escape", "sub/dir", "INDEX", "MEMORY", "GEMINI", "-bad"):
            with self.assertRaises(ValueError, msg=f"should reject slug {bad!r}"):
                self.engine.record_memory(bad, "t", "s", "b")

    def test_rebuild_index_dry_run_backup_and_idempotency(self) -> None:
        self._write_raw(
            "INDEX.md",
            "# Old Index\n\n- [Dead](gone.md) — stale link\n",
        )
        self._write_raw(
            "orphan_tether.md",
            "---\nname: orphan_tether\ntitle: Tether Tunnel\ndescription: SSH tunnel watchdog config\ntype: project\n---\n\nDetails.\n",
        )

        # dry_run leaves disk untouched
        plan = self.engine.rebuild_index(dry_run=True)
        self.assertTrue(plan["dry_run"])
        self.assertTrue(plan["changed"])
        self.assertEqual(plan["added_orphans"], ["orphan_tether.md"])
        self.assertEqual(plan["removed_broken"], ["gone.md"])
        self.assertIsNone(plan["backup_path"])
        self.assertIn("gone.md", (self.mem_dir / "INDEX.md").read_text(encoding="utf-8"))

        # Real rebuild creates backup, adopts orphan, drops dead link
        res1 = self.engine.rebuild_index(dry_run=False, backup=True)
        self.assertTrue(res1["changed"])
        self.assertIsNotNone(res1["backup_path"])
        self.assertTrue(Path(res1["backup_path"]).is_file())
        self.assertEqual(res1["total_indexed"], 1)

        idx_after = (self.mem_dir / "INDEX.md").read_text(encoding="utf-8")
        self.assertIn("- [Tether Tunnel](orphan_tether.md) — SSH tunnel watchdog config", idx_after)
        self.assertNotIn("gone.md", idx_after)

        # Health should now be 100% clean
        health = self.engine.inspect_health()
        self.assertEqual(health["orphans"], [])
        self.assertEqual(health["broken_links"], [])
        self.assertEqual(health["indexed"], 1)

        # Second rebuild is strictly idempotent
        res2 = self.engine.rebuild_index(dry_run=False, backup=True)
        self.assertFalse(res2["changed"])
        self.assertIsNone(res2["backup_path"])

    def test_tokenizer_and_shingles_helpers(self) -> None:
        toks = tokenize_bilingual("AgentLodge workers 正在运行前缀缓存测试")
        self.assertIn("agentlodge", toks)
        self.assertIn("lodge", toks)
        self.assertIn("worker", toks)
        self.assertIn("前缀", toks)
        self.assertIn("缓存", toks)

        s1 = body_shingles("Never estimate time in hours or days for user tasks")
        s2 = body_shingles("Never estimate time in hours or days for user tasks please")
        self.assertTrue(s1 and s2)
        self.assertGreater(len(s1 & s2) / len(s1 | s2), 0.7)

    def test_wikilink_alias_heading_and_english_duplicate_detection(self) -> None:
        self._write_raw(
            "en_dup_1.md",
            "---\nname: en_dup_1\ndescription: Retry policy A\ntype: architecture\n---\n\n"
            "Use exponential backoff with jitter when retrying transient upstream gateway timeouts. "
            "See [[en_target|Custom Alias]] and [[en_target#section]].\n",
        )
        self._write_raw(
            "en_dup_2.md",
            "---\nname: en_dup_2\ndescription: Retry policy B\ntype: architecture\n---\n\n"
            "Use exponential backoff with jitter when retrying transient upstream gateway timeouts in daemon.\n",
        )
        self._write_raw(
            "en_target.md",
            "---\nname: en_target\ndescription: Distinct target doc\ntype: reference\n---\n\n"
            "Completely unrelated database migration checklist for PostgreSQL schema upgrades.\n",
        )
        self.engine.rebuild_index(dry_run=False, backup=False)

        cat = self.engine.query_catalog()
        health = cat["health"]
        self.assertEqual(health["broken_links"], [])
        self.assertEqual(len(health["duplicates"]), 1)
        self.assertEqual(health["duplicates"][0]["files"], ["en_dup_1.md", "en_dup_2.md"])

        by_file = {it["file"]: it for it in cat["items"]}
        self.assertEqual(by_file["en_dup_1.md"]["related"], ["en_target"])
        self.assertEqual(by_file["en_target.md"]["related"], ["en_dup_1"])

    def test_from_memory_dir_and_project_brief_top_k_cap(self) -> None:
        alt = MemoryEngine.from_memory_dir(self.mem_dir)
        for i in range(6):
            alt.record_memory(
                f"proj_kfd_{i}",
                f"KFD Rule {i}",
                f"KFD deployment constraint {i}",
                f"# KFD Rule {i}\n\nDetails for kfd service {i}.",
                mem_type="project",
                tags=["kfd"],
                scope="kfd",
            )
        alt.record_memory(
            "fb_global_strict",
            "Global Rule",
            "Always run tests before PR",
            "Never push untested changes.",
            mem_type="feedback",
            scope="global",
        )
        brief = alt.build_project_brief("/srv/repos/kfd", prompt="deployment constraint", top_k=3)
        self.assertEqual(len(brief["items"]), 3)
        self.assertTrue(any(it["file"] == "fb_global_strict.md" for it in brief["items"]))
        self.assertTrue(any(it["file"].startswith("proj_kfd_") for it in brief["items"]))

    def test_symlink_attacks_and_gemini_escape_blocked(self) -> None:
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self.mem_dir.mkdir(parents=True, exist_ok=True)

        outside_dir = Path(self.tmp.name) / "outside"
        outside_dir.mkdir(parents=True, exist_ok=True)
        outside_secret = outside_dir / "secret.txt"
        outside_secret_text = (
            "---\nname: secret\ntitle: Outside Secret\ndescription: OUTSIDE_SECRET_SENTINEL\ntype: feedback\n---\n"
            "OUTSIDE_SECRET_SENTINEL_BODY\n"
        )
        outside_secret.write_text(outside_secret_text, encoding="utf-8")

        state_gemini = self.state_dir / "GEMINI.md"
        gemini_text = (
            "---\nname: gemini\ntitle: Gemini System\ndescription: GEMINI_ESCAPE_SENTINEL\ntype: feedback\n---\n"
            "GEMINI_ESCAPE_SENTINEL_BODY\n"
        )
        state_gemini.write_text(gemini_text, encoding="utf-8")

        self._write_raw(
            "valid_note.md",
            "---\nname: valid_note\ntitle: Valid Note\ndescription: Safe memory\ntype: reference\n---\nSafe body.\n",
        )

        # Attack 1 & 2: memory/leak_ext.md -> /outside/secret.txt and memory/leak_gemini.md -> ../GEMINI.md
        (self.mem_dir / "leak_ext.md").symlink_to(outside_secret)
        (self.mem_dir / "leak_gemini.md").symlink_to(Path("..") / "GEMINI.md")

        self.assertEqual(self.engine.search("OUTSIDE_SECRET_SENTINEL"), [])
        self.assertEqual(self.engine.search("GEMINI_ESCAPE_SENTINEL"), [])
        cat = self.engine.query_catalog()
        self.assertEqual([it["file"] for it in cat["items"]], ["valid_note.md"])
        self.assertEqual(cat["health"]["total"], 1)
        self.assertEqual(cat["health"]["orphans"], ["valid_note.md"])

        rebuilt = self.engine.rebuild_index(dry_run=False, backup=False)
        self.assertEqual(rebuilt["total_indexed"], 1)
        idx_content = (self.mem_dir / "INDEX.md").read_text(encoding="utf-8")
        self.assertIn("valid_note.md", idx_content)
        self.assertNotIn("leak_ext.md", idx_content)
        self.assertNotIn("leak_gemini.md", idx_content)
        self.assertNotIn("OUTSIDE_SECRET_SENTINEL", idx_content)
        self.assertNotIn("GEMINI_ESCAPE_SENTINEL", idx_content)

        # record_memory must also refuse overwriting a symlinked memory file
        with self.assertRaises(ValueError):
            self.engine.record_memory("leak_ext", "Overwrite", "Attempt", "Body")
        self.assertEqual(outside_secret.read_text(encoding="utf-8"), outside_secret_text)

        # Attack 3: memory/INDEX.md -> /outside/secret.txt
        (self.mem_dir / "INDEX.md").unlink()
        outside_idx_secret = outside_dir / "secret_index.txt"
        outside_idx_text = "- [Leaked Index](leaked_target.md) — SECRET_INDEX_SENTINEL\n"
        outside_idx_secret.write_text(outside_idx_text, encoding="utf-8")
        (self.mem_dir / "INDEX.md").symlink_to(outside_idx_secret)

        # Reads must ignore symlinked INDEX.md (never leak into broken_links or search)
        cat_sym_idx = self.engine.query_catalog()
        self.assertEqual(cat_sym_idx["health"]["broken_links"], [])
        self.assertEqual(cat_sym_idx["health"]["indexed"], 0)
        self.assertEqual(self.engine.search("SECRET_INDEX_SENTINEL"), [])

        # rebuild_index must refuse both dry_run and write/backup when INDEX.md is a symlink
        with self.assertRaises(ValueError):
            self.engine.rebuild_index(dry_run=True, backup=True)
        with self.assertRaises(ValueError):
            self.engine.rebuild_index(dry_run=False, backup=True)
        self.assertEqual(list(self.mem_dir.glob("INDEX.md.bak.*")), [])
        self.assertEqual(outside_idx_secret.read_text(encoding="utf-8"), outside_idx_text)

        # record_memory must also refuse when INDEX.md is a symlink
        with self.assertRaises(ValueError):
            self.engine.record_memory("new_note", "New", "Summary", "Body")
        self.assertFalse((self.mem_dir / "new_note.md").exists())
        self.assertEqual(outside_idx_secret.read_text(encoding="utf-8"), outside_idx_text)
        self.assertEqual(outside_secret.read_text(encoding="utf-8"), outside_secret_text)
        self.assertEqual(state_gemini.read_text(encoding="utf-8"), gemini_text)

    def test_search_non_empty_query_zero_match_does_not_return_project_only_docs(self) -> None:
        self.engine.record_memory(
            "proj_lodge_retry",
            "AgentLodge Worker Retry",
            "Configure exponential retry backoff for workers",
            "When AgentLodge workers fail, apply exponential retry backoff.",
            mem_type="project",
            tags=["AgentLodge", "retry"],
            scope="AgentLodge",
        )
        self.engine.record_memory(
            "proj_other_retry",
            "Other Service Retry",
            "Configure exponential retry backoff for other service",
            "When other service jobs fail, apply exponential retry backoff.",
            mem_type="project",
            tags=["other", "retry"],
            scope="other",
        )

        # Non-empty query with zero textual/BM25 match must return [] even with project filter
        self.assertEqual(
            self.engine.search(query="totally_unrelated_xyz", project="AgentLodge"),
            [],
        )
        self.assertEqual(
            self.engine.search(query="!!!", project="AgentLodge"),
            [],
        )

        # Empty query with project filter still returns project docs normally
        proj_only = self.engine.search(query="", project="AgentLodge")
        self.assertEqual([it["file"] for it in proj_only], ["proj_lodge_retry.md"])

        # Non-empty matching query with project gets project boost on top of BM25
        with_proj = self.engine.search(query="retry", project="AgentLodge")
        without_proj = self.engine.search(query="retry")
        self.assertEqual([it["file"] for it in with_proj], ["proj_lodge_retry.md"])
        lodge_no_proj = next(it for it in without_proj if it["file"] == "proj_lodge_retry.md")
        self.assertGreater(with_proj[0]["score"], lodge_no_proj["score"])

    def test_index_title_sanitization_strips_newlines_and_brackets(self) -> None:
        # 1. record_memory with CR/LF and square brackets in title
        self.engine.record_memory(
            "rule_multiline_title",
            "Fix [P0]\r\nSymlink [Leak]\nGuard",
            "Single\nline\rsummary",
            "Detailed body.",
            mem_type="feedback",
        )
        idx_lines = [
            l for l in (self.mem_dir / "INDEX.md").read_text(encoding="utf-8").splitlines()
            if l.startswith("- ")
        ]
        self.assertEqual(len(idx_lines), 1)
        m = MEMORY_LINK_RE.match(idx_lines[0])
        self.assertIsNotNone(m, f"INDEX line failed MEMORY_LINK_RE: {idx_lines[0]!r}")
        assert m is not None
        self.assertEqual(m.group(1), "Fix (P0) Symlink (Leak) Guard")
        self.assertEqual(m.group(2), "rule_multiline_title.md")
        self.assertEqual(m.group(3), "Single line summary")
        self.assertEqual(self.engine.inspect_health()["orphans"], [])

        # Idempotent re-record replaces the same line instead of duplicating
        self.engine.record_memory(
            "rule_multiline_title",
            "Updated [v2]\nTitle",
            "Updated summary",
            "Updated body.",
            mem_type="feedback",
        )
        idx_lines_after = [
            l for l in (self.mem_dir / "INDEX.md").read_text(encoding="utf-8").splitlines()
            if l.startswith("- ")
        ]
        self.assertEqual(len(idx_lines_after), 1)
        self.assertIn("[Updated (v2) Title](rule_multiline_title.md)", idx_lines_after[0])

        # 2. rebuild_index on raw disk file with multiline/bracketed frontmatter title
        self._write_raw(
            "raw_brackets.md",
            '---\nname: raw_brackets\ntitle: "Alpha [Beta]\\nGamma [Delta]"\ndescription: "Desc\\nLine 2"\ntype: reference\n---\n\nBody.\n',
        )
        res1 = self.engine.rebuild_index(dry_run=False, backup=False)
        self.assertTrue(res1["changed"])
        self.assertEqual(self.engine.inspect_health()["orphans"], [])
        rebuilt_lines = [
            l for l in (self.mem_dir / "INDEX.md").read_text(encoding="utf-8").splitlines()
            if "raw_brackets.md" in l
        ]
        self.assertEqual(len(rebuilt_lines), 1)
        m2 = MEMORY_LINK_RE.match(rebuilt_lines[0])
        self.assertIsNotNone(m2, f"rebuilt INDEX line failed MEMORY_LINK_RE: {rebuilt_lines[0]!r}")
        assert m2 is not None
        self.assertEqual(m2.group(1), "Alpha (Beta) Gamma (Delta)")

        # Second rebuild_index is strictly idempotent
        res2 = self.engine.rebuild_index(dry_run=False, backup=False)
        self.assertFalse(res2["changed"])


if __name__ == "__main__":
    unittest.main()
