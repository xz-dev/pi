# procward-agent-skills Specification

## Purpose

Let agents install a focused procward guide for daily CLI use or for engineering work, with distinct instructions for each audience.

## Requirements

### Requirement: Public skill installation

The repository SHALL publish two independently selectable Agent Skills named `procward` and `procward-dev` through the GitHub source `xz-dev/procward`. The README SHALL describe both skills, provide a global `npx skills add xz-dev/procward -g` invocation with explicit selectors for the two public names, and distinguish skill installation from executable installation. Existing procward executable installation instructions and OpenSpec workflow skills SHALL remain available.

#### Scenario: Install the documented skills globally

- **WHEN** a user follows the README's named global install command and selects a supported agent
- **THEN** both public skills are installed for the user, no OpenSpec workflow skill is selected, and no procward executable is installed by that command

#### Scenario: Select a single skill from the repository

- **WHEN** a user browses the repository with `npx skills add xz-dev/procward -g` or selects either public name explicitly
- **THEN** the two public names are discoverable, and the selected skill can be installed without the other one

### Requirement: Quick-start CLI guidance

The `procward` skill SHALL show how to check binary availability and run a command under procward, including direct argument passing and small examples for common flags. It SHALL distinguish time allowed for cleanup from time allowed for the command to run, and summarize the native platform backends without promising kernel containment on macOS.

#### Scenario: Run a command and tune cleanup

- **WHEN** an agent consults `procward` to wrap a command
- **THEN** it finds an example of `procward run -- <command> [args...]`, learns that no shell is added implicitly, and can pick valid grace and cleanup durations without mistaking them for a command timeout

### Requirement: Engineering guidance for downstream integration

The `procward-dev` skill SHALL show how to choose ordinary CLI wrapping, per-task control, or an application lifetime handoff. It SHALL explain the distinction between primary result and confirmed tree cleanup and link to the corresponding contract. It SHALL illustrate session and task ownership with the public `xz-dev/pi` integration without making that architecture a requirement for other projects.

#### Scenario: Integrate task cancellation and completion in another application

- **WHEN** an agent needs to integrate task control
- **THEN** it learns which inherited endpoint flag to use, that cancellation or controller loss initiates cleanup, and that confirmation requires valid `S`, `X`, and `C` records with the expected scope followed by EOF, not merely a successful primary exit

### Requirement: Engineering guidance for development and validation

The `procward-dev` skill SHALL point to the current test entry points and explain the checks that protect the lifecycle contract: event-driven fixture synchronization, a bounded cleanup assertion, preservation of unrelated processes, and independent evidence for platform and packaged-artifact behavior. It SHALL distinguish Linux host build/static checks from Linux runtime tests in a disposable full-system VM, including cgroup and forced fallback coverage and the separate hazard run.

#### Scenario: Validate a process lifecycle regression

- **WHEN** an agent changes procward's process handling
- **THEN** it can choose a fixture and the correct test environment for the affected backend, assert both scoped cleanup and preservation of unrelated processes, and know that a skipped case, host-only compile, or harness rescue does not prove runtime correctness
