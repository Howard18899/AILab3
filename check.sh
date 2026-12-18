#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
export PATH="$PWD/.runtime/node/bin:$PATH"
node --input-type=module - "$@" <<'JS'
import {config as c} from './server/config.js'
const base = 'http://127.0.0.1:'+c.port+'/lab-api/'
let health
for(let i=0;i<15;i++){
  try {
    const r = await fetch(base+'mode',{signal:AbortSignal.timeout(2000)})
    if (r.headers.get('X-AILab-Version')!=='3' || (await r.json()).demo!==false) throw Error('版本不匹配')
    health = await (await fetch(base+'health',{signal:AbortSignal.timeout(6000)})).json()
    if (health.ok) break
  } catch {}
  await new Promise(r=>setTimeout(r,800))
}
if (!health?.ok) throw Error('未能确认本机 AILab3 正式服务，请检查端口、版本和启动日志')
console.log('正式平台正常，端口',c.port)
console.log('Docker 与学生镜像',health.docker?'就绪':'未就绪')
console.log('中转配置字段',c.newApiAdminToken && c.newApiServiceUserId && c.tokenEncryptionKey?'已填写，尚未调用模型':'未配齐')
if (process.argv.includes('--strict') && (!health.docker || !c.newApiAdminToken || !c.newApiServiceUserId || !c.tokenEncryptionKey)) process.exitCode=1
JS
if [[ -f .runtime/stack/complete ]]; then
  systemctl is-active --quiet ailab3-isolation
  systemctl is-active --quiet ailab3-proxy
  systemctl is-active --quiet ailab3
  python3 deploy/linux/relay.py check
  curl --fail --silent --show-error --max-time 8 --cacert .runtime/stack/nginx/lab.crt https://127.0.0.1:18443/lab-api/health
  echo
fi
