# Pi Packages

Pi packages install and distribute extensions, skills, prompt templates, and themes as one unit. Use a package when a customization should be shared through npm or git, or when several resources belong together.

A package is an ordinary directory or npm package. It can expose conventional resource directories, declare explicit paths under the `pi` key in `package.json`, and carry its own runtime dependencies.

## Install and manage packages

Install from npm, git, or a local path:

```bash
pi install npm:@example/pi-tools@1.0.0
pi install git:github.com/example/pi-tools@v1
pi install ./local-package
```

`pi list` shows configured packages. Use `pi remove <source>` to remove one. `pi update --extensions` updates installed packages and eligible runtime dependencies; `pi update <source>` limits that work to one package. `pi update --all` also updates Pi itself, while bare `pi update` updates only Pi. See [Command Line](cli.md#package-commands) for every package command and option.

A plugin's version or pinned Git SHA can stay unchanged while its floating runtime dependencies refresh. This includes direct, indirect, and optional registry dependencies, plus Git dependencies following default HEAD or a named branch, even when their package version has not changed. Source pins are not permission to widen dependency constraints or run a broad latest-version update.

Exact dependency versions, Git SHA/tag pins, effective author lockfiles, and shared constraints remain authoritative. Pi-generated installation locks can refresh. A dependency-only update does not clean or reset the plugin's Git checkout.

npm and Bun support direct and indirect registry/Git runtime dependencies under managed npm and Git-plugin roots; Bun supports both hoisted and isolated layouts. pnpm supports direct and indirect registry dependencies. Its Git support is limited to unaliased dependencies declared directly in a Git plugin's `dependencies`: not `optionalDependencies` entries, peer-dependency locators, aliases, custom/global virtual stores, or unsupported lock formats. pnpm's default `blockExoticSubdeps` policy forbids indirect Git dependencies, including those inside managed npm plugins; Pi does not bypass it.

Unsupported workspace/override contexts, bundled or opaque dependency subtrees, unknown locks/refs, and dependency target names beginning with `-` are skipped conservatively. Local development directories, development dependencies, and host-provided peers are not automatically maintained.

Update checks leave installed files and checkouts unchanged and do not run Git hooks or package lifecycle scripts. Owned temporary Git metadata is cleaned up. Offline mode and project trust remain in effect. TUI package notices distinguish package updates, dependency refreshes, or both; they do not apply updates automatically. Run an existing update command to apply them.

If a configured package fails to install at startup, for example because npm cannot reach the registry, Pi warns about it, skips that package's resources, and keeps running. Pi tries to install it again on the next start or `/reload`. `pi install` and `pi update --extensions` still report the failure and exit non-zero.

Personal installs are written to `~/.pi/agent/settings.json`. Add `--local` or `-l` to write the package declaration to `.pi/settings.json`. Pi reads declarations from that file only after project trust is granted.

This distribution reads `src/core/distribution-defaults.json` at runtime to get its default packages and distribution-specific settings. It does not copy the template into your settings. To install, load, and update the distribution packages, set `"enableBuiltinPackages": true` in your personal `settings.json`. The switch defaults to `false`, so the distribution does not install, load, or update those packages automatically. Explicit packages, built-in extensions, and the per-package `disabledPackages` list are unaffected either way. An explicit personal install of the same npm package or Git repository replaces the whole default declaration, including any resource filters. `pi remove <source>` also records a distribution package in the personal `disabledPackages` list, so it will not be reinstalled on startup. You can edit that list directly, for example:

```json
{ "disabledPackages": ["git:github.com/xz-dev/pi-stash"] }
```

This list only suppresses distribution defaults, not explicit installs. You can reinstall a package without changing the list. To restore the distribution declaration, remove the source from `disabledPackages` and leave it out of your personal `packages`.

The optional [pi-edit-whitespace](https://github.com/xz-dev/pi-edit-whitespace) package highlights trailing spaces (`·`) and tabs (`⇥`) on added and removed lines in `edit` previews and results. It changes only the display. To install it without enabling the full list, run `pi install git:github.com/xz-dev/pi-edit-whitespace`.

The current distribution does not include TokenEconomizer. In a template that includes both TokenEconomizer and `openai-api-pi-extension`, when both distribution packages are enabled, Pi creates `~/.tokeneconomizer/config.json` once on the first run after the installed extension entry exists. The file sets `loopguard` to `nudge`, `microskills` to `envfacts`, and `pi_extensions` to the installed extension entry path. Pi does not overwrite an existing file, including a user-edited one, and an interactive session shows one notice after a new file is created. The config uses the active Pi agent/git directory, so custom agent directories are reflected without storing a personal absolute path in the package.

Project packages are installed and loaded only after project trust is resolved. Packages can execute extension code and can include skills that instruct the model to run programs. Review third-party package source before installing it. Review project package declarations before granting project trust.

Use `--extension` or `-e` to try a package for one invocation without adding it to settings:

```bash
pi -e npm:@example/pi-tools
```

Pi caches `-e` packages under `~/.pi/agent/tmp/extensions/` and checks them on every start and `/reload`. An npm package is reinstalled when the registry has a newer version that matches the specification. A version pinned to an exact number, such as `@1.2.3`, is not checked. A git package is fetched and reset to the remote branch or ref. A ref that is a commit hash already checked out is not fetched. If the check fails or offline mode is on, Pi loads the cached copy.

After dependencies settle, Pi records a private startup decision under `~/.pi/agent/extension-startup/`. A later start, including `pi -e` and `/reload`, reuses that result while every recorded input still has the same bytes. A same-length edit is a miss even when the mtime is unchanged. `pi update` without `--extensions` does not prepare extensions. See [Extension loading](../../../docs/extension-loading.md).

## Choose a source

| Source | Example | Behavior |
|---|---|---|
| npm | `npm:@example/pi-tools@1.0.0` | Installed under the Pi npm directory |
| git | `git:github.com/example/pi-tools@v1` | Cloned and reconciled to the selected ref |
| URL | `https://github.com/example/pi-tools` | Treated as a git source |
| Local | `./pi-tools` | Loaded from the resolved path without copying |

Exact npm versions are pinned. Git tags and commits are also pinned; package updates reconcile the checkout but do not move a configured ref.

Only the **xz-dev Bun-compiled standalone distribution** defaults to its embedded Bun for package operations. It spawns the running executable itself (no public `pi` on `PATH` required), adding `BUN_BE_BUN=1` only to package-manager child processes. This default applies even when npm is installed. Other distributions and source/npm installations retain npm, including source runs under Bun. This selection does not change Pi self-update.

Bun compatibility is not npm equivalence: registry/`.npmrc` handling, lockfiles, lifecycle scripts, and native dependencies can differ. Pi does not add blanket script trust or install missing native build tools. Use an explicit compatible `npmCommand` when needed; switching managers does not undo lockfile or dependency changes.

New git installs use depth-one, single-branch clones without unrelated tags. Branches and tags are selected during cloning; full commit IDs are fetched directly without cloning another branch. Abbreviated commit IDs require a full clone for local resolution; use a full commit ID to avoid downloading history.

Git updates fetch only the selected ref at depth one and discard stale commit-graph caches. Existing refs, reflogs, and stored objects are not automatically deleted; making an old clone shallow does not by itself reclaim all of its history.

Relative local paths resolve from the settings file that contains them. A file path loads one extension. A directory follows normal package discovery rules.

## Create a package

The simplest package uses conventional directories:

```text
my-pi-package/
├── package.json
├── extensions/
├── skills/
├── prompts/
└── themes/
```

Without a `pi` manifest, Pi discovers TypeScript and JavaScript extensions, skill directories, Markdown prompts, and JSON themes from those directories.

Use an explicit manifest when resources live elsewhere or need filtering:

```json
{
  "name": "my-pi-package",
  "keywords": ["pi-package"],
  "pi": {
    "extensions": ["./src/extension.ts"],
    "skills": ["./resources/skills"],
    "prompts": ["./resources/prompts/*.md"],
    "themes": ["./resources/themes/*.json"]
  }
}
```

Paths are relative to the package root. Arrays accept glob patterns and exclusions. List dot-prefixed or symlinked resource roots directly when traversal through a glob would not discover them.

The `pi-package` keyword makes an npm package eligible for discovery in the [Pi package gallery](https://pi.dev/packages). Optional `pi.image` and `pi.video` fields add gallery previews.

## Show a changelog

After a package update, Pi can show what changed. On the next fresh launch, Pi reads the package changelog and shows entries newer than the last seen version under "Extension Updates", the same way it shows its own changelog. The first time Pi sees a package, it records the version without showing anything.

This applies to packages that load at least one extension. Packages that only provide skills, prompt templates, or themes do not show a changelog.

By default Pi reads `CHANGELOG.md` from the package root. Point `pi.changelogPath` at another file inside the package, or set it to `""` to disable the changelog:

```json
{
  "name": "my-pi-package",
  "version": "1.2.0",
  "pi": {
    "changelogPath": "./docs/CHANGELOG.md"
  }
}
```

Use version headings in the same format as Pi's changelog, such as `## [1.2.0]` or `## 1.2.0 - 2026-01-01`. Entries are matched against the `version` field in `package.json`, so a git package only shows a changelog when that field increases. The `collapseChangelog` setting condenses the section to one line per package, such as `Updated my-pi-package to v1.2.0.` Unlike Pi's own changelog, `/changelog` does not show package changelogs, so read the package's changelog file or repository for details.

## Declare dependencies

Put runtime packages imported by extensions in `dependencies`. Pi installs package dependencies when it installs an npm or git source.

Pi supplies these packages to extensions and skills:

- `@earendil-works/pi-ai`
- `@earendil-works/pi-agent-core`
- `@earendil-works/pi-coding-agent`
- `@earendil-works/pi-tui`
- `typebox`

Declare the host-provided packages listed above in `peerDependencies` with a `"*"` range and do not bundle them. Pi suppresses automatic peer installation for managed npm packages and git packages installed with npm, pnpm, or Bun. Local packages are not installed or modified, so their dependency tree remains the package author's responsibility.

Do not list host-provided packages in `dependencies`. A physical copy can bypass Pi's extension module mapping in compiled ESM and create duplicate classes, registries, and initialization work. Pi reports an extension warning when it detects this manifest configuration. Other Pi packages used as dependencies must be included in the published tarball and referenced through their `node_modules` resource paths.

Installed packages load with separate module roots. Do not rely on two packages sharing one dependency instance or one package resolving another package’s undeclared dependency.

## Select package resources

The object form in settings narrows which resources load from a package:

```json
{
  "packages": [
    {
      "source": "npm:@example/pi-tools",
      "extensions": ["extensions/*.ts", "!extensions/legacy.ts"],
      "skills": [],
      "prompts": ["prompts/review.md"]
    }
  ]
}
```

For each resource type:

- Omit the property to load everything allowed by the package.
- Use `[]` to load none of that type.
- Use `!pattern` to exclude glob matches.
- Use `+path` to include one exact allowed path.
- Use `-path` to exclude one exact path.

Filters narrow the package manifest. They do not expose resources that the package itself did not declare.

A package may also set `skillOverrides` keyed by each skill's resolved `name`. Setting `disableModelInvocation` to `true` hides that skill from the model prompt while keeping `/skill:name` available; `false` overrides the skill's frontmatter. Unknown skill names are ignored, and overrides apply only to skills from that package. For an `autoload: false` project delta, same-name overrides replace global entries while unspecified skill overrides are inherited.

Run `pi config` to enable or disable discovered resources. It starts with personal configuration; press Tab to switch scope, or run `pi config --local` to start with project overrides.

## Understand scope and identity

The same package can appear in personal and project settings. A project entry normally replaces the personal entry. With `autoload: false`, the project entry instead acts as a filtering delta over the personal package.

Pi identifies npm packages by package name, git packages by repository URL without the ref, and local packages by resolved absolute path. This prevents the same package from loading twice through equivalent declarations.

Use [Extensions](extensions.md), [Skills](skills.md), [Prompt Templates](prompt-templates.md), and [Themes](themes.md) to design each resource before packaging it.
