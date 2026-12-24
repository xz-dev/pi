#!/usr/bin/env bash
# Build one or more canonical Bun Release targets. The authoritative matrix is
# scripts/lib/bun-targets.mjs; GitHub Actions invokes one target per matrix job.
set -euo pipefail

cd "$(dirname "$0")/.."
SKIP_INSTALL=false
SKIP_DEPS=false
SKIP_BUILD=false
HYDRATE_TARGET_DEPS=false
OFFLINE_MODEL_DATA=false
WITHOUT_X11=false
PLATFORMS_REQUESTED=()
OUTPUT_DIR=""
DISTRIBUTION_VERSION=""
CLIPBOARD_MUSL_DIR=""

while [[ $# -gt 0 ]]; do
	case $1 in
		--skip-install) SKIP_INSTALL=true; shift ;;
		--skip-deps) SKIP_DEPS=true; shift ;;
		--skip-build) SKIP_BUILD=true; shift ;;
		--hydrate-target-deps) HYDRATE_TARGET_DEPS=true; shift ;;
		--offline-model-data) OFFLINE_MODEL_DATA=true; shift ;;
		--without-x11) WITHOUT_X11=true; shift ;;
		--platform) PLATFORMS_REQUESTED+=("$2"); shift 2 ;;
		--out) OUTPUT_DIR="$2"; shift 2 ;;
		--distribution-version) DISTRIBUTION_VERSION="$2"; shift 2 ;;
		--clipboard-musl-dir) CLIPBOARD_MUSL_DIR="$2"; shift 2 ;;
		*) echo "Unknown option: $1" >&2; exit 1 ;;
	esac
done

ALL_TARGETS=()
while IFS= read -r target; do
	[[ -n "$target" ]] && ALL_TARGETS+=("$target")
