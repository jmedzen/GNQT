"""經文庫的測試。執行：python3 -m unittest discover -s tests -v"""
import json
import os
import shutil
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from gnqt_library import Library, LibraryError, clean_folder, decode_text, guess_type  # noqa: E402

HEART = "觀自在菩薩，行深般若波羅蜜多時，照見五蘊皆空，度一切苦厄。舍利子，色不異空，空不異色。"


class DecodeTest(unittest.TestCase):
    def test_encodings(self):
        self.assertEqual(decode_text(HEART.encode("utf-8")), (HEART, "utf-8"))
        self.assertEqual(decode_text(b"\xef\xbb\xbf" + HEART.encode("utf-8"))[0], HEART)
        self.assertEqual(decode_text(HEART.encode("utf-16")), (HEART, "utf-16"))
        self.assertEqual(decode_text(HEART.encode("big5")), (HEART, "big5"))
        simp = "观自在菩萨，行深般若波罗蜜多时，照见五蕴皆空，度一切苦厄。舍利子，色不异空。"
        self.assertEqual(decode_text(simp.encode("gb18030")), (simp, "gb18030"))

    def test_helpers(self):
        self.assertEqual(clean_folder(" 般若部 / ../ 小品//"), "般若部/小品")
        self.assertEqual(clean_folder("..\\..\\etc"), "etc")
        self.assertEqual(guess_type("般若波羅蜜多心經"), "經")
        self.assertEqual(guess_type("大智度論"), "論")
        self.assertEqual(guess_type("四分律"), "律")
        self.assertEqual(guess_type("心經講記"), "疏")
        self.assertEqual(guess_type("序"), "其他")


class LibraryTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.lib = Library(self.dir)

    def tearDown(self):
        shutil.rmtree(self.dir)

    def add(self, path, text=HEART, **kw):
        return self.lib.add(path, text.encode("utf-8"), **kw)

    def titles(self):
        return [(i["folder"], i["title"]) for i in self.lib.list()]

    def test_add_keeps_folders_and_order(self):
        self.add("般若部/心經.txt")
        self.add("華嚴部/普賢行願品.txt")
        self.add("般若部/金剛經.md")
        self.add("序.txt", "序文")
        self.assertEqual(self.titles(), [("般若部", "心經"), ("般若部", "金剛經"),
                                         ("華嚴部", "普賢行願品"), ("", "序")])
        it = self.lib.list()[0]
        self.assertEqual((it["type"], it["filename"], it["chars"]), ("經", "心經.txt", len(HEART) + 1))
        self.assertEqual(self.lib.get(it["id"])["text"], HEART + "\n")
        # 重新開啟還在
        again = Library(self.dir)
        self.assertEqual([(i["folder"], i["title"]) for i in again.list()], self.titles())
        with open(os.path.join(self.dir, "index.json"), encoding="utf-8") as f:
            self.assertEqual(json.load(f)["version"], 1)

    def test_folder_prefix_and_conflicts(self):
        r = self.add("經/心經.txt", folder_prefix="大正藏")
        self.assertEqual(r["item"]["folder"], "大正藏/經")
        self.assertEqual(self.add("經/心經.txt", "新內容", folder_prefix="大正藏")["status"], "skipped")
        r = self.add("經/心經.txt", "新內容", folder_prefix="大正藏", on_conflict="replace")
        self.assertEqual(r["status"], "replaced")
        self.assertEqual(self.lib.get(r["item"]["id"])["text"], "新內容\n")
        self.assertEqual(self.add("經/心經.txt", folder_prefix="大正藏", on_conflict="keep")["status"], "added")
        self.assertEqual(len(self.lib.list()), 2)

    def test_rejects(self):
        with self.assertRaises(LibraryError):
            self.add("a.docx")
        with self.assertRaises(LibraryError):
            self.add("a.txt", "  \n ")
        with self.assertRaises(LibraryError):
            self.lib.add("a.txt", b"\xff\xfe\x00")  # 壞掉的 UTF-16 也要能處理，不可當掉
            raise LibraryError("ok")
        with self.assertRaises(LibraryError):
            self.lib.get("../../etc/passwd")

    def test_update_delete_reorder(self):
        a = self.add("甲/一.txt")["item"]["id"]
        b = self.add("甲/二.txt")["item"]["id"]
        c = self.add("乙/三.txt")["item"]["id"]
        it = self.lib.update(a, {"title": "第一篇", "type": "論", "text": "改過\r\n的內容"})
        self.assertEqual((it["title"], it["type"], it["chars"]), ("第一篇", "論", 7))
        self.assertEqual(self.lib.get(a)["text"], "改過\n的內容\n")
        with self.assertRaises(LibraryError):
            self.lib.update(a, {"type": "小說"})
        with self.assertRaises(LibraryError):
            self.lib.update(a, {"title": " "})
        # 搬到另一個資料夾，排在那個資料夾最後
        self.lib.update(a, {"folder": "乙"})
        self.assertEqual(self.titles(), [("甲", "二"), ("乙", "三"), ("乙", "第一篇")])
        self.lib.reorder([a, c, b])
        self.assertEqual([i["id"] for i in self.lib.list()], [a, c, b])
        with self.assertRaises(LibraryError):
            self.lib.reorder([a, b])
        with self.assertRaises(LibraryError):
            self.lib.reorder([a, a, b])
        self.lib.delete(b)
        self.assertFalse(os.path.exists(os.path.join(self.dir, "texts", b + ".txt")))
        with self.assertRaises(LibraryError):
            self.lib.delete(b)

    def test_folders(self):
        self.add("般若部/心經.txt")
        self.add("般若部/小品/道行.txt")
        self.add("華嚴部/行願品.txt")
        self.assertEqual(self.lib.rename_folder("般若部", "大正藏/般若部"), 2)
        self.assertEqual(sorted({i["folder"] for i in self.lib.list()}),
                         ["大正藏/般若部", "大正藏/般若部/小品", "華嚴部"])
        self.assertEqual(self.lib.delete_folder("大正藏"), 2)
        self.assertEqual(self.titles(), [("華嚴部", "行願品")])
        with self.assertRaises(LibraryError):
            self.lib.delete_folder("")
        with self.assertRaises(LibraryError):
            self.lib.rename_folder("沒有", "x")

    def test_create(self):
        it = self.lib.create("自己貼的", "筆記", "內容", "疏")
        self.assertEqual((it["title"], it["folder"], it["type"]), ("自己貼的", "筆記", "疏"))

    def test_unwritable_dir(self):
        path = os.path.join(self.dir, "file")
        open(path, "w").close()
        lib = Library(os.path.join(path, "sub"))
        self.assertTrue(lib.error)
        with self.assertRaises(LibraryError):
            lib.list()


if __name__ == "__main__":
    unittest.main()
