#!/usr/bin/env bash
# Build and accept the exact FreeBSD ZIP on a FreeBSD guest of the matching architecture.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ "$(uname -s)" == FreeBSD ]] || { echo "FreeBSD required" >&2; exit 1; }
case "$(uname -m)" in
	amd64) target=freebsd-x64 runner_arch=X64 ;;
	arm64) target=freebsd-arm64 runner_arch=ARM64 ;;
	*) echo "Unsupported FreeBSD architecture: $(uname -m)" >&2; exit 1 ;;
esac
export RUNNER_OS=FreeBSD RUNNER_ARCH=$runner_arch PI_XZ_EXECUTOR=freebsd-vm NODE_ENV=production
# Emulated guests (QEMU TCG) get the same scaled budgets as smoke-binary-release.mjs.
interactive_ms=$(node --input-type=module -e 'import { smokeLimits } from "./scripts/lib/bun-targets.mjs"; console.log(smokeLimits(process.argv[1]).interactiveMs)' "$target")
export PI_XZ_E2E_TIMEOUT_MS=$(node --input-type=module -e 'import { EMULATED_SMOKE_SLOWDOWN, bunTarget } from "./scripts/lib/bun-targets.mjs"; console.log(120000 * (bunTarget(process.argv[1]).emulated ? EMULATED_SMOKE_SLOWDOWN : 1))' "$target")
# Bun names the FreeBSD arm64 runtime asset aarch64.
bun_asset=bun-${target/arm64/aarch64}
work=$(mktemp -d /tmp/pi-freebsd-release.XXXXXX)
xvfb_pid=""
cleanup() {
	if [[ -n "$xvfb_pid" ]]; then kill "$xvfb_pid" 2>/dev/null || true; wait "$xvfb_pid" 2>/dev/null || true; fi
	rm -rf "$work"
}
trap cleanup EXIT
curl -fL --retry 3 "https://github.com/oven-sh/bun/releases/download/bun-v1.5.0/$bun_asset.zip" -o "$work/bun.zip"
unzip -q "$work/bun.zip" -d "$work"
export PATH="$work/$bun_asset:$PATH"
# The process-owner daemon needs cargo; rustup installs the toolchain pinned by packages/env/daemon/rust-toolchain.toml.
if [[ $target == freebsd-x64 ]]; then
	if ! command -v rustup >/dev/null; then
		curl -fsSL --retry 3 https://sh.rustup.rs -o "$work/rustup-init.sh"
		sh "$work/rustup-init.sh" -y --profile minimal --default-toolchain none --no-modify-path
	fi
	export PATH="$HOME/.cargo/bin:$PATH"
	# vendor/procward has no toolchain file, so give its build the same stable toolchain the other
	# canonical targets use (dtolnay/rust-toolchain stable). The daemon's toolchain file still wins there.
	rustup default stable
else
	# rustup ships no aarch64-unknown-freebsd host (tier 3): use FreeBSD's packaged Rust, recorded as unpinned.
	command -v cargo >/dev/null || pkg install -y rust
	export PI_XZ_UNPINNED_RUST="$(rustc --version)"
	echo "Unpinned system Rust for $target: $PI_XZ_UNPINNED_RUST"
fi
# npm 12 blocks git dependencies by default (EALLOWGIT) and its allow-git switch only accepts
# all/none/root. Verify the only git source is the pinned HTTPS ai-transport commit and its
# integrity checksum, then allow project/workspace-declared git dependencies for this command only.
node --input-type=module - <<'NODE'
import { readFileSync } from "node:fs";

