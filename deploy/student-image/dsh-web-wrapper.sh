#!/bin/sh
set -eu

export DSH_HOME=${DSH_HOME:-/workspace/.dsh}
export NPM_CONFIG_REGISTRY=${NPM_CONFIG_REGISTRY:-https://registry.npmmirror.com/}

exec node /opt/vibe/dsh-web-proxy.mjs "$@"
