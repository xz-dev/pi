# Procward

## Keep Agent Skills current

For every code change, review both repository skills against the diff before handoff:

- [`procward`](skills/procward/SKILL.md): check installation and CLI examples, options and defaults, and user-visible behavior and platform limits.
- [`procward-dev`](skills/procward-dev/SKILL.md): check integration guidance, lifecycle and cleanup guarantees, and development and testing instructions.

Update any affected guidance in the same change. Verify changed commands and claims against the current code, CLI help, or test entry points. If a skill needs no update, leave it unchanged and record that it was reviewed in the handoff or PR summary.
