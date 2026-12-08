"""查詢後端：把一段提示送到 Gemini Notebook（NotebookLM）並取回回答。

兩個後端實作同一個介面：
- MockBackend：模擬回答，不連網，用來在任何機器上測試整個流程。
- NlmBackend：呼叫 notebooklm-mcp-cli 提供的 `nlm` 指令（需先在本機 `nlm login`）。

只用 Python 標準函式庫，相容 Python 3.8+。
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import threading
import time
from typing import Any, Dict, List, Optional


class BackendError(Exception):
    """查詢失敗。message 給使用者看，hint 是建議的下一步。"""

    def __init__(self, message: str, hint: Optional[str] = None):
        super().__init__(message)
        self.message = message
        self.hint = hint

    def to_dict(self) -> Dict[str, Any]:
        d: Dict[str, Any] = {"error": self.message}
        if self.hint:
            d["hint"] = self.hint
        return d


class Backend:
    name = "base"

    def info(self) -> Dict[str, Any]:
        return {"backend": self.name}

    def list_notebooks(self) -> List[Dict[str, Any]]:
        raise NotImplementedError

    def check_login(self) -> Dict[str, Any]:
        """回傳 {"ok": bool, "output": str}，說明 Google 登入是否有效。"""
        raise NotImplementedError

    def query(
        self,
        notebook_id: str,
        prompt: str,
        conversation_id: Optional[str] = None,
        new_conversation: bool = True,
    ) -> Dict[str, Any]:
        """回傳 {"answer": str, "conversation_id": str | None}。"""
        raise NotImplementedError


# ---------------------------------------------------------------- 模擬後端


class MockBackend(Backend):
    """不連網的模擬後端。

    - 每次查詢等待 delay 秒，模擬真實延遲。
    - 提示中含有 "#FAIL" 時回傳錯誤，方便測試失敗與重試。
    - 回答內容帶有 [1] 之類的引用標記，方便測試「移除引用標記」。
    """

    name = "mock"

    NOTEBOOKS = [
        {"id": "mock-notebook-heart-sutra", "title": "（模擬）般若心經講義", "source_count": 3},
        {"id": "mock-notebook-diamond-sutra", "title": "（模擬）金剛經注疏", "source_count": 5},
    ]

    def __init__(self, delay: float = 0.6):
        self.delay = delay
        self._lock = threading.Lock()
        self._conversations: Dict[str, int] = {}

    def info(self) -> Dict[str, Any]:
        return {"backend": self.name, "delay": self.delay}

    def list_notebooks(self) -> List[Dict[str, Any]]:
        return list(self.NOTEBOOKS)

    def check_login(self) -> Dict[str, Any]:
        return {"ok": True, "output": "（模擬模式）不需要登入 Google。"}

    def query(self, notebook_id, prompt, conversation_id=None, new_conversation=True):
        if not notebook_id:
            raise BackendError("沒有指定筆記本。", "請先選擇或輸入筆記本 ID。")
        if not prompt.strip():
            raise BackendError("提示是空的。")
        time.sleep(self.delay)
        if "#FAIL" in prompt:
            raise BackendError("（模擬）查詢失敗。", "這是測試用的失敗，把 #FAIL 拿掉再重試即可。")

        with self._lock:
            if conversation_id and not new_conversation and conversation_id in self._conversations:
                cid = conversation_id
            else:
                cid = "mock-conv-" + hashlib.sha1(
                    (notebook_id + prompt + str(time.time())).encode("utf-8")
                ).hexdigest()[:10]
                self._conversations[cid] = 0
            self._conversations[cid] += 1
            turn = self._conversations[cid]

        excerpt = " ".join(prompt.split())[:60]
        answer = (
            "（模擬回答，第 {turn} 輪）這是筆記本「{nb}」對以下提示的模擬解說：「{ex}…」[1]\n\n"
            "這一段的要旨在於觀照諸法因緣所生，不執取於相。[2, 3] "
            "實際使用時，這裡會是 Gemini Notebook 根據你的資料來源所寫的回答。"
        ).format(turn=turn, nb=notebook_id, ex=excerpt)
        return {"answer": answer, "conversation_id": cid}


# ---------------------------------------------------------------- nlm 後端


def _extract_json(text: str) -> Any:
    """從 nlm 的輸出中取出 JSON（容許前後夾雜其他文字）。"""
    text = text.strip()
    if not text:
        raise ValueError("empty output")
    try:
        return json.loads(text)
    except ValueError:
        pass
    decoder = json.JSONDecoder()
    for i, ch in enumerate(text):
        if ch in "{[":
            try:
                obj, _ = decoder.raw_decode(text[i:])
                return obj
            except ValueError:
                continue
    raise ValueError("no JSON found in output")


class NlmBackend(Backend):
    """透過 notebooklm-mcp-cli 的 `nlm` 指令查詢。

    使用的指令（取自 notebooklm-mcp-cli 0.16.x 原始碼）：
      nlm notebook list --json
      nlm notebook query <筆記本ID或別名> <問題> --json [--timeout 秒]
          [--new-conversation | --conversation-id ID] [--profile 名稱]
    """

    name = "nlm"

    def __init__(
        self,
        nlm_bin: Optional[str] = None,
        profile: Optional[str] = None,
        timeout: float = 180.0,
    ):
        self.nlm_bin = nlm_bin or os.environ.get("NLM_BIN") or shutil.which("nlm") or _guess_nlm()
        self.profile = profile
        self.timeout = timeout

    def info(self) -> Dict[str, Any]:
        return {
            "backend": self.name,
            "nlm_bin": self.nlm_bin,
            "profile": self.profile,
            "timeout": self.timeout,
        }

    def _run(self, args: List[str], timeout: float) -> Any:
        if not self.nlm_bin:
            raise BackendError(
                "找不到 nlm 指令。",
                "請先執行 `uv tool install notebooklm-mcp-cli`，或用 NLM_BIN 指定 nlm 的路徑。",
            )
        cmd = [self.nlm_bin] + args
        if self.profile:
            cmd += ["--profile", self.profile]
        env = dict(os.environ)
        env.setdefault("PYTHONIOENCODING", "utf-8")
        env["NO_COLOR"] = "1"
        try:
            proc = subprocess.run(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=timeout,
                env=env,
            )
        except FileNotFoundError:
            raise BackendError(
                "找不到 nlm 指令：" + self.nlm_bin,
                "請先執行 `uv tool install notebooklm-mcp-cli`，或用 --nlm-bin 指定正確路徑。",
            )
        except subprocess.TimeoutExpired:
            raise BackendError(
                "Gemini Notebook 在 {:.0f} 秒內沒有回應。".format(timeout),
                "可以重試，或用 --timeout 把等待時間調長。",
            )

        out = proc.stdout.decode("utf-8", "replace")
        err = proc.stderr.decode("utf-8", "replace")
        try:
            data = _extract_json(out)
        except ValueError:
            detail = (err or out).strip()[-500:]
            raise BackendError(
                "nlm 沒有回傳可讀的結果（結束碼 {}）。".format(proc.returncode),
                detail or "請在終端機手動執行同樣的 nlm 指令看看錯誤訊息。",
            )
        if isinstance(data, dict) and (data.get("status") == "error" or ("error" in data and "answer" not in data)):
            msg = str(data.get("error") or "nlm 回報錯誤")
            hint = data.get("hint")
            login_hint = os.environ.get("GNQT_LOGIN_HINT")
            if login_hint and "login" in (msg + " " + str(hint or "")).lower():
                hint = login_hint
            raise BackendError(msg, hint)
        if proc.returncode != 0:
            raise BackendError("nlm 執行失敗（結束碼 {}）。".format(proc.returncode), err.strip()[-500:] or None)
        return data

    def list_notebooks(self) -> List[Dict[str, Any]]:
        data = self._run(["notebook", "list", "--json"], timeout=90)
        if isinstance(data, dict):
            data = data.get("notebooks") or data.get("items") or []
        result = []
        for nb in data or []:
            if isinstance(nb, dict) and nb.get("id"):
                result.append(
                    {
                        "id": nb["id"],
                        "title": nb.get("title") or nb["id"],
                        "source_count": nb.get("source_count"),
                    }
                )
        return result

    def check_login(self) -> Dict[str, Any]:
        if not self.nlm_bin:
            return {"ok": False, "output": "找不到 nlm 指令。"}
        cmd = [self.nlm_bin, "login", "--check"]
        if self.profile:
            cmd += ["--profile", self.profile]
        env = dict(os.environ)
        env["NO_COLOR"] = "1"
        env.setdefault("PYTHONIOENCODING", "utf-8")
        try:
            proc = subprocess.run(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                  stderr=subprocess.STDOUT, timeout=90, env=env)
        except (OSError, subprocess.TimeoutExpired) as e:
            return {"ok": False, "output": "無法執行 nlm login --check：" + str(e)}
        out = proc.stdout.decode("utf-8", "replace").strip()
        return {"ok": proc.returncode == 0, "output": out[-2000:]}

    def build_query_args(self, notebook_id, prompt, conversation_id=None, new_conversation=True):
        args = ["notebook", "query", notebook_id, prompt, "--json", "--timeout", str(int(self.timeout))]
        if conversation_id and not new_conversation:
            args += ["--conversation-id", conversation_id]
        else:
            args += ["--new-conversation"]
        return args

    def query(self, notebook_id, prompt, conversation_id=None, new_conversation=True):
        if not notebook_id:
            raise BackendError("沒有指定筆記本。", "請先選擇或輸入筆記本 ID。")
        if not prompt.strip():
            raise BackendError("提示是空的。")
        args = self.build_query_args(notebook_id, prompt, conversation_id, new_conversation)
        data = self._run(args, timeout=self.timeout + 30)
        if not isinstance(data, dict) or not isinstance(data.get("answer"), str):
            raise BackendError("nlm 的回傳結果裡沒有回答。")
        return {"answer": data["answer"], "conversation_id": data.get("conversation_id")}


def _guess_nlm() -> Optional[str]:
    """uv tool 預設把指令裝在 ~/.local/bin；從圖形介面啟動時 PATH 可能沒有它。"""
    for p in ("~/.local/bin/nlm", "/opt/homebrew/bin/nlm", "/usr/local/bin/nlm"):
        path = os.path.expanduser(p)
        if os.path.isfile(path) and os.access(path, os.X_OK):
            return path
    return None


def make_backend(name: str, **kwargs) -> Backend:
    if name == "mock":
        return MockBackend(delay=kwargs.get("mock_delay", 0.6))
    if name == "nlm":
        return NlmBackend(
            nlm_bin=kwargs.get("nlm_bin"),
            profile=kwargs.get("profile"),
            timeout=kwargs.get("timeout", 180.0),
        )
    raise ValueError("unknown backend: " + name)
