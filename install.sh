#!/usr/bin/env bash
# Run from a fresh, unpacked AILab3 source tree, as the service account.
set -euo pipefail
cd -- "$(dirname -- "$0")"
umask 077
if [[ ${1:-} == --full ]]; then
  shift
  exec bash deploy/linux/stack.sh "$@"
fi
if [[ -f data/platform.sqlite && ! -f .env ]]; then
  echo '已有数据库，请先恢复对应的 .env。'; exit 1
fi
images=0
profile=generic
service=0
for arg in "$@"; do
  case "$arg" in
    --images) images=1 ;;
    --deepseek) profile=deepseek ;;
    --systemd) service=1 ;;
    *) echo '用法 bash install.sh --full [--deepseek] 或 bash install.sh [--images] [--deepseek] [--systemd]' >&2; exit 2 ;;
  esac
done
[[ $(uname -s) == Linux && $EUID != 0 ]] || { echo '请在 Linux 上使用普通用户。'; exit 1; }
[[ ! -e .env || -f .env && ! -L .env ]] || { echo '请检查 .env 文件类型'; exit 1; }
if ((service)); then
  [[ $PWD =~ ^/[a-zA-Z0-9_./-]+$ ]] || { echo '服务目录请使用英文、数字、下划线、点和短横线'; exit 1; }
  if [[ -e /etc/systemd/system/ailab3.service ]] || systemctl cat ailab3.service >/dev/null 2>&1; then
    echo '已存在 ailab3 服务，请在新目录安装并按升级指南操作。'; exit 1
  fi
fi
export PATH="$PWD/.runtime/node/bin:$PATH"
if ! command -v node >/dev/null || ! node -e "require('node:sqlite');process.exit(+ (Number(process.versions.node.split('.')[0])<24))" 2>/dev/null; then
  [[ $(uname -m) == x86_64 ]] || { echo '此架构请先安装 Node.js 24'; exit 1; }
  for tool in curl tar xz sha256sum; do command -v "$tool" >/dev/null || { echo "请安装 $tool"; exit 1; }; done
  mkdir -p .runtime/node
  (
    cd .runtime
    url=https://nodejs.org/dist/latest-v24.x
    curl -fsSL --retry 3 "$url/SHASUMS256.txt" -o sums.txt
    file=$(awk '$2 ~ /^node-v24\.[0-9]+\.[0-9]+-linux-x64\.tar\.xz$/ {print $2}' sums.txt)
    [[ $file =~ ^node-v24\.[0-9]+\.[0-9]+-linux-x64\.tar\.xz$ ]]
    curl -fsSL --retry 3 "$url/$file" -o "$file"
    awk -v f="$file" '$2==f {print}' sums.txt | sha256sum -c -
    tar -xJf "$file" --strip-components=1 -C node
  )
fi
node --version
if ((images)); then
  docker info >/dev/null
  if docker image inspect ailab3-student:"$profile" >/dev/null 2>&1 || docker image inspect ailab3-team:1 >/dev/null 2>&1; then
    echo '目标镜像标签已存在，请保留已有镜像并省略 --images，或按文档使用新标签构建。'; exit 1
  fi
  patch=dsh-lab.patch.yml
  if [[ $profile == deepseek ]]; then patch=dsh-deepseek.patch.yml; fi
  DOCKER_BUILDKIT=1 docker build --build-arg "HARNESS_PROFILE=$patch" -t "ailab3-student:$profile" deploy/student-image
  docker build -f deploy/teamwork/Dockerfile -t ailab3-team:1 .
fi
npm ci --include=dev --no-audit --no-fund
npm run build
if [[ ! -e .env ]]; then
  [[ ! -e data/platform.sqlite ]] || { echo '已有数据库，请先恢复对应的 .env，避免生成错误密钥。'; exit 1; }
  node scripts/init-production.mjs "$profile" "$images"
else
  echo '已保留 .env。请核对现有模型和镜像配置。'
fi
if ((service)); then
  node --input-type=module -e "import {config} from './server/config.js';import net from 'node:net'; if(config.host!=='127.0.0.1')throw Error('自动注册仅支持回环地址'); const s=net.createServer();s.listen(config.port,config.host,()=>s.close())"
  unit=$(mktemp)
  trap 'rm -f -- "$unit"' EXIT
  cat >"$unit" <<UNIT
[Unit]
Description=AILab3
After=network-online.target docker.service
[Service]
WorkingDirectory=$PWD
User=$(id -un)
Environment="PATH=$PWD/.runtime/node/bin:$(dirname "$(command -v node)"):/usr/local/bin:/usr/bin:/bin"
ExecStart=$(command -v node) $PWD/server/index.js
Restart=on-failure
UMask=0077
[Install]
WantedBy=multi-user.target
UNIT
  sudo install -m 0644 "$unit" /etc/systemd/system/ailab3.service
  sudo systemctl daemon-reload
  sudo systemctl enable --now ailab3.service
  bash check.sh
else
  echo '构建完成。使用 bash start.sh 启动正式服务。'
fi
echo '学生工作区还需 Docker、网络隔离及专用 New API 配置，详见部署说明。'
