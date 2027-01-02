#!/usr/bin/env bash
# rebuild-from-inputs.sh — authoritative replay of the upstream-sync patch order.
#
# One source of truth for the integration order and semantics. The CI workflow
# fetches the current upstream and patch branches, resolves their tips once for
# that run, and invokes this script with those transient commit IDs. Operators
# can omit the IDs when using --source; the current local refs are resolved at
# runtime. No commit IDs are maintained in this script.
# Fetch/publication authority stays in the workflow — this script never
# fetches, pushes, dispatches, or mutates refs outside the scratch target it
# creates, and it never touches the source repository's refs, index, files, or
# worktrees.
#
# Replay contract (also docs/AGENTS.md):
#   main = upstream, then each input's own commits replayed in order:
#   ci, each patch/* in PATCH_ORDER, openspec. There are no resolver scripts,
#   no accumulated compat branches, and no recorded base..tip ranges.
#
#   1. Commit set. For an input tip I the candidates are the first-parent
#      sequence merge-base(upstream, I)..I, replayed with cherry-pick. A merge
#      is replayed with -m 1: its first-parent diff already contains the merge
#      result, and replaying the side commits as well would apply them twice.
#      On a linear branch that sequence is the whole range. A chain descendant
#      does not replay a commit already replayed for an earlier input; what
#      remains is the predecessor..I range the old range-diff integrated.
#   2. Author. Each replayed commit keeps the original author name, email and
#      author date. The committer is the bot (github-actions[bot] in CI). The
#      committer date is the original commit's committer date, so the same
#      inputs and the same dates produce the same commit ids.
#   3. Boundary. Every replayed commit carries the trailer
#      "Downstream-Input: <ci|openspec|patch/name> <original-sha>". A trailer
#      is the conventional place to record replay provenance (the same role as
#      cherry-pick -x) and it does not change the author. record-inputs still
#      lists each input tip. The changelog gate still inspects
#      merge-base(upstream, patch)..patch on the input ref itself.
#   4. Empty. A replayed commit whose patch is already present is dropped and
#      logged. A commit that hit a deferred intermediate conflict and then
#      resolves to the current tree is kept as an empty commit with its
#      original author, so WIP/fixup history survives. If the input's
#      integration tree equals the tree it started from, the replay fails
#      with "Empty patch integration for ...". Retiring an input stays an
#      explicit decision.
#   5. Tree and conflicts. The integration tree is exactly the tree the
#      previous mechanism produced: a squash merge for an independent input,
#      a predecessor-relative range diff (generated root and installer locks excluded) for a
#      chain descendant, with the same ci conflict policy (README.md,
#      AGENTS.md, the fork-owned workflows and test.sh take the incoming side;
#      APPROVED_CONTRIBUTORS and publish-model-catalog.yml stay deleted;
#      package-lock.json conflicts take the incoming side and the lockfile is
#      regenerated afterwards). Any other conflict in that net merge fails the
#      input and names it. The repair is still: rebase that patch onto
#      upstream (or its chain predecessor), force-push, rerun. Intermediate
#      commits of a long-lived branch can conflict even when the net merge
#      does not. Those are deferred, and if the replayed tree then differs,
#      one bot commit ("align <input> replay to integration tree") restores
#      the net-merge tree. That commit is absent when the replay already
#      matches.
#   6. Other bot commits. Lockfile regeneration and the record-inputs marker
#      are bot-authored, as are the workflow's schema regeneration and
#      post-merge formatting commits. Their dates in this script are the
#      upstream commit's committer date, so a rebuild does not depend on the
#      clock.
#
# Patch content lives in patch branches, never in this script.
#
# Usage:
#   scripts/rebuild-from-inputs.sh --source <repo> --target <new-path>
#                                  [--upstream <sha>] [--ci <sha>]
#                                  [--patch <name>=<sha>]...
#                                  [--diagnostic] [--stop-before <name>]
#   scripts/rebuild-from-inputs.sh --print-inputs --source <repo>
#   scripts/rebuild-from-inputs.sh --print-marker --source <repo>
#
# Target contract (fail closed):
#   --target must be a path that does not exist yet. The script clones
#   --source into it itself and owns that checkout exclusively. Passing an
#   existing directory, a source-equal path, or the caller's own checkout is
#   rejected before any git mutation. The source is opened read-only: its
#   HEAD, refs, index, files, and linked worktrees are never modified.
#
# Modes:
#   --stop-before: run the sequence, stop (exit 0) immediately before applying
#     the named input (bare name: "ci", "esc-abort", ...). Steps already run
#     stay committed in the target, and the run records a distinct
#     "record upstream sync inputs (partial through <name>)" marker that never
#     matches the complete-vector skip key.
#   --print-inputs: resolve and print the current input tips from --source.
#   --check: verify the workflow fetches the refs named by PATCH_ORDER.
#
# Invariants (fail closed on violation):
#   - unknown input names, unresolvable SHAs, missing required inputs,
#     existing/source/linked targets, unexpected conflict shapes, unresolved
#     conflicts, empty integrations, and whitespace damage all abort the
#     replay;
#   - input commit IDs are resolved once per run; no hand-maintained SHA table
#     participates in selecting the current patch tips;
#   - only a run that actually applies every fetched input emits the canonical
#     "record upstream sync inputs" marker; partial/prefix runs record their
#     own prefixed marker instead.
set -euo pipefail
ENTRYPOINT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)/$(basename "${BASH_SOURCE[0]}")"

say() { printf '== %s\n' "$*" >&2; }
die() { printf '::error::%s\n' "$*" >&2; exit 1; }

