#!/bin/sh
set -eu

runtime_env=/run/vibe/bootstrap.env
/usr/local/bin/vibe-bootstrap
if [ -f "$runtime_env" ]; then
  # This file is generated locally by vibe-bootstrap from a strict allowlist;
  # remote JSON is never evaluated as shell source directly.
  # shellcheck disable=SC1091
  . "$runtime_env"
  rm -f "$runtime_env"
fi
unset VIBE_BOOTSTRAP_TOKEN

dsh_home=${DSH_HOME:-/workspace/.dsh}
export DSH_HOME="$dsh_home"
export NPM_CONFIG_REGISTRY=${NPM_CONFIG_REGISTRY:-https://registry.npmmirror.com/}

mkdir -p "$DSH_HOME"
patch_path="$DSH_HOME/cordis.patch.yml"
if [ ! -e "$patch_path" ] && [ ! -L "$patch_path" ]; then
  ln -s /opt/vibe/dsh-lab.patch.yml "$patch_path"
fi

# Seed the TUI profile from the globally pinned package. This avoids a large
# first-run download in every student's persistent workspace.
profile_dir="$DSH_HOME/profiles/dsh-tui"
if [ ! -e "$profile_dir/package.json" ]; then
  mkdir -p "$profile_dir/node_modules/@deepseek-harness-tui"
  cp /opt/vibe/dsh-tui-profile/package.json "$profile_dir/package.json"
  cp /opt/vibe/dsh-tui-profile/cordis.patch.yml "$profile_dir/cordis.patch.yml"
  cp /opt/vibe/dsh-tui-profile/pnpm-workspace.yaml "$profile_dir/pnpm-workspace.yaml"
  ln -s /opt/dsh-tui/lib/node_modules/@deepseek-harness-tui/dsh-tui \
    "$profile_dir/node_modules/@deepseek-harness-tui/dsh-tui"
fi

# Generate per-container SSH host keys after image deployment. The helper is
# intentionally run for every mode so a platform can replace CMD with sshd.
/usr/local/bin/vibe-prepare-sshd

case ${VIBE_START_SSHD:-0} in
  0|'') ;;
  1)
    # sshd daemonizes here; the requested workload remains the container's PID 1.
    /usr/sbin/sshd
    ;;
  *)
    echo 'VIBE_START_SSHD must be 0 or 1' >&2
    exit 1
    ;;
esac

exec "$@"
