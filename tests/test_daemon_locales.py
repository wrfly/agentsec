"""Tests for Daemon `/api/locales` custom language pack endpoints (`~/.agentsec/locales/*.json`).

Covers:
- `GET /api/locales` empty listing, metadata listing, `?include_messages=1`, and direct drop-in JSON files
- `PUT /api/locales/<id>` atomic creation, overwrite, partial built-in override, and nested object flattening
- `GET /api/locales/<id>` reading and 404 on missing locale
- `DELETE /api/locales/<id>` deletion and 404 on missing locale
- Security: Bearer auth required (no query token), path traversal rejection, symlink escape blocking,
  malformed JSON / non-string leaf rejection, wrong Content-Type, and >512 KiB oversized rejection
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Optional

REPO = Path(__file__).resolve().parent.parent
if str(REPO) not in sys.path:
    sys.path.insert(0, str(REPO))

from core.daemon import AgentSecDaemon, MAX_LOCALE_JSON_BYTES


def _http_req(
    url: str,
    *,
    method: str = "GET",
    token: Optional[str] = None,
    raw_body: Optional[bytes] = None,
    json_body: Any = None,
    content_type: Optional[str] = "application/json",
) -> tuple[int, dict[str, Any]]:
    data: Optional[bytes] = raw_body
    if json_body is not None:
        data = json.dumps(json_body, ensure_ascii=False).encode("utf-8")
    headers: dict[str, str] = {}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if data is not None and content_type is not None:
        headers["Content-Type"] = content_type
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            body = resp.read().decode("utf-8")
            return resp.status, json.loads(body) if body else {}
    except urllib.error.HTTPError as err:
        try:
            body = err.read().decode("utf-8", errors="replace")
            try:
                parsed = json.loads(body) if body else {}
            except ValueError:
                parsed = {"raw": body}
            return err.code, parsed
        finally:
            err.close()


class TestDaemonLocalesApi(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="agentsec-locales-test-")
        self.home = Path(self._tmp.name)
        self.daemon = AgentSecDaemon(
            self.home,
            host="127.0.0.1",
            port=0,
            enable_event_poller=False,
        )
        info = self.daemon.start(background=True)
        self.base_url = info["url"]
        self.token = self.daemon.token

    def tearDown(self) -> None:
        self.daemon.stop()
        self._tmp.cleanup()

    def test_auth_required_and_query_token_rejected(self) -> None:
        code, _ = _http_req(f"{self.base_url}/api/locales")
        self.assertEqual(code, 401)

        code, _ = _http_req(f"{self.base_url}/api/locales?token={self.token}")
        self.assertEqual(code, 401)

        code, data = _http_req(f"{self.base_url}/api/locales", token=self.token)
        self.assertEqual(code, 200)
        self.assertTrue(data["ok"])
        self.assertEqual(data["locales"], [])
        self.assertEqual(data["locales_dir"], str(self.home / "locales"))

    def test_put_get_list_delete_roundtrip_and_atomic_write(self) -> None:
        payload = {
            "name": "日本語",
            "baseLocale": "en",
            "messages": {
                "composer.send": "送信",
                "common.cancel": "キャンセル",
            },
        }
        code, saved = _http_req(
            f"{self.base_url}/api/locales/ja",
            method="PUT",
            token=self.token,
            json_body=payload,
        )
        self.assertEqual(code, 200)
        self.assertTrue(saved["ok"])
        self.assertEqual(saved["locale"]["id"], "ja")
        self.assertEqual(saved["locale"]["name"], "日本語")
        self.assertEqual(saved["locale"]["baseLocale"], "en")
        self.assertEqual(saved["locale"]["keyCount"], 2)

        # File exists and no temporary files remain
        locales_dir = self.home / "locales"
        self.assertTrue((locales_dir / "ja.json").is_file())
        self.assertEqual([p.name for p in locales_dir.iterdir()], ["ja.json"])

        # List without messages
        code, listing = _http_req(f"{self.base_url}/api/locales", token=self.token)
        self.assertEqual(code, 200)
        self.assertEqual(len(listing["locales"]), 1)
        self.assertEqual(listing["locales"][0]["id"], "ja")
        self.assertNotIn("messages", listing["locales"][0])

        # List with messages
        code, full_list = _http_req(
            f"{self.base_url}/api/locales?include_messages=1",
            token=self.token,
        )
        self.assertEqual(code, 200)
        self.assertEqual(full_list["locales"][0]["messages"]["composer.send"], "送信")

        # Read single locale
        code, item = _http_req(f"{self.base_url}/api/locales/ja", token=self.token)
        self.assertEqual(code, 200)
        self.assertEqual(item["locale"]["messages"]["common.cancel"], "キャンセル")

        # Delete locale
        code, deleted = _http_req(
            f"{self.base_url}/api/locales/ja",
            method="DELETE",
            token=self.token,
        )
        self.assertEqual(code, 200)
        self.assertTrue(deleted["ok"])
        self.assertEqual(deleted["id"], "ja")
        self.assertFalse((locales_dir / "ja.json").exists())

        # Reading or deleting missing locale returns 404
        code, _ = _http_req(f"{self.base_url}/api/locales/ja", token=self.token)
        self.assertEqual(code, 404)
        code, _ = _http_req(
            f"{self.base_url}/api/locales/ja",
            method="DELETE",
            token=self.token,
        )
        self.assertEqual(code, 404)

    def test_drop_in_file_and_builtin_override_and_nested_flattening(self) -> None:
        locales_dir = self.home / "locales"
        locales_dir.mkdir(parents=True, exist_ok=True)
        # Direct user drop-in flat + nested JSON with _meta
        (locales_dir / "de.json").write_text(
            json.dumps(
                {
                    "_meta": {"name": "Deutsch", "baseLocale": "en"},
                    "common": {"save": "Speichern"},
                    "composer.send": "Senden",
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        # Drop-in invalid JSON file must be ignored gracefully in list without breaking valid packs
        (locales_dir / "broken.json").write_text("{not valid json", encoding="utf-8")

        code, listing = _http_req(
            f"{self.base_url}/api/locales?include_messages=1",
            token=self.token,
        )
        self.assertEqual(code, 200)
        ids = [item["id"] for item in listing["locales"]]
        self.assertEqual(ids, ["de"])
        self.assertEqual(listing["locales"][0]["name"], "Deutsch")
        self.assertEqual(listing["locales"][0]["messages"]["common.save"], "Speichern")
        self.assertEqual(listing["locales"][0]["messages"]["composer.send"], "Senden")

        # Partial override of built-in `zh-CN`
        code, res = _http_req(
            f"{self.base_url}/api/locales/zh-CN",
            method="PUT",
            token=self.token,
            json_body={"composer.send": "立即发送"},
        )
        self.assertEqual(code, 200)
        self.assertEqual(res["locale"]["id"], "zh-CN")
        self.assertEqual(res["locale"]["messages"]["composer.send"], "立即发送")

    def test_path_traversal_and_symlink_escape_rejected(self) -> None:
        bad_ids = [
            "..%2Fsecret",
            "..%2F..%2Fetc%2Fpasswd",
            "foo%2Fbar",
            "foo%5Cbar",
            ".hidden",
            "-leading",
            "bad..dots",
            "space%20name",
            "a" * 65,
        ]
        for encoded in bad_ids:
            code, _ = _http_req(f"{self.base_url}/api/locales/{encoded}", token=self.token)
            self.assertEqual(code, 400, f"GET should reject {encoded}")

            code, _ = _http_req(
                f"{self.base_url}/api/locales/{encoded}",
                method="PUT",
                token=self.token,
                json_body={"messages": {"common.save": "ok"}},
            )
            self.assertEqual(code, 400, f"PUT should reject {encoded}")

            code, _ = _http_req(
                f"{self.base_url}/api/locales/{encoded}",
                method="DELETE",
                token=self.token,
            )
            self.assertEqual(code, 400, f"DELETE should reject {encoded}")

        # Symlink inside locales/ pointing outside must be blocked (403) and omitted from list
        outside = self.home / "outside-secret.json"
        outside.write_text(json.dumps({"common.save": "secret"}), encoding="utf-8")
        locales_dir = self.home / "locales"
        locales_dir.mkdir(parents=True, exist_ok=True)
        os.symlink(outside, locales_dir / "sym.json")

        code, listing = _http_req(f"{self.base_url}/api/locales", token=self.token)
        self.assertEqual(code, 200)
        self.assertEqual(listing["locales"], [])

        code, _ = _http_req(f"{self.base_url}/api/locales/sym", token=self.token)
        self.assertEqual(code, 403)

        code, _ = _http_req(
            f"{self.base_url}/api/locales/sym",
            method="PUT",
            token=self.token,
            json_body={"messages": {"common.save": "overwrite"}},
        )
        self.assertEqual(code, 403)

        code, _ = _http_req(
            f"{self.base_url}/api/locales/sym",
            method="DELETE",
            token=self.token,
        )
        self.assertEqual(code, 403)
        # Outside file untouched
        self.assertEqual(json.loads(outside.read_text(encoding="utf-8"))["common.save"], "secret")

        # Non-regular file (directory named `subdir.json`) must be rejected (403) and omitted from list
        (locales_dir / "subdir.json").mkdir()
        code, listing = _http_req(f"{self.base_url}/api/locales", token=self.token)
        self.assertEqual(code, 200)
        self.assertEqual(listing["locales"], [])
        code, _ = _http_req(f"{self.base_url}/api/locales/subdir", token=self.token)
        self.assertEqual(code, 403)
        code, _ = _http_req(
            f"{self.base_url}/api/locales/subdir",
            method="PUT",
            token=self.token,
            json_body={"messages": {"common.save": "ok"}},
        )
        self.assertEqual(code, 403)
        code, _ = _http_req(
            f"{self.base_url}/api/locales/subdir",
            method="DELETE",
            token=self.token,
        )
        self.assertEqual(code, 403)

    def test_symlink_locales_directory_rejected(self) -> None:
        outside_dir = self.home / "outside-locales"
        outside_dir.mkdir(parents=True, exist_ok=True)
        (outside_dir / "ja.json").write_text(
            json.dumps({"common.save": "保存"}), encoding="utf-8"
        )
        os.symlink(outside_dir, self.home / "locales")

        code, _ = _http_req(f"{self.base_url}/api/locales", token=self.token)
        self.assertEqual(code, 403)

        code, _ = _http_req(f"{self.base_url}/api/locales/ja", token=self.token)
        self.assertEqual(code, 403)

        code, _ = _http_req(
            f"{self.base_url}/api/locales/ja",
            method="PUT",
            token=self.token,
            json_body={"messages": {"common.save": "overwrite"}},
        )
        self.assertEqual(code, 403)

        code, _ = _http_req(
            f"{self.base_url}/api/locales/ja",
            method="DELETE",
            token=self.token,
        )
        self.assertEqual(code, 403)
        self.assertEqual(
            json.loads((outside_dir / "ja.json").read_text(encoding="utf-8"))["common.save"],
            "保存",
        )

    def test_forbidden_prototype_keys_and_ids_rejected(self) -> None:
        for bad_id in ("constructor", "prototype", "__proto__"):
            code, _ = _http_req(
                f"{self.base_url}/api/locales/{bad_id}",
                method="PUT",
                token=self.token,
                json_body={"messages": {"common.save": "ok"}},
            )
            self.assertEqual(code, 400, f"PUT should reject forbidden id {bad_id}")

        bad_payloads = [
            '{"messages": {"__proto__": "evil"}}',
            '{"messages": {"constructor": "evil"}}',
            '{"messages": {"prototype": "evil"}}',
            '{"messages": {"a.__proto__.b": "evil"}}',
            '{"__proto__": {"polluted": "yes"}}',
            '{"constructor": {"prototype": {"polluted": "yes"}}}',
        ]
        for raw in bad_payloads:
            code, _ = _http_req(
                f"{self.base_url}/api/locales/ja",
                method="PUT",
                token=self.token,
                raw_body=raw.encode("utf-8"),
            )
            self.assertEqual(code, 400, f"PUT should reject payload {raw}")

    def test_invalid_json_bad_types_and_oversized_payload_rejected(self) -> None:
        # Malformed JSON -> 400
        code, _ = _http_req(
            f"{self.base_url}/api/locales/badjson",
            method="PUT",
            token=self.token,
            raw_body=b"{not valid json",
        )
        self.assertEqual(code, 400)

        # JSON array -> 400
        code, _ = _http_req(
            f"{self.base_url}/api/locales/arr",
            method="PUT",
            token=self.token,
            raw_body=b"[1, 2, 3]",
        )
        self.assertEqual(code, 400)

        # Non-string message value -> 400
        code, _ = _http_req(
            f"{self.base_url}/api/locales/badval",
            method="PUT",
            token=self.token,
            json_body={"messages": {"common.save": 42}},
        )
        self.assertEqual(code, 400)

        # Wrong Content-Type -> 415
        code, _ = _http_req(
            f"{self.base_url}/api/locales/wrongct",
            method="PUT",
            token=self.token,
            raw_body=b'{"common.save": "ok"}',
            content_type="text/plain",
        )
        self.assertEqual(code, 415)

        # Oversized payload (> MAX_LOCALE_JSON_BYTES) -> 413
        oversized = json.dumps(
            {"messages": {"common.save": "A" * (MAX_LOCALE_JSON_BYTES + 2048)}}
        ).encode("utf-8")
        code, _ = _http_req(
            f"{self.base_url}/api/locales/huge",
            method="PUT",
            token=self.token,
            raw_body=oversized,
        )
        self.assertEqual(code, 413)
        self.assertFalse((self.home / "locales" / "huge.json").exists())


if __name__ == "__main__":
    unittest.main()
