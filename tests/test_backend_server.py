"""執行：python3 -m unittest discover -s tests -v （在專案根目錄）"""
import base64
import json
import os
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
os.environ["GNQT_QUIET"] = "1"

from gnqt_backends import BackendError, MockBackend, NlmBackend, _extract_json  # noqa: E402
from server import make_server  # noqa: E402

FAKE_NLM = os.path.join(ROOT, "tests", "fake_nlm.py")


class NlmBackendTest(unittest.TestCase):
    def setUp(self):
        self.log = tempfile.NamedTemporaryFile(delete=False, suffix=".log").name
        os.environ["FAKE_NLM_LOG"] = self.log
        os.environ["FAKE_NLM_MODE"] = "ok"
        self.b = NlmBackend(nlm_bin=FAKE_NLM, timeout=60)

    def tearDown(self):
        os.unlink(self.log)

    def calls(self):
        with open(self.log, encoding="utf-8") as f:
            return [json.loads(l) for l in f if l.strip()]

    def test_list(self):
        self.assertEqual(self.b.list_notebooks(), [{"id": "nb-1", "title": "心經講義", "source_count": 2}])
        self.assertEqual(self.calls()[0], ["notebook", "list", "--json"])

    def test_query_new_conversation(self):
        r = self.b.query("nb-1", "請解釋：色即是空")
        self.assertEqual(r, {"answer": "回答：請解釋：色即是空 [1]", "conversation_id": "conv-new"})
        self.assertEqual(self.calls()[0],
                         ["notebook", "query", "nb-1", "請解釋：色即是空", "--json", "--timeout", "60",
                          "--new-conversation"])

    def test_query_continue_and_profile(self):
        b = NlmBackend(nlm_bin=FAKE_NLM, profile="work", timeout=60)
        r = b.query("nb-1", "Q", conversation_id="abc", new_conversation=False)
        self.assertEqual(r["conversation_id"], "conv-existing")
        self.assertEqual(self.calls()[0][-4:], ["--conversation-id", "abc", "--profile", "work"])

    def test_auth_error(self):
        os.environ["FAKE_NLM_MODE"] = "auth"
        with self.assertRaises(BackendError) as cm:
            self.b.query("nb-1", "Q")
        self.assertIn("nlm login", cm.exception.message)
        self.assertTrue(cm.exception.hint)

    def test_noise_before_json(self):
        os.environ["FAKE_NLM_MODE"] = "noise"
        self.assertTrue(self.b.query("nb-1", "Q")["answer"].startswith("回答"))

    def test_garbage(self):
        os.environ["FAKE_NLM_MODE"] = "garbage"
        with self.assertRaises(BackendError):
            self.b.query("nb-1", "Q")

    def test_missing_binary(self):
        with self.assertRaises(BackendError):
            NlmBackend(nlm_bin="/nonexistent/nlm").query("nb", "Q")

    def test_empty_inputs(self):
        with self.assertRaises(BackendError):
            self.b.query("", "Q")
        with self.assertRaises(BackendError):
            self.b.query("nb", "  ")

    def test_check_login(self):
        self.assertTrue(self.b.check_login()["ok"])
        os.environ["FAKE_NLM_MODE"] = "auth"
        r = self.b.check_login()
        self.assertFalse(r["ok"])
        self.assertIn("expired", r["output"])
        self.assertFalse(NlmBackend(nlm_bin="/nonexistent/nlm").check_login()["ok"])

    def test_extract_json(self):
        self.assertEqual(_extract_json('note\n{"a": 1}\n'), {"a": 1})
        self.assertEqual(_extract_json('[1, 2]'), [1, 2])


def _basic(pw):
    return "Basic " + base64.b64encode(("any:" + pw).encode("utf-8")).decode()


