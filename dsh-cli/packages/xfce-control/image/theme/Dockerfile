FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive PYTHONDONTWRITEBYTECODE=1
RUN apt-get update && apt-get install -y --no-install-recommends python3 ca-certificates
COPY install-build-deps.py /tmp/install-build-deps.py
RUN python3 /tmp/install-build-deps.py && rm -rf /var/lib/apt/lists/*
WORKDIR /repo
