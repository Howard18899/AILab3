#!/usr/bin/env bash
# Stage a new release beside an offline old one. Never change the old installation.
set -euo pipefail
umask 077
[[ $# == 1 ]] || { echo '用法 bash update.sh /旧版本绝对目录'; exit 1; }
old=$(realpath -e -- "$1")
cd -- "$(dirname -- "$0")"
[[ "$old" != "$PWD" && ! -e data && ! -L data && ! -e .env && ! -L .env ]] || { echo '请在未初始化的独立新目录中执行'; exit 1; }
[[ -f "$old/data/platform.sqlite" && ! -L "$old/data" && -f "$old/.env" && ! -L "$old/.env" ]] || { echo '旧版本需要本地 .env 和默认 data 目录'; exit 1; }
export PATH="$old/.runtime/node/bin:$PATH"
(
  cd "$old"
  node --input-type=module <<'JS'
import { config } from './server/config.js'
import path from 'node:path'
import net from 'node:net'
if (config.dataDir!==path.resolve('data') || process.env.DATA_DIR && path.isAbsolute(process.env.DATA_DIR))
  throw Error('只支持相对路径 ./data，请单独迁移自定义目录')
const s=net.createServer()
s.on('error',()=>{console.error('请先停止旧服务并完成备份');process.exitCode=1})
s.listen(config.port,config.host,()=>s.close())
JS
)
cp -p -- "$old/.env" .env
chmod 600 .env
cp -a -- "$old/data" data
if [[ -x "$old/.runtime/node/bin/node" && ! -e .runtime ]]; then
  mkdir .runtime
  cp -a -- "$old/.runtime/node" .runtime/node
fi
bash install.sh
node --input-type=module <<'JS'
import {db,ensureAdmin} from './server/db.js'
await ensureAdmin()
if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) throw Error('新库完整性检查未通过')
db.close()
JS
echo '更新副本已就绪。旧目录未更改，请核对外部服务、备份和启动路径后再切换。'
