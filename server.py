#!/usr/bin/env python3
"""GNQT 經文分段查詢工具的網頁伺服器。

用法：
  python3 server.py                 # 真正查詢 Gemini Notebook（需先 nlm login）
  python3 server.py --backend mock  # 模擬回答，不連網，測試用

存取控制（環境變數）：
  GNQT_ADMIN_PASSWORD   管理頁 /admin 的密碼（HTTP Basic，帳號隨意）。
                        沒設時管理頁停用。舊的 GNQT_PASSWORD 也算。
  GNQT_PROTECT_QUERIES  設 1 時，主頁和查詢也要密碼（預設 0：主頁不問密碼）。
  GNQT_ALLOWED_ORIGINS  額外允許的網址來源，逗號分隔，例如 https://gnqt.example.com
  GNQT_MAX_JOBS         同時查詢 Gemini Notebook 的上限（預設 2），其餘排隊。
  GNQT_LIBRARY_DIR      經文庫存放位置（預設 ./data/library；Docker 裡是 /data/library）。
  GNQT_PROJECTS_DIR     專案存放位置（預設和經文庫同一層的 projects）。
  GNQT_RETRY_WAIT       背景查詢被 Google 限流時，第一次等幾秒再重試（預設 60，之後加倍）。

經文庫：任何人都能瀏覽、載入經文；上傳、編輯、刪除、排序要管理密碼。

查詢採「送出工作、再輪詢結果」的方式，單一請求不會超過幾秒，
所以放在 Cloudflare Tunnel 等有 100 秒逾時的代理後面也不會斷。

只用 Python 標準函式庫，相容 Python 3.8+。
"""

from __future__ import annotations

import argparse
import base64
import collections
import hmac
import json
import mimetypes
import os
import secrets
import sys
import threading
import time
import webbrowser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, List, Optional
from urllib.parse import parse_qs, urlsplit

from gnqt_backends import Backend, BackendError, make_backend
from gnqt_accounts import AccountError, Accounts
from gnqt_library import TYPES as LIBRARY_TYPES, Library, LibraryError
from gnqt_projects import ProjectError, Projects
import gnqt_export

STATIC_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")
PUBLIC_FILES = {
    "/": "index.html",
    "/index.html": "index.html",
    "/app.js": "app.js",
    "/core.js": "core.js",
    "/style.css": "style.css",
    "/theme.js": "theme.js",
}
ADMIN_FILES = {
    "/admin": "admin.html",
    "/admin/": "admin.html",
    "/admin.js": "admin.js",
}
MAX_BODY = 2 * 1024 * 1024
MAX_PROJECT = int(float(os.environ.get("GNQT_MAX_PROJECT_MB", "64")) * 1024 * 1024)
MAX_UPLOAD = int(float(os.environ.get("GNQT_MAX_UPLOAD_MB", "20")) * 1024 * 1024)
DEFAULT_LIBRARY = os.environ.get("GNQT_LIBRARY_DIR") or os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "data", "library")
LOOPBACK_HOSTS = ("127.0.0.1", "localhost", "::1")


def _env_flag(name: str) -> bool:
    return os.environ.get(name, "").strip().lower() in ("1", "true", "yes", "on")


# ---------------------------------------------------------------- 查詢工作


