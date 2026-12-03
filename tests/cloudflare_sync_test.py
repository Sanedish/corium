"""Exercise edge unblocks with a throwaway database and stubbed Cloudflare responses."""
from contextlib import ExitStack
from io import BytesIO
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

HOME = tempfile.TemporaryDirectory(prefix="strata-edge-test-")
os.environ["STRATA_HOME"] = HOME.name
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import cloudflare
import core
import rules

core.init_db()


class CloudflareSyncTests(unittest.TestCase):
    def setUp(self):
        patches = ExitStack()
        self.addCleanup(patches.close)
        patches.enter_context(mock.patch.dict(core.CFG["cloudflare"], {"api_token": "test-only"}))
        patches.enter_context(mock.patch.object(rules, "apply", return_value={}))
        patches.enter_context(mock.patch.object(core, "mounts"))
        patches.enter_context(mock.patch.object(cloudflare, "zone_id", return_value="zone"))
        patches.enter_context(mock.patch.object(cloudflare, "account_id", return_value="account"))
        patches.enter_context(mock.patch.object(cloudflare.time, "sleep"))
        db = core.connect()
        try:
            with db:
                db.execute("DELETE FROM blacklist")
                db.execute("DELETE FROM meta WHERE k IN ('cf_sync', 'cf_unblock_revision', 'cf_edge_enabled')")
        finally:
            db.close()

    def add_ip(self, value, scope="both"):
        return rules.save_bl("test", {"kind": "ip", "value": value, "scope": scope})["result"]

    def test_unblock_retries_after_cloudflare_rate_limit(self):
        bid = self.add_ip("203.0.113.7")
        self.add_ip("203.0.113.8")
        rules.toggle_bl("test", bid, False)
        self.assertTrue(rules.state()["edge"]["unblock_pending"])
        active = {"203.0.113.7", "203.0.113.8"}
        writes = []

        def api(method, path, body=None):
            if path.endswith("/rules/lists"):
                return {"result": [{"name": cloudflare.LIST_NAME, "id": "list", "num_items": len(active)}]}
            if path.endswith("/items"):
                writes.append({row["ip"] for row in body})
                if len(writes) == 1:
                    raise cloudflare.CFError(429, "another list operation is pending")
                return {"result": {"operation_id": "operation"}}
            if path.endswith("/bulk_operations/operation"):
                active.intersection_update(writes[-1])
                return {"result": {"status": "completed"}}
            if method == "GET" and path.endswith("/entrypoint"):
                return {"result": {"id": "ruleset", "rules": [{"ref": cloudflare.REF_BLOCK, "id": "block"}]}}
            self.assertEqual((method, path), ("PATCH", "/zones/zone/rulesets/ruleset/rules/block"))
            self.assertIn("$" + cloudflare.LIST_NAME, body["expression"])
            return {"result": {}}

        class Finished(Exception):
            pass

        def wait(timeout):
            if timeout == 10:
                edge = rules.state()["edge"]
                self.assertTrue(edge["unblock_pending"])
                self.assertEqual(edge["status"], 429)
                self.assertIn("203.0.113.7", active)
                return False
            if writes:
                raise Finished
            return True

        with (mock.patch.object(cloudflare, "call", side_effect=api),
              mock.patch.object(cloudflare, "sync_previews", return_value={}),
              mock.patch.object(cloudflare, "sync_challenge", return_value={}),
              mock.patch.object(rules.EDGE_SYNC, "wait", side_effect=wait),
              self.assertRaises(Finished)):
            cloudflare.EdgeSync().run()
        self.assertEqual(writes, [{"203.0.113.8"}, {"203.0.113.8"}])
        self.assertEqual(active, {"203.0.113.8"})
        edge = rules.state()["edge"]
        self.assertTrue(edge["ok"])
        self.assertFalse(edge["unblock_pending"])

    def test_unconfirmed_list_operation_is_an_error(self):
        with mock.patch.object(cloudflare, "call", return_value={"result": {"status": "running"}}):
            with self.assertRaises(cloudflare.CFError) as caught:
                cloudflare.wait_op("account", "operation")
        self.assertEqual(caught.exception.status, 408)

    def test_last_unblock_clears_list_and_removes_managed_rule(self):
        bid = self.add_ip("203.0.113.7")
        rules.toggle_bl("test", bid, False)
        with mock.patch.object(cloudflare, "call", side_effect=[
            {"result": [{"name": cloudflare.LIST_NAME, "id": "list", "num_items": 1}]},
            {"result": {"operation_id": "operation"}},
            {"result": {"status": "completed"}},
            {"result": {"id": "ruleset", "rules": [
                {"ref": cloudflare.REF_BLOCK, "id": "block"}, {"ref": "unrelated", "id": "keep"},
            ]}},
            {"result": {}},
        ]) as api:
            result = cloudflare.sync()
        self.assertEqual(result["unblock_revision"], 1)
        self.assertEqual(result["ips"], 0)
        self.assertEqual(api.call_args_list[1], mock.call("PUT", "/accounts/account/rules/lists/list/items", []))
        self.assertEqual(api.call_args_list[-1], mock.call("DELETE", "/zones/zone/rulesets/ruleset/rules/block"))

    def test_unblock_updates_managed_waf_rule_when_list_quota_is_full(self):
        bid = self.add_ip("203.0.113.7")
        self.add_ip("203.0.113.8")
        rules.toggle_bl("test", bid, False)
        list_path = "/accounts/account/rules/lists"
        rule_path = "/zones/zone/rulesets/ruleset/rules/block"
        with mock.patch.object(cloudflare, "call", side_effect=[
            {"result": [{"name": "unrelated", "id": "keep", "num_items": 1}]},
            cloudflare.CFError(400, "This account is at the maximum number of lists (code 10019)", (10019,)),
            {"result": {"id": "ruleset", "rules": [
                {"ref": cloudflare.REF_BLOCK, "id": "block", "expression": "(ip.src in {203.0.113.7 203.0.113.8})"},
                {"ref": "unrelated", "id": "unrelated"},
            ]}},
            {"result": {}},
        ]) as api:
            result = cloudflare.sync()
        self.assertEqual(result["unblock_revision"], 1)
        self.assertEqual(result["ips"], 1)
        self.assertEqual([c.args[:2] for c in api.call_args_list], [
            ("GET", list_path), ("POST", list_path),
            ("GET", "/zones/zone/rulesets/phases/http_request_firewall_custom/entrypoint"),
            ("PATCH", rule_path),
        ])
        self.assertEqual(api.call_args.args[2]["expression"], "(ip.src in {203.0.113.8})")

    def test_list_quota_error_exposes_cloudflare_code(self):
        error = cloudflare.urllib.error.HTTPError(
            cloudflare.API, 400, "Bad Request", None,
            BytesIO(b'{"success":false,"errors":[{"code":10019,"message":"List quota reached"}]}'),
        )
        with (mock.patch.object(cloudflare.urllib.request, "urlopen", side_effect=error),
              self.assertRaises(cloudflare.CFError) as caught):
            cloudflare.call("POST", "/accounts/account/rules/lists", {})
        self.assertEqual(caught.exception.status, 400)
        self.assertEqual(caught.exception.codes, (10019,))

    def test_inline_ip_overflow_leaves_existing_edge_rule_untouched(self):
        entries = [
            {"enabled": 1, "scope": "both", "action": "block", "kind": "ip", "value": "2001:db8::%x" % i}
            for i in range(400)
        ]
        with (mock.patch.object(rules, "load", return_value={"blacklist": entries}),
              mock.patch.object(cloudflare, "call", side_effect=[
                  {"result": []},
                  cloudflare.CFError(400, "List quota reached", (10019,)),
              ]) as api,
              self.assertRaisesRegex(cloudflare.CFError, "exceed the inline WAF rule limit")):
            cloudflare.sync()
        self.assertEqual(api.call_count, 2)

    def test_last_inline_unblock_removes_managed_rule_without_list_writes(self):
        bid = self.add_ip("203.0.113.7")
        rules.toggle_bl("test", bid, False)
        with mock.patch.object(cloudflare, "call", side_effect=[
            {"result": [{"name": "unrelated", "id": "keep", "num_items": 1}]},
            {"result": {"id": "ruleset", "rules": [
                {"ref": cloudflare.REF_BLOCK, "id": "block", "expression": "(ip.src in {203.0.113.7})"},
            ]}},
            {"result": {}},
        ]) as api:
            result = cloudflare.sync()
        self.assertEqual(result["unblock_revision"], 1)
        self.assertEqual(result["ips"], 0)
        self.assertEqual([c.args[0] for c in api.call_args_list], ["GET", "GET", "DELETE"])
        self.assertEqual(api.call_args, mock.call("DELETE", "/zones/zone/rulesets/ruleset/rules/block"))

    def test_origin_only_unblock_does_not_wait_for_edge(self):
        bid = self.add_ip("203.0.113.7", scope="origin")
        rules.toggle_bl("test", bid, False)
        self.assertFalse(rules.state()["edge"]["unblock_pending"])


if __name__ == "__main__":
    unittest.main()
