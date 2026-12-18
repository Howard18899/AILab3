#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
umask 077
export PATH="$PWD/.runtime/node/bin:$PATH"
[[ $EUID != 0 && -f .env && -s dist/index.html ]] || { echo '请先用普通用户运行 bash install.sh'; exit 1; }
exec node server/index.js