class JobManager:
    """背景執行查詢。每個工作有 id，前端輪詢 /api/jobs/<id> 取結果。"""

    def __init__(self, backend: Backend, max_concurrent: int = 2, keep: int = 300, ttl: float = 3600):
        self.backend = backend
        self.sem = threading.BoundedSemaphore(max(1, max_concurrent))
        self.max_concurrent = max(1, max_concurrent)
        self.lock = threading.Lock()
        self.jobs: "collections.OrderedDict[str, Dict[str, Any]]" = collections.OrderedDict()
        self.keep = keep
        self.ttl = ttl

    def submit(self, notebook_id: str, prompt: str, conversation_id: Optional[str],
               new_conversation: bool, client: str, account: Optional[str] = None) -> Dict[str, Any]:
        job_id = secrets.token_urlsafe(12)
        job = {
            "id": job_id,
            "status": "queued",
            "created_at": time.time(),
            "finished_at": None,
            "client": client,
            "notebook_id": notebook_id,
            "account": account,
            "prompt_chars": len(prompt),
            "answer": None,
            "conversation_id": None,
            "error": None,
            "hint": None,
        }
        with self.lock:
            self.jobs[job_id] = job
            self._prune()
        t = threading.Thread(target=self._run, args=(job, prompt, conversation_id, new_conversation), daemon=True)
        t.start()
        return job

    def _run(self, job, prompt, conversation_id, new_conversation):
        with self.sem:
            job["status"] = "running"
            try:
                res = self.backend.query(job["notebook_id"], prompt, conversation_id, new_conversation,
                                         profile=job["account"])
                job["answer"] = res.get("answer")
                job["conversation_id"] = res.get("conversation_id")
                job["status"] = "done"
            except BackendError as e:
                job["error"], job["hint"], job["status"] = e.message, e.hint, "error"
            except Exception as e:  # pragma: no cover - 意外錯誤
                job["error"], job["status"] = "伺服器內部錯誤：" + str(e), "error"
            finally:
                job["finished_at"] = time.time()

    def run_sync(self, notebook_id: str, prompt: str, conversation_id: Optional[str],
                 new_conversation: bool, client: str, account: Optional[str] = None) -> Dict[str, Any]:
        """在目前的執行緒查一次（背景查詢用），一樣受同時查詢上限管制，也列在管理頁。"""
        job = {
            "id": secrets.token_urlsafe(12), "status": "queued", "created_at": time.time(),
            "finished_at": None, "client": client, "notebook_id": notebook_id, "account": account,
            "prompt_chars": len(prompt), "answer": None, "conversation_id": None, "error": None, "hint": None,
        }
        with self.lock:
            self.jobs[job["id"]] = job
            self._prune()
        self._run(job, prompt, conversation_id, new_conversation)
        return job

    def get(self, job_id: str) -> Optional[Dict[str, Any]]:
        with self.lock:
            return self.jobs.get(job_id)

    def _prune(self) -> None:
        now = time.time()
        for jid in list(self.jobs):
            j = self.jobs[jid]
            old = j["finished_at"] and now - j["finished_at"] > self.ttl
            if old or len(self.jobs) > self.keep:
                if j["status"] in ("done", "error"):
                    del self.jobs[jid]
            else:
                break

    def recent(self, limit: int = 50) -> List[Dict[str, Any]]:
        with self.lock:
            items = list(self.jobs.values())[-limit:]
        out = []
        for j in reversed(items):
            out.append({k: j[k] for k in ("id", "status", "created_at", "finished_at", "client",
                                          "notebook_id", "account", "prompt_chars", "error")})
        return out

    def counts(self) -> Dict[str, int]:
        with self.lock:
            c = collections.Counter(j["status"] for j in self.jobs.values())
        return {k: c.get(k, 0) for k in ("queued", "running", "done", "error")}


def public_job(job: Dict[str, Any]) -> Dict[str, Any]:
    return {k: job[k] for k in ("id", "status", "answer", "conversation_id", "error", "hint")}


# ---------------------------------------------------------------- HTTP


