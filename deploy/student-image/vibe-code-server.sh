#!/bin/sh
set -eu

auth=${VIBE_CODE_SERVER_AUTH:-none}
bind_addr=${VIBE_CODE_SERVER_BIND_ADDR:-0.0.0.0:8080}
workspace=${VIBE_WORKSPACE:-/workspace}

case "$auth" in
  none) ;;
  password)
    if [ -z "${PASSWORD:-}" ] && [ -z "${HASHED_PASSWORD:-}" ]; then
      echo 'code-server: password 模式需要 Bootstrap JSON 提供 PASSWORD 或 HASHED_PASSWORD' >&2
      exit 1
    fi
    ;;
  *)
    echo 'code-server: VIBE_CODE_SERVER_AUTH 只支持 none 或 password' >&2
    exit 1
    ;;
esac

exec code-server \
  --bind-addr "$bind_addr" \
  --auth "$auth" \
  --disable-telemetry \
  --disable-update-check \
  "$workspace" "$@"
