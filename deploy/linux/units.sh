#!/usr/bin/env bash
# Called by stack.sh. Render first so tests can check syntax without installing services.
set -euo pipefail
cd -- "$(dirname -- "$0")/../.."
st="$PWD/.runtime/stack"
node=$(command -v node)
nginx=$1
[[ $PWD =~ ^/[a-zA-Z0-9_./-]+$ && $node =~ ^/[a-zA-Z0-9_./-]+$ && $nginx =~ ^/[a-zA-Z0-9_./-]+$ ]]
mkdir -p "$st/units"
cat >"$st/units/ailab3-isolation.service" <<EOF
[Unit]
Description=AILab3 student bridge isolation
Before=ailab3.service
After=docker.service
Requires=docker.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f /etc/ailab3-students.nft
[Install]
WantedBy=multi-user.target
EOF
cat >"$st/units/ailab3-proxy.service" <<EOF
[Unit]
Description=AILab3 private model gateway
After=docker.service ailab3-isolation.service
Requires=docker.service ailab3-isolation.service
[Service]
User=$(id -un)
WorkingDirectory=$st/nginx
ExecStart=$nginx -p $st/nginx/ -c nginx.conf -g "daemon off;"
Restart=on-failure
PrivateTmp=yes
NoNewPrivileges=yes
UMask=0077
[Install]
WantedBy=multi-user.target
EOF
cat >"$st/units/ailab3.service" <<EOF
[Unit]
Description=AILab3
Requires=ailab3-isolation.service ailab3-proxy.service docker.service
After=ailab3-isolation.service ailab3-proxy.service docker.service
[Service]
User=$(id -un)
SupplementaryGroups=docker
WorkingDirectory=$PWD
Environment="PATH=$(dirname "$node"):/usr/local/bin:/usr/bin:/bin"
ExecStart=$node $PWD/server/index.js
Restart=on-failure
UMask=0077
[Install]
WantedBy=multi-user.target
EOF
systemd-analyze verify "$st"/units/*.service
if [[ ${2:-} == --render-only ]]; then exit; fi
[[ ! -f /etc/ailab3-students.nft && -s "$st/students.nft" && -f "$st/relay.json" ]]
for f in "$st"/units/*.service; do [[ ! -e /etc/systemd/system/${f##*/} ]]; done
sudo install -o root -g root -m 600 "$st/students.nft" /etc/ailab3-students.nft
sudo install -o root -g root -m 644 "$st"/units/*.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now ailab3-isolation.service ailab3-proxy.service ailab3.service
sudo nft list table inet ailab_students >/dev/null
