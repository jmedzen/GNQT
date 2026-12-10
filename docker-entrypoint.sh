#!/bin/sh
# 用 PUID／PGID 指定的使用者執行 GNQT（例如群暉 PUID=1026、PGID=100），沒設時用 1000／1000。
# /data 裡擁有者不對的檔案會改成這個使用者，nlm 登入資料夾保持只有自己能讀。
set -e

if [ "$(id -u)" != "0" ]; then
    # 已經用 docker run --user 指定使用者：照原樣執行
    exec "$@"
fi

PUID="${PUID:-1000}"
PGID="${PGID:-1000}"
case "$PUID$PGID" in
    *[!0-9]*|"") echo "錯誤：PUID、PGID 必須是數字（目前是 PUID=$PUID PGID=$PGID）" >&2; exit 2 ;;
esac
if [ "$PUID" = "0" ]; then
    echo "錯誤：不要用 PUID=0（root）執行 GNQT。" >&2
    exit 2
fi

# 讓 gnqt 這個帳號的 UID／GID 跟 PUID／PGID 一樣
GROUP="$(getent group "$PGID" | cut -d: -f1 || true)"
if [ -z "$GROUP" ]; then
    groupmod -o -g "$PGID" gnqt
    GROUP=gnqt
fi
if [ "$(id -u gnqt)" != "$PUID" ]; then
    usermod -o -u "$PUID" gnqt
fi
if [ "$(id -g gnqt)" != "$PGID" ]; then
    usermod -g "$GROUP" gnqt
fi

mkdir -p /data/nlm
find /data /home/gnqt -xdev \( ! -user "$PUID" -o ! -group "$PGID" \) -exec chown "$PUID:$PGID" {} + 2>/dev/null \
    || echo "警告：/data 有些檔案改不了擁有者；如果出現無法寫入，請在主機上執行 chown -R $PUID:$PGID 你的 data 資料夾。" >&2
chmod 700 /data/nlm

export HOME=/home/gnqt USER=gnqt LOGNAME=gnqt
exec setpriv --reuid="$PUID" --regid="$PGID" --init-groups -- "$@"
