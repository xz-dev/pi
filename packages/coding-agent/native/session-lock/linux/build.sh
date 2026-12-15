#!/usr/bin/env bash
set -euo pipefail
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
compiler="${CC:-cc}"
arch="$(uname -m)"
case "$arch" in
    x86_64) arch="x64" ;;
    aarch64|arm64) arch="arm64" ;;
    *) echo "unsupported arch $arch" >&2; exit 1 ;;
esac
out_dir="$script_dir/../prebuilds/linux-$arch"
mkdir -p "$out_dir"
"$compiler" -shared -fPIC -o "$out_dir/session-lock.node" "$script_dir/session-lock.c" -I"$script_dir"
echo "built $out_dir/session-lock.node"
