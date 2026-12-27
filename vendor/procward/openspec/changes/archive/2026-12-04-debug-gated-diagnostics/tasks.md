## 1. Pin the observable behavior

- [x] 1.1 Add CLI fixtures for a forced Linux fallback and a usable delegated group. Explicitly set or unset `PROCWARD_DEBUG` per child. Assert the four debug/quiet combinations, a non-`1` value, and retained task mode: fallback produces one line only with debug; successful cgroup selection never produces it.
- [x] 1.2 Exercise a command that emits distinct stdout/stderr bytes (including its own `procward:` prefix) and exits 23. In all four modes, compare redirected streams byte-for-byte apart from the explicitly expected notice; verify the command status and a separate invalid-invocation error remain unchanged.

## 2. Apply the visibility policy at the emitter

- [x] 2.1 Add the shared notice/warning/error policy in front of the bounded writer. Verify its truth table with policy tests; fatal errors before option parsing completes must bypass suppression.
- [x] 2.2 Pass invocation-local quiet state to the Unix anchor and use the same policy in both roles. Verify a surviving anchor respects the outer option and a nested public invocation without `--quiet` still reports its own warnings.
- [x] 2.3 Route Linux cgroup/pidfd fallback, macOS observer loss and Windows incomplete descendant confirmation through the notice policy. Use existing backend fixtures to verify debug-only output and retained deduplication; check fallback and task completion still work with debug off.
- [x] 2.4 Route denied signals, failed resumes, still-stopped descendants and leftover cgroups through the warning policy. Verify warning visibility with and without `--quiet` and check cleanup results independently of stderr: an unresolved survivor still cannot yield confirmed cleanup.

## 3. Verify integration without mistaking silence for success

- [x] 3.1 Update backend-sensitive assertions in `tests/boundary.rs`, `tests/hazard.rs`, `tests/cgroup.rs` and terminal fixtures to use explicit debug or independent backend evidence. Verify each forced-backend case exercises the intended cleanup path; the redirected `TOSTOP` control must actually produce the debug line while the denied terminal write does not.
- [x] 3.2 Remove fallback-line allowances from default-output tests (including CLI, platform and terminal comparisons). Run the relevant Linux integration suite in the prescribed full-system VM and the separate hazard run; verify blocked stderr, pipe flags, owner loss, cleanup timing and task-control results retain their existing guarantees.
- [x] 3.3 Run affected macOS observer-loss, FreeBSD signal/resume and Windows Job-confirmation tests on native platforms or their supported CI. Verify both the expected diagnostic class and the underlying cleanup outcome; do not count a skipped platform test as a pass.

Native evidence for `7b6cda5`: [CI run 47294223356](https://github.com/xz-dev/procward/actions/runs/47294223356) exercised `darwin_best_effort_tree_owner_loss_and_observer_loss` on Intel and Arm64 macOS, the signal-boundary, stopped-worker lifecycle and terminal resume fixtures on FreeBSD x64, and `descendant_denying_controller_access_keeps_status_and_job_cleanup` on Windows Arm64 (checkout and unpacked crate). The intentionally demonstrated Darwin pre-observation escape is not counted as product cleanup.

Linux rollback follow-up: the VM fault fixture reproduced a created workload group left behind with no warning when both opening and removing it were denied. The fix uses the existing cleanup-warning policy; the fixture checks one default warning, quiet output with `--quiet`, and an unchanged primary exit. The Linux VM matrix passed 177 cases (5 not applicable), and the separate hazard case passed. Both agent skills were reviewed; their diagnostic guidance already covers the fix.

## 4. Document the compatibility change

- [x] 4.1 Update `--help`, `README.md`, `docs/contract.md`, `docs/platforms.md` and affected test guidance in `docs/development.md`. Document exact `PROCWARD_DEBUG=1`, `--quiet` plus debug, retained tasks, and when existing callers should remove `--quiet`; compare the examples with CLI test results.
- [x] 4.2 Review both repository skills against the implementation. Update the stale example/guidance in `skills/procward/SKILL.md`, and update `skills/procward-dev/SKILL.md` only if its integration guidance is affected; record the review of both at handoff.
- [x] 4.3 At handoff, check the status of `extract-procward-core` and record how its unconditional Linux fallback wording will be reconciled before archival. Verify the maintainer has the exact conflicting requirement and the replacement visibility rule; do not silently edit the other change.

**Archive handoff:** `extract-procward-core` is still active. Its `platform-backends` requirement **Prefer an owned Linux cgroup v2 workload group with a visible fallback** currently requires exactly one fallback diagnostic without usable delegation. Before archiving both changes, make that attempt conditional on `PROCWARD_DEBUG=1`, including retained runs and runs that use `--quiet`. Preserve backend selection, the one-attempt rule, and terminal authority. The other change has not been edited.
