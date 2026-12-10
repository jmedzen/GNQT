"""專案（存在伺服器上）、背景查詢、經文庫搜尋、Word 匯出的測試。"""
import io
import json
import os
import shutil
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
import zipfile
from xml.dom import minidom

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

import gnqt_export  # noqa: E402
from gnqt_backends import MockBackend  # noqa: E402
from gnqt_library import Library  # noqa: E402
from gnqt_projects import ProjectError, Projects, render_prompt  # noqa: E402
from server import JobManager, make_server  # noqa: E402


def state(*texts, **extra):
    st = {"title": "心經", "notebookId": "nb1", "promptTemplate": "{segment}",
          "segments": [{"id": "s%d" % i, "text": t, "answer": "", "status": "idle"} for i, t in enumerate(texts)]}
    st.update(extra)
    return st


class ProjectsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.jobs = JobManager(MockBackend(delay=0), 2)
        self.pr = Projects(os.path.join(self.tmp, "projects"), self.jobs)
        self.pr.retry_wait = 0.05

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def run_all(self, pid, ids):
        self.pr.start_run(pid, ids, lambda n: None, "test")
        self.pr.wait(pid)
        return self.pr.get(pid)

    def test_create_list_save_conflict(self):
        p = self.pr.create(state("一", "二"))
        self.assertEqual(p["rev"], 1)
        self.assertEqual([x["title"] for x in self.pr.list()], ["心經"])
        out = self.pr.save(p["id"], state("一", "二", title="心經講記"), 1, p["seg_rev"])
        self.assertEqual(out["rev"], 2)
        self.assertNotIn("segments", out)
        # 用舊版本存：衝突，並帶回最新內容
        with self.assertRaises(ProjectError) as cm:
            self.pr.save(p["id"], state("改"), 1, p["seg_rev"])
        self.assertEqual(cm.exception.status, 409)
        self.assertEqual(cm.exception.extra["project"]["state"]["title"], "心經講記")
        # 內部欄位不會存進去
        self.pr.save(p["id"], dict(state("一"), projectId="x", run={"status": "running"}), 2, p["seg_rev"])
        self.assertNotIn("projectId", self.pr.get(p["id"])["state"])
        self.assertNotIn("run", self.pr.get(p["id"])["state"])

    def test_bad_ids_and_format(self):
        for bad in ("../x", "", "a/b"):
            with self.assertRaises(ProjectError):
                self.pr.get(bad)
        with self.assertRaises(ProjectError):
            self.pr.create({"segments": "nope"})

    def test_background_run_with_retry_and_failure(self):
        p = self.pr.create(state("如是我聞", "#RATE 一時", "#FAIL 佛在"))
        done = self.run_all(p["id"], ["s0", "s1", "s2"])
        run = done["run"]
        self.assertEqual(run["status"], "done")
        self.assertEqual((run["total"], run["done"], run["failed"]), (3, 3, 1))
        segs = done["state"]["segments"]
        self.assertTrue(segs[0]["answer"])
        self.assertTrue(segs[1]["answer"], "rate-limited segment retried and answered")
        self.assertEqual(segs[1]["answeredText"], "#RATE 一時")
        self.assertEqual(segs[2]["status"], "error")
        self.assertIn("查詢失敗", segs[2]["error"])
        self.assertGreater(done["seg_rev"], p["seg_rev"])

    def test_client_save_cannot_overwrite_answers(self):
        p = self.pr.create(state("一", "二"))
        done = self.run_all(p["id"], ["s0", "s1"])
        # 還拿著舊段落的網頁存檔：段落以伺服器為準，其他欄位照存
        out = self.pr.save(p["id"], state("一", "二", title="新標題"), done["rev"], p["seg_rev"])
        self.assertEqual([s["answer"] != "" for s in out["segments"]], [True, True])
        got = self.pr.get(p["id"])
        self.assertEqual(got["state"]["title"], "新標題")
        self.assertTrue(got["state"]["segments"][0]["answer"])
        # 拿最新 seg_rev 的網頁可以改段落
        out = self.pr.save(p["id"], state("只剩一段"), got["rev"], got["seg_rev"])
        self.assertNotIn("segments", out)
        self.assertEqual(len(self.pr.get(p["id"])["state"]["segments"]), 1)

    def test_continue_conversation(self):
        p = self.pr.create(state("一", "二", "三", continueConversation=True, concurrency="3"))
        segs = self.run_all(p["id"], ["s0", "s1", "s2"])["state"]["segments"]
        for i, s in enumerate(segs):
            self.assertIn("第 %d 輪" % (i + 1), s["answer"])
        self.assertEqual(len({s["conversationId"] for s in segs}), 1)

    def test_stop_and_three_failures_pause(self):
        self.jobs.backend.delay = 0.1
        p = self.pr.create(state(*["段%d" % i for i in range(8)]))
        self.pr.start_run(p["id"], ["s%d" % i for i in range(8)], lambda n: None)
        time.sleep(0.15)
        self.assertEqual(self.pr.stop_run(p["id"])["status"], "stopping")
        self.pr.wait(p["id"])
        run = self.pr.get(p["id"])["run"]
        self.assertEqual(run["status"], "stopped")
        self.assertLess(run["done"], 8)
        self.jobs.backend.delay = 0
        p2 = self.pr.create(state(*["#FAIL %d" % i for i in range(6)]))
        run = self.run_all(p2["id"], ["s%d" % i for i in range(6)])["run"]
        self.assertEqual(run["status"], "stopped")
        self.assertEqual(run["failed"], 3)
        self.assertIn("連續 3 段失敗", run["message"])

    def test_run_checks(self):
        p = self.pr.create(state("一", notebookId=""))
        with self.assertRaises(ProjectError):
            self.pr.start_run(p["id"], ["s0"], lambda n: None)
        p = self.pr.create(state("一"))
        with self.assertRaises(ProjectError):
            self.pr.start_run(p["id"], ["nope"], lambda n: None)
        self.jobs.backend.delay = 0.2
        self.pr.start_run(p["id"], ["s0"], lambda n: None)
        with self.assertRaises(ProjectError) as cm:
            self.pr.start_run(p["id"], ["s0"], lambda n: None)
        self.assertEqual(cm.exception.status, 409)
        with self.assertRaises(ProjectError):
            self.pr.delete(p["id"])
        self.pr.wait(p["id"])
        self.pr.delete(p["id"])
        with self.assertRaises(ProjectError):
            self.pr.get(p["id"])

    def test_recover_after_restart(self):
        p = self.pr.create(state("一"))
        raw = self.pr.get(p["id"])
        raw["run"] = {"status": "running", "total": 1, "done": 0}
        raw["state"]["segments"][0]["status"] = "running"
        with open(os.path.join(self.pr.root, p["id"] + ".json"), "w", encoding="utf-8") as f:
            json.dump(raw, f)
        again = Projects(self.pr.root, self.jobs).get(p["id"])
        self.assertEqual(again["run"]["status"], "interrupted")
        self.assertEqual(again["state"]["segments"][0]["status"], "idle")

    def test_render_prompt_heading(self):
        st = state("色即是空")
        st["segments"][0]["heading"] = [{"level": 1, "text": "卷上"}, {"level": 2, "text": "序品第一"}]
        self.assertEqual(render_prompt("{heading}｜{segment}｜{index}/{total}", st, 0), "卷上 序品第一｜色即是空｜1/1")

    def test_unwritable_dir(self):
        blocker = os.path.join(self.tmp, "file")
        open(blocker, "w").close()
        pr = Projects(os.path.join(blocker, "projects"), self.jobs)
        self.assertTrue(pr.error)
        with self.assertRaises(ProjectError) as cm:
            pr.list()
        self.assertEqual(cm.exception.status, 503)


class SearchExportTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.lib = Library(os.path.join(self.tmp, "library"))
        self.lib.create("般若波羅蜜多心經", "般若部", "觀自在菩薩，行深般若波羅蜜多時。\n色即是空，空即是色。色即\n是空。", "經")
        self.lib.create("金剛經", "般若部", "如是我聞。凡所有相，皆是虛妄。", "經")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_search(self):
        r = self.lib.search("色即是空")
        self.assertEqual(r["total_items"], 1)
        self.assertEqual(r["results"][0]["count"], 2, "match across a line break")
        sn = r["results"][0]["snippets"][0]
        self.assertEqual(sn["match"], "色即是空")
        self.assertEqual(self.lib.search("是")["total_items"], 2)
        self.assertTrue(self.lib.search("金剛")["results"][0]["title_hit"])
        self.assertEqual(self.lib.search("虚妄", ["虛妄"])["total_items"], 1, "variants searched too")
        self.assertEqual(self.lib.search("沒有這個詞")["total_items"], 0)

    def test_docx_is_valid(self):
        md = "# 心經講記\n\n## 卷上\n\n### 序品第一\n\n> 觀自在菩薩\n> 行深般若\n\n解說 **重點** <&>\n第二行\n"
        data = gnqt_export.markdown_to_docx(md, "心經講記", "t")
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            names = z.namelist()
            for n in ("[Content_Types].xml", "word/document.xml", "word/styles.xml", "_rels/.rels"):
                self.assertIn(n, names)
            for n in names:
                if n.endswith(".xml") or n.endswith(".rels"):
                    minidom.parseString(z.read(n))
            doc = z.read("word/document.xml").decode("utf-8")
        self.assertIn("Heading1", doc)
        self.assertIn("Quote", doc)
        self.assertIn("&lt;&amp;&gt;", doc)
        self.assertIn("<w:b/>", doc)

    def test_convert_and_filename(self):
        self.assertEqual(gnqt_export.convert("原樣", ""), "原樣")
        if gnqt_export.opencc_available():
            self.assertEqual(gnqt_export.convert("般若波羅蜜多心經", "s"), "般若波罗蜜多心经")
            self.assertEqual(gnqt_export.convert("观自在菩萨", "t"), "觀自在菩薩")
            self.assertIn("虛妄", gnqt_export.search_variants("虚妄"))
        else:
            with self.assertRaises(RuntimeError):
                gnqt_export.convert("般若", "s")
            self.assertEqual(gnqt_export.search_variants("虚妄"), [])
        self.assertEqual(gnqt_export.safe_filename('a/b:c', ".docx"), "a_b_c.docx")
        self.assertEqual(gnqt_export.safe_filename("", ".docx"), "經文解說.docx")


class ProjectApiTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp()
        cls.srv = make_server(MockBackend(delay=0), "127.0.0.1", 0, library_dir=os.path.join(cls.tmp, "library"))
        cls.base = "http://127.0.0.1:%d" % cls.srv.server_address[1]
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def req(self, path, body=None, headers=None):
        h = {"Content-Type": "application/json"}
        h.update(headers or {})
        r = urllib.request.Request(self.base + path, data=None if body is None else json.dumps(body).encode(), headers=h)
        try:
            with urllib.request.urlopen(r) as resp:
                return resp.status, resp.read(), resp.headers
        except urllib.error.HTTPError as e:
            return e.code, e.read(), e.headers

    def test_projects_api(self):
        self.assertTrue(os.path.isdir(os.path.join(self.tmp, "projects")), "default dir next to library")
        st, body, _ = self.req("/api/projects", {"state": state("一", "二")})
        self.assertEqual(st, 201)
        p = json.loads(body)
        st, body, _ = self.req("/api/projects/" + p["id"], {"state": state("一", "二"), "base_rev": 0, "seg_rev": 1})
        self.assertEqual(st, 409)
        self.assertEqual(json.loads(body)["project"]["id"], p["id"])
        st, body, _ = self.req("/api/projects/" + p["id"] + "/run", {"ids": ["s0", "s1"]})
        self.assertEqual(st, 202, body)
        for _ in range(200):
            got = json.loads(self.req("/api/projects/" + p["id"])[1])
            if got["run"]["status"] == "done":
                break
            time.sleep(0.02)
        self.assertEqual(got["run"]["done"], 2)
        self.assertTrue(all(s["answer"] for s in got["state"]["segments"]))
        st, body, _ = self.req("/api/projects")
        self.assertEqual(json.loads(body)["projects"][0]["done"], 2)
        # 不同來源的網站不能寫
        st, _, _ = self.req("/api/projects", {"state": state("x")}, {"Origin": "https://evil.example"})
        self.assertEqual(st, 403)
        self.assertEqual(self.req("/api/projects/" + p["id"] + "/delete", {})[0], 200)
        self.assertEqual(self.req("/api/projects/" + p["id"])[0], 404)

    def test_export_and_search_api(self):
        st, body, h = self.req("/api/export/docx", {"markdown": "# 題\n\n內文", "title": "心經/講記"})
        self.assertEqual(st, 200)
        self.assertIn("wordprocessingml", h["Content-Type"])
        self.assertIn("filename*=UTF-8''", h["Content-Disposition"])
        zipfile.ZipFile(io.BytesIO(body)).testzip()
        st, body, _ = self.req("/api/convert", {"text": "般若", "to": "s"})
        self.assertEqual(st, 200 if gnqt_export.opencc_available() else 501)
        st, body, _ = self.req("/api/library/search?q=" + urllib.request.quote("般若"))
        self.assertEqual(st, 200)
        self.assertEqual(json.loads(body)["total_items"], 0)
        cfg = json.loads(self.req("/api/config")[1])
        self.assertEqual(cfg["convert"], gnqt_export.opencc_available())


if __name__ == "__main__":
    unittest.main()
