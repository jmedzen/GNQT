# GNQT：經文分段送 Gemini Notebook 並合併成文章
FROM python:3.12-slim

# 要安裝的 notebooklm-mcp-cli 版本；INSTALL_NLM=false 可做出只有模擬模式的映像檔
ARG NLM_VERSION=0.16.10
ARG INSTALL_NLM=true
# 繁簡轉換（匯出、搜尋用），純 Python
ARG OPENCC_VERSION=0.1.7

ENV PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    # nlm 的登入資料放在 /data/nlm（掛 volume，重開不會不見）
    NOTEBOOKLM_MCP_CLI_PATH=/data/nlm \
    GNQT_LIBRARY_DIR=/data/library \
    # 專案（段落、回答、文章）存這裡，換電腦打開也能接著做
    GNQT_PROJECTS_DIR=/data/projects \
    # 容器裡沒有系統鑰匙圈，登入資料用檔案保存
    NLM_AUTH_STORAGE=file \
    # 容器裡沒有瀏覽器，關掉需要瀏覽器的自動重新登入
    NOTEBOOKLM_DISABLE_HEADLESS_REFRESH=1 \
    GNQT_HOST=0.0.0.0 \
    GNQT_PORT=8590 \
    GNQT_BACKEND=nlm \
    GNQT_LOGIN_HINT="登入失效了：請到管理頁 /admin 的「Google 帳號」，用同一個帳號名稱重新登入。"

RUN pip install "opencc-python-reimplemented==${OPENCC_VERSION}" \
    && if [ "$INSTALL_NLM" = "true" ]; then \
        pip install "notebooklm-mcp-cli==${NLM_VERSION}"; \
    fi \
    && useradd --create-home --uid 1000 gnqt \
    && mkdir -p /data/nlm \
    && chown -R gnqt:gnqt /data \
    && chmod 700 /data/nlm

WORKDIR /app
COPY server.py gnqt_backends.py gnqt_library.py gnqt_accounts.py gnqt_projects.py gnqt_export.py ./
COPY static ./static
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

# 容器以 root 啟動，入口程式依 PUID／PGID（預設 1000／1000）調整使用者、修正 /data 的擁有者，
# 再降成那個使用者執行 GNQT。
ENV PUID=1000 PGID=1000
VOLUME ["/data"]
EXPOSE 8590

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD python3 -c "import os,urllib.request; urllib.request.urlopen('http://127.0.0.1:%s/healthz' % os.environ.get('GNQT_PORT','8590'), timeout=4)" || exit 1

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["python3", "server.py"]
