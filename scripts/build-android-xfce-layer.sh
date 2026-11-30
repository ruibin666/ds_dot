#!/usr/bin/env bash
set -euo pipefail
REPO_ROOT="$(CDPATH= cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec bash "$REPO_ROOT/dsh-cli/packages/xfce-control/image/build-layer.sh" "$@"
