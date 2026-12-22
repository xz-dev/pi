#!/usr/bin/env bash
# Build only the targets absent from https://nodejs.org/dist/v26.15.1/SHASUMS256.txt.
# Run on the target OS and architecture: bash scripts/build-node-runtime.sh TARGET node-v26.15.1.tar.xz NEW_DIRECTORY
set -euo pipefail
script_dir=$(cd "$(dirname "$0")" && pwd)
version=26.15.1
source_hash=d8c56403ffefb6540335541eb03261a3bb107ada6f4f5798b39890f35556e1f7
fail() { echo "$*" >&2; exit 1; }
[[ $# == 3 ]] || fail "Expected TARGET node-v$version.tar.xz NEW_DIRECTORY"
target=$1
source_archive=$2
destination=$3
[[ ! -e $destination && ! -L $destination ]] || fail "Destination already exists: $destination"
case "$target" in
	linux-arm64-musl|freebsd-x64|freebsd-arm64) ;;
	*) fail "Not a source-built Node target: $target" ;;
esac
hash() {
	if command -v sha256sum >/dev/null; then sha256sum < "$1" | awk '{print $1}'; else sha256 -q "$1"; fi
}
[[ $(hash "$source_archive") == "$source_hash" ]] || fail "Expected the official node-v$version.tar.xz"
flags=--v8-enable-temporal-support
variation=
case "$target:$(uname -s):$(uname -m)" in
	linux-arm64-musl:Linux:aarch64)
		[[ -x /lib/ld-musl-aarch64.so.1 ]] || fail "Expected an ARM64 musl build environment"
		variation=musl
		make="make" ;;
	freebsd-x64:FreeBSD:amd64) make=gmake ;;
	freebsd-arm64:FreeBSD:arm64)
		# Node 26's bundled OpenSSL has no FreeBSD ARM64 assembler target. Match the FreeBSD port's bundled SSL option.
		flags+=" --openssl-no-asm"
		make=gmake ;;
	*) fail "Build $target on its own OS and architecture, not with --cross-compiling" ;;
esac
jobs=${NODE_BUILD_JOBS:-2}
[[ $jobs =~ ^[1-9][0-9]*$ ]] || fail "NODE_BUILD_JOBS must be a positive integer"
work=$(mktemp -d "$(dirname "$destination")/.node-build.XXXXXXXX")
work=$(cd "$work" && pwd)
trap 'rm -rf "$work"' EXIT
mkdir "$work/output" "$work/check"
cp "$source_archive" "$work/source.tar.xz"
[[ $(hash "$work/source.tar.xz") == "$source_hash" ]] || fail "Source archive changed during staging"
tar -xJf "$work/source.tar.xz" -C "$work"
# Downstream build patches applied to the verified official source; hashed into recipe.txt.
patches=()
if [[ $target == freebsd-arm64 ]]; then
	patches=("$script_dir/node-runtime-patches/freebsd-arm64-zlib-cpu-features.patch")
fi
for patch_file in "${patches[@]}"; do
	patch -s -p1 -d "$work/node-v$version" < "$patch_file" || fail "Failed to apply $patch_file"
done
(
	cd "$work/node-v$version"
	# The official binary target installs npm and packages a Release build with full ICU. The source tarball includes ICU data.
	build=("$make" binary "VARIATION=$variation" "CONFIG_FLAGS=$flags" BUILD_DOWNLOAD_FLAGS=--download=none RELEASE_URLBASE=https://nodejs.org/download/release/)
	{
		printf '%s\n' "$target" "$source_hash" "${build[@]}" "$(hash "$script_dir/build-node-runtime.sh")" "$(hash "$script_dir/verify-node-runtime.mjs")"
		for patch_file in "${patches[@]}"; do
			printf 'patch %s %s\n' "$(basename "$patch_file")" "$(hash "$patch_file")"
		done
		uname -srm
		if [[ -f /etc/alpine-release ]]; then head -1 /etc/alpine-release; fi
		clang --version
		clang++ --version
		rustc -vV
		cargo --version
		python3 --version
		"$make" --version
	} > "$work/output/recipe.txt"
	env -i PATH="$PATH" HOME="$HOME" CC=clang CXX=clang++ CARGO_NET_OFFLINE=true "${build[@]}" -j"$jobs"
	archives=(node-v"$version"-*.tar.xz)
	[[ ${#archives[@]} == 1 && -f ${archives[0]} ]] || fail "Expected one Node binary archive"
	mv "${archives[0]}" "$work/output/node-v$version-$target.tar.xz"
)
archive="node-v$version-$target.tar.xz"
tar -xJf "$work/output/$archive" -C "$work/check" --strip-components=1
env -i PATH="$work/check/bin" HOME="$work/check" "$work/check/bin/node" "$script_dir/verify-node-runtime.mjs" "$target"
printf '%s  %s\n' "$(hash "$work/output/$archive")" "$archive" > "$work/output/SHA256SUMS"
printf 'Node %s %s recipe SHA-256: %s\n' "$version" "$target" "$(hash "$work/output/recipe.txt")"
mv "$work/output" "$destination"
