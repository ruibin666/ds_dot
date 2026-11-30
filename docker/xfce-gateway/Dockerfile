FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive \
    DSH_HOME=/data/dsh-home \
    DS_DOT_RUNTIME=docker-remote \
    DS_DOT_PROFILE=xfce-desktop \
    DS_DOT_WORKER_MODE=process \
    DS_DOT_DESKTOP_ENABLED=1 \
    DS_DOT_DESKTOP_VNC_PATH=/api/v1/desktop/vnc \
    DS_DOT_DESKTOP_RESOLUTION=1280x720 \
    DISPLAY=:1

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl git dbus-x11 \
    xfce4 xfce4-terminal tigervnc-standalone-server novnc websockify xdotool \
    && rm -rf /var/lib/apt/lists/*

# Match the repository Node version; require a reviewed upstream checksum.
ARG NODE_VERSION=26.0.0
ARG NODE_SHA256
RUN ARCH="$(dpkg --print-architecture)" \
    && case "$ARCH" in amd64) NARCH=x64 ;; arm64) NARCH=arm64 ;; *) exit 1 ;; esac \
    && test -n "$NODE_SHA256" \
    && curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${NARCH}.tar.xz" -o /tmp/node.tar.xz \
    && echo "$NODE_SHA256  /tmp/node.tar.xz" | sha256sum -c - \
    && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 \
    && rm /tmp/node.tar.xz

WORKDIR /opt/dsh-kernel
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

EXPOSE 3090 3091 6080
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
