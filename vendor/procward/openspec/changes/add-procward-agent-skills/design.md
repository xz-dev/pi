## Context

`README.md` already documents Cargo and prebuilt executable installation. The Vercel CLI [discovers `skills/` by default](https://github.com/vercel-labs/skills/blob/main/docs/creating-skills.md#skill-discovery) and also scans [legacy `.pi/skills/`](https://github.com/vercel-labs/skills/blob/main/src/agents/definitions.ts). The latter contains six existing OpenSpec workflow skills. The contract and platform behavior already have canonical documentation in this repository.

## Goals / Non-Goals

**Goals:** Keep routine CLI use short, make the engineering guide usable from a downstream checkout, and verify the real skill installer rather than just checking Markdown paths.

**Non-Goals:** Do not reorganize OpenSpec skills, change procward behavior, add an npm project or a skill-generation script, or republish the executable.

## Decisions

1. **Use two sibling directories under `skills/`, with one `SKILL.md` each.** Set matching `name` frontmatter and write distinct, model-facing `description` fields: running or troubleshooting wrapped commands vs. embedding or contributing. A root `SKILL.md` can shadow nested skills in normal discovery; placing both under `.pi/skills/` would mix public guidance with repository workflows. No custom discovery config is needed. Keep the two skills readable independently.
2. **Document explicit names in README.** Use `npx skills add xz-dev/procward -g --skill procward --skill procward-dev`. The shorthand without selectors remains an interactive discovery path; it can also show OpenSpec workflow skills. Do not add metadata to hide those skills or tell users to install every discovered skill. Put the Agent skills subsection after the existing executable installation options, and say to install the binary separately if `procward --version` is unavailable.
3. **Keep behavior in canonical docs and decisions in the skills.** Use public GitHub links in the installed text so the links work outside this checkout; relative links to repository docs would not survive installing just one skill directory. The quick start uses small direct-argv examples, explains the `--quiet` limit and the duration ordering, and names the backends rather than restating the platform contract. The engineering skill routes simple wrapping to the CLI, task cancellation/reporting to the task protocol, and owner-loss handoff to the application lifecycle contract. Link the [procward contract](../../../docs/contract.md) and the [verified public Pi example](https://github.com/xz-dev/pi/blob/a03214650acae33b7fc3860989d7ad27cb43358f/docs/process-ownership.md#how-it-works); use Pi's separate session/task owners as an example, not a template to copy.
4. **Teach validation by risk.** Point to [Development](../../../docs/development.md#build-and-checks), [CI and releases](../../../docs/ci-release.md#every-event-checks), and [platform guarantees](../../../docs/platforms.md). Use observable fixture milestones, identity/scope checks, and bounded cleanup with negative controls. On Linux the host may compile and lint; run fixtures in a separate-kernel full-system VM, exercise both cgroup and forced fallback, and run `--hazard` separately. Preserve native platform tests and the unpacked `.crate` regression gate for Windows and FreeBSD. Keep downstream adapter tests separate from procward's own fixtures; neither replaces the other.

## Risks / Trade-offs

- **Extra names in repo-wide discovery** → verify the README selectors install only the two documented names; leave OpenSpec discovery unchanged.
- **A global install test changes the developer's environment** → use a disposable home and config directory, verify the actual installed files and agent location, and leave the user's installed skills untouched.
- **An agent mistakes primary exit for completed cleanup, or interprets macOS as full containment** → include these distinctions inline rather than relying on a link alone.
- **An agent runs Linux lifecycle fixtures on the host** → put the separate-kernel boundary next to the first runtime command, not only in a references section.

## Migration Plan

No binary or configuration migration. Add the two files and the README subsection together; verify local-source discovery and isolated global installs before merging, and verify the GitHub shorthand from the default branch once the files are present there. Roll back by reverting the documentation and skill additions together. Existing binary releases remain unchanged.
