# Design: Official Node.js Distribution

## Single-File Launcher Format

Each release asset `pi-<target>.zip` contains one executable (`pi-<target>` or `pi-<target>.exe`), preserving schema 7 `packaging: "binary"` compatibility with release 520:

`[Rust pi-node-launcher stub][runtime.tar.gz][app.tar.gz][104-byte PINODE01 footer]`

## Long-Term Runtime Storage and Trust Verification

- Platform cache root: `$XDG_DATA_HOME/pi/node-distribution` (Linux/FreeBSD, default `$HOME/.local/share/pi/node-distribution`), `$HOME/Library/Application Support/pi/node-distribution` (macOS), `%LOCALAPPDATA%\pi\node-distribution` (Windows).
- `runtime/<runtime-sha256>/` and `app/<app-sha256>/` are stored and verified independently so Pi upgrades reuse the extracted Node runtime without re-extraction.
- Before reuse, the launcher verifies that no path component is a symlink, POSIX directories are owned by `geteuid()` and not group/world-writable, `.ready` matches the expected SHA-256, and `node` is a regular executable file.
- Extraction verifies archive SHA-256 before unpacking into a private temp directory, rejects path traversal and escaping symlinks, and atomically renames into place.
- Retention keeps up to 3 most recently used `app/` directories for fast rollback.
