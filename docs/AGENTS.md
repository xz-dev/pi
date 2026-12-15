# Upstream sync replay contract

`main` is rebuilt from upstream plus the downstream inputs (`ci`, every `patch/*` in `PATCH_ORDER`, then `openspec`). `scripts/rebuild-from-inputs.sh` is the implementation. This is the contract that script and the sync workflow both follow.

The integration replays each input's own commits onto the rebuilt tip. It does not squash them into one bot commit. The committer of a replayed commit is the bot. The author is the original author.

1. **Commit set.** For an input tip `I`, the candidates are the first-parent sequence `merge-base(upstream, I)..I`, replayed with `git cherry-pick`. A merge is replayed with `-m 1`: its first-parent diff already contains the merge result, and replaying the side commits as well would apply them twice. On a linear branch that sequence is the whole range. A chain descendant does not replay a commit already replayed for an earlier input. What remains is the `predecessor..I` range the old range-diff integrated.

2. **Author.** Each replayed commit keeps the original author name, email, and author date. The committer is the bot (`github-actions[bot]` in CI). The committer date is the original commit's committer date, so the same inputs produce the same commit ids.

3. **Boundary.** Every replayed commit carries the trailer `Downstream-Input: <input> <original-sha>`, where `<input>` is `ci`, `openspec`, or `patch/<name>`. A trailer is the conventional place to record replay provenance, the same role as `git cherry-pick -x`, and it does not change the author. The record-inputs marker still lists each input tip. The changelog gate still rejects `packages/*/CHANGELOG.md` changes in `merge-base(upstream, patch)..patch` on the input ref itself.

4. **Empty.** A replayed commit whose patch is already present is dropped and logged (`dropped empty replay of <input> <sha> (absorbed upstream)`). If the input's integration tree equals the tree it started from, the replay fails with `Empty patch integration for ...`. Retiring an input stays an explicit decision.

5. **Tree and conflicts.** The integration tree is the tree the previous mechanism produced: a squash merge for an independent input, a predecessor-relative range diff (`package-lock.json` excluded) for a chain descendant. The ci conflict policy is unchanged. `README.md`, `AGENTS.md`, the fork-owned workflow files, and `test.sh` take the incoming side. `.github/APPROVED_CONTRIBUTORS` and `publish-model-catalog.yml` stay deleted. `package-lock.json` conflicts take the incoming side, and the lockfile is regenerated afterwards. Any other conflict in that net merge fails the input and names it. The repair is still to rebase that patch onto upstream, or onto its chain predecessor, then force-push and rerun. An intermediate commit of a long-lived branch can conflict even when the net merge does not. Those conflicts are deferred. If the replayed tree then differs from the net merge, one bot commit, `align <input> replay to integration tree`, restores it. That commit is absent when the replay already matches.

6. **Other bot commits.** Lockfile regeneration, schema regeneration, post-merge formatting, and the record-inputs marker stay bot-authored. Dates of the bot commits this script creates are the upstream commit's committer date, so a rebuild does not depend on the clock.
