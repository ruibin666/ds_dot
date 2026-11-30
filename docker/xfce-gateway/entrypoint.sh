#!/usr/bin/env bash
set -euo pipefail

mkdir -p "${DSH_HOME:-/data/dsh-home}" /tmp/.X11-unix

Xvnc :1 -geometry "${DS_DOT_DESKTOP_RESOLUTION:-1280x720}" -depth 24 -SecurityTypes None -localhost yes >/tmp/xvnc.log 2>&1 &
sleep 1
DISPLAY=:1 dbus-launch --exit-with-session startxfce4 >/tmp/xfce.log 2>&1 &
websockify --web /usr/share/novnc 0.0.0.0:6080 127.0.0.1:5901 >/tmp/novnc.log 2>&1 &

exec node /opt/dsh-kernel/dsh-cli/bin/ds-dot gateway --port "${GATEWAY_PORT:-3090}" --proxy "${GATEWAY_PROXY_PORT:-3091}" --proxy-host 0.0.0.0 "$@"