class _ServerBase(unittest.TestCase):
    server_kwargs = {}

    @classmethod
    def setUpClass(cls):
        cls.srv = make_server(MockBackend(delay=0), "127.0.0.1", 0, **cls.server_kwargs)
        cls.base = "http://127.0.0.1:%d" % cls.srv.server_address[1]
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()

    def req(self, path, body=None, headers=None, pw=None):
        data = None if body is None else json.dumps(body).encode("utf-8")
        h = {"Content-Type": "application/json"}
        if pw is not None:
            h["Authorization"] = _basic(pw)
        h.update(headers or {})
        r = urllib.request.Request(self.base + path, data=data, headers=h)
        try:
            with urllib.request.urlopen(r) as resp:
                return resp.status, resp.read(), resp.headers
        except urllib.error.HTTPError as e:
            return e.code, e.read(), e.headers

    def query(self, body, headers=None, pw=None):
        """送出查詢並輪詢到結束，回傳最後的工作內容。"""
        status, raw, _ = self.req("/api/query", body, headers, pw)
        self.assertEqual(status, 202, raw)
        job = json.loads(raw)
        for _ in range(200):
            if job["status"] in ("done", "error"):
                return job
            time.sleep(0.02)
            status, raw, _ = self.req("/api/jobs/" + job["id"], pw=pw)
            self.assertEqual(status, 200)
            job = json.loads(raw)
        self.fail("job did not finish")


class ServerTest(_ServerBase):
    server_kwargs = {"password": "蓮花-secret"}

    def test_static_open_without_password(self):
        for path in ("/", "/app.js", "/core.js", "/style.css"):
            status, body, _ = self.req(path)
            self.assertEqual(status, 200, path)
            self.assertTrue(body)
        self.assertEqual(self.req("/../server.py")[0], 404)
        self.assertEqual(self.req("/tests/fake_nlm.py")[0], 404)

    def test_config_and_notebooks(self):
        status, body, _ = self.req("/api/config")
        cfg = json.loads(body)
        self.assertEqual(cfg["backend"], "mock")
        self.assertTrue(cfg["admin_enabled"])
        status, body, _ = self.req("/api/notebooks")
        self.assertEqual(len(json.loads(body)["notebooks"]), 2)

    def test_query_jobs(self):
        d = self.query({"notebook_id": "nb", "prompt": "色即是空"})
        self.assertEqual(d["status"], "done")
        self.assertIn("色即是空", d["answer"])
        cid = d["conversation_id"]
        d2 = self.query({"notebook_id": "nb", "prompt": "第二問", "conversation_id": cid, "new_conversation": False})
        self.assertEqual(d2["conversation_id"], cid)
        self.assertIn("第 2 輪", d2["answer"])

    def test_query_errors(self):
        d = self.query({"notebook_id": "nb", "prompt": "x #FAIL"})
        self.assertEqual(d["status"], "error")
        self.assertTrue(d["hint"])
        self.assertEqual(self.req("/api/query", {"notebook_id": "", "prompt": "x"})[0], 400)
        self.assertEqual(self.req("/api/query", {"notebook_id": "n", "prompt": " "})[0], 400)
        self.assertEqual(self.req("/api/jobs/nope")[0], 404)
        self.assertEqual(self.req("/api/nothing", {})[0], 404)

    def test_cross_site_blocked(self):
        body = {"notebook_id": "n", "prompt": "p"}
        self.assertEqual(self.req("/api/query", body, {"Origin": "https://evil.example"})[0], 403)
        self.assertEqual(self.req("/api/query", body, {"Sec-Fetch-Site": "cross-site",
                                                        "Origin": "https://evil.example"})[0], 403)

    def test_behind_cloudflare_tunnel(self):
        """Cloudflare Tunnel 把 Host 改成內部位址時，同站請求仍要能用。"""
        body = {"notebook_id": "n", "prompt": "p"}
        # 瀏覽器標了 same-origin，Host 被改成 gnqt:8590
        h = {"Origin": "https://gnqt.example.com", "Sec-Fetch-Site": "same-origin", "Host": "gnqt:8590",
             "CF-Connecting-IP": "203.0.113.9"}
        self.assertEqual(self.req("/api/query", body, h)[0], 202)
        # 沒有 Sec-Fetch-Site，但代理有帶 X-Forwarded-Host
        h = {"Origin": "https://gnqt.example.com", "Host": "gnqt:8590", "X-Forwarded-Host": "gnqt.example.com"}
        self.assertEqual(self.req("/api/query", body, h)[0], 202)
        status, raw, _ = self.req("/api/admin/jobs", pw="蓮花-secret")
        self.assertIn("203.0.113.9", [j["client"] for j in json.loads(raw)["jobs"]])

    def test_admin_requires_password(self):
        for path in ("/admin", "/admin.js", "/api/admin/status", "/api/admin/jobs"):
            status, _, headers = self.req(path)
            self.assertEqual(status, 401, path)
            self.assertIn("Basic", headers["WWW-Authenticate"])
            self.assertEqual(self.req(path, pw="wrong")[0], 401)
            self.assertEqual(self.req(path, pw="蓮花-secret")[0], 200, path)
        self.assertEqual(self.req("/api/admin/check-login", {})[0], 401)
        status, raw, _ = self.req("/api/admin/check-login", {}, pw="蓮花-secret")
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(raw)["ok"])
        status, raw, _ = self.req("/api/admin/status", pw="蓮花-secret")
        self.assertFalse(json.loads(raw)["protect_queries"])

    def test_healthz_open(self):
        self.assertEqual(self.req("/healthz")[0], 200)