done < <(node scripts/lib/bun-targets.mjs --ids)
if [[ ${#PLATFORMS_REQUESTED[@]} -eq 0 ]]; then PLATFORMS_REQUESTED=("${ALL_TARGETS[@]}"); fi
for target in "${PLATFORMS_REQUESTED[@]}"; do
	node scripts/lib/bun-targets.mjs --get "$target" bunTarget >/dev/null || { echo "Invalid target: $target" >&2; exit 1; }
done

OUTPUT_DIR=${OUTPUT_DIR:-packages/coding-agent/binaries}
if command -v cygpath >/dev/null 2>&1 && [[ "$OUTPUT_DIR" =~ ^[A-Za-z]:[\\/] ]]; then
	OUTPUT_DIR=$(cygpath -u "$OUTPUT_DIR")
fi
[[ "$OUTPUT_DIR" = /* ]] || OUTPUT_DIR="$(pwd)/$OUTPUT_DIR"

if [[ "$SKIP_INSTALL" == false ]]; then npm ci --ignore-scripts; fi
if [[ "$SKIP_BUILD" == false ]]; then
	if [[ "$OFFLINE_MODEL_DATA" == true ]]; then npm run build:offline; else npm run build; fi
fi
export NODE_ENV=production
# --skip-build may reuse only a completed npm/SDK build with the requested capability.
if [[ -f packages/coding-agent/scripts/build-procward.mjs ]]; then
	node packages/coding-agent/scripts/build-procward.mjs --check
fi
PROCWARD_INCLUDED=$(node scripts/lib/bun-targets.mjs --process-owner-enabled)
if [[ "$WITHOUT_X11" == false && -z "$CLIPBOARD_MUSL_DIR" ]] && printf '%s\n' "${PLATFORMS_REQUESTED[@]}" | grep -q -- '-musl'; then
	echo "musl targets require an architecture-matched --clipboard-musl-dir" >&2
	exit 1
fi

mkdir -p "$OUTPUT_DIR"
cd packages/coding-agent
# Bun drops the longest directory shared by every --compile entry. An executable
# entry under src/, beside the workers, stores the codemode worker as
# extensions/codemode/worker.js, and the runtime URL ./src/extensions/codemode/worker.ts
# misses it. This package-root entry keeps the src/ prefix. The file is build
# scratch; the program is still src/bun/cli-portable.ts.
compile_entry="pi-compile-entry.ts"
rm -f "$compile_entry"
trap 'rm -f "$compile_entry"' EXIT
for target in "${PLATFORMS_REQUESTED[@]}"; do
	bun_target=$(node ../../scripts/lib/bun-targets.mjs --get "$target" bunTarget)
	executable=$(node ../../scripts/lib/bun-targets.mjs --get "$target" executable)
	target_dir="$OUTPUT_DIR/$target"
	rm -rf "$target_dir"
	mkdir -p "$target_dir"

	# Keep the executable flags in the authoritative target descriptor so local,
	# CI, and release builds cannot silently diverge. macOS runners ship bash 3.2,
	# so read the flags with a portable while loop instead of mapfile.
	bun_build_flags=()
	while IFS= read -r flag; do bun_build_flags+=("$flag"); done < <(node ../../scripts/lib/bun-targets.mjs --build-flags "$target")

	# The public entrypoint is the compiled executable itself (`pi-<target>`);
	# there is no pi-wrapper launcher and no second pi-native binary. Build
	# metadata is written into the embedded package.json BEFORE compilation.
	build_dir=$(mktemp -d "$target_dir/.build.XXXXXX")
	cp package.json "$build_dir/package.json"
	if [[ -n "$DISTRIBUTION_VERSION" ]]; then
		node -e "const fs=require('node:fs');const p=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));const base=p.version;p.version=process.argv[2];p.piConfig={...(p.piConfig??{}),distribution:'xz-dev',releaseTarget:process.argv[3],changelogVersion:p.piConfig?.changelogVersion??base};fs.writeFileSync(process.argv[1],JSON.stringify(p,null,2)+'\n')" "$build_dir/package.json" "$DISTRIBUTION_VERSION" "$target"
	fi
	# Embed package resources consumed via readFileSync/readdir under
	# `/$bunfs/root/<basename>` (see config.ts getEmbeddedAssetPath). Physical
	# resources (native .node addons, README/docs/examples) are materialized to
	# the tmpdir cache lazily at first use.
	# Reuse the feature's sole Cargo authority and the canonical Rust target.
	# The resource basename is the resolver's existing process-owner contract.
	owner_assets=()
	if [[ "$PROCWARD_INCLUDED" == true ]]; then
		cargo_target=$(node ../../scripts/lib/bun-targets.mjs --portable-rust-target "$target")
		if [[ "$target" == linux-* ]]; then
			# Link Linux procward statically against musl so bundled and system-node variants work on both glibc and musl hosts.
			RUSTFLAGS="${RUSTFLAGS:+${RUSTFLAGS} }-C target-feature=+crt-static -C linker=rust-lld" \
				node scripts/build-procward.mjs --stage-only --triple "$cargo_target" --out "$build_dir/process-owner"
			program_headers=$(readelf -l "$build_dir/process-owner/procward")
			if printf '%s\n' "$program_headers" | awk '$1 == "INTERP" { found=1 } END { exit !found }'; then
				echo "Linux process-owner helper is dynamically linked: $build_dir/process-owner/procward" >&2
				exit 1
			fi
		else
			node scripts/build-procward.mjs --stage-only --triple "$cargo_target" --out "$build_dir/process-owner"
		fi
		owner_assets=(--asset="$build_dir/process-owner")
	fi
	if [[ $target == freebsd-* && ${#owner_assets[@]} -gt 0 ]]; then
		# One artifact must run on every supported FreeBSD release; libutil.so.9 (14) became .10 (15).
		# Assignment (not a for-list) so a readelf failure stops the build under set -e/pipefail.
		# LLVM readelf (FreeBSD 15) prints "(NEEDED)"; ELF Tool Chain readelf (14) prints "NEEDED" without parentheses.
		needed=$(readelf -d "$build_dir/process-owner/procward" | awk '/NEEDED/ { gsub(/[][]/, "", $NF); print $NF }')
		[[ $needed == *libc.so.7* ]] || { echo "process-owner NEEDED check found no libc.so.7" >&2; exit 1; }
		for library in $needed; do
			case $library in libc.so.7 | libthr.so.3 | libm.so.5 | libgcc_s.so.1) ;; *) echo "process-owner links non-portable $library" >&2; exit 1 ;; esac
		done
	fi
	asset_args=(
		--asset="$build_dir/package.json"
		${owner_assets[@]+"${owner_assets[@]}"}
		--asset=README.md
		--asset=CHANGELOG.md
		--asset=docs
		--asset=examples
		--asset=src/modes/interactive/theme
		--asset=src/modes/interactive/assets
		--asset=src/core/export-html
		--asset=../../node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm
	)
	if [[ -d .pi/skills ]]; then
		asset_args+=(--asset=.pi/skills)
	fi
	native_dir=$(node ../../scripts/lib/bun-targets.mjs --get "$target" nativeHelperDir 2>/dev/null || true)
	native_file=$(node ../../scripts/lib/bun-targets.mjs --get "$target" nativeHelperFile 2>/dev/null || true)
	if [[ -n "$native_dir" && ( "$WITHOUT_X11" == false || "$native_file" != *-x11.node ) ]]; then
		if [[ "$target" == freebsd-* ]]; then
			bash ../tui/native/freebsd/build.sh
		fi
		native_source="../tui/$native_dir/$native_file"
		if [[ "$target" == *-musl* ]]; then
			native_source="$CLIPBOARD_MUSL_DIR/$native_dir/$native_file"
			node ../../scripts/verify-musl-provenance.mjs "$CLIPBOARD_MUSL_DIR/provenance.json" "$native_source" "$target"
		fi
		# Embed only this target's helper under `native/` so materialization
		# serves the path the loader expects (e.g.
		# `native/linux/prebuilds/linux-x64/...`) and unfolds nothing else.
		mkdir -p "$build_dir/$native_dir"
		cp "$native_source" "$build_dir/$native_dir/"
		if [[ "$target" == *-musl* ]]; then
			# The provenance names its license as `native/LICENSE` relative to the
			# provenance file, so ship both inside the native tree.
			cp "$CLIPBOARD_MUSL_DIR/provenance.json" "$build_dir/native/clipboard-native-provenance.json"
			mkdir -p "$build_dir/native/native"
			cp "$CLIPBOARD_MUSL_DIR/native/LICENSE" "$build_dir/native/native/LICENSE"
		fi
		asset_args+=(--asset="$build_dir/native")
		native_embedded=true
	fi
	# Every release target embeds its own session lock. The loader reads
	# native/session-lock/prebuilds/<platform>-<arch>. The addon is compiled on
	# this host (musl via zig); a missing file fails the target.
	lock_os=$(node ../../scripts/lib/bun-targets.mjs --get "$target" os)
	lock_arch=$(node ../../scripts/lib/bun-targets.mjs --get "$target" arch)
	case "$lock_os" in
		windows) lock_platform=win32 ;;
		*) lock_platform=$lock_os ;;
	esac
	session_lock="$build_dir/native/session-lock/prebuilds/${lock_platform}-${lock_arch}/session-lock.node"
	mkdir -p "$(dirname "$session_lock")"
	if [[ ! -f native/session-lock/build.mjs ]]; then
		echo "session lock build script missing for $target" >&2
		exit 1
	fi
	node native/session-lock/build.mjs --target "$target" --out "$session_lock"
	if [[ ! -f "$session_lock" ]]; then
		echo "session lock addon missing for $target" >&2
		exit 1
	fi
	if [[ "${native_embedded:-false}" == false ]]; then
		asset_args+=(--asset="$build_dir/native")
	fi
	# Windows has no POSIX shell for the runtime-written node launcher, so the
	# product reads a packaged native executable next to the binary and fails
	# closed without it. Cross-compile both arches; a missing zig must fail the
	# build rather than ship a binary whose fallback is silently off.
	if [[ "$target" == windows-* ]]; then
		launcher_dir="$build_dir/extension-node-fallback"
		bash native/extension-node-fallback/build-zig.sh "$launcher_dir"
		asset_args+=(--asset="$launcher_dir")
	fi
	# Do not load project .env files into the standalone process (upstream #10473). Enable
	# package.json autoload so extension dependencies resolve through their package.json
	# main/exports entries instead of only a root index.* (upstream #12012).
	release_path="$OUTPUT_DIR/pi-$target"
	if [[ "$target" == windows-* ]]; then release_path="$release_path.exe"; fi
	if [[ "${PI_BUILD_RUNTIME:-node}" == "bun" ]]; then
		printf '%s\n' 'import "./src/bun/cli-portable.ts";' > "$compile_entry"
		bun build --compile "${bun_build_flags[@]}" --define="PI_PROCWARD_INCLUDED=$PROCWARD_INCLUDED" --no-compile-autoload-bunfig --no-compile-autoload-dotenv --compile-autoload-package-json --target="$bun_target" "${asset_args[@]}" "./$compile_entry" ./src/utils/image-resize-worker.ts ./src/extensions/codemode/worker.ts --outfile "$target_dir/$executable"
		mv "$target_dir/$executable" "$release_path"
	else
		node_args=(--target "$target" --out "$release_path")
		if [[ -n "$DISTRIBUTION_VERSION" ]]; then node_args+=(--distribution-version "$DISTRIBUTION_VERSION"); fi
		if [[ -n "$CLIPBOARD_MUSL_DIR" ]]; then node_args+=(--musl-clipboard-dir "$CLIPBOARD_MUSL_DIR"); fi
		if [[ "$WITHOUT_X11" == true ]]; then node_args+=(--without-x11); fi
		if [[ "$PROCWARD_INCLUDED" == true ]]; then node_args+=(--procward-dir "$build_dir/process-owner"); fi
		node ../../scripts/build-node-single-file.mjs "${node_args[@]}"
	fi
	rm -rf "$build_dir"
	rmdir "$target_dir"
done
