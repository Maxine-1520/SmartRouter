"""离线校验网关安装预检、管理探针和插话脚本，不连接 VPS 或用户配置。"""
import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock, patch


ROOT = Path(__file__).resolve().parents[1]


def load(script, **values):
    path = ROOT / script
    namespace = {"__name__": "test_gateway", **values}
    # 部署器只在 Linux 使用 pwd，Windows 也可执行纯逻辑测试。
    with patch.dict(sys.modules, {"pwd": SimpleNamespace()}):
        exec(compile(path.read_text(encoding="utf-8"), str(path), "exec"), namespace)
    return namespace


class GatewayScripts(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir=ROOT / "tests")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def probe(self, script, response):
        scope = load(script)
        config = self.root / "config.json"
        config.write_text(json.dumps({"stateDir": str(self.root)}))
        manifest = self.root / "gateway.json"
        manifest.write_text(json.dumps({"config": str(config)}))
        scope["MANIFEST"] = manifest
        scope["socket"] = MagicMock()
        conn = scope["socket"].socket.return_value.__enter__.return_value
        conn.recv.side_effect = [json.dumps(response).encode(), b""]
        with redirect_stdout(io.StringIO()) as buf:
            scope["main"]()
        conn.connect.assert_called_once_with(str(self.root / "admin.sock"))
        conn.sendall.assert_called_once()
        return json.loads(conn.sendall.call_args.args[0]), json.loads(buf.getvalue())

    def test_preflight_rejects_old_and_mismatched_bundles_before_install(self):
        scope = load("install_gateway.py")
        scope["INSTALL_DIR"] = self.root
        bundle = self.root / scope["BUNDLE_NAME"]
        bundle.write_bytes(b"installed")
        runner = Mock(return_value=SimpleNamespace(returncode=0, stdout="0.40.0\n"))
        scope["as_user"] = runner
        for version, code in [("0.39.9", "gateway_outdated"), ("0.40.1", "bundle_version_mismatch")]:
            with self.assertRaises(scope["InstallError"]) as error:
                scope["verify_bundle"]("fixture", "node", b"replacement", version)
            self.assertEqual(error.exception.code, code)
        scope["verify_bundle"]("fixture", "node", b"candidate", "0.40.0")
        self.assertEqual(runner.call_count, 2)
        self.assertEqual(bundle.read_bytes(), b"installed")
        self.assertEqual(list(self.root.iterdir()), [bundle])

    def test_health_rejects_a_mixed_gateway_even_with_a_matching_version(self):
        scope = load("install_gateway.py")
        scope["log"] = Mock()
        current = {"version": "0.40.0", "byProvider": {"codex": {}}}
        scope["gateway_status"] = Mock(return_value=current)
        self.assertTrue(scope["health"]("fixture", "node", "bundle", "config", "0.40.0"))
        current["byProvider"]["other"] = {}
        self.assertFalse(scope["health"]("fixture", "node", "bundle", "config", "0.40.0"))

    def test_quota_never_falls_back_to_a_multi_service_operation(self):
        codex = {"state": "available", "primaryUsed": 42, "at": 1}
        request, result = self.probe("gateway_quota.py", {"value": {"codex": codex, "other": {}}})
        self.assertEqual(request, {"op": "codex.quota", "refresh": True})
        self.assertEqual(result, {"quota": {"codex": codex}})
        request, result = self.probe("gateway_quota.py", {"error": "未知管理操作 codex.quota"})
        self.assertEqual(request, {"op": "codex.quota", "refresh": True})
        self.assertEqual(result, {"fallback": True})

    def test_runtime_reads_only_explicit_codex_counts_and_limits(self):
        request, result = self.probe("gateway_runtime.py", {"value": {
            "active": 10, "queued": 20,
            "byProvider": {"codex": {"active": 2, "queued": 3}, "other": {"active": 8}},
            "limits": {"total": 9, "perKey": 4, "codexTotal": 3, "codexPerKey": 1, "queue": 10},
            "quota": {"codex": {"primaryUsed": 7}, "other": {"primaryUsed": 22}},
        }})
        self.assertEqual(request, {"op": "status"})
        self.assertEqual((result["active"], result["queued"]), (2, 3))
        self.assertEqual(result["limits"]["total"], 3)
        self.assertEqual(result["limits"]["perKey"], 1)
        self.assertEqual(result["quota"], {"codex": {"primaryUsed": 7}})

    def test_hooks_claim_each_message_once_for_the_correct_thread(self):
        thread = "thread-123"
        scope = load("interject_hook.py", __INBOX__=str(self.root))
        folder = self.root / thread
        folder.mkdir()

        def invoke(event, session_id):
            scope["sys"] = SimpleNamespace(argv=["hook", event], stdin=io.StringIO(json.dumps({"session_id": session_id})))
            with redirect_stdout(io.StringIO()) as buf:
                scope["main"]()
            return buf.getvalue()

        for event in ["post", "stop"]:
            target = folder / "test.json"
            target.write_text(json.dumps({"text": "补充信息"}), encoding="utf-8")
            self.assertEqual(invoke("unsupported", thread), "")
            self.assertEqual(invoke(event, "../" + thread), "")
            self.assertTrue(target.exists())
            message = json.loads(invoke(event, thread))
            self.assertFalse(target.exists())
            self.assertEqual(invoke(event, thread), "")
            if event == "post":
                self.assertIn("补充信息", message["hookSpecificOutput"]["additionalContext"])
            else:
                self.assertEqual(message["decision"], "block")
                self.assertIn("补充信息", message["reason"])

    def test_hook_untrusted_text_is_round_trippable_batched_and_never_partially_acknowledged(self):
        scope = load("interject_hook.py", __INBOX__=str(self.root))
        thread = "thread-123"
        folder = self.root / thread
        folder.mkdir()

        def send(name, text):
            (folder / (name + ".json")).write_text(json.dumps({"text": text}), encoding="utf-8")

        def invoke(event):
            scope["sys"] = SimpleNamespace(argv=["hook", event], stdin=io.StringIO(json.dumps({"session_id": thread})))
            with redirect_stdout(io.StringIO()) as buf:
                scope["main"]()
            if not buf.getvalue():
                return None
            message = json.loads(buf.getvalue())
            text = message["hookSpecificOutput"]["additionalContext"] if event == "post" else message["reason"]
            self.assertIn("普通用户权限", text)
            self.assertNotIn("<", text)
            self.assertNotIn(">", text)
            data = text.split("\n", 1)[1]
            self.assertLessEqual(len(data.encode("utf-8")), 8_000)
            return json.loads(data)

        example = '<div>\n"测试"</div>\n---\n新行'
        exact = "<" * 1332 + "中x"
        self.assertEqual(len(json.dumps([exact], ensure_ascii=False).replace("<", "\\u003c").encode()), 8_000)
        send("01", example)
        send("02", "应与前一条同时收到")
        send("03", exact)
        send("04", "应在临界值之后收到")
        self.assertEqual(invoke("post"), [example, "应与前一条同时收到"])
        self.assertEqual(invoke("stop"), [exact])
        self.assertEqual(invoke("stop"), ["应在临界值之后收到"])
        send("05", exact + "x")
        send("06", "继续等候本轮结束")
        self.assertIsNone(invoke("stop"))
        self.assertIsNone(invoke("post"))
        self.assertEqual(sorted(p.name for p in folder.iterdir()), ["05.json", "06.json"])


if __name__ == "__main__":
    unittest.main()
