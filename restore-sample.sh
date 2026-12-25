#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
mode=--cloud
if [[ ${1:-} == --test ]]; then
  mode=--test
elif [[ ${1:-} != --confirmed ]]; then
  read -rp '恢复云端预设会替换全组当前演示数据，原数据自动备份。输入 Y 确认：' reply
  [[ $reply == [Yy] ]] || exit 0
fi
# Keep the operation alive if the SSH client disconnects. Only one job can run.
sudo -n systemd-run --wait --collect --unit=ailab4-sample-restore \
  --uid=ecs-user --working-directory="$PWD" \
  "$PWD/.runtime/node/bin/node" "$PWD/scripts/restore-sample.mjs" "$mode"
if [[ $mode == --test ]]; then
  echo "TEST OK"
else
  echo "云端预设已恢复，原数据在 ~/ailab4/demo-backups/ 下。"
fi
