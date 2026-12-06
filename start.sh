#!/bin/sh
# 用法：./start.sh        真正查詢 Gemini Notebook
#       ./start.sh mock   模擬模式
cd "$(dirname "$0")"
if [ "$1" = "mock" ]; then
  shift
  exec python3 server.py --backend mock --open "$@"
fi
exec python3 server.py --open "$@"
