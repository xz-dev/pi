#!/usr/bin/env bash
# The full suite needs rg (ripgrep) and fd on PATH. The isolated home has no tools and coding-agent tests run offline.
set -euo pipefail

# A command supplied instead of the full suite (e.g. CI's Chord tests) has its own prerequisites.
if [[ $# -eq 0 ]] && ! (type -P rg && type -P fd) >/dev/null; then
	echo "./test.sh needs rg (ripgrep) and fd on PATH. Install both or add their directory to PATH." >&2
	exit 1
fi

# Compile the session lock for this machine before any suite. The addon is not
# committed; macOS and Linux CI both need a binary that matches the host.
if [[ -f packages/coding-agent/native/session-lock/build.mjs ]]; then
	node packages/coding-agent/native/session-lock/build.mjs
fi

# Isolate user resources, credentials, temporary files, and tool configuration.
temp_parent="${TMPDIR:-/tmp}"
temp_parent="${temp_parent%/}"
# Canonicalize the temp root: on macOS /var symlinks to /private/var, the product resolves
# the real path of the directories it creates, and tests build expectations from TMPDIR
# verbatim — the two sides only agree when the root is canonical from the start.
temp_parent="$(cd "$temp_parent" && pwd -P)"
test_root="$(mktemp -d "$temp_parent/pi-test.XXXXXX")"
git_askpass="$(type -P false)"
readonly temp_parent test_root git_askpass

mkdir -p "$test_root/home/.config" "$test_root/tmp" "$test_root/cache/npm"
# Mark the generated root so cleanup can verify ownership before deleting it.
touch "$test_root/.pi-test-owned" "$test_root/npm-userconfig" "$test_root/npm-globalconfig"

# Only remove the marked directory created above, never an unverified path.
cleanup() {
	local status=$?
	trap - EXIT

	case "$test_root" in
		"$temp_parent"/pi-test.*)
			if [[ -d "$test_root" && ! -L "$test_root" && -f "$test_root/.pi-test-owned" ]]; then
				rm -rf -- "$test_root"
			else
				printf "Refusing to remove unverified test directory: %s\n" "$test_root" >&2
				[[ $status -ne 0 ]] || status=1
			fi
			;;
		*)
			printf "Refusing to remove unexpected test directory: %s\n" "$test_root" >&2
			[[ $status -ne 0 ]] || status=1
			;;
	esac

	exit "$status"
}
trap cleanup EXIT

# Start from an empty environment and allow only required platform and test settings.
test_env=(
	"PATH=$PATH"
	"PWD=$PWD"
	"HOME=$test_root/home"
	"USERPROFILE=$test_root/home"
	"TMPDIR=$test_root/tmp"
	"TMP=$test_root/tmp"
	"TEMP=$test_root/tmp"
	"XDG_CONFIG_HOME=$test_root/home/.config"
	"XDG_CACHE_HOME=$test_root/cache"
	"LANG=C"
	"LC_ALL=C"
	"TZ=UTC"
	"GIT_CONFIG_NOSYSTEM=1"
	"GIT_CONFIG_GLOBAL=/dev/null"
	"GIT_TERMINAL_PROMPT=0"
	"GIT_ASKPASS=$git_askpass"
	"GIT_EDITOR=true"
	"GIT_SEQUENCE_EDITOR=true"
	"NPM_CONFIG_USERCONFIG=$test_root/npm-userconfig"
	"NPM_CONFIG_GLOBALCONFIG=$test_root/npm-globalconfig"
	"NPM_CONFIG_CACHE=$test_root/cache/npm"
	"PI_NO_LOCAL_LLM=1"
	"AWS_EC2_METADATA_DISABLED=true"
)

# Native Windows needs these inherited values to launch child processes.
for name in SystemRoot SYSTEMROOT WINDIR COMSPEC PATHEXT; do
	value="${!name-}"
	[[ -z "$value" ]] || test_env+=("$name=$value")
done

# Trust extra certificates of proxies that inspect HTTPS (corporate proxies, sandboxes).
# Network tests fail with self-signed certificate errors without it.
value="${NODE_EXTRA_CA_CERTS-}"
[[ -z "$value" ]] || test_env+=("NODE_EXTRA_CA_CERTS=$value")

