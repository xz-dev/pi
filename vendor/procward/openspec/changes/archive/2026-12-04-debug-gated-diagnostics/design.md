## Context

`src/main.rs::diagnostic` is a bounded stderr writer shared by error reporting and platform notices. Linux fallback visibility is decided separately in `owner::run` using `quiet` and `retain_descendants`; Windows already checks the exact `PROCWARD_DEBUG=1` value in `DescendantWaits::debug_report`. On Unix, either the owner or its separately executed anchor can perform cleanup. A decision made only at the initial CLI call would miss warnings emitted after owner loss.

## Goals / Non-Goals

**Goals:** Apply the same visibility rule at each emitting role and retain the existing write, deduplication and failure behavior for eligible messages. Keep payload stderr indistinguishable from a direct run when procward has nothing to report.

**Non-goals:** No logging framework, new CLI flag, change to message formats, redirection or inspection of payload output. No change to backend selection, terminal authority, control records, or the evidence needed to report clean termination.

## Decisions

1. **Classify the event at its source, not by its text or exit code.** Apply a small shared visibility check before formatting or invoking the existing writer. The following table is the inventory to migrate. A denied signal warning and a subsequent fatal cleanup error are distinct events: `--quiet` can hide the former but not the latter.

   | Class | Current events | When to attempt stderr |
   |---|---|---|
   | Routine notice | Linux cgroup startup fallback (`owner`), unavailable pidfd (`linux_inventory`); macOS loss of the best-effort observer (`owner`); Windows incomplete per-member exit confirmation (`windows_wait`) | `PROCWARD_DEBUG` exactly `1`, even with `--quiet` |
   | Cleanup warning | Credential-denied descendants (`linux_inventory`, `darwin`, `freebsd_inventory`); denied resume or still-stopped descendant (`freebsd_inventory`); leftover workload cgroup (`Scope::drop`) | Unless this run specified `--quiet`, even with debug on |
   | Fatal diagnostic | Usage, configuration, launch or cleanup errors returned to the entry point, including errors in private roles | Always eligible |

   Observer loss describes reduced *knowledge*; it is not by itself a finding that a process survived. Conversely, an actual denied operation or leftover resource remains worth reporting even if the primary exited successfully. A single increasing verbosity scale cannot express debug-on plus warnings-off.

2. **Use the inherited public env for debug and the invocation's CLI option for quiet.** Check the existing exact value rather than adding another spelling or `--debug`. Pass the quiet bit to the Unix anchor with its private startup arguments; initialize the same policy there before it can emit cleanup warnings. Other helpers that only return fatal errors need no quiet argument. Do not export quiet to the payload or to independent nested `procward run` invocations. A retained task is silent by default like any other run; explicit debug also works there. Do not infer visibility from task mode or tty detection.

3. **Leave the transport and cleanup decisions alone.** A suppressed event skips only its diagnostic write, not survivor bookkeeping, resume attempts, resource removal, or error propagation. Reuse the bounded writer rather than adding another stderr sink. A full pipe or a background terminal with `TOSTOP` may drop an eligible line; diagnostics are not a cleanup acknowledgement.

## Risks / Trade-offs

- **Old callers can miss cleanup warnings after upgrading.** Document that ordinary clean startup no longer requires `--quiet`. Keep the option accepted and explain the intentional stderr compatibility break.
- **Silent fallback can give false-positive tests.** `tests/boundary.rs` currently treats absence of the line as evidence of cgroup cleanup. Make backend-sensitive fixtures request debug explicitly or use independent backend evidence. Keep default stream comparisons strict; do not strip arbitrary `procward:` lines. Run the redirected positive control for the `TOSTOP` test with debug enabled so silence alone cannot pass it.
- **Owner-only gating is insufficient.** Exercise a warning from a surviving helper as well as the normal owner path. Verify a nested command does not inherit the outer quiet bit, while user-provided `PROCWARD_DEBUG` remains inheritable.
- **Another active proposal uses the old contract.** Coordinate the unconditional diagnostic in `extract-procward-core/specs/platform-backends/spec.md` with its owner before archival. Preserve its single-attempt and terminal constraints for enabled output; do not edit that change as part of this proposal.

## Migration Plan

Ship the visibility change, tests, help and documentation together. Operators collecting fallback evidence should set `PROCWARD_DEBUG=1` for the run; integrations that want default warnings should remove `--quiet`. There is no data migration or wire-version change. Reverting the visibility policy and its docs/tests restores the old stderr behavior.
