"""經文庫：存放使用者上傳的經論原文，保留資料夾結構與順序。

存放方式（GNQT_LIBRARY_DIR，Docker 裡是 /data/library）：
  index.json        所有經文的資料（順序就是清單的順序）
  texts/<id>.txt    每篇經文的內容，一律存成 UTF-8、換行為 \\n

index.json 的格式：
  {"version": 1, "items": [
     {"id": "...", "title": "心經", "folder": "般若部", "type": "經",
      "filename": "心經.txt", "encoding": "utf-8", "chars": 260,
      "created_at": 1700000000.0, "updated_at": 1700000000.0}, ...]}

folder 是以「/」分隔的資料夾路徑（上傳資料夾時照原本的結構），空字串代表最上層。

只用 Python 標準函式庫，相容 Python 3.8+。
"""

from __future__ import annotations

import json
import os
import re
import secrets
import threading
import time
import unicodedata
from typing import Any, Dict, List, Optional, Tuple

ACCEPTED_EXTS = (".txt", ".md", ".markdown", ".text")
TYPES = ("經", "論", "律", "疏", "其他")
MAX_TITLE = 200
MAX_FOLDER = 500

# 佛典裡常見的字，用來判斷 Big5 / GB18030 哪一個解碼才對
_COMMON = set("佛法經論心如是我聞一時在諸菩薩不無有之也為爲於中人說言生死空色眾众衆僧比丘尼舍利子阿彌陀"
              "若波羅蜜多觀自在行深照見五蘊皆度切苦厄者所以故而其此即名乃至亦復得大"
              "世尊善男女子云何住降伏修道因緣果報智慧明了知見性相")


class LibraryError(Exception):
    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.message = message
        self.status = status


# ------------------------------------------------------------ 文字處理


def decode_text(raw: bytes) -> Tuple[str, str]:
    """把上傳的位元組轉成文字，回傳 (文字, 編碼名稱)。

    依序嘗試：有 BOM 的 UTF-8/UTF-16、UTF-8、Big5（繁體）與 GB18030（簡體），
    後兩者都解得開時，看哪一個出現較多常見佛典用字。
    """
    if raw.startswith(b"\xef\xbb\xbf"):
        return raw[3:].decode("utf-8", "replace"), "utf-8"
    if raw.startswith(b"\xff\xfe") or raw.startswith(b"\xfe\xff"):
        return raw.decode("utf-16", "replace"), "utf-16"
    try:
        return raw.decode("utf-8"), "utf-8"
    except UnicodeDecodeError:
        pass
    candidates = []
    for enc in ("big5hkscs", "gb18030"):
        try:
            text = raw.decode(enc)
        except UnicodeDecodeError:
            continue
        score = sum(1 for ch in text if ch in _COMMON)
        candidates.append((score, enc, text))
    if candidates:
        candidates.sort(key=lambda c: (-c[0], c[1] != "big5hkscs"))
        score, enc, text = candidates[0]
        return text, "big5" if enc == "big5hkscs" else enc
    raise LibraryError("看不懂這個檔案的編碼，請先另存成 UTF-8 再上傳。")


def normalize_text(text: str) -> str:
    text = text.replace("\r\n", "\n").replace("\r", "\n").replace("﻿", "")
    return text.strip("\n") + "\n" if text.strip() else ""


def clean_folder(folder: str) -> str:
    """把使用者給的資料夾路徑整理成安全的「a/b/c」。"""
    parts = []
    for p in re.split(r"[\\/]+", folder or ""):
        p = unicodedata.normalize("NFC", p).strip()
        p = re.sub(r"[\x00-\x1f]", "", p)
        if not p or p in (".", ".."):
            continue
        parts.append(p[:100])
    return "/".join(parts)[:MAX_FOLDER]


def clean_title(title: str) -> str:
    t = re.sub(r"\s+", " ", unicodedata.normalize("NFC", title or "")).strip()
    return t[:MAX_TITLE]


def guess_type(title: str) -> str:
    if "律" in title or "戒本" in title:
        return "律"
    if re.search(r"(疏|鈔|記|解|講義|講記|註|注)", title):
        return "疏"
    if "論" in title or "论" in title:
        return "論"
    if "經" in title or "经" in title or "咒" in title:
        return "經"
    return "其他"


def split_upload_path(path: str) -> Tuple[str, str]:
    """「般若部/心經.txt」→（「般若部」,「心經.txt」）。"""
    path = (path or "").replace("\\", "/")
    folder, _, name = path.rpartition("/")
    return clean_folder(folder), name.strip()


# ------------------------------------------------------------ 經文庫