class Handler(BaseHTTPRequestHandler):
    backend: Backend = None  # type: ignore[assignment]
    jobs: JobManager = None  # type: ignore[assignment]
    library: Library = None  # type: ignore[assignment]
    accounts: Accounts = None  # type: ignore[assignment]
    projects: Projects = None  # type: ignore[assignment]
    password: str = ""
    protect_queries: bool = False
    allowed_origins: tuple = ()
    server_version = "GNQT/1.1"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        if os.environ.get("GNQT_QUIET"):
            return
        sys.stderr.write("[gnqt] {} {}\n".format(self.client_label(), fmt % args))

    def client_label(self) -> str:
        """真正的訪客位址：經過 Cloudflare 時取 CF-Connecting-IP。"""
        for h in ("CF-Connecting-IP", "X-Real-IP"):
            v = self.headers.get(h) if self.headers else None
            if v:
                return v.strip()
        fwd = self.headers.get("X-Forwarded-For") if self.headers else None
        if fwd:
            return fwd.split(",")[0].strip()
        return self.client_address[0] if self.client_address else "?"

    # -------------------------------------------------- helpers
    def _send_bytes(self, body: bytes, ctype: str, status: int = 200, extra=None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "same-origin")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _send_json(self, data: Any, status: int = 200) -> None:
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self._send_bytes(body, "application/json; charset=utf-8", status, {"Cache-Control": "no-store"})

    def _read_raw(self, limit: int) -> bytes:
        length = int(self.headers.get("Content-Length") or 0)
        if length < 0 or length > limit:
            raise ValueError("bad body length")
        return self.rfile.read(length) if length else b""

    def _read_json(self, limit: int = MAX_BODY) -> Any:
        raw = self._read_raw(limit) or b"{}"
        data = json.loads(raw.decode("utf-8") or "{}")
        if not isinstance(data, dict):
            raise ValueError("not an object")
        return data

    def _same_origin(self) -> bool:
        """擋掉別的網站透過訪客瀏覽器對這裡發出的請求（CSRF）。

        經過 Cloudflare Tunnel 等反向代理時，Host 標頭可能被改成內部位址，
        所以優先看瀏覽器自己標的 Sec-Fetch-Site，再比對 Origin。
        """
        site = self.headers.get("Sec-Fetch-Site")
        if site:
            return site in ("same-origin", "none")
        origin = self.headers.get("Origin")
        if not origin:
            return True  # 不是瀏覽器跨站請求（例如 curl）
        origin = origin.rstrip("/")
        if origin in self.allowed_origins:
            return True
        o_host = urlsplit(origin).netloc
        hosts = [self.headers.get("Host", "")]
        for h in ("X-Forwarded-Host", "X-Original-Host"):
            v = self.headers.get(h)
            if v:
                hosts.append(v.split(",")[0].strip())
        return bool(o_host) and o_host in hosts

    def _check_password(self) -> bool:
        header = self.headers.get("Authorization", "")
        if not header.startswith("Basic "):
            return False
        try:
            decoded = base64.b64decode(header[6:].strip()).decode("utf-8")
        except (ValueError, UnicodeDecodeError):
            return False
        supplied = decoded.split(":", 1)[1] if ":" in decoded else ""
        if hmac.compare_digest(supplied.encode("utf-8"), self.password.encode("utf-8")):
            return True
        time.sleep(1)  # 放慢猜密碼
        return False

    def _require_password(self) -> bool:
        """需要密碼的頁面呼叫這個；沒過就回 401 並回傳 False。"""
        if not self.password:
            self._send_bytes(
                "管理頁沒有啟用：請在 .env 設定 GNQT_ADMIN_PASSWORD 後重新啟動。".encode("utf-8"),
                "text/plain; charset=utf-8", 403)
            return False
        if self._check_password():
            return True
        self._send_bytes("需要密碼。".encode("utf-8"), "text/plain; charset=utf-8", 401,
                         {"WWW-Authenticate": 'Basic realm="GNQT admin", charset="UTF-8"'})
        return False

    def _require_query_access(self) -> bool:
        if not self.protect_queries:
            return True
        return self._require_password()

    def _send_static(self, name: str) -> None:
        full = os.path.join(STATIC_DIR, name)
        try:
            with open(full, "rb") as f:
                body = f.read()
        except OSError:
            return self._send_json({"error": "not found"}, 404)
        ctype = mimetypes.guess_type(name)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype.endswith("javascript"):
            ctype += "; charset=utf-8"
        self._send_bytes(body, ctype, 200, {"Cache-Control": "no-cache"})

    # -------------------------------------------------- routes
    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/healthz":
            return self._send_json({"ok": True})

        if path in ADMIN_FILES or path.startswith("/api/admin/"):
            if not self._require_password():
                return
            if path in ADMIN_FILES:
                return self._send_static(ADMIN_FILES[path])
            if path == "/api/admin/status":
                return self._send_json(self._admin_status())
            if path == "/api/admin/jobs":
                return self._send_json({"jobs": self.jobs.recent()})
            if path == "/api/admin/accounts":
                return self._send_json({"accounts": self.accounts.admin_list(),
                                        "backend": self.backend.name})
            return self._send_json({"error": "not found"}, 404)

        if not self._require_query_access():
            return
        if path in PUBLIC_FILES:
            return self._send_static(PUBLIC_FILES[path])
        if path == "/api/config":
            info = dict(self.backend.info())
            info.pop("nlm_bin", None)
            info.pop("profile", None)
            info["admin_enabled"] = bool(self.password)
            info["convert"] = gnqt_export.opencc_available()
            info["projects_error"] = self.projects.error
            return self._send_json(info)
        if path == "/api/accounts":
            return self._send_json({"accounts": self.accounts.public_list()})
        if path == "/api/notebooks":
            try:
                q = parse_qs(urlsplit(self.path).query)
                profile = self.accounts.resolve((q.get("account") or [""])[0])
                return self._send_json({"notebooks": self.backend.list_notebooks(profile=profile)})
            except AccountError as e:
                return self._send_json({"error": e.message}, e.status)
            except BackendError as e:
                return self._send_json(e.to_dict(), 502)
        if path == "/api/library":
            try:
                return self._send_json({"items": self.library.list(), "types": list(LIBRARY_TYPES)})
            except LibraryError as e:
                return self._send_json({"error": e.message}, e.status)
        if path == "/api/library/search":
            q = parse_qs(urlsplit(self.path).query)
            term = (q.get("q") or [""])[0].strip()
            if not term:
                return self._send_json({"results": [], "total_items": 0, "total_hits": 0})
            if len(term) > 100:
                return self._send_json({"error": "搜尋的字太長了。"}, 400)
            try:
                return self._send_json(self.library.search(term, gnqt_export.search_variants(term)))
            except LibraryError as e:
                return self._send_json({"error": e.message}, e.status)
        if path == "/api/projects":
            try:
                return self._send_json({"projects": self.projects.list()})
            except ProjectError as e:
                return self._send_json({"error": e.message}, e.status)
        if path.startswith("/api/projects/"):
            try:
                return self._send_json(self.projects.get(path[len("/api/projects/"):]))
            except ProjectError as e:
                return self._send_json({"error": e.message}, e.status)
        if path.startswith("/api/library/"):
            try:
                return self._send_json(self.library.get(path[len("/api/library/"):]))
            except LibraryError as e:
                return self._send_json({"error": e.message}, e.status)
        if path.startswith("/api/jobs/"):
            job = self.jobs.get(path[len("/api/jobs/"):])
            if not job:
                return self._send_json({"error": "找不到這個查詢（可能伺服器重新啟動過），請重送。"}, 404)
            return self._send_json(public_job(job))
        self._send_json({"error": "not found"}, 404)

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        if path.startswith("/api/admin/"):
            if not self._require_password():
                return
            if not self._same_origin():
                return self._send_json({"error": "forbidden（來源網址不符）"}, 403)
            if path == "/api/admin/check-login":
                try:
                    body = self._read_json()
                    profile = self.accounts.resolve(str(body.get("account") or ""))
                except (ValueError, UnicodeDecodeError):
                    return self._send_json({"error": "請求格式錯誤"}, 400)
                except AccountError as e:
                    return self._send_json({"error": e.message}, e.status)
                res = dict(self.backend.check_login(profile=profile))
                res["account"] = profile
                return self._send_json(res)
            if path.startswith("/api/admin/accounts/"):
                return self._accounts_write(path[len("/api/admin/accounts/"):])
            if path.startswith("/api/admin/library/"):
                return self._library_write(path[len("/api/admin/library/"):])
            return self._send_json({"error": "not found"}, 404)

        if not self._require_query_access():
            return
        if not self._same_origin():
            return self._send_json({
                "error": "forbidden（來源網址不符）",
                "hint": "如果你是透過自己的網址連進來，請把它加進 GNQT_ALLOWED_ORIGINS。",
            }, 403)
        if path == "/api/projects" or path.startswith("/api/projects/"):
            return self._projects_write(path[len("/api/projects"):].strip("/"))
        if path in ("/api/export/docx", "/api/convert"):
            return self._export(path)
        if path != "/api/query":
            return self._send_json({"error": "not found"}, 404)
        try:
            body = self._read_json()
            notebook_id = str(body.get("notebook_id") or "").strip()
            prompt = str(body.get("prompt") or "")
            conversation_id = body.get("conversation_id") or None
            new_conversation = bool(body.get("new_conversation", True))
            account = self.accounts.resolve(str(body.get("account") or ""))
        except AccountError as e:
            return self._send_json({"error": e.message}, e.status)
        except (ValueError, AttributeError):
            return self._send_json({"error": "請求格式錯誤"}, 400)
        if not notebook_id:
            return self._send_json({"error": "沒有指定筆記本。", "hint": "請先選擇或輸入筆記本 ID。"}, 400)
        if not prompt.strip():
            return self._send_json({"error": "提示是空的。"}, 400)
        job = self.jobs.submit(notebook_id, prompt, conversation_id, new_conversation, self.client_label(), account)
        self._send_json(public_job(job), 202)

    def _projects_write(self, rest: str) -> None:
        pr = self.projects
        try:
            body = self._read_json(MAX_PROJECT)
        except ValueError:
            return self._send_json({"error": "專案太大或格式錯誤。"}, 400)
        except UnicodeDecodeError:
            return self._send_json({"error": "請求格式錯誤"}, 400)
        parts = rest.split("/") if rest else []
        try:
            if not parts:
                return self._send_json(pr.create(body.get("state")), 201)
            pid = parts[0]
            action = parts[1] if len(parts) > 1 else "save"
            if action == "save" and len(parts) == 1:
                return self._send_json(pr.save(pid, body.get("state"), body.get("base_rev") or 0,
                                               body.get("seg_rev") or 0))
            if action == "delete":
                pr.delete(pid)
                return self._send_json({"ok": True})
            if action == "run":
                ids = body.get("ids")
                if not isinstance(ids, list):
                    return self._send_json({"error": "請求格式錯誤"}, 400)
                run = pr.start_run(pid, [str(i) for i in ids], self.accounts.resolve, self.client_label())
                return self._send_json({"run": run}, 202)
            if action == "stop":
                return self._send_json({"run": pr.stop_run(pid)})
        except ProjectError as e:
            out = {"error": e.message}
            out.update(e.extra)
            return self._send_json(out, e.status)
        except AccountError as e:
            return self._send_json({"error": e.message}, e.status)
        except OSError as e:
            return self._send_json({"error": "寫入專案失敗：" + str(e)}, 500)
        return self._send_json({"error": "not found"}, 404)

    def _export(self, path: str) -> None:
        try:
            body = self._read_json(MAX_PROJECT)
        except (ValueError, UnicodeDecodeError):
            return self._send_json({"error": "請求格式錯誤"}, 400)
        text = str(body.get("markdown") or body.get("text") or "")
        to = str(body.get("to") or "")
        try:
            if to:
                text = gnqt_export.convert(text, to)
        except RuntimeError as e:
            return self._send_json({"error": str(e)}, 501)
        if path == "/api/convert":
            return self._send_json({"text": text})
        title = str(body.get("title") or "")
        if to:
            title = gnqt_export.convert(title, to)
        data = gnqt_export.markdown_to_docx(text, title, "s" if to == "s" else "t")
        from urllib.parse import quote
        fname = gnqt_export.safe_filename(title, ".docx")
        self._send_bytes(data, "application/vnd.openxmlformats-officedocument.wordprocessingml.document", 200, {
            "Content-Disposition": "attachment; filename=\"gnqt.docx\"; filename*=UTF-8''" + quote(fname),
            "Cache-Control": "no-store",
        })

    def _library_write(self, action: str) -> None:
        lib = self.library
        try:
            if action == "upload":
                q = parse_qs(urlsplit(self.path).query)
                arg = lambda k, d="": (q.get(k) or [d])[0]  # noqa: E731
                try:
                    raw = self._read_raw(MAX_UPLOAD)
                except ValueError:
                    return self._send_json({"error": "檔案太大（上限 {} MB）。".format(MAX_UPLOAD // 1048576)}, 413)
                conflict = arg("on_conflict", "skip")
                if conflict not in ("skip", "replace", "keep"):
                    conflict = "skip"
                return self._send_json(lib.add(arg("path"), raw, arg("folder"), conflict))
            try:
                body = self._read_json()
            except (ValueError, UnicodeDecodeError):
                return self._send_json({"error": "請求格式錯誤"}, 400)
            if action == "create":
                item = lib.create(str(body.get("title") or ""), str(body.get("folder") or ""),
                                  str(body.get("text") or ""), str(body.get("type") or ""))
                return self._send_json({"item": item})
            if action == "update":
                changes = {k: body[k] for k in ("title", "folder", "type", "text") if k in body}
                return self._send_json({"item": lib.update(str(body.get("id") or ""), changes)})
            if action == "delete":
                lib.delete(str(body.get("id") or ""))
                return self._send_json({"ok": True})
            if action == "delete-folder":
                return self._send_json({"deleted": lib.delete_folder(str(body.get("folder") or ""))})
            if action == "rename-folder":
                return self._send_json({"moved": lib.rename_folder(str(body.get("from") or ""),
                                                                   str(body.get("to") or ""))})
            if action == "order":
                ids = body.get("ids")
                if not isinstance(ids, list):
                    return self._send_json({"error": "請求格式錯誤"}, 400)
                lib.reorder([str(i) for i in ids])
                return self._send_json({"ok": True})
        except LibraryError as e:
            return self._send_json({"error": e.message}, e.status)
        except OSError as e:
            return self._send_json({"error": "寫入經文庫失敗：" + str(e)}, 500)
        return self._send_json({"error": "not found"}, 404)

    def _accounts_write(self, action: str) -> None:
        acc = self.accounts
        try:
            body = self._read_json()
        except (ValueError, UnicodeDecodeError):
            return self._send_json({"error": "請求格式錯誤"}, 400)
        name = str(body.get("name") or "").strip()
        try:
            if action == "add":
                res = acc.add(name, str(body.get("cookies") or ""), str(body.get("label") or ""))
                return self._send_json({"ok": True, "output": res.get("output", "")})
            if action == "remove":
                res = acc.remove(name)
                return self._send_json({"ok": True, "output": res.get("output", "")})
            if action == "activate":
                acc.set_active(name)
                return self._send_json({"ok": True})
            if action == "label":
                acc.set_label(name, str(body.get("label") or ""))
                return self._send_json({"ok": True})
        except AccountError as e:
            return self._send_json({"error": e.message, "output": e.output}, e.status)
        except OSError as e:
            return self._send_json({"error": "寫入設定失敗：" + str(e)}, 500)
        return self._send_json({"error": "not found"}, 404)

    def _admin_status(self) -> Dict[str, Any]:
        return {
            "backend": self.backend.info(),
            "protect_queries": self.protect_queries,
            "allowed_origins": list(self.allowed_origins),
            "max_concurrent_jobs": self.jobs.max_concurrent,
            "library_dir": self.library.root,
            "library_error": self.library.error,
            "library_count": len(self.library.items),
            "projects_dir": self.projects.root,
            "projects_error": self.projects.error,
            "convert_available": gnqt_export.opencc_available(),
            "active_account": self.accounts.active(),
            "jobs": self.jobs.counts(),
            "request_headers": {
                "host": self.headers.get("Host"),
                "cf_connecting_ip": self.headers.get("CF-Connecting-IP"),
                "x_forwarded_proto": self.headers.get("X-Forwarded-Proto"),
            },
        }


def make_server(
    backend: Backend,
    host: str = "127.0.0.1",
    port: int = 8590,
    password: str = "",
    protect_queries: bool = False,
    allowed_origins=(),
    max_jobs: int = 2,
    library_dir: Optional[str] = None,
    default_profile: Optional[str] = None,
    projects_dir: Optional[str] = None,
) -> ThreadingHTTPServer:
    jobs = JobManager(backend, max_jobs)
    lib_root = os.path.dirname(os.path.abspath(library_dir or DEFAULT_LIBRARY))
    attrs = {
        "backend": backend,
        "jobs": jobs,
        "projects": Projects(projects_dir or os.environ.get("GNQT_PROJECTS_DIR")
                             or os.path.join(lib_root, "projects"), jobs),
        "library": Library(library_dir or DEFAULT_LIBRARY),
        "accounts": Accounts(backend, os.path.join(os.path.dirname(os.path.abspath(library_dir or DEFAULT_LIBRARY)),
                                                   "accounts.json"), default_profile),
        "password": password or "",
        "protect_queries": bool(protect_queries),
        "allowed_origins": tuple(o.strip().rstrip("/") for o in allowed_origins if o and o.strip()),
    }
    handler = type("BoundHandler", (Handler,), attrs)
    srv = ThreadingHTTPServer((host, port), handler)
    srv.daemon_threads = True
    return srv


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="GNQT：經文分段送 Gemini Notebook 並合併成文章")
    p.add_argument("--backend", choices=["nlm", "mock"], default=os.environ.get("GNQT_BACKEND", "nlm"),
                   help="nlm＝真正查詢（預設）；mock＝模擬回答")
    p.add_argument("--host", default=os.environ.get("GNQT_HOST", "127.0.0.1"),
                   help="監聽位址（預設只給本機用；Docker 裡用 0.0.0.0）")
    p.add_argument("--port", type=int, default=int(os.environ.get("GNQT_PORT", "8590")))
    p.add_argument("--password", default=os.environ.get("GNQT_ADMIN_PASSWORD") or os.environ.get("GNQT_PASSWORD", ""),
                   help="管理頁密碼（也可用 GNQT_ADMIN_PASSWORD）")
    p.add_argument("--protect-queries", action="store_true", default=_env_flag("GNQT_PROTECT_QUERIES"),
                   help="主頁和查詢也要密碼")
    p.add_argument("--allowed-origins", default=os.environ.get("GNQT_ALLOWED_ORIGINS", ""),
                   help="額外允許的來源網址，逗號分隔")
    p.add_argument("--max-jobs", type=int, default=int(os.environ.get("GNQT_MAX_JOBS", "2")),
                   help="同時查詢的上限（預設 2）")
    p.add_argument("--library-dir", default=DEFAULT_LIBRARY, help="經文庫存放位置")
    p.add_argument("--profile", default=os.environ.get("NLM_PROFILE"), help="nlm 的帳號設定檔名稱")
    p.add_argument("--nlm-bin", default=None, help="nlm 指令的完整路徑")
    p.add_argument("--timeout", type=float, default=180.0, help="每段查詢最多等幾秒（預設 180）")
    p.add_argument("--mock-delay", type=float, default=0.6, help="模擬後端每段的延遲秒數")
    p.add_argument("--open", action="store_true", help="啟動後自動開瀏覽器")
    args = p.parse_args(argv)

    public_bind = args.host not in LOOPBACK_HOSTS
    if public_bind and args.protect_queries and not args.password:
        print("錯誤：GNQT_PROTECT_QUERIES=1 時必須設定 GNQT_ADMIN_PASSWORD。", file=sys.stderr)
        return 2

    backend = make_backend(
        args.backend,
        profile=args.profile or None,
        nlm_bin=args.nlm_bin,
        timeout=args.timeout,
        mock_delay=args.mock_delay,
    )
    origins = [o for o in args.allowed_origins.split(",") if o.strip()]
    srv = make_server(backend, args.host, args.port, args.password, args.protect_queries, origins, args.max_jobs,
                      args.library_dir, args.profile or None)
    if srv.RequestHandlerClass.library.error:
        print("警告：" + srv.RequestHandlerClass.library.error, flush=True)
    url = "http://{}:{}".format("127.0.0.1" if args.host in ("0.0.0.0", "::") else args.host, args.port)
    print("GNQT 已啟動：{}（後端：{}）".format(url, backend.name), flush=True)
    if args.protect_queries:
        print("主頁和查詢都需要密碼。", flush=True)
    elif public_bind:
        print("注意：主頁和查詢不需要密碼，任何連得到這裡的人都能用你的 Google 登入查詢 Gemini Notebook。", flush=True)
    print("管理頁：{}/admin{}".format(url, "" if args.password else "（未啟用：沒有設定 GNQT_ADMIN_PASSWORD）"), flush=True)
    if backend.name == "nlm" and not getattr(backend, "nlm_bin", None):
        print("警告：找不到 nlm 指令，請先安裝 notebooklm-mcp-cli 並執行 nlm login。", flush=True)
    print("按 Ctrl+C 結束。", flush=True)
    if args.open:
        webbrowser.open(url)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