# --- current input resolution -----------------------------------------------
# CI resolves branch tips after fetching them and passes those commit IDs to
# the replay. Local diagnosis resolves the same current refs from --source.
resolve_ref() {
	local name="$1" ref
	case "$name" in
	upstream/main)
		for ref in refs/remotes/upstream/main refs/remotes/origin/upstream/main refs/heads/upstream-main refs/heads/main; do
			if git -C "$SOURCE_REPO" rev-parse --verify "$ref^{commit}" 2>/dev/null; then return 0; fi
		done
		;;
	ci)
		for ref in refs/remotes/origin/ci refs/heads/ci; do
			if git -C "$SOURCE_REPO" rev-parse --verify "$ref^{commit}" 2>/dev/null; then return 0; fi
		done
		;;
	openspec)
		for ref in refs/remotes/origin/openspec refs/heads/openspec; do
			if git -C "$SOURCE_REPO" rev-parse --verify "$ref^{commit}" 2>/dev/null; then return 0; fi
		done
		;;
	patch/*)
		for ref in "refs/remotes/origin/$name" "refs/heads/$name"; do
			if git -C "$SOURCE_REPO" rev-parse --verify "$ref^{commit}" 2>/dev/null; then return 0; fi
		done
		;;
	esac
	die "cannot resolve current input ref $name from --source $SOURCE_REPO"
}

resolve_current_inputs() {
	[[ -n "$SOURCE_REPO" ]] || die "--source is required to resolve current input refs"
	[[ -n "$UPSTREAM_SHA" ]] || UPSTREAM_SHA="$(resolve_ref upstream/main)"
	[[ -n "$CI_SHA" ]] || CI_SHA="$(resolve_ref ci)"
	if [[ -z "$OPENSPEC_SHA" && -z "$STOP_BEFORE" && "$DIAGNOSTIC" -eq 0 ]]; then
		OPENSPEC_SHA="$(resolve_ref openspec)"
	fi
	if ((${#EXPLICIT_PATCHES[@]} == 0)); then
		local p
		for p in "${PATCH_ORDER[@]}"; do INPUT_SHA["$p"]="$(resolve_ref "patch/$p")"; done
	fi
}

print_inputs() {
	printf 'upstream/main %s\n' "$UPSTREAM_SHA"
	printf 'ci %s\n' "$CI_SHA"
	[[ -n "$OPENSPEC_SHA" ]] && printf 'openspec %s\n' "$OPENSPEC_SHA"
	local p
	for p in "${PATCH_ORDER[@]}"; do printf 'patch/%s %s\n' "$p" "${INPUT_SHA[$p]}"; done
}

# Expected application order. run_replay is the shared implementation;
# a complete marker is allowed only when its actual step trace matches this.
PATCH_ORDER=(
	session-shutdown-contract
	model-refresh
	model-refresh-session-rebind
	startup-benchmark-exit
	embedded-bun-capture-env
	single-executable
	env-process-output-drain
	env-http-timeout-range
	agent-run-failure-seam
	managed-tool-executions
	esc-abort
	manual-retry
	skill-overrides
	retry-non-retryable-patterns
	slow-hook-tui-only
	context-clone
	ws-cached-empty-delta
	codex-websocket-recovery
	responses-websocket-transport
	request-compression
	shared-transport
	llama-compression-probe
	radius-intro-quit
	provider-transport-indicator
	model-selector-refresh-selection
	ai-drop-empty-messages
	quarantine-auth-storage-flake
	env-overrides
	freebsd-support
	defer-threshold-compaction
	startup-submit-readiness
	cold-start-retry
	retry-startup-model
	compaction-boundary-insert
	async-compaction
	session-compression
	compact-input-dock
	responsive-selectors
	slash-command-argument-completion
	tab-completion-menu
	thinking-preview
	retry-error-presentation
	message-origin
	request-switch-notices
	session-model-overrides
	model-thinking-sort
	zai-pricing-test-fixture
	env-native-test-fixtures
	chord-sync-test-timeout
	env-windows-rename-retry
	ai-gc-weakref-settle
	preserve-tool-arguments-json
	codemode-standalone-worker
	idle-interrupt-hook
	responses-background-replay
	ws-retry-jitter
	forever-retry
	sigstore-pins
	roam-terminal-archive
	roam-vault-archive-boundary
	collapse-expanded-input
	prompt-invocation-cards
	plugin-dependency-updates
	long-turn-runner
	lease-auto-detached-tasks
	tui-prompt-feedback
	process-ownership
	host-tool-ownership
	procward-vendor
	extension-node-toolchain
	bun-native-sdk-import
	distribution-retry-defaults
	distribution-default-settings
	stabilize-extension-message-clicks
	tui-unconsumed-input
	p4-mac-xcode-26
	node-extension-runtime
	concurrent-session-branches
	tui-native-o3
	explicit-background-tool-mode
	align-ws-pin
	shared-transport-subpaths
	align-minimatch-pin
	xai-grok5-sse-request
	audit-ws-minimatch
	output-budget
)

# Dependent chains: the descendant patch must keep the predecessor patch tip
# in its ancestry (and on the product first-parent chain for a range) so its
# delta applies on top of the predecessor's content.
# Descendants are replayed as the commits in predecessor_tip..descendant_tip,
# not as a second copy of the predecessor. The rebuilt tip already contains
# the predecessor's replayed commits, so replaying them again would conflict
# on every region the two patches share. The authoritative tree for that
# range is still the predecessor-relative diff. Rebase cascades down the
# chain when the predecessor is rebased.
CHAIN_EDGES=(
	session-shutdown-contract:model-refresh
	session-shutdown-contract:agent-run-failure-seam
	model-refresh:model-refresh-session-rebind
	model-refresh:single-executable
	single-executable:plugin-dependency-updates
	single-executable:sigstore-pins
	single-executable:process-ownership
	process-ownership:host-tool-ownership
	host-tool-ownership:procward-vendor
	agent-run-failure-seam:managed-tool-executions
	managed-tool-executions:esc-abort
	esc-abort:manual-retry
	manual-retry:slow-hook-tui-only
	retry-non-retryable-patterns:ws-cached-empty-delta
	ws-cached-empty-delta:codex-websocket-recovery
	codex-websocket-recovery:responses-websocket-transport
	responses-websocket-transport:request-compression
	request-compression:shared-transport
	request-compression:align-ws-pin
	shared-transport:shared-transport-subpaths
	shared-transport-subpaths:align-minimatch-pin
	request-compression:responses-background-replay
	responses-background-replay:ws-retry-jitter
	slash-command-argument-completion:tab-completion-menu
	ws-retry-jitter:forever-retry
	responses-websocket-transport:provider-transport-indicator
	slow-hook-tui-only:defer-threshold-compaction
	defer-threshold-compaction:startup-submit-readiness
	startup-submit-readiness:cold-start-retry
	cold-start-retry:retry-startup-model
	cold-start-retry:compaction-boundary-insert
	compaction-boundary-insert:async-compaction
	async-compaction:session-compression
	session-compression:message-origin
	message-origin:request-switch-notices
	request-switch-notices:session-model-overrides
	message-origin:collapse-expanded-input
	message-origin:stabilize-extension-message-clicks
	collapse-expanded-input:prompt-invocation-cards
	prompt-invocation-cards:long-turn-runner
	long-turn-runner:lease-auto-detached-tasks
	long-turn-runner:explicit-background-tool-mode
	long-turn-runner:tui-prompt-feedback
	compact-input-dock:responsive-selectors
	ws-retry-jitter:distribution-retry-defaults
	async-compaction:distribution-default-settings
	process-ownership:extension-node-toolchain
	extension-node-toolchain:node-extension-runtime
	tui-prompt-feedback:concurrent-session-branches
)

print_marker() {
	local subject="record upstream sync inputs"
	if [[ -n "$STOP_BEFORE" ]]; then
		subject="record upstream sync inputs (partial through $STOP_BEFORE)"
	elif ((DIAGNOSTIC)); then
		subject="record upstream sync inputs (diagnostic subset)"
	elif [[ "${APPLIED_ORDER[*]}" != "ci ${PATCH_ORDER[*]} openspec" ]]; then
		die "complete marker requires the entire recorded application order"
	fi
	echo "$subject"
	echo
	echo "upstream/main $UPSTREAM_SHA"
	echo "origin/ci $CI_SHA"
	echo "applied-order ${APPLIED_ORDER[*]}"
	local p
	for p in "${APPLIED_ORDER[@]}"; do
		[[ "$p" == ci || "$p" == openspec ]] && continue
		echo "origin/patch/$p ${INPUT_SHA[$p]}"
	done
	if [[ " ${APPLIED_ORDER[*]} " == *" openspec "* ]]; then
		echo "origin/openspec $OPENSPEC_SHA"
	fi
}

check_mode() {
	# Workflow self-test: the workflow must fetch upstream/main, ci, and every
	# patch named by PATCH_ORDER. The script owns the order; the workflow only
	# supplies the current refs and invokes this driver.
	local workflow=".github/workflows/upstream-sync.yml"
	[[ -f "$workflow" ]] || { say "check: no $workflow (out of repo); skipping"; exit 0; }
	local missing=0 ref expected p found
	grep -qF 'git fetch upstream main' "$workflow" || { say "check: workflow does not fetch upstream main"; missing=1; }
	grep -qF 'refs/heads/ci:refs/remotes/origin/ci' "$workflow" || { say "check: workflow does not fetch ci"; missing=1; }
	grep -qF 'refs/heads/openspec:refs/remotes/origin/openspec' "$workflow" || { say "check: workflow does not fetch openspec"; missing=1; }
	for p in "${PATCH_ORDER[@]}"; do
		expected="patch/$p"
		grep -qF "refs/heads/$expected:refs/remotes/origin/$expected" "$workflow" || { say "check: workflow does not fetch $expected"; missing=1; }
	done
	# Reverse direction: every explicit patch fetch must be declared in the order.
	local fetched
	fetched="$(grep -o 'refs/heads/patch/[^:]*' "$workflow" | sed 's/refs\/heads\///' || true)"
	for ref in $fetched; do
		found=0
		for p in "${PATCH_ORDER[@]}"; do [[ "$ref" == "patch/$p" ]] && found=1; done
		((found)) || { say "check: script has no ordered input for $ref"; missing=1; }
	done
	((missing == 0)) || die "check failed: workflow fetch list and PATCH_ORDER drift"
	say "check ok: workflow fetch list and PATCH_ORDER match"
	exit 0
}

# --- argument parsing ---------------------------------------------------------

MODE="replay"
DIAGNOSTIC=0
STOP_BEFORE=""
SOURCE_REPO=""
TARGET_PATH=""
EXPLICIT_PATCHES=()
declare -A INPUT_SHA
declare -A REPLAYED_COMMITS
APPLIED_ORDER=()
ACTIVE_ORDER=()
UPSTREAM_SHA=""
CI_SHA=""
OPENSPEC_SHA=""
UPSTREAM_COMMITTER_DATE=""
while (($# > 0)); do
	case "$1" in
	--print-inputs) MODE="print" ; shift ;;
	--print-marker) MODE="print-marker" ; shift ;;
	--check) MODE="check" ; shift ;;
	--diagnostic) DIAGNOSTIC=1 ; shift ;;
	--stop-before)
		(($# >= 2)) || die "--stop-before requires a value"
		STOP_BEFORE="$2"
		shift 2
		;;
	--source)
		(($# >= 2)) || die "--source requires a value"
		SOURCE_REPO="$2"
		shift 2
		;;
	--target)
		(($# >= 2)) || die "--target requires a value"
		TARGET_PATH="$2"
		shift 2
		;;
	--upstream)
		(($# >= 2)) || die "--upstream requires a value"
		UPSTREAM_SHA="$2"
		shift 2
		;;
	--ci)
		(($# >= 2)) || die "--ci requires a value"
		CI_SHA="$2"
		shift 2
		;;
	--openspec)
		(($# >= 2)) || die "--openspec requires a value"
		OPENSPEC_SHA="$2"
		shift 2
		;;
	--patch)
		(($# >= 2)) || die "--patch requires name=sha"
		[[ "$2" == *=* ]] || die "--patch requires name=sha"
		INPUT_SHA["${2%%=*}"]="${2#*=}"
		EXPLICIT_PATCHES+=("${2%%=*}")
		shift 2
		;;
	--help|-h)
		sed -n '2,96p' "$0" >&2
		exit 0
		;;
	*)
		die "unknown argument: $1"
		;;
	esac
done

if [[ "$MODE" == "check" ]]; then
	check_mode
fi

if [[ "$MODE" == "print" ]]; then
	resolve_current_inputs
	print_inputs
	exit 0
fi

# Resolve current refs only when the caller did not provide a complete vector.
# CI supplies the vector explicitly; local diagnosis can resolve the current
# refs from its read-only source checkout.
if [[ -z "$UPSTREAM_SHA" || -z "$CI_SHA" || ${#EXPLICIT_PATCHES[@]} -eq 0 ]]; then
	resolve_current_inputs
fi

select_active() {
	ACTIVE_ORDER=()
	if ((DIAGNOSTIC == 0)); then
		ACTIVE_ORDER=("${PATCH_ORDER[@]}")
		return
	fi
	local p e
	for p in "${PATCH_ORDER[@]}"; do
		for e in "${EXPLICIT_PATCHES[@]}"; do
			if [[ "$e" == "$p" ]]; then
				ACTIVE_ORDER+=("$p")
				break
			fi
		done
	done
}

validate_inputs() {
	local p q known
	[[ "$UPSTREAM_SHA" =~ ^[0-9a-f]{40}$ ]] || die "upstream/main input is not a full commit ID"
	[[ "$CI_SHA" =~ ^[0-9a-f]{40}$ ]] || die "ci input is not a full commit ID"
	for p in "${EXPLICIT_PATCHES[@]}"; do
		known=0
		for q in "${PATCH_ORDER[@]}"; do [[ "$p" == "$q" ]] && known=1; done
		((known)) || die "unknown patch input name: $p"
	done
	select_active
	if ((DIAGNOSTIC)); then
		((${#ACTIVE_ORDER[@]} > 0)) || die "diagnostic replay requires an explicit patch step"
	elif ((${#EXPLICIT_PATCHES[@]} > 0)); then
		# Overrides in a full run must describe a complete vector. A caller
		# wanting a subset must opt into a non-publishable diagnostic run.
		for p in "${PATCH_ORDER[@]}"; do
			[[ " ${EXPLICIT_PATCHES[*]} " == *" $p "* ]] || die "missing explicit input patch/$p"
		done
	fi
	for p in "${ACTIVE_ORDER[@]}"; do
		[[ "${INPUT_SHA[$p]:-}" =~ ^[0-9a-f]{40}$ ]] || die "patch/$p input is not a full commit ID"
	done
	if [[ -z "$STOP_BEFORE" && "$DIAGNOSTIC" -eq 0 ]]; then
		[[ "$OPENSPEC_SHA" =~ ^[0-9a-f]{40}$ ]] || die "openspec input is not a full commit ID"
	fi
	if [[ -n "$STOP_BEFORE" && "$STOP_BEFORE" != ci ]]; then
		[[ " ${ACTIVE_ORDER[*]} " == *" $STOP_BEFORE "* ]] || die "unknown --stop-before step or step not selected: $STOP_BEFORE"
	fi
}

if [[ "$MODE" == "print-marker" ]]; then
	if [[ -z "$UPSTREAM_SHA" || -z "$CI_SHA" || ${#EXPLICIT_PATCHES[@]} -eq 0 ]]; then
		resolve_current_inputs
	fi
	validate_inputs
	APPLIED_ORDER=()
	if [[ "$STOP_BEFORE" != ci ]]; then
		APPLIED_ORDER=(ci)
		for p in "${ACTIVE_ORDER[@]}"; do
			[[ -n "$STOP_BEFORE" && "$STOP_BEFORE" == "$p" ]] && break
			APPLIED_ORDER+=("$p")
		done
		if [[ -z "$STOP_BEFORE" && "$DIAGNOSTIC" -eq 0 ]]; then
			APPLIED_ORDER+=(openspec)
		fi
	fi
	print_marker
	exit 0
fi

label_of() {
	# Canonical git label for a recorded input name: "origin/ci" or
	# "origin/patch/<name>". Merging against this label (not the raw SHA) keeps
	# conflict markers identical to the CI workflow's.
	if [[ "$1" == ci || "$1" == openspec ]]; then
		printf '%s' "$1"
	else
		printf 'patch/%s' "$1"
	fi
}

active() {
	local p
	for p in "${ACTIVE_ORDER[@]}"; do
		[[ "$p" == "$1" ]] && return 0
	done
	return 1
}

sha_of() {
	local sha="$1" what="$2"
	[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || die "$what input is not a full commit ID: $sha"
	git cat-file -t "$sha" >/dev/null 2>&1 || die "$what input object does not exist locally: $sha"
	[[ "$(git cat-file -t "$sha")" == commit ]] || die "$what input is not a commit: $sha"
}

stop_before() {
	if [[ -n "$STOP_BEFORE" && "$STOP_BEFORE" == "$1" ]]; then
		say "stop before $1"
		commit_input_marker
		exit 0
	fi
}

# Idempotency: if the recorded marker for exactly this input vector already
# sits on main (or the source's published origin/main), the rebuild would
# produce the identical tree — skip it. CI relies on this to no-op when the
# fetched vector has not moved since the last published sync.
skip_if_recorded() {
	local expected actual ref
	local saved=("${APPLIED_ORDER[@]}")
	APPLIED_ORDER=(ci "${ACTIVE_ORDER[@]}")
	if [[ -z "$STOP_BEFORE" && "$DIAGNOSTIC" -eq 0 ]]; then
		APPLIED_ORDER+=(openspec)
	fi
	expected="$(print_marker)"
	APPLIED_ORDER=("${saved[@]}")
	for ref in main origin/main src/main; do
		actual="$(git log --format=%B -1 "$ref" 2>/dev/null || true)"
		if [[ -n "$actual" && "$actual" == "$expected" ]]; then
			say "recorded input vector already present on $ref; skipping rebuild"
			exit 0
		fi
	done
}

integrate_lockfile() {
	# package-lock.json is generated output, never authored input: textually
	# merging two generated resolutions is meaningless, which is why net-merge
	# conflicts in it are auto-resolved and chain range deltas exclude it.
	# Rebuild the correct resolution here from the merged package.json set —
	# upstream's dependency drift and the patches' dependency changes integrate
	# by construction instead of by rebase toil. When the merged dependency
	# inputs are identical to upstream's, upstream's own lockfile already is
	# the correct resolution, so it is restored without involving npm.
	if git diff --quiet "$UPSTREAM_SHA" HEAD -- package.json 'packages/*/package.json'; then
		if git diff --quiet "$UPSTREAM_SHA" HEAD -- package-lock.json; then
			say "dependency inputs unchanged; keeping upstream lockfile"
			return
		fi
		say "dependency inputs identical to upstream; restoring upstream lockfile"
		git checkout "$UPSTREAM_SHA" -- package-lock.json
		bot_commit -m "restore upstream package-lock.json after integration"
		return
	fi
	say "regenerating package-lock.json from merged package.json set"
	npm install --package-lock-only --ignore-scripts
	if git diff --quiet HEAD -- package-lock.json; then
		say "regenerated lockfile identical to merged result"
		return
	fi
	git add package-lock.json
	bot_commit -m "regenerate package-lock.json after upstream integration"
}

