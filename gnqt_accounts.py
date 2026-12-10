"""多個 Google 帳號（nlm 的 profile）的管理。

登入資料本身由 nlm 保存（Docker 裡在 /data/nlm），GNQT 只另外記：
  accounts.json   {"active": "預設帳號名稱", "labels": {"名稱": "顯示名稱"}}
不保存、也不回傳任何 cookie。
"""

from __future__ import annotations

import json
import os
import re
import threading
from typing import Any, Dict, List, Optional

from gnqt_backends import Backend

NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$")
MAX_COOKIE_TEXT = 512 * 1024


class AccountError(Exception):
    def __init__(self, message: str, status: int = 400, output: str = ""):
        super().__init__(message)
        self.message = message
        self.status = status
        self.output = output


class Accounts:
    def __init__(self, backend: Backend, path: str, fallback: Optional[str] = None):
        self.backend = backend
        self.path = path
        self.fallback = fallback  # 啟動參數或 NLM_PROFILE 指定的帳號
        self.lock = threading.RLock()
        self.data: Dict[str, Any] = {"active": None, "labels": {}}
        self._cache: Optional[List[Dict[str, Any]]] = None
        try:
            with open(path, encoding="utf-8") as f:
                d = json.load(f)
            if isinstance(d, dict):
                self.data["active"] = d.get("active")
                self.data["labels"] = d.get("labels") if isinstance(d.get("labels"), dict) else {}
        except (OSError, ValueError):
            pass

    def _save(self) -> None:
        d = os.path.dirname(self.path)
        if d:
            os.makedirs(d, exist_ok=True)
        tmp = self.path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(self.data, f, ensure_ascii=False, indent=1)
        os.replace(tmp, self.path)

    def profiles(self, refresh: bool = False) -> List[Dict[str, Any]]:
        with self.lock:
            if self._cache is None or refresh:
                try:
                    self._cache = self.backend.list_profiles()
                except Exception:  # noqa: BLE001 - 讀不到就當沒有
                    self._cache = []
            return list(self._cache)

    def active(self) -> Optional[str]:
        names = [p["name"] for p in self.profiles()]
        for cand in (self.data.get("active"), self.fallback, "default"):
            if cand and cand in names:
                return cand
        if names:
            return names[0]
        return self.fallback or None

    def resolve(self, name: Optional[str]) -> Optional[str]:
        """查詢時要用哪個帳號：指定的（必須存在）或預設的。"""
        if not name:
            return self.active()
        if name not in [p["name"] for p in self.profiles()]:
            raise AccountError("找不到帳號「{}」。".format(name))
        return name

    def public_list(self) -> List[Dict[str, Any]]:
        """給主頁用：不含 Email。"""
        act = self.active()
        labels = self.data.get("labels", {})
        return [{"name": p["name"], "label": labels.get(p["name"]) or p["name"], "active": p["name"] == act}
                for p in self.profiles()]

    def admin_list(self) -> List[Dict[str, Any]]:
        act = self.active()
        labels = self.data.get("labels", {})
        return [{"name": p["name"], "email": p.get("email") or "", "label": labels.get(p["name"]) or "",
                 "active": p["name"] == act} for p in self.profiles(refresh=True)]

    def add(self, name: str, cookie_text: str, label: str = "") -> Dict[str, Any]:
        name = (name or "").strip()
        if not NAME_RE.match(name):
            raise AccountError("帳號名稱只能用英文字母、數字、- 和 _（最多 40 個字），例如 main、temple-2。")
        if not cookie_text or not cookie_text.strip():
            raise AccountError("請貼上從瀏覽器複製的內容。")
        if len(cookie_text) > MAX_COOKIE_TEXT:
            raise AccountError("貼上的內容太長了。")
        res = self.backend.add_profile(name, cookie_text)
        if not res.get("ok"):
            raise AccountError("登入失敗。", 400, res.get("output", ""))
        with self.lock:
            if label.strip():
                self.data["labels"][name] = label.strip()[:60]
            first = not [p for p in self.profiles(refresh=True) if p["name"] != name]
            if first or not self.data.get("active"):
                self.data["active"] = name
            self._save()
        return res

    def remove(self, name: str) -> Dict[str, Any]:
        res = self.backend.delete_profile(name)
        if not res.get("ok"):
            raise AccountError("刪除失敗。", 400, res.get("output", ""))
        with self.lock:
            self.data["labels"].pop(name, None)
            if self.data.get("active") == name:
                self.data["active"] = None
            self.profiles(refresh=True)
            self._save()
        return res

    def set_active(self, name: str) -> None:
        self.resolve(name)
        with self.lock:
            self.data["active"] = name
            self._save()

    def set_label(self, name: str, label: str) -> None:
        self.resolve(name)
        with self.lock:
            if label.strip():
                self.data["labels"][name] = label.strip()[:60]
            else:
                self.data["labels"].pop(name, None)
            self._save()
