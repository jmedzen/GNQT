"""專案：把每部經的分段、回答、文章存在伺服器上，並能在伺服器上背景跑完整部經。

存放方式（GNQT_PROJECTS_DIR，Docker 裡是 /data/projects）：
  <id>.json   一個專案一個檔，內容：
    {"id", "rev", "seg_rev", "created_at", "updated_at",
     "state": 網頁上的全部欄位（經名、經文、段落、回答、提示、合併的文章…）,
     "run":   伺服器背景查詢的進度}

rev：網頁每存一次 +1，用來發現「別的裝置同時改過」。
seg_rev：背景查詢每寫入一段 +1；網頁存檔時帶著它看到的 seg_rev，
         比伺服器舊的話，段落以伺服器為準（不會蓋掉剛查到的回答）。
"""

from __future__ import annotations

import json
import os
import re
import secrets
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable, Dict, List, Optional

ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,40}$")

DEFAULT_PROMPT = (
    "以下是《{title}》第 {index}／{total} 段經文：\n\n{segment}\n\n"
    "請根據這本筆記本裡的資料來源，為這段經文：\n"
    "1. 先用白話文解釋文意；\n"
    "2. 再說明其中重要的名相與義理；\n"
    "3. 如有可以對照的經論或祖師開示，請一併指出。\n"
    "請用繁體中文回答，直接寫正文，不要加開場白。"
)

RATE_RE = re.compile(r"rate.?limit|quota|\b429\b|too many requests|resource.?exhausted|稍後再試|用量|限流", re.I)
TRANSIENT_RE = re.compile(r"沒有回應|timed? ?out|timeout|temporar|503|502|connection", re.I)


class ProjectError(Exception):
    def __init__(self, message: str, status: int = 400, extra: Optional[Dict[str, Any]] = None):
        super().__init__(message)
        self.message = message
        self.status = status
        self.extra = extra or {}


def heading_text(seg: Dict[str, Any]) -> str:
    h = seg.get("heading") or []
    return " ".join(str(x.get("text", "")) for x in h if isinstance(x, dict))


def render_prompt(template: str, state: Dict[str, Any], i: int) -> str:
    segs = state.get("segments") or []
    seg = segs[i]
    values = {
        "segment": seg.get("text", ""),
        "index": i + 1,
        "total": len(segs),
        "title": state.get("title") or "（未命名）",
        "prev": segs[i - 1].get("text", "") if i > 0 else "",
        "next": segs[i + 1].get("text", "") if i < len(segs) - 1 else "",
        "heading": heading_text(seg),
    }
    return re.sub(r"\{(segment|index|total|title|prev|next|heading)\}",
                  lambda m: str(values[m.group(1)]), template or DEFAULT_PROMPT)


def summary(p: Dict[str, Any]) -> Dict[str, Any]:
    st = p.get("state") or {}
    segs = st.get("segments") or []
    run = p.get("run") or {}
    return {
        "id": p["id"],
        "title": st.get("title") or "（未命名）",
        "library_id": st.get("libraryId") or "",
        "segments": len(segs),
        "done": sum(1 for s in segs if s.get("status") == "done"),
        "has_article": bool((st.get("article") or "").strip()),
        "run_status": run.get("status") or "",
        "created_at": p.get("created_at"),
        "updated_at": p.get("updated_at"),
    }


