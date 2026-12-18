#!/usr/bin/env bash
# Offline backup of platform files only. Keep outside the project you will distribute.
set -euo pipefail
umask 077
cd -- "$(dirname -- "$0")"
export PATH="$PWD/.runtime/node/bin:$PATH"
[[ -f .env && ! -L .env && -f data/platform.sqlite && ! -L data ]] || { echo '仅支持默认 data 目录及本地 .env'; exit 1; }
node --input-type=module <<'JS'
import {config} from './server/config.js'
import path from 'node:path'
import net from 'node:net'
if (config.dataDir !== path.resolve('data')) throw Error('自定义数据目录请独立备份')
const s = net.createServer()
s.on('error',()=>{console.error('请先停止正式服务，释放端口后再备份'); process.exitCode=1})
s.listen(config.port,config.host,()=>s.close())
JS
mkdir -p backups
target=$(mktemp "$PWD/backups/platform-$(date +%Y%m%d-%H%M%S)-XXXXXXXX.tar.gz")
files=(.env data)
if [[ -f .runtime/stack/relay.json ]]; then
  files+=(.runtime/stack/.env .runtime/stack/relay.json .runtime/stack/compose.yml .runtime/stack/nginx .runtime/stack/students.nft)
fi
tar -czf "$target" "${files[@]}"
tar -tzf "$target" >/dev/null
printf '已备份平台目录与配置（含密钥，请妥善保管） %s\n' "$target"
echo '需单独备份 PostgreSQL、外部团队仓库及学生 Docker 卷。'
