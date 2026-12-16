#!/bin/sh
set -eu

dsh_home=${DSH_HOME:-/workspace/.dsh}
export DSH_HOME="$dsh_home"
export NPM_CONFIG_REGISTRY=${NPM_CONFIG_REGISTRY:-https://registry.npmmirror.com/}
mkdir -p "$DSH_HOME"

# Keep sessions and profile dependencies in the student's persistent workspace.
# The symlink makes platform model/base-URL changes take effect after a container
# rebuild while still allowing an advanced student to replace it deliberately.
patch_path="$DSH_HOME/cordis.patch.yml"
if [ ! -e "$patch_path" ] && [ ! -L "$patch_path" ]; then
  ln -s /opt/vibe/dsh-lab.patch.yml "$patch_path"
fi

exec /usr/local/bin/dsh-tui-real "$@"
