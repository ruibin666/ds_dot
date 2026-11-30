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

# Install Node.js 24 LTS (matching dsh-cli engines >=24.9.0)
ARG NODE_VERSION=24.22.1
RUN ARCH="$(dpkg --print-architecture)" \
    && case "$ARCH" in amd64) NARCH=x64 ;; arm64) NARCH=arm64 ;; *) exit 1 ;; esac \
    && curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${NARCH}.tar.xz" \
      | tar -xJ -C /usr/local --strip-components=1

WORKDIR /opt/dsh-kernel
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

EXPOSE 3090 3091 6080
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