commit_input_marker() {
	# Record the exact input vector as a final (empty) commit so a successful
	# snapshot is reproducible from its own history. Partial runs emit a
	# prefixed marker that cannot collide with the complete-vector key.
	local marker
	marker="$(mktemp "${TMPDIR:-/tmp}/upstream-sync-inputs-message.XXXXXX")"
	print_marker >"$marker"
	if [[ "$(git show -s --format=%B HEAD)" == "$(cat "$marker")" ]]; then
		say "input marker already recorded at HEAD"
	else
		bot_commit --allow-empty -F "$marker"
	fi
	rm -f "$marker"
}

# Guard helpers -------------------------------------------------------------

ensure_no_conflicts() {
	local msg="$1"
	if ! git diff --quiet --diff-filter=U --; then
		die "Unresolved conflicts remain after $msg"
	fi
}

ensure_not_empty() {
	local msg="$1"
	if git diff --cached --quiet; then
		die "Empty patch integration for $msg"
	fi
}

verify_staged() {
	# Whitespace damage guard on the staged integration.
	git diff --cached --check
}

bot_commit() {
	# Workflow-generated commits (lockfile, alignment, input marker) stay
	# bot-authored. The date is the upstream commit's committer date so the
	# rebuild does not depend on the clock.
	GIT_AUTHOR_DATE="$UPSTREAM_COMMITTER_DATE" \
	GIT_COMMITTER_DATE="$UPSTREAM_COMMITTER_DATE" \
		git commit "$@"
}

