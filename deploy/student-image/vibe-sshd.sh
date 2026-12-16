#!/bin/sh
set -eu

/usr/local/bin/vibe-prepare-sshd
exec /usr/sbin/sshd -D -e "$@"
