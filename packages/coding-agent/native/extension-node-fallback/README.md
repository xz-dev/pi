# Windows embedded-Node fallback launcher

`node-launcher.c` is the target-native `node.exe` helper for Windows. It is required because direct Windows executable lookup does not run the POSIX shell launcher used on Linux and macOS.

Build both supported targets with zig (the command does not execute or validate Windows behavior):

```sh
packages/coding-agent/native/extension-node-fallback/build-zig.sh /tmp/pi-node-launcher-assets
```

Expected build products:

```text
/tmp/pi-node-launcher-assets/win32-x64/node-launcher.exe
/tmp/pi-node-launcher-assets/win32-arm64/node-launcher.exe
```

Package each architecture in the same directory as the matching `pi.exe` release executable, under this exact runtime layout:

```text
extension-node-fallback/win32-x64/node-launcher.exe
extension-node-fallback/win32-arm64/node-launcher.exe
```

For the existing release-layout variables, the packaging copy is:

```sh
mkdir -p "$OUTPUT_DIR/windows-x64/extension-node-fallback"
cp -R /tmp/pi-node-launcher-assets/win32-x64 "$OUTPUT_DIR/windows-x64/extension-node-fallback/"
mkdir -p "$OUTPUT_DIR/windows-arm64/extension-node-fallback"
cp -R /tmp/pi-node-launcher-assets/win32-arm64 "$OUTPUT_DIR/windows-arm64/extension-node-fallback/"
```

Do not name the packaged asset `node.exe` and do not put its directory on PATH. At runtime Pi copies the matching asset to its private fallback directory as `node.exe` and writes these UTF-8 sibling files:

- `pi-node-target.txt`: absolute path of the running Pi executable
- `pi-node-preload.txt`: the Bun preload specifier that removes launcher-only `BUN_BE_BUN` and `process.versions.bun` before extension code runs
- `npm.cmd`, `npx.cmd`, and `corepack.cmd`: shims that run the pinned real CLIs through `node.exe` (`bun x --bun`)
- `auto-supervisor.mjs`: when `PI_EXTENSION_NODE_TOOLCHAIN_EFFECTIVE` is `auto` or unset (as with the POSIX shims), `node.exe` and the `.cmd` shims run this supervisor before the bundled command so a fast Bun incompatibility can be rerun on a real Node. A rerun target that is a `.cmd` or `.bat` file (a system `npm.cmd`, for example) runs through `cmd.exe` with cross-spawn's argument quoting, because Windows does not start batch files directly

`node.exe --version` and `node.exe -v` print Bun's Node-compatible `process.version` (Node 24+), not Bun's own version. The helper forwards every other command-line tail, inherited standard handles, startup show-window state, and exit code. It passes its standard handles to the child explicitly even when its parent did not (cmd.exe starts it that way from `npm.cmd`, `npx.cmd`, and `corepack.cmd`), so output still reaches the caller when the child runs without a console window. It avoids creating a new console when the helper itself has none, and supervises the embedded-Bun child in a kill-on-close job so cancelling the visible launcher process does not leave the runtime process behind. Cross-compilation only checks structure; release acceptance still needs a real Windows run.

Structural validation used for the source:

```sh
zig cc -target x86_64-windows-gnu -O2 -s -Wall -Wextra -Werror -o /tmp/node-launcher-x64.exe packages/coding-agent/native/extension-node-fallback/node-launcher.c
zig cc -target aarch64-windows-gnu -O2 -s -Wall -Wextra -Werror -o /tmp/node-launcher-arm64.exe packages/coding-agent/native/extension-node-fallback/node-launcher.c
file /tmp/node-launcher-x64.exe /tmp/node-launcher-arm64.exe
```