class Library:
    def __init__(self, root: str):
        self.root = root
        self.texts = os.path.join(root, "texts")
        self.index_path = os.path.join(root, "index.json")
        self.lock = threading.RLock()
        self.items: List[Dict[str, Any]] = []
        self._cache: Dict[str, Any] = {}
        self.error: Optional[str] = None
        try:
            os.makedirs(self.texts, exist_ok=True)
            self._load()
        except OSError as e:
            self.error = "經文庫資料夾 {} 無法使用：{}".format(root, e)

    # -------------------------------------------------- 儲存
    def _check(self) -> None:
        if self.error:
            raise LibraryError(self.error, 500)

    def _load(self) -> None:
        if not os.path.exists(self.index_path):
            self.items = []
            return
        with open(self.index_path, encoding="utf-8") as f:
            data = json.load(f)
        self.items = [i for i in data.get("items", []) if isinstance(i, dict) and i.get("id")]

    def _save(self) -> None:
        tmp = self.index_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"version": 1, "items": self.items}, f, ensure_ascii=False, indent=1)
        os.replace(tmp, self.index_path)

    def _text_path(self, item_id: str) -> str:
        if not re.fullmatch(r"[A-Za-z0-9_-]{6,40}", item_id or ""):
            raise LibraryError("找不到這篇經文。", 404)
        return os.path.join(self.texts, item_id + ".txt")

    def _write_text(self, item_id: str, text: str) -> None:
        path = self._text_path(item_id)
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8", newline="\n") as f:
            f.write(text)
        os.replace(tmp, path)

    def _find(self, item_id: str) -> Dict[str, Any]:
        for it in self.items:
            if it["id"] == item_id:
                return it
        raise LibraryError("找不到這篇經文。", 404)

    # -------------------------------------------------- 讀取
    def list(self) -> List[Dict[str, Any]]:
        self._check()
        with self.lock:
            return [dict(i) for i in self.items]

    def get(self, item_id: str) -> Dict[str, Any]:
        self._check()
        with self.lock:
            item = dict(self._find(item_id))
            try:
                with open(self._text_path(item_id), encoding="utf-8") as f:
                    item["text"] = f.read()
            except OSError:
                item["text"] = ""
        return item

    # -------------------------------------------------- 搜尋
    def _text_cached(self, item: Dict[str, Any]) -> str:
        key = (item["id"], item.get("updated_at"))
        hit = self._cache.get(item["id"])
        if hit and hit[0] == key:
            return hit[1]
        try:
            with open(self._text_path(item["id"]), encoding="utf-8") as f:
                text = f.read()
        except OSError:
            text = ""
        self._cache[item["id"]] = (key, text)
        return text

    def search(self, query: str, variants: Optional[List[str]] = None, limit: int = 50,
               per_item: int = 3, context: int = 24) -> Dict[str, Any]:
        """全文搜尋。換行和空白不影響比對（「五蘊\n皆空」也找得到「五蘊皆空」）。

        variants：同一個詞的其他寫法（例如繁簡轉換後的字串），一起找。
        """
        self._check()
        terms = []
        for t in [query] + list(variants or []):
            t = re.sub(r"\s+", "", t or "")
            if t and t not in terms:
                terms.append(t)
        if not terms:
            return {"results": [], "total_items": 0, "total_hits": 0}
        pattern = re.compile("|".join(re.escape(t) for t in sorted(terms, key=len, reverse=True)))
        with self.lock:
            items = [dict(i) for i in self.items]
            texts = {i["id"]: self._text_cached(i) for i in items}
        results = []
        total_hits = 0
        for it in items:
            flat = re.sub(r"\s+", "", texts[it["id"]])
            title_hit = bool(pattern.search(it.get("title", "")))
            hits = list(pattern.finditer(flat))
            if not hits and not title_hit:
                continue
            total_hits += len(hits)
            snippets = []
            for m in hits[:per_item]:
                a, b = max(0, m.start() - context), min(len(flat), m.end() + context)
                snippets.append({"before": ("…" if a > 0 else "") + flat[a:m.start()], "match": m.group(0),
                                 "after": flat[m.end():b] + ("…" if b < len(flat) else "")})
            results.append({"id": it["id"], "title": it.get("title", ""), "folder": it.get("folder", ""),
                            "type": it.get("type", ""), "count": len(hits), "title_hit": title_hit,
                            "snippets": snippets})
        results.sort(key=lambda r: (not r["title_hit"], -r["count"]))
        return {"results": results[:limit], "total_items": len(results), "total_hits": total_hits,
                "terms": terms}

    # -------------------------------------------------- 寫入
    def add(self, path: str, raw: bytes, folder_prefix: str = "", on_conflict: str = "skip") -> Dict[str, Any]:
        """上傳一個檔案。path 是檔名或資料夾裡的相對路徑。

        on_conflict：同資料夾已有同名檔案時 skip（略過）、replace（取代內容）、keep（兩個都留）。
        回傳 {"status": "added"|"replaced"|"skipped", "item": {...}}。
        """
        self._check()
        folder, name = split_upload_path(path)
        folder = clean_folder("/".join(p for p in (clean_folder(folder_prefix), folder) if p))
        if not name:
            raise LibraryError("沒有檔名。")
        stem, ext = os.path.splitext(name)
        if ext.lower() not in ACCEPTED_EXTS:
            raise LibraryError("只接受 {} 純文字檔。".format("、".join(ACCEPTED_EXTS)))
        text, encoding = decode_text(raw)
        text = normalize_text(text)
        if not text:
            raise LibraryError("檔案是空的。")
        title = clean_title(stem) or "未命名"
        now = time.time()
        with self.lock:
            existing = next((i for i in self.items if i["folder"] == folder and i.get("filename") == name), None)
            if existing and on_conflict == "skip":
                return {"status": "skipped", "item": dict(existing)}
            if existing and on_conflict == "replace":
                self._write_text(existing["id"], text)
                existing.update(chars=len(text), encoding=encoding, updated_at=now)
                self._save()
                return {"status": "replaced", "item": dict(existing)}
            item = {
                "id": secrets.token_urlsafe(9),
                "title": title,
                "folder": folder,
                "type": guess_type(title),
                "filename": name,
                "encoding": encoding,
                "chars": len(text),
                "created_at": now,
                "updated_at": now,
            }
            self._write_text(item["id"], text)
            # 放在同資料夾最後一篇之後；新資料夾放在最後
            pos = len(self.items)
            for idx in range(len(self.items) - 1, -1, -1):
                if self.items[idx]["folder"] == folder:
                    pos = idx + 1
                    break
            self.items.insert(pos, item)
            self._save()
            return {"status": "added", "item": dict(item)}

    def create(self, title: str, folder: str, text: str, typ: str = "") -> Dict[str, Any]:
        """直接貼上新增一篇。"""
        self._check()
        name = (clean_title(title) or "未命名") + ".txt"
        res = self.add(name, normalize_text(text).encode("utf-8"), folder, on_conflict="keep")
        if typ:
            return self.update(res["item"]["id"], {"type": typ})
        return res["item"]

    def update(self, item_id: str, changes: Dict[str, Any]) -> Dict[str, Any]:
        self._check()
        with self.lock:
            item = self._find(item_id)
            if "title" in changes:
                t = clean_title(str(changes["title"]))
                if not t:
                    raise LibraryError("經名不能是空的。")
                item["title"] = t
            if "type" in changes:
                typ = str(changes["type"])
                if typ not in TYPES:
                    raise LibraryError("類別只能是：" + "、".join(TYPES))
                item["type"] = typ
            if "folder" in changes:
                new_folder = clean_folder(str(changes["folder"]))
                if new_folder != item["folder"]:
                    self.items.remove(item)
                    item["folder"] = new_folder
                    pos = len(self.items)
                    for idx in range(len(self.items) - 1, -1, -1):
                        if self.items[idx]["folder"] == new_folder:
                            pos = idx + 1
                            break
                    self.items.insert(pos, item)
            if "text" in changes:
                text = normalize_text(str(changes["text"]))
                if not text:
                    raise LibraryError("內容不能是空的；要刪掉整篇請按刪除。")
                self._write_text(item_id, text)
                item["chars"] = len(text)
            item["updated_at"] = time.time()
            self._save()
            return dict(item)

    def delete(self, item_id: str) -> None:
        self._check()
        with self.lock:
            item = self._find(item_id)
            self.items.remove(item)
            self._save()
            try:
                os.unlink(self._text_path(item_id))
            except OSError:
                pass

    def delete_folder(self, folder: str) -> int:
        self._check()
        folder = clean_folder(folder)
        with self.lock:
            doomed = [i for i in self.items if i["folder"] == folder or i["folder"].startswith(folder + "/")]
            if not folder or not doomed:
                raise LibraryError("找不到這個資料夾。", 404)
            for i in doomed:
                self.items.remove(i)
            self._save()
            for i in doomed:
                try:
                    os.unlink(self._text_path(i["id"]))
                except OSError:
                    pass
            return len(doomed)

    def rename_folder(self, old: str, new: str) -> int:
        self._check()
        old, new = clean_folder(old), clean_folder(new)
        if not old:
            raise LibraryError("找不到這個資料夾。", 404)
        with self.lock:
            n = 0
            for i in self.items:
                if i["folder"] == old:
                    i["folder"] = new
                    n += 1
                elif i["folder"].startswith(old + "/"):
                    i["folder"] = (new + "/" if new else "") + i["folder"][len(old) + 1:]
                    n += 1
            if not n:
                raise LibraryError("找不到這個資料夾。", 404)
            self._save()
            return n

    def reorder(self, ids: List[str]) -> None:
        """依 ids 的順序重新排列；ids 必須剛好是全部經文。"""
        self._check()
        with self.lock:
            current = {i["id"]: i for i in self.items}
            if sorted(ids) != sorted(current) or len(set(ids)) != len(ids):
                raise LibraryError("排序清單和經文庫內容不符，請重新整理頁面再試。", 409)
            self.items = [current[i] for i in ids]
            self._save()
