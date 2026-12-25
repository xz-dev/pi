#!/bin/sh
# Cross-compile the Windows native node launcher with zig. Usage: build-zig.sh <output-dir>
set -eu

if [ "$#" -ne 1 ]; then
	echo "usage: $0 <output-dir>" >&2
	exit 2
fi

source_file="$(dirname "$0")/node-launcher.c"
for arch in x64 arm64; do
	case "$arch" in
	x64) target=x86_64-windows-gnu ;;
	arm64) target=aarch64-windows-gnu ;;
	esac
	mkdir -p "$1/win32-$arch"
	zig cc -target "$target" -O3 -fno-sanitize=undefined -s -Wall -Wextra -Werror -o "$1/win32-$arch/node-launcher.exe" "$source_file"
done