class Projects:
    def __init__(self, root: str, jobs: Any = None):
        self.root = os.path.abspath(root)
        self.jobs = jobs  # server.JobManager，用 run_sync 查詢
        self.lock = threading.RLock()
        self.stops: Dict[str, threading.Event] = {}
        self.threads: Dict[str, threading.Thread] = {}
        self.retry_wait = float(os.environ.get("GNQT_RETRY_WAIT", "60"))
        self.error: Optional[str] = None
        try:
            os.makedirs(self.root, exist_ok=True)
            probe = os.path.join(self.root, ".write-test")
            with open(probe, "w") as f:
                f.write("ok")
            os.remove(probe)
            self._recover()
        except OSError as e:
            self.error = "專案資料夾無法寫入：{}（{}）".format(self.root, e)

    # ------------------------------------------------ 檔案
    def _path(self, pid: str) -> str:
        if not ID_RE.match(pid or ""):
            raise ProjectError("找不到這個專案。", 404)
        return os.path.join(self.root, pid + ".json")

    def _load(self, pid: str) -> Dict[str, Any]:
        try:
            with open(self._path(pid), encoding="utf-8") as f:
                return json.load(f)
        except FileNotFoundError:
            raise ProjectError("找不到這個專案（可能已被刪除）。", 404)
        except (OSError, ValueError) as e:
            raise ProjectError("讀取專案失敗：" + str(e), 500)

    def _write(self, p: Dict[str, Any]) -> None:
        if self.error:
            raise ProjectError(self.error, 503)
        path = self._path(p["id"])
        tmp = path + ".tmp-" + secrets.token_hex(4)
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(p, f, ensure_ascii=False)
        os.replace(tmp, path)

    def _recover(self) -> None:
        """伺服器重新啟動時，把沒跑完的背景查詢標成中斷。"""
        for name in os.listdir(self.root):
            if not name.endswith(".json"):
                continue
            try:
                p = self._load(name[:-5])
            except ProjectError:
                continue
            run = p.get("run") or {}
            if run.get("status") in ("running", "stopping"):
                run["status"] = "interrupted"
                run["message"] = "伺服器重新啟動過，背景查詢中斷了。按「送出尚未完成的段落」可以接著跑。"
                run["finished_at"] = time.time()
                for s in (p.get("state") or {}).get("segments") or []:
                    if s.get("status") == "running":
                        s["status"] = "done" if s.get("answer") else "idle"
                p["seg_rev"] = int(p.get("seg_rev") or 0) + 1
                self._write(p)

    # ------------------------------------------------ 公開操作
    def list(self) -> List[Dict[str, Any]]:
        if self.error:
            raise ProjectError(self.error, 503)
        out = []
        for name in os.listdir(self.root):
            if name.endswith(".json") and ID_RE.match(name[:-5]):
                try:
                    out.append(summary(self._load(name[:-5])))
                except ProjectError:
                    continue
        out.sort(key=lambda s: s.get("updated_at") or 0, reverse=True)
        return out

    def get(self, pid: str) -> Dict[str, Any]:
        with self.lock:
            return self._load(pid)

    @staticmethod
    def _clean_state(state: Any) -> Dict[str, Any]:
        if not isinstance(state, dict) or not isinstance(state.get("segments", []), list):
            raise ProjectError("專案格式不對。")
        st = dict(state)
        for k in ("projectId", "rev", "segRev", "run"):
            st.pop(k, None)
        return st

    def create(self, state: Any) -> Dict[str, Any]:
        st = self._clean_state(state)
        now = time.time()
        p = {"id": secrets.token_urlsafe(9), "rev": 1, "seg_rev": 1, "created_at": now,
             "updated_at": now, "state": st, "run": {}}
        with self.lock:
            self._write(p)
        return p

    def save(self, pid: str, state: Any, base_rev: int, seg_rev: int) -> Dict[str, Any]:
        st = self._clean_state(state)
        with self.lock:
            p = self._load(pid)
            if int(base_rev or 0) != int(p.get("rev") or 0):
                raise ProjectError("這個專案剛在別的地方改過，已載入最新的內容。", 409, {"project": p})
            out: Dict[str, Any] = {}
            running = (p.get("run") or {}).get("status") in ("running", "stopping")
            if running or int(seg_rev or 0) < int(p.get("seg_rev") or 0):
                # 背景查詢寫過段落：段落以伺服器為準
                st["segments"] = (p.get("state") or {}).get("segments") or []
                out["segments"] = st["segments"]
            p["state"] = st
            p["rev"] = int(p.get("rev") or 0) + 1
            p["updated_at"] = time.time()
            self._write(p)
            out.update({"rev": p["rev"], "seg_rev": p.get("seg_rev"), "updated_at": p["updated_at"],
                        "run": p.get("run") or {}})
            return out

    def delete(self, pid: str) -> None:
        with self.lock:
            p = self._load(pid)
            if (p.get("run") or {}).get("status") in ("running", "stopping"):
                raise ProjectError("這個專案正在背景查詢，請先停止。", 409)
            os.remove(self._path(pid))

    # ------------------------------------------------ 背景查詢
    def start_run(self, pid: str, ids: List[str], resolve_account: Callable[[str], Optional[str]],
                  client: str = "server") -> Dict[str, Any]:
        if self.jobs is None:
            raise ProjectError("伺服器沒有設定查詢功能。", 500)
        with self.lock:
            p = self._load(pid)
            run = p.get("run") or {}
            if run.get("status") in ("running", "stopping"):
                raise ProjectError("這個專案已經在背景查詢了。", 409)
            st = p.get("state") or {}
            nb = (str(st.get("notebookId") or "").strip() or str(st.get("notebookSelect") or "")).strip()
            if not nb:
                raise ProjectError("請先選擇筆記本，或輸入筆記本 ID。")
            known = {s.get("id") for s in st.get("segments") or []}
            ids = [i for i in ids if i in known]
            if not ids:
                raise ProjectError("沒有需要送出的段落。")
            account = resolve_account(str(st.get("account") or ""))
            cont = bool(st.get("continueConversation"))
            workers = 1 if cont else max(1, min(int(str(st.get("concurrency") or "1") or 1), self.jobs.max_concurrent))
            p["run"] = {"status": "running", "ids": ids, "total": len(ids), "done": 0, "failed": 0,
                        "started_at": time.time(), "finished_at": None, "message": "", "notebook_id": nb,
                        "account": account}
            for s in st.get("segments") or []:
                if s.get("id") in ids:
                    s["error"] = ""
            p["seg_rev"] = int(p.get("seg_rev") or 0) + 1
            self._write(p)
            stop = threading.Event()
            self.stops[pid] = stop
            t = threading.Thread(target=self._run, args=(pid, ids, nb, account, cont, workers, stop, client),
                                 daemon=True)
            self.threads[pid] = t
            t.start()
            return p["run"]

    def stop_run(self, pid: str) -> Dict[str, Any]:
        with self.lock:
            p = self._load(pid)
            run = p.get("run") or {}
            ev = self.stops.get(pid)
            if run.get("status") == "running" and ev:
                ev.set()
                run["status"] = "stopping"
                run["message"] = "正在停止：等目前這一段查完就停。"
                p["run"] = run
                p["seg_rev"] = int(p.get("seg_rev") or 0) + 1
                self._write(p)
            return run

    def wait(self, pid: str, timeout: float = 30) -> None:
        """測試用：等背景查詢結束。"""
        t = self.threads.get(pid)
        if t:
            t.join(timeout)

    def _update(self, pid: str, fn: Callable[[Dict[str, Any]], Any]) -> Any:
        with self.lock:
            p = self._load(pid)
            res = fn(p)
            p["seg_rev"] = int(p.get("seg_rev") or 0) + 1
            self._write(p)
            return res

    def _query(self, pid, nb, prompt, conv, new_conv, account, stop, client):
        """查一段；被限流時等一下再試（最多 4 次），逾時等暫時錯誤重試 1 次。"""
        from gnqt_backends import BackendError  # 避免循環匯入

        rate_tries = 0
        transient_tries = 0
        while True:
            job = self.jobs.run_sync(nb, prompt, conv, new_conv, client, account)
            if job["status"] == "done":
                return job
            text = (job.get("error") or "") + " " + (job.get("hint") or "")
            wait = None
            if RATE_RE.search(text) and rate_tries < 4:
                wait = self.retry_wait * (2 ** rate_tries)
                rate_tries += 1
                msg = "Google 暫時限制查詢次數，{:.0f} 秒後自動重試（第 {} 次）。".format(wait, rate_tries)
            elif TRANSIENT_RE.search(text) and transient_tries < 1:
                wait = min(self.retry_wait, 15)
                transient_tries += 1
                msg = "查詢沒有回應，{:.0f} 秒後重試一次。".format(wait)
            if wait is None or stop.is_set():
                raise BackendError(job.get("error") or "查詢失敗", job.get("hint"))

            def note(p, m=msg):
                p.setdefault("run", {})["message"] = m
            self._update(pid, note)
            if stop.wait(wait):
                raise BackendError("已停止。")

            def clear(p):
                p.setdefault("run", {})["message"] = ""
            self._update(pid, clear)

    def _run(self, pid, ids, nb, account, cont, workers, stop, client):
        from gnqt_backends import BackendError

        conv = {"id": ""}
        fails = {"streak": 0}
        queue = list(ids)
        qlock = threading.Lock()

        def take():
            with qlock:
                return queue.pop(0) if queue else None

        def one(sid):
            def begin(p):
                st = p.get("state") or {}
                segs = st.get("segments") or []
                idx = next((i for i, s in enumerate(segs) if s.get("id") == sid), -1)
                if idx < 0 or not str(segs[idx].get("text") or "").strip():
                    return None
                segs[idx]["status"] = "running"
                segs[idx]["error"] = ""
                p["run"]["current"] = idx + 1
                return render_prompt(st.get("promptTemplate") or "", st, idx), segs[idx].get("text", "")
            got = self._update(pid, begin)
            if got is None:
                def skip(p):
                    p["run"]["done"] += 1
                self._update(pid, skip)
                return
            prompt, sent = got
            use_conv = conv["id"] if cont else ""
            try:
                job = self._query(pid, nb, prompt, use_conv or None, not use_conv, account, stop, client)
                if cont and job.get("conversation_id"):
                    conv["id"] = job["conversation_id"]
                fails["streak"] = 0

                def finish(p):
                    for s in (p.get("state") or {}).get("segments") or []:
                        if s.get("id") == sid:
                            s.update(answer=job.get("answer") or "", answeredText=sent, status="done", error="",
                                     conversationId=job.get("conversation_id") or "")
                    p["run"]["done"] += 1
                self._update(pid, finish)
            except BackendError as e:
                stopped = stop.is_set()
                if not stopped:
                    fails["streak"] += 1

                def failed(p):
                    for s in (p.get("state") or {}).get("segments") or []:
                        if s.get("id") == sid:
                            if stopped:
                                s.update(status="done" if s.get("answer") else "idle", error="")
                            else:
                                s.update(status="error", error=e.message + ("　" + e.hint if e.hint else ""))
                    if not stopped:
                        p["run"]["failed"] += 1
                    p["run"]["done"] += 1
                self._update(pid, failed)
                if fails["streak"] >= 3:
                    stop.set()
                    self._update(pid, lambda p: p["run"].__setitem__(
                        "message", "連續 3 段失敗，已暫停背景查詢。請看失敗原因（例如登入失效），處理後再送出。"))

        def worker():
            while not stop.is_set():
                sid = take()
                if sid is None:
                    return
                one(sid)

        try:
            if workers <= 1:
                worker()
            else:
                with ThreadPoolExecutor(max_workers=workers) as ex:
                    for f in [ex.submit(worker) for _ in range(workers)]:
                        f.result()
        finally:
            def end(p):
                run = p.get("run") or {}
                halted = stop.is_set()
                for s in (p.get("state") or {}).get("segments") or []:
                    if s.get("status") == "running":
                        s["status"] = "done" if s.get("answer") else "idle"
                run["status"] = "stopped" if halted else "done"
                run["finished_at"] = time.time()
                run.pop("current", None)
                if halted and not run.get("message", "").startswith("連續"):
                    run["message"] = "已停止。"
                elif not halted:
                    run["message"] = ""
                p["run"] = run
            try:
                self._update(pid, end)
            except ProjectError:
                pass
            with self.lock:
                self.stops.pop(pid, None)
