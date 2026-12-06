#!/usr/bin/env python3
"""GNQT 經文分段查詢工具的本機網頁伺服器。

用法：
  python3 server.py                 # 真正查詢 Gemini Notebook（需先 nlm login）
  python3 server.py --backend mock  # 模擬回答，不連網，測試用

設定 GNQT_PASSWORD 環境變數（或 --password）就會要求輸入密碼（HTTP Basic，帳號隨意）。
聽本機以外的位址（例如 Docker 裡的 0.0.0.0）時，沒設密碼會拒絕啟動，
除非另外設 GNQT_ALLOW_NO_PASSWORD=1（例如前面已有會驗證身分的反向代理）。

然後用瀏覽器開 http://127.0.0.1:8765
只用 Python 標準函式庫，相容 Python 3.8+。
"""

from __future__ import annotations

import argparse
import base64
import hmac
import json
import mimetypes
import os
import sys
import time
import webbrowser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from gnqt_backends import Backend, BackendError, make_backend

STATIC_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")
STATIC_FILES = {
    "/": "index.html",
    "/index.html": "index.html",
    "/app.js": "app.js",
    "/core.js": "core.js",
    "/style.css": "style.css",
}
MAX_BODY = 2 * 1024 * 1024


LOOPBACK_HOSTS = ("127.0.0.1", "localhost", "::1")


class Handler(BaseHTTPRequestHandler):
    backend: Backend = None  # type: ignore[assignment]
    password: str = ""
    server_version = "GNQT/1.0"

    def log_message(self, fmt, *args):
        if os.environ.get("GNQT_QUIET"):
            return
        sys.stderr.write("[gnqt] " + (fmt % args) + "\n")

    # -------------------------------------------------- helpers
    def _send_json(self, data: Any, status: int = 200) -> None:
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self) -> Any:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > MAX_BODY:
            raise ValueError("bad body length")
        return json.loads(self.rfile.read(length).decode("utf-8"))

    def _same_origin(self) -> bool:
        """擋掉其他網站從瀏覽器對本機 API 發出的請求。"""
        origin = self.headers.get("Origin")
        if not origin:
            return True
        hosts = [self.headers.get("Host", "")]
        fwd = self.headers.get("X-Forwarded-Host")
        if fwd:
            hosts.append(fwd.split(",")[0].strip())
        return any(origin in ("http://" + h, "https://" + h) for h in hosts if h)

    def _authorized(self) -> bool:
        if not self.password:
            return True
        header = self.headers.get("Authorization", "")
        if header.startswith("Basic "):
            try:
                decoded = base64.b64decode(header[6:].strip()).decode("utf-8")
            except (ValueError, UnicodeDecodeError):
                decoded = ""
            supplied = decoded.split(":", 1)[1] if ":" in decoded else ""
            if hmac.compare_digest(supplied.encode("utf-8"), self.password.encode("utf-8")):
                return True
            time.sleep(1)  # 放慢猜密碼
        body = "需要密碼。".encode("utf-8")
        self.send_response(401)
        self.send_header("WWW-Authenticate", 'Basic realm="GNQT", charset="UTF-8"')
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
        return False

    # -------------------------------------------------- routes
    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/healthz":
            return self._send_json({"ok": True})
        if not self._authorized():
            return
        if path in STATIC_FILES:
            return self._send_static(STATIC_FILES[path])
        if path == "/api/config":
            return self._send_json(self.backend.info())
        if path == "/api/notebooks":
            try:
                return self._send_json({"notebooks": self.backend.list_notebooks()})
            except BackendError as e:
                return self._send_json(e.to_dict(), 502)
        self._send_json({"error": "not found"}, 404)

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        if not self._authorized():
            return
        if not self._same_origin():
            return self._send_json({"error": "forbidden"}, 403)
        if path != "/api/query":
            return self._send_json({"error": "not found"}, 404)
        try:
            body = self._read_json()
            notebook_id = str(body.get("notebook_id") or "").strip()
            prompt = str(body.get("prompt") or "")
            conversation_id = body.get("conversation_id") or None
            new_conversation = bool(body.get("new_conversation", True))
        except (ValueError, AttributeError):
            return self._send_json({"error": "請求格式錯誤"}, 400)
        try:
            result = self.backend.query(notebook_id, prompt, conversation_id, new_conversation)
        except BackendError as e:
            return self._send_json(e.to_dict(), 502)
        except Exception as e:  # pragma: no cover - 意外錯誤
            return self._send_json({"error": "伺服器內部錯誤：" + str(e)}, 500)
        self._send_json(result)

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
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(body)


def make_server(
    backend: Backend, host: str = "127.0.0.1", port: int = 8765, password: str = ""
) -> ThreadingHTTPServer:
    handler = type("BoundHandler", (Handler,), {"backend": backend, "password": password or ""})
    return ThreadingHTTPServer((host, port), handler)


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="GNQT：經文分段送 Gemini Notebook 並合併成文章")
    p.add_argument("--backend", choices=["nlm", "mock"], default=os.environ.get("GNQT_BACKEND", "nlm"),
                   help="nlm＝真正查詢（預設）；mock＝模擬回答")
    p.add_argument("--host", default=os.environ.get("GNQT_HOST", "127.0.0.1"),
                   help="監聽位址（預設只給本機用；Docker 裡用 0.0.0.0）")
    p.add_argument("--password", default=os.environ.get("GNQT_PASSWORD", ""),
                   help="存取密碼（也可用 GNQT_PASSWORD 環境變數）")
    p.add_argument("--port", type=int, default=int(os.environ.get("GNQT_PORT", "8765")))
    p.add_argument("--profile", default=os.environ.get("NLM_PROFILE"), help="nlm 的帳號設定檔名稱")
    p.add_argument("--nlm-bin", default=None, help="nlm 指令的完整路徑")
    p.add_argument("--timeout", type=float, default=180.0, help="每段查詢最多等幾秒（預設 180）")
    p.add_argument("--mock-delay", type=float, default=0.6, help="模擬後端每段的延遲秒數")
    p.add_argument("--open", action="store_true", help="啟動後自動開瀏覽器")
    args = p.parse_args(argv)

    if args.host not in LOOPBACK_HOSTS and not args.password and os.environ.get("GNQT_ALLOW_NO_PASSWORD") != "1":
        print("錯誤：監聽 {} 時必須設定密碼（GNQT_PASSWORD）。".format(args.host), file=sys.stderr)
        print("如果前面已有會驗證身分的反向代理，可設 GNQT_ALLOW_NO_PASSWORD=1 略過。", file=sys.stderr)
        return 2

    backend = make_backend(
        args.backend,
        profile=args.profile,
        nlm_bin=args.nlm_bin,
        timeout=args.timeout,
        mock_delay=args.mock_delay,
    )
    srv = make_server(backend, args.host, args.port, args.password)
    url = "http://{}:{}".format("127.0.0.1" if args.host in ("0.0.0.0", "::") else args.host, args.port)
    print("GNQT 已啟動：{}（後端：{}{}）".format(url, backend.name, "，需要密碼" if args.password else ""), flush=True)
    if backend.name == "nlm" and not getattr(backend, "nlm_bin", None):
        print("警告：找不到 nlm 指令，請先安裝 notebooklm-mcp-cli 並執行 nlm login。")
    print("按 Ctrl+C 結束。")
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