const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
const packages = lock.packages ?? {};
const fields = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const gitSpec = /^(?:git(?:\+[^:]+)?:|github:|gitlab:|bitbucket:|ssh:\/\/|https?:\/\/[^#]+\.git(?:#|$))/;
const declared = [];
for (const [path, entry] of Object.entries(packages)) {
	if (path.startsWith("node_modules/")) continue;
	for (const field of fields) {
		for (const [name, spec] of Object.entries(entry?.[field] ?? {})) {
			if (typeof spec === "string" && gitSpec.test(spec)) declared.push({ path, name, spec });
		}
	}
}
const resolved = Object.entries(packages)
	.filter(([path, entry]) => path.startsWith("node_modules/") && typeof entry.resolved === "string" && /^(?:git\+|git:\/\/|ssh:\/\/|git@|https?:\/\/[^#]+\.git(?:#|$))/.test(entry.resolved))
	.map(([path, entry]) => ({ path, resolved: entry.resolved, integrity: entry.integrity }));
const pinned = /^git\+https:\/\/github\.com\/xz-dev\/pi-extension-utils\.git#([0-9a-f]{40})$/;
const [dependency] = declared;
const sha = dependency && pinned.exec(dependency.spec)?.[1];
const resolvedOk =
	resolved.length === 1 &&
	resolved[0].path === "node_modules/@xz-dev/ai-transport" &&
	typeof resolved[0].integrity === "string" &&
	resolved[0].integrity.startsWith("sha512-") &&
	sha &&
	new RegExp(`^git\\+(?:https|ssh)://(?:git@)?github\\.com/xz-dev/pi-extension-utils\\.git#${sha}$`).test(resolved[0].resolved);
if (declared.length !== 1 || dependency.name !== "@xz-dev/ai-transport" || !sha || !resolvedOk) {
	throw new Error("FreeBSD release expects exactly the pinned HTTPS @xz-dev/ai-transport git dependency");
}
NODE
npm ci --ignore-scripts --include=dev --allow-git=root
# The release workflow transfers the SHA-scoped input artifact with the checkout; never hydrate remotely here.
node scripts/release-model-input.mjs install .artifacts/release-model-input
npm run build:offline
node scripts/prepare-github-release.mjs --out "$work/candidate" --skip-build --platform "$target"
version=$(node -p 'require(process.argv[1]).distributionVersion' "$work/candidate/release-manifest.json")
# DISPLAY is deliberately absent for the basic TUI, then set for clipboard reads.
env -u DISPLAY -u WAYLAND_DISPLAY PI_OFFLINE=1 PI_CODING_AGENT_DIR="$work/agent" TERM=xterm-256color PI_XZ_TUI_TIMEOUT_MS="$interactive_ms" bun scripts/smoke-bun-tui.mjs "$work/candidate/pi-$target"
Xvfb :99 -screen 0 1024x768x24 -nolisten tcp -ac >"$work/xvfb.log" 2>&1 &
xvfb_pid=$!
for _ in {1..300}; do
	[[ -S /tmp/.X11-unix/X99 ]] && break
	if ! kill -0 "$xvfb_pid" 2>/dev/null; then
		echo "Xvfb exited early before creating /tmp/.X11-unix/X99:" >&2
		cat "$work/xvfb.log" >&2 || true
		exit 1
	fi
	sleep 0.1
done
if [[ ! -S /tmp/.X11-unix/X99 ]]; then
	echo "Timed out waiting for Xvfb socket /tmp/.X11-unix/X99:" >&2
	cat "$work/xvfb.log" >&2 || true
	exit 1
fi
export DISPLAY=:99
mkdir -p .artifacts/freebsd-release
node scripts/smoke-binary-release.mjs "$work/candidate/pi-$target" "$target" "$version" ".artifacts/freebsd-release/$target.json"
# Verify the system-node variant produced in the same packaging run (process ownership stays ON).
sysnode_zip="$work/candidate/work/pi-$target-system-node.zip"
test -s "$sysnode_zip"
sysnode_work="$work/system-node-smoke"
mkdir -p "$sysnode_work/empty"
unzip -q "$sysnode_zip" -d "$sysnode_work"
sysnode_root="$sysnode_work/pi-$target-system-node"
test -d "$sysnode_root/app"
forbidden=$(find "$sysnode_root" -type f \( -name 'node' -o -name 'node.exe' \) -size +1048576c)
test -z "$forbidden"
unset PI_NO_PROCESS_OWNERSHIP
empty_rc=0
env -i HOME="$sysnode_work" PATH="$sysnode_work/empty" /bin/sh "$sysnode_root/pi" --version >"$sysnode_work/empty.out" 2>"$sysnode_work/empty.err" || empty_rc=$?
echo "FreeBSD $target system-node empty-PATH exit=$empty_rc"
test "$empty_rc" -eq 127
node_dir=$(dirname "$(command -v node)")
ok_rc=0
node_out=$(env -i HOME="$sysnode_work" PI_CODING_AGENT_DIR="$sysnode_work/agent" PI_SKIP_VERSION_CHECK=1 PATH="$node_dir:/usr/bin:/bin" /bin/sh "$sysnode_root/pi" --version 2>"$sysnode_work/ok.err") || ok_rc=$?
echo "FreeBSD $target system-node PATH-node exit=$ok_rc out=$node_out"
test "$ok_rc" -eq 0
test "$node_out" = "$version"
# Signed self-update E2E runs in update-freebsd-release-candidate after attestation.
cp "$work/candidate/pi-$target" .artifacts/freebsd-release/
cp "$sysnode_zip" .artifacts/freebsd-release/