require_ancestor() {
	# require_ancestor <ancestor-patch-name> <descendant-patch-name>
	# Fails closed when either input is missing (the descendant guard must not
	# silently pass because an ancestor was not provided).
	local ancestor="${INPUT_SHA[$1]:-}" descendant="${INPUT_SHA[$2]:-}"
	[[ -n "$ancestor" ]] || die "patch/$2 guard requires patch/$1 input"
	git merge-base --is-ancestor "$ancestor" "$descendant" ||
		die "patch/$2 must descend from patch/$1 — rebase the descendant onto the new predecessor tip"
}

verify_subtree_squash() {
	# This proves structural graft history, not release authenticity or a native pin.
	local squash="$1" previous_tree="$2" msg="$3" current="$1" trailers
	local parents=() dirs=() splits=()
	read -r -a parents <<< "$(git show -s --format=%P "$squash")"
	if [[ -z "$previous_tree" ]]; then
		((${#parents[@]} == 0)) || die "$msg initial vendor graft requires a root squash"
	else
		((${#parents[@]} == 1)) || die "$msg vendor update requires a single-parent squash"
		[[ "$(git rev-parse "${parents[0]}^{tree}")" == "$previous_tree" ]] ||
			die "$msg squash lineage must match the preceding vendor/procward tree"
	fi
	# Split IDs are provenance text, not necessarily objects in a squash clone.
	# Validate the whole squash lineage, without fetching the native repository.
	while [[ -n "$current" ]]; do
		trailers="$(git show -s --format=%B "$current" | git interpret-trailers --parse)"
		mapfile -t dirs < <(printf '%s\n' "$trailers" | grep '^git-subtree-dir:' || true)
		mapfile -t splits < <(printf '%s\n' "$trailers" | grep '^git-subtree-split:' || true)
		[[ ${#dirs[@]} == 1 && "${dirs[0]}" == 'git-subtree-dir: vendor/procward' &&
			${#splits[@]} == 1 && "${splits[0]}" =~ ^git-subtree-split:\ [0-9a-f]{40}$ ]] ||
			die "$msg requires exact vendor/procward directory and full split trailers throughout squash lineage"
		read -r -a parents <<< "$(git show -s --format=%P "$current")"
		((${#parents[@]} <= 1)) || die "$msg squash lineage must have zero or one parent"
		current="${parents[0]:-}"
	done
}

verify_vendor_graft() {
	local graft="$1" msg="$2" path previous_tree changed=0
	local parents=()
	read -r -a parents <<< "$(git show -s --format=%P "$graft")"
	((${#parents[@]} == 2)) || die "$msg range only permits two-parent vendor/procward grafts"
	while IFS= read -r -d '' path; do
		[[ "$path" == vendor/procward/* ]] || die "$msg graft changes a path outside vendor/procward: $path"
		changed=1
	done < <(git diff-tree --no-commit-id --name-only --no-renames -r -z "${parents[0]}" "$graft" --)
	((changed)) || die "$msg vendor graft must have a nonempty first-parent diff"
	[[ "$(git rev-parse "$graft:vendor/procward" 2>/dev/null)" == "$(git rev-parse "${parents[1]}^{tree}")" ]] ||
		die "$msg vendor/procward tree must equal the secondary squash root tree"
	previous_tree="$(git rev-parse --verify "${parents[0]}:vendor/procward" 2>/dev/null || true)"
	verify_subtree_squash "${parents[1]}" "$previous_tree" "$msg"
}

verify_range_history() {
	# Ordinary integration merges remain forbidden; only structural vendor grafts pass.
	local ancestor="$1" descendant="$2" msg="$3" graft first_parent_merges
	git rev-list --first-parent "$descendant" | grep -Fx "$ancestor" >/dev/null ||
		die "$msg predecessor must be on the product first-parent chain"
	first_parent_merges="$(git rev-list --first-parent --min-parents=2 "$ancestor..$descendant")"
	while IFS= read -r graft; do
		[[ -n "$graft" ]] || continue
		grep -Fx "$graft" <<< "$first_parent_merges" >/dev/null ||
			die "$msg range merge is not on the product first-parent chain"
		verify_vendor_graft "$graft" "$msg"
	done < <(git rev-list --min-parents=2 "$ancestor..$descendant")
}

# Step helpers ---------------------------------------------------------------

stage_squash() {
	# stage_squash <name> <msg> [flags]
	# Stages the net merge of one independent input. On conflict the replay
	# fails closed and names the patch. The repair is to rebase that patch
	# branch onto the latest upstream (or its chain predecessor) and rerun —
	# never to teach this script conflict shapes. The staged tree is the
	# authoritative integration result; replay_input commits the original
	# commits and then aligns to this tree.
	local name="$1" msg="$2"
	local flags="${3:-}"
	if ! git merge --squash "origin/$(label_of "$name")"; then
		# package-lock.json is a generated artifact, so a textual merge conflict
		# in it carries no meaning: whichever side wins, the post-merge
		# regeneration rebuilds the true resolution from the merged package.json
		# set. Take the patch side here so only hand-written source conflicts can
		# fail the replay — integrate_lockfile is what makes this safe, and the
		# pre-push npm ci gate is what proves the regenerated result consistent.
		if git diff --name-only --diff-filter=U | grep -qx 'package-lock.json'; then
			git checkout --theirs -- package-lock.json
			git add package-lock.json
		fi
		if [[ "$flags" == *"readme-ok"* ]]; then
			# ci's overlay deletes publish-model-catalog.yml and build-binaries.yml (the
			# fork ships publish-github-release.yml and does not keep upstream's binary
			# workflow). When upstream touches either file it resurfaces as a
			# modify/delete conflict — keep ci's deletion.
			local ci_conflicts
			mapfile -t ci_conflicts < <(git diff --name-only --diff-filter=U)
			for f in "${ci_conflicts[@]}"; do
				case "$f" in
				README.md|AGENTS.md|.husky/pre-commit|.github/APPROVED_CONTRIBUTORS|.github/workflows/publish-model-catalog.yml|.github/workflows/build-binaries.yml|.github/workflows/ci.yml|.github/workflows/p4-mac.yml|.github/workflows/p4-mac-build.yml|.github/workflows/p4-mac-ci.yml|.github/workflows/p4-mac-release.yml|test.sh) ;;
				*) die "Unexpected $msg squash conflict: $f — rebase patch/$name onto upstream and rerun" ;;
				esac
			done
			if git diff --name-only --diff-filter=U | grep -qx 'README.md'; then
				git checkout --theirs -- README.md
				git add README.md
			fi
			# ci owns the merged text of these files (upstream's current behavior plus the fork's
			# catalog-drift filter, changelog check, and p4-mac runner chain). A later upstream edit
			# of the same lines conflicts again until that text is updated on ci.
			for owned in .husky/pre-commit .github/workflows/ci.yml .github/workflows/p4-mac.yml .github/workflows/p4-mac-build.yml .github/workflows/p4-mac-ci.yml .github/workflows/p4-mac-release.yml test.sh; do
				if git diff --name-only --diff-filter=U | grep -qx "$owned"; then
					git checkout --theirs -- "$owned"
					git add "$owned"
				fi
			done
			if git diff --name-only --diff-filter=U | grep -qx 'AGENTS.md'; then
				git checkout --theirs -- AGENTS.md
				git add AGENTS.md
			fi
			if git diff --name-only --diff-filter=U | grep -qx '.github/APPROVED_CONTRIBUTORS'; then
				git rm -f .github/APPROVED_CONTRIBUTORS
			fi
			if git diff --name-only --diff-filter=U | grep -qx '.github/workflows/publish-model-catalog.yml'; then
				git rm -f .github/workflows/publish-model-catalog.yml
			fi
			if git diff --name-only --diff-filter=U | grep -qx '.github/workflows/build-binaries.yml'; then
				git rm -f .github/workflows/build-binaries.yml
			fi
		else
			local conflicts
			mapfile -t conflicts < <(git diff --name-only --diff-filter=U)
			printf '::error::%s conflicts: %s — rebase patch/%s onto upstream (or its chain predecessor) and rerun\n' \
				"$msg" "${conflicts[*]}" "$name" >&2
			exit 1
		fi
	fi
	ensure_no_conflicts "$msg"
	ensure_not_empty "$msg"
	if [[ "$flags" != *"skip-check"* ]]; then
		verify_staged
	fi
}

INSTALL_LOCK_DIR=packages/coding-agent/install-lock

stage_range() {
	# stage_range <name> <msg> <predecessor-patch-name>
	# Stages the predecessor_tip..tip delta for a chain descendant.
	# No resolvers: any conflict fails closed with a rebase instruction.
	# The installer lock projects the merged root lock, not a leaf's dependency graph.
	# Keep its manifest and all other nested locks in the range.
	local name="$1" msg="$2" pred="$3"
	require_ancestor "$pred" "$name"
	verify_range_history "${INPUT_SHA[$pred]}" "${INPUT_SHA[$name]}" "$msg"
	git diff --binary "${INPUT_SHA[$pred]}" "${INPUT_SHA[$name]}" -- . ':(exclude)package-lock.json' ":(exclude)$INSTALL_LOCK_DIR/package-lock.json" >"$TMPDIR_WORK/$name.patch"
	if ! git apply --3way --index "$TMPDIR_WORK/$name.patch"; then
		local conflicts
		mapfile -t conflicts < <(git diff --name-only --diff-filter=U)
		printf '::error::%s conflicts: %s — rebase patch/%s onto patch/%s and rerun\n' \
			"$msg" "${conflicts[*]}" "$name" "$pred" >&2
		exit 1
	fi
	ensure_no_conflicts "$msg"
	ensure_not_empty "$msg"
	verify_staged
}

unmerged_list() {
	# Snapshot unmerged paths. Do not pipe this into grep -q: with pipefail,
	# grep -q closes the pipe early and git diff dies with SIGPIPE, so a large
	# conflict set looks like "no conflicts".
	git diff --name-only --diff-filter=U
}

path_is_unmerged() {
	local path="$1" list="$2"
	grep -Fxq "$path" <<<"$list"
}

resolve_unmerged_to_ours() {
	# Keep the in-progress tree. One pathspec checkout, not one process per
	# path: a long-lived branch can conflict in thousands of files.
	local list ours
	list="$(mktemp "${TMPDIR_WORK}/unmerged.XXXXXX")"
	ours="$(mktemp "${TMPDIR_WORK}/ours.XXXXXX")"
	git ls-files -u | awk -F '\t' '{ split($1, a, " "); if (a[3] == 2) print $2 }' | sort -u >"$ours"
	if [[ -s "$ours" ]]; then
		git checkout --ours --pathspec-from-file="$ours"
		git add --pathspec-from-file="$ours"
	fi
	unmerged_list >"$list"
	if [[ -s "$list" ]]; then
		git rm -f --pathspec-from-file="$list" >/dev/null
	fi
	rm -f "$list" "$ours"
}

defer_replay_conflicts() {
	# defer_replay_conflicts <label> <original-sha> <flags>
	local label="$1" commit="$2" flags="$3" path pending count
	pending="$(unmerged_list)"
	[[ -n "$pending" ]] || return 0
	count="$(printf '%s\n' "$pending" | grep -c .)"
	say "deferred $count intermediate conflicts while replaying $label $commit"
	resolve_unmerged_to_ours
	if path_is_unmerged package-lock.json "$pending"; then
		git checkout --theirs -- package-lock.json
		git add -- package-lock.json
	fi
	if [[ "$flags" == *"readme-ok"* ]]; then
		for path in README.md AGENTS.md .husky/pre-commit .github/workflows/ci.yml .github/workflows/p4-mac.yml .github/workflows/p4-mac-build.yml .github/workflows/p4-mac-ci.yml .github/workflows/p4-mac-release.yml test.sh; do
			if path_is_unmerged "$path" "$pending"; then
				git checkout --theirs -- "$path"
				git add -- "$path"
			fi
		done
		if path_is_unmerged .github/APPROVED_CONTRIBUTORS "$pending"; then
			git rm -f .github/APPROVED_CONTRIBUTORS
		fi
		if path_is_unmerged .github/workflows/publish-model-catalog.yml "$pending"; then
			git rm -f .github/workflows/publish-model-catalog.yml
		fi
	fi
	if [[ -n "$(unmerged_list)" ]]; then
		die "Unresolved conflicts remain after replaying $label $commit"
	fi
}

restore_head_lockfiles() {
	# Match the range exclusions even when a leaf creates a previously absent lock.
	local path
	for path in package-lock.json "$INSTALL_LOCK_DIR/package-lock.json"; do
		if ! git diff --cached --quiet HEAD -- "$path"; then
			git restore --source=HEAD --staged --worktree -- "$path"
		fi
	done
}

commit_replayed() {
	# commit_replayed <original-sha> <label> [git-commit-flags...]
	# Author name, email and author date come from the original commit. The
	# committer is the bot configured on this scratch target. The committer
	# date is the original committer date.
	local commit="$1" label="$2" msgfile name email author_date committer_date
	shift 2
	msgfile="$(mktemp "${TMPDIR_WORK}/replay-msg.XXXXXX")"
	git log -1 --format=%B "$commit" >"$msgfile"
	git interpret-trailers --in-place --trailer "Downstream-Input: ${label} ${commit}" "$msgfile"
	name="$(git log -1 --format=%an "$commit")"
	email="$(git log -1 --format=%ae "$commit")"
	author_date="$(git log -1 --format=%aD "$commit")"
	committer_date="$(git log -1 --format=%cD "$commit")"
	GIT_AUTHOR_NAME="$name" \
	GIT_AUTHOR_EMAIL="$email" \
	GIT_AUTHOR_DATE="$author_date" \
	GIT_COMMITTER_DATE="$committer_date" \
		git commit "$@" -F "$msgfile" >/dev/null
	rm -f "$msgfile"
}

align_replay() {
	# align_replay <tree> <label> <input-tip>
	local tree="$1" label="$2" tip="$3" msgfile current
	current="$(git rev-parse 'HEAD^{tree}')"
	[[ "$current" == "$tree" ]] && return 0
	git read-tree --reset -u "$tree"
	msgfile="$(mktemp "${TMPDIR_WORK}/align-msg.XXXXXX")"
	printf 'align %s replay to integration tree\n\nDownstream-Input: %s %s\n' "$label" "$label" "$tip" >"$msgfile"
	bot_commit -F "$msgfile" >/dev/null
	rm -f "$msgfile"
	say "aligned $label replay to integration tree"
}

replay_one() {
	# replay_one <original-sha> <label> <flags> <predecessor-or-empty>
	local commit="$1" label="$2" flags="$3" pred="$4" mainline=() pick_err deferred=0
	if [[ "$(git cat-file -p "$commit" | grep -c '^parent ')" -gt 1 ]]; then
		mainline=(-m 1)
	fi
	pick_err="$(mktemp "${TMPDIR_WORK}/cherry-pick.XXXXXX")"
	if ! git cherry-pick -n "${mainline[@]}" "$commit" >"$pick_err" 2>&1; then
		if [[ -n "$(unmerged_list)" ]]; then
			defer_replay_conflicts "$label" "$commit" "$flags"
			deferred=1
		elif git diff --cached --quiet && git diff --quiet && grep -q 'empty' "$pick_err"; then
			git cherry-pick --quit >/dev/null 2>&1 || true
			rm -f "$pick_err"
			say "dropped empty replay of $label $commit (absorbed upstream)"
			return 0
		else
			git cherry-pick --quit >/dev/null 2>&1 || true
			die "replay of $label $commit failed: $(tr '\n' ' ' <"$pick_err")"
		fi
	fi
	rm -f "$pick_err"
	git cherry-pick --quit >/dev/null 2>&1 || true
	if [[ -n "$pred" ]]; then
		restore_head_lockfiles
	fi
	if git diff --cached --quiet && git diff --quiet; then
		if ((deferred)); then
			# A deferred conflict can resolve to the current tree. Keep the original
			# commit as empty so its author and WIP/fixup history survive.
			commit_replayed "$commit" "$label" --allow-empty
			say "kept conflict-deferred replay of $label $commit as empty commit"
			return 0
		fi
		git reset --quiet --hard HEAD
		say "dropped empty replay of $label $commit (absorbed upstream)"
		return 0
	fi
	commit_replayed "$commit" "$label"
}

replay_input() {
	# replay_input <name> <msg> [flags] [predecessor]
	# Stages the authoritative integration tree (squash, or the predecessor
	# range for a chain descendant), replays the input's own commits onto the
	# previous tip, and aligns the tree when the replay differs.
	local name="$1" msg="$2" flags="${3:-}" pred="${4:-}"
	local pre tree tip label base commit applied
	stop_before "$name"
	pre="$(git rev-parse HEAD)"
	if [[ -n "$pred" ]]; then
		stage_range "$name" "$msg" "$pred"
	else
		stage_squash "$name" "$msg" "$flags"
	fi
	tree="$(git write-tree)"
	git reset --quiet --hard "$pre"
	label="$(label_of "$name")"
	tip="$(git rev-parse "origin/$label")"
	base="$(git merge-base "$UPSTREAM_SHA" "$tip")"
	while IFS= read -r commit; do
		[[ -n "$commit" ]] || continue
		if [[ -n "${REPLAYED_COMMITS[$commit]:-}" ]]; then
			continue
		fi
		replay_one "$commit" "$label" "$flags" "$pred"
		REPLAYED_COMMITS["$commit"]=1
	done < <(git rev-list --first-parent --reverse "$base..$tip")
	applied="$(git rev-list --count "$pre..HEAD")"
	align_replay "$tree" "$label" "$tip"
	[[ "$(git rev-parse 'HEAD^{tree}')" == "$tree" ]] || die "replay of $label did not reach the integration tree"
	if [[ "$applied" -eq 0 ]]; then
		say "no original commit of $label replayed; integration tree recorded as alignment"
	fi
	APPLIED_ORDER+=("$name")
}

prepare_target() {
	# Fresh standalone scratch target owned by this script. The source repo is
	# opened read-only (object donor only); the target must be a path that
	# does not exist yet so no caller checkout, linked worktree, or shared-ref
	# store is ever mutated.
	local git_override
	for git_override in GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY; do
		[[ -z "${!git_override:-}" ]] || die "repository override variable $git_override must be unset for isolated replay"
	done
	[[ -n "$SOURCE_REPO" ]] || die "--source <repo> is required; this script never replays into the caller's checkout"
	[[ -n "$TARGET_PATH" ]] || die "--target <new-path> is required; the script creates and owns it"
	[[ -d "$SOURCE_REPO/.git" || -f "$SOURCE_REPO/.git" || -d "$SOURCE_REPO/objects" ]] || \
		die "--source is not a git repository: $SOURCE_REPO"
	local source_real target_parent target_real
	source_real="$(cd "$SOURCE_REPO" && pwd -P)"
	# Reject an existing target outright: anything already there is either a
	# caller checkout or leftover state the script does not own.
	[[ ! -e "$TARGET_PATH" && ! -L "$TARGET_PATH" ]] || die "--target already exists: $TARGET_PATH (must be a fresh path the script creates)"
	target_parent="$(dirname "$TARGET_PATH")"
	[[ -d "$target_parent" ]] || die "--target parent does not exist: $target_parent"
	target_real="$(cd "$target_parent" && pwd -P)/$(basename "$TARGET_PATH")"
	local protected entry
	protected="$(git -C "$source_real" rev-parse --path-format=absolute --git-common-dir)"
	protected="$(cd "$protected" && pwd -P)"
	case "$target_real" in
	"$source_real"|"$source_real"/*|"$protected"|"$protected"/*)
		die "--target must be outside the source repository and its git storage" ;;
	esac
	while IFS= read -r -d '' entry; do
		[[ "$entry" == 'worktree '* ]] || continue
		protected="${entry#worktree }"
		case "$target_real" in "$protected"|"$protected"/*)
			die "--target must be outside every source worktree" ;;
		esac
	done < <(git -C "$source_real" worktree list --porcelain -z)
	SOURCE_REPO="$source_real"
	TARGET_PATH="$target_real"
	# Clone via the source's object store: --no-local transfers objects, and a
	# follow-up fetch of the source's remote-tracking refs imports patch tips
	# that live only under refs/remotes/origin/* (exactly what the workflow
	# fetches). Both reads leave the source fully untouched.
	git clone --no-local --no-hardlinks "$SOURCE_REPO" "$TARGET_PATH" >/dev/null || \
		die "failed to clone $SOURCE_REPO into fresh target $TARGET_PATH"
	cd "$TARGET_PATH"
	git fetch --quiet "$SOURCE_REPO" \
		'+refs/remotes/origin/*:refs/remotes/source/*' \
		'+refs/remotes/upstream/*:refs/remotes/upstream/*' \
		'+refs/heads/*:refs/remotes/src/*' 2>/dev/null || true
	git config user.name "${GIT_AUTHOR_NAME:-github-actions[bot]}"
	git config user.email "${GIT_AUTHOR_EMAIL:-41898282+github-actions[bot]@users.noreply.github.com}"
	git config commit.gpgsign false
	# Skip before any mutation when the exact vector is already recorded.
	skip_if_recorded
	# Detach the scratch target from the source's remote-tracking refs: the
	# replay writes its own refs/remotes/origin/* from frozen SHAs and must
	# never resolve anything back through the source's remote state.
	git remote remove origin 2>/dev/null || true
	for ref in $(git for-each-ref --format='%(refname)' refs/remotes/origin/); do
		git update-ref -d "$ref"
	done
	# The clone's initial branch points at the source's HEAD content; the
	# replay resets to upstream and builds on an explicit rebuilt branch.
}

run_replay() {
	validate_inputs
	local p
	prepare_target
	UPSTREAM_COMMITTER_DATE="$(git log -1 --format=%cD "$UPSTREAM_SHA")"
	[[ -n "$UPSTREAM_COMMITTER_DATE" ]] || die "upstream committer date is empty"

	# Temporary files are used only for predecessor-relative patch ranges.
	TMPDIR_WORK="$(mktemp -d "${TMPDIR:-/tmp}/rebuild-from-inputs.XXXXXX")"

	# Only --diagnostic allows an explicitly selected, non-publishable subset.
	# Full runs require the entire vector, whether defaulted or supplied.
	select_active
	for p in "${EXPLICIT_PATCHES[@]}"; do
		sha_of "${INPUT_SHA[$p]}" "patch/$p"
	done
	sha_of "$UPSTREAM_SHA" upstream/main
	sha_of "$CI_SHA" ci
	if [[ -n "$OPENSPEC_SHA" ]]; then
		sha_of "$OPENSPEC_SHA" openspec
	fi
	# Every active input must resolve locally. In the default full-vector run
	# this is what makes a missing recorded input fail closed instead of
	# silently shrinking the replay.
	for p in "${ACTIVE_ORDER[@]}"; do
		sha_of "${INPUT_SHA[$p]:-}" "patch/$p"
	done

	say "replay inputs (frozen):"
	say "  upstream/main $UPSTREAM_SHA"
	say "  origin/ci $CI_SHA"
	[[ -n "$OPENSPEC_SHA" ]] && say "  origin/openspec $OPENSPEC_SHA"
	for p in "${ACTIVE_ORDER[@]}"; do say "  origin/patch/$p ${INPUT_SHA[$p]}"; done

	# Materialize the frozen inputs as origin/* remote-tracking refs inside
	# the owned scratch target so conflict labels match the CI workflow's
	# exactly (e.g. ">>>>>>> origin/patch/esc-abort"). These are local refs
	# created from the frozen SHAs; the script never fetches, and it never
	# touches the source repository's refs.
	git update-ref refs/remotes/origin/ci "$CI_SHA"
	if [[ -n "$OPENSPEC_SHA" ]]; then
		git update-ref refs/remotes/origin/openspec "$OPENSPEC_SHA"
	fi
	for p in "${ACTIVE_ORDER[@]}"; do
		git update-ref "refs/remotes/origin/patch/$p" "${INPUT_SHA[$p]}"
	done

	# Dependent chains must keep the predecessor patch tip in their ancestry.
	local edge pred desc
	for edge in "${CHAIN_EDGES[@]}"; do
		pred="${edge%%:*}"
		desc="${edge##*:}"
		# Ownership cannot use diagnostic squash fallback: its native grafts
		# and resource delta must pass the predecessor-relative range contract.
		if active "$desc" && { active "$pred" || [[ "$desc" == process-ownership ]]; }; then
			require_ancestor "$pred" "$desc"
		fi
	done

	# Upstream-maintained changelogs move every release cycle, so patch
	# branches must never carry packages/*/CHANGELOG.md hunks. Fail before
	# merging anything.
	local offender base ref
	local offenders=()
	for p in "${ACTIVE_ORDER[@]}"; do
		ref="${INPUT_SHA[$p]}"
		base="$(git merge-base "$UPSTREAM_SHA" "$ref")"
		if [[ -n "$(git diff --name-only "$base..$ref" -- 'packages/*/CHANGELOG.md')" ]]; then
			offenders+=("patch/$p")
		fi
	done
	if (( ${#offenders[@]} )); then
		printf '::error::%s modifies an upstream-maintained packages/*/CHANGELOG.md; keep downstream notes in README/MAINTAIN on ci\n' "${offenders[*]}" >&2
		exit 1
	fi

	# --- begin replay: reset the owned scratch target to upstream ---
	git reset --hard "$UPSTREAM_SHA"
	git checkout -q -B rebuilt-main "$UPSTREAM_SHA"

	# 1 ci — README.md, AGENTS.md, .github/APPROVED_CONTRIBUTORS, and the fork-owned
	# copies of ci.yml, p4-mac.yml and test.sh are the tolerated net-merge conflicts.
	# The approvals file is deleted downstream and re-deleted after each upstream
	# modify/delete conflict. The three owned copies are taken from ci.
	CURRENT_STEP=ci
	replay_input ci "merge ci branch" readme-ok,skip-check

	# 2+ patches — replay each patch's own commits in PATCH_ORDER. Chain
	# descendants replay only the predecessor-relative range. Any net-merge
	# conflict fails closed with the patch name; the fix is a rebase of that
	# patch branch.
	for p in "${ACTIVE_ORDER[@]}"; do
		CURRENT_STEP="$p"
		local_pred=""
		for edge in "${CHAIN_EDGES[@]}"; do
			if [[ "${edge##*:}" == "$p" ]] && active "${edge%%:*}"; then
				local_pred="${edge%%:*}"
				break
			fi
		done
		if [[ -n "$local_pred" ]]; then
			replay_input "$p" "merge patch/$p branch" "" "$local_pred"
		else
			replay_input "$p" "merge patch/$p branch"
		fi
	done

	if [[ -z "$STOP_BEFORE" && "$DIAGNOSTIC" -eq 0 ]]; then
		CURRENT_STEP=openspec
		# Archived specs keep recorded diffs, including their original trailing whitespace.
		replay_input openspec "merge openspec branch" skip-check
	fi

	integrate_lockfile
	if ((DIAGNOSTIC == 0)); then
		node scripts/generate-coding-agent-install-lock.mjs
		node scripts/generate-coding-agent-install-lock.mjs --check
		git add -- "$INSTALL_LOCK_DIR/package.json" "$INSTALL_LOCK_DIR/package-lock.json"
		if ! git diff --cached --quiet; then
			bot_commit -m "regenerate coding-agent install lock after upstream integration"
		fi
	fi
	commit_input_marker
	say "rebuild complete: $(git rev-parse --short HEAD)"
}

if [[ "$MODE" == "check" ]]; then
	check_mode
fi
run_replay
