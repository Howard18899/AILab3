#!/usr/bin/env bash
# New dedicated Ubuntu host only. This path never upgrades an existing service.
set -euo pipefail
umask 077
cd -- "$(dirname -- "$0")/../.."
die(){ echo "$*" >&2; exit 1; }
[[ $EUID != 0 && $(uname -m) == x86_64 && -d /run/systemd/system ]] || die '请用 Ubuntu x86-64 的普通部署用户运行'
[[ $PWD =~ ^/[a-zA-Z0-9_./-]+$ && $PWD != /tmp/* ]] || die '请使用稳定的英文路径，如 ~/ailab3'
[[ $# -eq 0 || ( $# -eq 1 && $1 == --deepseek ) ]] || die '用法 bash install.sh --full [--deepseek]'
profile=generic
[[ ${1:-} != --deepseek ]] || profile=deepseek
. /etc/os-release
[[ $ID == ubuntu && ( $VERSION_ID == 24.04 || $VERSION_ID == 26.04 ) ]] || die '全自动模式适用于 Ubuntu 24.04 或 26.04'
st="$PWD/.runtime/stack"
export PATH="$PWD/.runtime/node/bin:$PATH"
export AILAB_PROJECT=ailab3 AILAB_API_PORT=7070
unset DOCKER_HOST DOCKER_CONTEXT COMPOSE_PROJECT_NAME COMPOSE_FILE DOTENV_CONFIG_PATH
[[ ! -L .runtime && ! -L $st && ! -L .env ]] || die '部署目录不可为符号链接'
if [[ -f $st/complete ]]; then
  [[ $(cat "$st/complete") == "$profile" ]] || die '已安装其他模式，拒绝覆盖'
  bash check.sh --strict
  exit
fi
[[ ! -e data/platform.sqlite && ! -e "$HOME/ailab2/data/platform.sqlite" ]] || die '检测到已有平台，请使用升级路径'
for s in ailab ailab3 ailab3-isolation ailab3-proxy; do
  if systemctl cat "$s.service" >/dev/null 2>&1; then die "已有服务 $s，停止安装"; fi
done
[[ ! -e /etc/ailab3-students.nft ]] || die '已有隔离配置'
[[ ! -e .env || -f $st/profile ]] || die '已有配置，不能在此执行首次安装'
if ss -H -lnt | awk '{print $4}' | grep -Eq ':(6767|7070|17070|18443)$'; then die '平台或中转端口已占用'; fi
sudo -v
packages=(ca-certificates curl xz-utils python3 make g++ git nftables openssl iproute2)
command -v docker >/dev/null || packages+=(docker.io)
if ! docker compose version >/dev/null 2>&1; then packages+=(docker-compose-v2); fi
if ! docker buildx version >/dev/null 2>&1; then packages+=(docker-buildx); fi
sudo apt-get update
sudo apt-get install -y --no-install-recommends "${packages[@]}"
sudo systemctl enable --now docker
dock=(sudo docker)
"${dock[@]}" info >/dev/null
"${dock[@]}" compose version
if sudo nft list table inet ailab_students >/dev/null 2>&1; then die '已有同名隔离表，拒绝覆盖'; fi
[[ ! -d /etc/systemd/system/ailab3.service.d ]] || die '已有服务覆盖配置'
if [[ ! -f $st/profile ]]; then
  if [[ -n $("${dock[@]}" ps -aq) || -n $("${dock[@]}" volume ls -q) ]]; then die '需要空闲的专用 Docker 环境，已有容器或卷'; fi
  mkdir -p "$st"
  printf '%s\n' "$profile" > "$st/profile"
fi
[[ $(cat "$st/profile") == "$profile" ]] || die '请按首次选择的模型模式重试'
export AILAB_GATEWAY=$("${dock[@]}" network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}')
python3 - <<'PY'
import ipaddress,subprocess,json,os
gw=ipaddress.ip_address(os.environ['AILAB_GATEWAY'])
if gw.version!=4 or not gw.is_private or gw.is_loopback:raise SystemExit('网桥地址无效')
for route in json.loads(subprocess.check_output(['ip','-j','-4','route'])):
    if route.get('dst','default')!='default' and ipaddress.ip_network(route['dst'],strict=False).overlaps(ipaddress.ip_network('10.240.0.0/16')):
        raise SystemExit('学生地址池 10.240.0.0/16 与已有路由冲突')
PY

# Keep nginx private. Installing nginx as a system package can start a public default site.
if command -v nginx >/dev/null; then
  nginx=$(command -v nginx)
elif [[ -x /usr/sbin/nginx ]]; then
  nginx=/usr/sbin/nginx
else
  mkdir -p "$st/nginx-package"
  (cd "$st/nginx-package"; apt-get download nginx; dpkg-deb -x "$(ls -t nginx_*.deb | head -1)" files)
  nginx="$st/nginx-package/files/usr/sbin/nginx"
fi
"$nginx" -v
mkdir -p "$st/nginx"
sed "s/172\.17\.0\.1/$AILAB_GATEWAY/g" deploy/linux/nginx.conf.example > "$st/nginx/nginx.conf"
if [[ ! -f $st/nginx/lab.key ]]; then
  openssl req -x509 -newkey rsa:3072 -nodes -days 365 -subj /CN=localhost -addext 'subjectAltName=DNS:localhost,IP:127.0.0.1' \
    -keyout "$st/nginx/lab.key" -out "$st/nginx/lab.crt" 2>/dev/null
fi
"$nginx" -p "$st/nginx/" -c nginx.conf -t
sed "s/172\.17\.0\.1/$AILAB_GATEWAY/g" deploy/linux/student-network.nft.example > "$st/students.nft"
sudo nft -c -f "$st/students.nft"
# Generate the same app defaults as --images, without granting the login user permanent Docker access.
bash install.sh "$@"
node - "$profile" <<'JS'
const fs=require('node:fs'),image='ailab3-student:'+process.argv[2]
let text=fs.readFileSync('.env','utf8')
for(const [k,v] of Object.entries({DOCKER_IMAGE:image,DOCKER_IMAGE_CATALOG:JSON.stringify([{id:'stable',label:'稳定版',image}]),TEAMWORK_GIT_IMAGE:'ailab3-team:1'}))
  text=text.replace(new RegExp('^'+k+'=.*$','m'),()=>k+'='+v)
fs.writeFileSync('.env',text,{mode:0o600})
JS
base=public.ecr.aws/docker/library
patch=dsh-lab.patch.yml
[[ $profile != deepseek ]] || patch=dsh-deepseek.patch.yml
"${dock[@]}" build --build-arg "NODE_BASE=$base/node:24.19.0-bookworm-slim" \
  --build-arg "DEBIAN_MIRROR=${AILAB_DEBIAN_MIRROR:-https://mirrors.aliyun.com}" \
  --build-arg "HARNESS_PROFILE=$patch" -t "ailab3-student:$profile" deploy/student-image
"${dock[@]}" build --build-arg "TEAMWORK_BASE_IMAGE=$base/alpine:3.22" -t ailab3-team:1 -f deploy/teamwork/Dockerfile .
# Only a checksum-matching official binary enters the image build context.
build="$st/relay-image"
mkdir -p "$build"
if [[ ! -f $build/new-api ]]; then
  curl -fsSL --retry 3 'https://github.com/QuantumNous/new-api/releases/download/v1.0.0-rc.44/new-api-v1.0.0-rc.44' -o "$build/new-api.part"
  mv "$build/new-api.part" "$build/new-api"
fi
echo "d16189ecc6f0597c05e33e5e7ab8ee02e8ad2cc5085a9475f83b4793966a2d96  $build/new-api" | sha256sum -c -
chmod 755 "$build/new-api"
install -m644 /etc/ssl/certs/ca-certificates.crt "$build/ca-certificates.crt"
cat > "$build/Dockerfile" <<EOF
FROM $base/node:24.19.0-bookworm-slim
COPY ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY new-api /usr/local/bin/new-api
WORKDIR /data
USER $(id -u):$(id -g)
ENTRYPOINT ["/usr/local/bin/new-api"]
EOF
"${dock[@]}" build -t ailab3-new-api:rc44 "$build"
python3 deploy/linux/relay.py prepare "$profile"
cp deploy/linux/compose.yml.example "$st/compose.yml"
"${dock[@]}" compose --project-directory "$st" -f "$st/compose.yml" up -d
python3 deploy/linux/relay.py connect
bash deploy/linux/units.sh "$nginx"
bash check.sh --strict
python3 deploy/linux/relay.py check
printf '%s\n' "$profile" > "$st/complete"
echo '安装完成。管理员初始凭据见 data/bootstrap-admin.txt。请单独备份 .env 和 .runtime/stack。'
if [[ $profile == deepseek ]]; then
  echo '请用 python3 deploy/linux/relay.py channel 在本机交互录入密钥。'
else
  echo '请通过 SSH 隧道在专用中转设置所需模型渠道。'
fi
