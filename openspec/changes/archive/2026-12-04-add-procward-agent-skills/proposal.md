## Why

Agents can install procward today, but they have no installable guide that tells them when to wrap a command or what counts as confirmed tree cleanup. Provide a short usage skill and a separate engineering skill so common tasks stay simple and integration and testing lessons are not lost.

## What Changes

- Publish `procward`, a quick-start skill for running commands, selecting common options, and understanding the platform-specific cleanup limits.
- Publish `procward-dev`, a guide to integrating the CLI into another project and to developing and testing procward itself. Use `xz-dev/pi` as a concrete example, not a required integration pattern.
- Add an Agent skills section to `README.md` with the two names and a global install command that selects them explicitly. Keep repo-wide interactive discovery available and leave the existing OpenSpec workflow skills alone.
- Make clear that installing the skills installs instructions, not the procward executable.

## Capabilities

### New Capabilities

- `procward-agent-skills`: Agent-installable CLI usage and engineering guides, with a README install entry point and an isolated installation check.

### Modified Capabilities

None.

## Impact

Add `skills/procward/SKILL.md` and `skills/procward-dev/SKILL.md` and update `README.md`. The skills point to the existing contract, development, and platform documentation. No change to the binary, CLI contract, Cargo dependencies, CI configuration, OpenSpec workflows, or existing release tags and assets.
