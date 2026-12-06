"""執行：python3 -m unittest discover -s tests -v （在專案根目錄）"""
import base64
import json
import os
import sys
import tempfile
import threading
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

    def test_extract_json(self):
        self.assertEqual(_extract_json('note\n{"a": 1}\n'), {"a": 1})
        self.assertEqual(_extract_json('[1, 2]'), [1, 2])


class ServerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = make_server(MockBackend(delay=0), "127.0.0.1", 0)
        cls.base = "http://127.0.0.1:%d" % cls.srv.server_address[1]
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()

    def req(self, path, body=None, headers=None):
        data = None if body is None else json.dumps(body).encode("utf-8")
        h = {"Content-Type": "application/json"}
        h.update(headers or {})
        r = urllib.request.Request(self.base + path, data=data, headers=h)
        try:
            with urllib.request.urlopen(r) as resp:
                return resp.status, resp.read(), resp.headers
        except urllib.error.HTTPError as e:
            return e.code, e.read(), e.headers

    def test_static(self):
        for path in ("/", "/app.js", "/core.js", "/style.css"):
            status, body, _ = self.req(path)
            self.assertEqual(status, 200, path)
            self.assertTrue(body)
        self.assertEqual(self.req("/../server.py")[0], 404)
        self.assertEqual(self.req("/tests/fake_nlm.py")[0], 404)

    def test_config_and_notebooks(self):
        status, body, _ = self.req("/api/config")
        self.assertEqual(json.loads(body)["backend"], "mock")
        status, body, _ = self.req("/api/notebooks")
        self.assertEqual(len(json.loads(body)["notebooks"]), 2)

    def test_query(self):
        status, body, _ = self.req("/api/query", {"notebook_id": "nb", "prompt": "色即是空"})
        self.assertEqual(status, 200)
        d = json.loads(body)
        self.assertIn("色即是空", d["answer"])
        cid = d["conversation_id"]
        status, body, _ = self.req("/api/query", {"notebook_id": "nb", "prompt": "第二問",
                                                  "conversation_id": cid, "new_conversation": False})
        d2 = json.loads(body)
        self.assertEqual(d2["conversation_id"], cid)
        self.assertIn("第 2 輪", d2["answer"])

    def test_query_errors(self):
        status, body, _ = self.req("/api/query", {"notebook_id": "nb", "prompt": "x #FAIL"})
        self.assertEqual(status, 502)
        self.assertIn("hint", json.loads(body))
        self.assertEqual(self.req("/api/query", {"notebook_id": "", "prompt": "x"})[0], 502)
        self.assertEqual(self.req("/api/query", {"prompt": "x"}, {"Origin": "https://evil.example"})[0], 403)
        self.assertEqual(self.req("/api/nothing", {})[0], 404)


class PasswordTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = make_server(MockBackend(delay=0), "127.0.0.1", 0, password="蓮花-secret")
        cls.base = "http://127.0.0.1:%d" % cls.srv.server_address[1]
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()

    def get(self, path, pw=None, body=None):
        h = {"Content-Type": "application/json"}
        if pw is not None:
            h["Authorization"] = "Basic " + base64.b64encode(("any:" + pw).encode("utf-8")).decode()
        data = None if body is None else json.dumps(body).encode("utf-8")
        try:
            with urllib.request.urlopen(urllib.request.Request(self.base + path, data=data, headers=h)) as r:
                return r.status, r.headers
        except urllib.error.HTTPError as e:
            return e.code, e.headers

    def test_requires_password(self):
        status, headers = self.get("/")
        self.assertEqual(status, 401)
        self.assertIn("Basic", headers["WWW-Authenticate"])
        self.assertEqual(self.get("/api/notebooks", pw="wrong")[0], 401)
        self.assertEqual(self.get("/api/query", body={"notebook_id": "n", "prompt": "p"})[0], 401)

    def test_correct_password(self):
        self.assertEqual(self.get("/", pw="蓮花-secret")[0], 200)
        self.assertEqual(self.get("/api/query", pw="蓮花-secret", body={"notebook_id": "n", "prompt": "p"})[0], 200)

    def test_healthz_open(self):
        self.assertEqual(self.get("/healthz")[0], 200)


class StartupTest(unittest.TestCase):
    def test_refuses_public_bind_without_password(self):
        import server
        env = dict(os.environ)
        os.environ.pop("GNQT_PASSWORD", None)
        os.environ.pop("GNQT_ALLOW_NO_PASSWORD", None)
        try:
            self.assertEqual(server.main(["--backend", "mock", "--host", "0.0.0.0", "--port", "0"]), 2)
        finally:
            os.environ.clear()
            os.environ.update(env)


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