class NoAdminPasswordTest(_ServerBase):
    server_kwargs = {}

    def test_admin_disabled(self):
        self.assertEqual(self.req("/")[0], 200)
        self.assertEqual(self.req("/admin")[0], 403)
        self.assertEqual(self.req("/api/admin/status", pw="")[0], 403)
        self.assertFalse(json.loads(self.req("/api/config")[1])["admin_enabled"])


class ProtectQueriesTest(_ServerBase):
    server_kwargs = {"password": "蓮花-secret", "protect_queries": True}

    def test_everything_needs_password(self):
        self.assertEqual(self.req("/")[0], 401)
        self.assertEqual(self.req("/api/notebooks", pw="wrong")[0], 401)
        self.assertEqual(self.req("/api/query", {"notebook_id": "n", "prompt": "p"})[0], 401)
        self.assertEqual(self.req("/", pw="蓮花-secret")[0], 200)
        self.assertEqual(self.query({"notebook_id": "n", "prompt": "p"}, pw="蓮花-secret")["status"], "done")
        self.assertEqual(self.req("/healthz")[0], 200)


class AllowedOriginsTest(_ServerBase):
    server_kwargs = {"allowed_origins": ["https://gnqt.example.com/"]}

    def test_allowed_origin(self):
        body = {"notebook_id": "n", "prompt": "p"}
        self.assertEqual(self.req("/api/query", body, {"Origin": "https://gnqt.example.com", "Host": "x"})[0], 202)
        self.assertEqual(self.req("/api/query", body, {"Origin": "https://other.example", "Host": "x"})[0], 403)


class StartupTest(unittest.TestCase):
    def _main(self, args, env):
        import server
        saved = dict(os.environ)
        for k in ("GNQT_PASSWORD", "GNQT_ADMIN_PASSWORD", "GNQT_PROTECT_QUERIES"):
            os.environ.pop(k, None)
        os.environ.update(env)
        try:
            return server.main(args)
        finally:
            os.environ.clear()
            os.environ.update(saved)

    def test_refuses_protect_queries_without_password(self):
        self.assertEqual(self._main(["--backend", "mock", "--host", "0.0.0.0", "--port", "0"],
                                    {"GNQT_PROTECT_QUERIES": "1"}), 2)


class LoginHintTest(unittest.TestCase):
    def test_login_hint_override(self):
        os.environ["FAKE_NLM_MODE"] = "auth"
        os.environ["GNQT_LOGIN_HINT"] = "請照 README 重新登入"
        try:
            with self.assertRaises(BackendError) as cm:
                NlmBackend(nlm_bin=FAKE_NLM).query("nb", "Q")
            self.assertEqual(cm.exception.hint, "請照 README 重新登入")
        finally:
            os.environ.pop("GNQT_LOGIN_HINT")
            os.environ["FAKE_NLM_MODE"] = "ok"


if __name__ == "__main__":
    unittest.main()
