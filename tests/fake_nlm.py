#!/usr/bin/env python3
"""測試用的假 nlm 指令：模仿 notebooklm-mcp-cli 0.16.x 的 --json 輸出。

把收到的參數寫到環境變數 FAKE_NLM_LOG 指定的檔案，方便測試檢查。
"""
import json
import os
import sys

args = sys.argv[1:]
log = os.environ.get("FAKE_NLM_LOG")
if log:
    with open(log, "a", encoding="utf-8") as f:
        f.write(json.dumps(args, ensure_ascii=False) + "\n")

mode = os.environ.get("FAKE_NLM_MODE", "ok")

if args[:2] == ["notebook", "list"]:
    if mode == "auth":
        print(json.dumps({"status": "error", "error": "Not authenticated", "hint": "Run 'nlm login'"}))
        sys.exit(1)
    print(json.dumps([{"id": "nb-1", "title": "心經講義", "source_count": 2, "updated_at": "2026-12-01"}],
                     ensure_ascii=False, indent=2))
    sys.exit(0)

state_path = os.environ.get("FAKE_NLM_STATE")


def _profiles():
    if state_path and os.path.exists(state_path):
        with open(state_path, encoding="utf-8") as f:
            return json.load(f)
    return {}


def _save(p):
    with open(state_path, "w", encoding="utf-8") as f:
        json.dump(p, f)


if args[:3] == ["login", "profile", "list"]:
    profs = _profiles()
    if not profs:
        print("No profiles found.")
    else:
        print("Available profiles:")
        for n, e in profs.items():
            print("  {}: {}".format(n, e))
    sys.exit(0)

if args[:3] == ["login", "profile", "delete"]:
    profs = _profiles()
    if args[3] not in profs:
        print("Error: Profile '{}' not found".format(args[3]))
        sys.exit(1)
    del profs[args[3]]
    _save(profs)
    print("Deleted profile: " + args[3])
    sys.exit(0)

if args[:2] == ["login", "--manual"]:
    path = args[args.index("--file") + 1]
    name = args[args.index("--profile") + 1]
    with open(path, encoding="utf-8") as f:
        text = f.read()
    if "SID=" not in text:
        print("Error: Parsed cookies don't appear to be valid for NotebookLM (got " + text[:40] + ")")
        sys.exit(1)
    profs = _profiles()
    profs[name] = name + "@example.com"
    _save(profs)
    print("Successfully authenticated! Profile saved: " + name)
    sys.exit(0)

if args[:2] == ["login", "--check"]:
    if mode == "auth":
        print("Authentication expired")
        sys.exit(2)
    print("Authenticated as test account")
    sys.exit(0)

if args[:2] == ["notebook", "query"]:
    nb, question = args[2], args[3]
    if mode == "auth":
        print(json.dumps({"status": "error",
                          "error": "NotebookLM authentication is no longer valid. Run 'nlm login' and retry.",
                          "hint": "Run 'nlm login' for the active profile."}))
        sys.exit(1)
    if mode == "noise":
        print("Update available: 0.17.0")
    if mode == "garbage":
        print("Traceback (most recent call last): boom")
        sys.exit(2)
    conv = "conv-existing" if "--conversation-id" in args else "conv-new"
    print(json.dumps({"answer": "回答：" + question[:20] + " [1]", "question": question,
                      "conversation_id": conv, "sources_used": [], "citations": {}, "references": []},
                     ensure_ascii=False, indent=2))
    sys.exit(0)

print(json.dumps({"status": "error", "error": "unknown command"}))
sys.exit(1)