# The pi-env tests build their daemon with cargo, whose toolchains live under the real home.
test_env+=("RUSTUP_HOME=${RUSTUP_HOME:-$HOME/.rustup}" "CARGO_HOME=${CARGO_HOME:-$HOME/.cargo}")
# Their daemon build reuses a build of the same sources from the real home's cache (packages/env/scripts/build-daemon.mjs).
test_env+=("PI_ENV_DAEMON_CACHE=${PI_ENV_DAEMON_CACHE:-$HOME/.cache/pi-env-daemon}")

# Node's compile cache for this run, removed with it: the hundreds of processes the suites start (test workers, the
# servers and workers tests fork) load the same thousands of source files, compiled again by each without it. A cache
# kept across runs would also keep every run's temporary worker bundles. NODE_DISABLE_COMPILE_CACHE=1 turns it off.
if [[ "${NODE_DISABLE_COMPILE_CACHE-}" == 1 ]]; then
	test_env+=("NODE_DISABLE_COMPILE_CACHE=1")
else
	test_env+=("NODE_COMPILE_CACHE=$test_root/cache/node-compile")
fi

# Preserve CI detection only for runner behavior and test reporting.
for name in CI GITHUB_ACTIONS; do
	value="${!name-}"
	[[ -z "$value" ]] || test_env+=("$name=$value")
done

# Combined ownership integration entry: mandatory in combined trees. The product
# test directory owns the entry and its Vitest configuration; this runner must
# fail when the script, configuration or entry is missing, undiscovered or failing.
run_ownership_integration() {
	env -i "${test_env[@]}" npm run test:ownership-integration --workspace packages/coding-agent
}

# Downstream: vitest skips names in scripts/catalog-drift-test-skips.txt.
# CI passes `scripts/test-suite.sh <suite>` (upstream's entry). That command is run here so the
# skip applies on Linux and macOS. PI_TEST_WORKSPACE_GROUP is the upstream-sync grouping.
skip_pattern="$(node scripts/catalog-drift-test-pattern.mjs)"
echo "Running tests without API keys in isolated home: $test_root/home"
if [[ "${1-}" == scripts/test-suite.sh && $# -eq 2 ]]; then
	suite="$2"
	if [[ "$suite" != other ]]; then
		env -i "${test_env[@]}" npm run test --workspace "packages/$suite" -- --testNamePattern="$skip_pattern"
		if [[ "$suite" == coding-agent ]]; then
			run_ownership_integration
		fi
		exit 0
	fi
	args=()
	for dir in packages/*/; do
		case "$dir" in packages/coding-agent/ | packages/durable/ | packages/chord/) continue ;; esac
		args+=(--workspace "${dir%/}")
	done
	env -i "${test_env[@]}" npm run test:scripts
	exec env -i "${test_env[@]}" npm run test --if-present "${args[@]}" -- --testNamePattern="$skip_pattern"
fi
if [[ $# -gt 0 ]]; then
	exec env -i "${test_env[@]}" "$@"
fi
workspace_args=(--workspaces)
case "${PI_TEST_WORKSPACE_GROUP-}" in
	"") ;;
	coding-agent|durable|chord) workspace_args=(--workspace "packages/$PI_TEST_WORKSPACE_GROUP") ;;
	other)
		workspace_args=()
		for dir in packages/*/; do
			case "$dir" in packages/coding-agent/|packages/durable/|packages/chord/) continue ;; esac
			workspace_args+=(--workspace "${dir%/}")
		done
		;;
	*) echo "Unknown test workspace group: $PI_TEST_WORKSPACE_GROUP" >&2; exit 1 ;;
esac
if [[ -z "${PI_TEST_WORKSPACE_GROUP-}" || "$PI_TEST_WORKSPACE_GROUP" == other ]]; then
	env -i "${test_env[@]}" npm run test:scripts
fi
env -i "${test_env[@]}" npm run test "${workspace_args[@]}" --if-present -- --testNamePattern="$skip_pattern"
if [[ -z "${PI_TEST_WORKSPACE_GROUP-}" || "$PI_TEST_WORKSPACE_GROUP" == coding-agent ]]; then
	run_ownership_integration
fi
