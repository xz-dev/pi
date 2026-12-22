use flate2::read::GzDecoder;
use sha2::{Digest, Sha256};
use std::env;
use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Cursor, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{self, Command};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tar::Archive;

const MAGIC: &[u8; 8] = b"PINODE01";
const FOOTER_LEN: usize = 8 + 8 + 8 + 32 + 8 + 8 + 32; // 104 bytes
const MAX_RETAINED_APPS: usize = 3;

const NODE_STARTUP_KEYS: &[&str] = &[
    "NODE_OPTIONS",
    "NODE_PATH",
    "NODE_COMPILE_CACHE",
    "NODE_DISABLE_COMPILE_CACHE",
    "NODE_COMPILE_CACHE_PORTABLE",
    "NODE_ICU_DATA",
    "PI_PACKAGE_DIR",
];

struct Footer {
    runtime_offset: u64,
    runtime_len: u64,
    runtime_sha256: [u8; 32],
    app_offset: u64,
    app_len: u64,
    app_sha256: [u8; 32],
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{:02x}", b);
    }
    out
}

fn read_u64_le(slice: &[u8]) -> u64 {
    let mut buf = [0u8; 8];
    buf.copy_from_slice(slice);
    u64::from_le_bytes(buf)
}

fn read_footer(file: &mut File) -> io::Result<Footer> {
    let file_len = file.metadata()?.len();
    if file_len < FOOTER_LEN as u64 {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "executable missing embedded payload footer"));
    }
    file.seek(SeekFrom::End(-(FOOTER_LEN as i64)))?;
    let mut buf = [0u8; FOOTER_LEN];
    file.read_exact(&mut buf)?;
    if &buf[0..8] != MAGIC {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "invalid embedded payload magic"));
    }
    let runtime_offset = read_u64_le(&buf[8..16]);
    let runtime_len = read_u64_le(&buf[16..24]);
    let mut runtime_sha256 = [0u8; 32];
    runtime_sha256.copy_from_slice(&buf[24..56]);
    let app_offset = read_u64_le(&buf[56..64]);
    let app_len = read_u64_le(&buf[64..72]);
    let mut app_sha256 = [0u8; 32];
    app_sha256.copy_from_slice(&buf[72..104]);

    let payload_end = file_len - FOOTER_LEN as u64;
    let runtime_end = runtime_offset
        .checked_add(runtime_len)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "runtime offset overflow"))?;
    let app_end = app_offset
        .checked_add(app_len)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "app offset overflow"))?;
    if runtime_len == 0 || app_len == 0 || runtime_end > app_offset || app_end > payload_end {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "corrupt embedded payload bounds"));
    }

    Ok(Footer {
        runtime_offset,
        runtime_len,
        runtime_sha256,
        app_offset,
        app_len,
        app_sha256,
    })
}

fn cache_root() -> io::Result<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        if let Some(local) = env::var_os("LOCALAPPDATA") {
            let p = PathBuf::from(local);
            if p.is_absolute() {
                return Ok(p.join("pi").join("node-distribution"));
            }
        }
        if let Some(profile) = env::var_os("USERPROFILE") {
            let p = PathBuf::from(profile);
            if p.is_absolute() {
                return Ok(p.join("AppData").join("Local").join("pi").join("node-distribution"));
            }
        }
        return Err(io::Error::new(io::ErrorKind::NotFound, "LOCALAPPDATA and USERPROFILE are unset"));
    }

    #[cfg(target_os = "macos")]
    {
        if let Some(home) = env::var_os("HOME") {
            let p = PathBuf::from(home);
            if p.is_absolute() {
                return Ok(p.join("Library").join("Application Support").join("pi").join("node-distribution"));
            }
        }
        return Err(io::Error::new(io::ErrorKind::NotFound, "HOME is unset"));
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(xdg) = env::var_os("XDG_DATA_HOME") {
            let p = PathBuf::from(xdg);
            if p.is_absolute() {
                return Ok(p.join("pi").join("node-distribution"));
            }
        }
        if let Some(home) = env::var_os("HOME") {
            let p = PathBuf::from(home);
            if p.is_absolute() {
                return Ok(p.join(".local").join("share").join("pi").join("node-distribution"));
            }
        }
        return Err(io::Error::new(io::ErrorKind::NotFound, "HOME is unset"));
    }
}

#[cfg(unix)]
fn current_euid() -> u32 {
    unsafe extern "C" {
        fn geteuid() -> u32;
    }
    unsafe { geteuid() }
}

fn check_trusted_dir(dir: &Path) -> io::Result<()> {
    let meta = fs::symlink_metadata(dir)?;
    if !meta.file_type().is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("expected real directory, not symlink: {}", dir.display()),
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.uid() != current_euid() {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!("untrusted directory owner: {}", dir.display()),
            ));
        }
        if (meta.mode() & 0o022) != 0 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!("directory is group/world writable: {}", dir.display()),
            ));
        }
    }
    Ok(())
}

fn ensure_private_dir(dir: &Path) -> io::Result<()> {
    if !dir.exists() {
        fs::create_dir_all(dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
        }
    }
    check_trusted_dir(dir)
}

fn node_binary_path(runtime_dir: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        runtime_dir.join("node.exe")
    }
    #[cfg(not(windows))]
    {
        runtime_dir.join("bin").join("node")
    }
}

fn verify_ready(target_dir: &Path, expected_hex: &str, is_runtime: bool) -> bool {
    if check_trusted_dir(target_dir).is_err() {
        return false;
    }
    let ready_path = target_dir.join(".ready");
    let Ok(ready_meta) = fs::symlink_metadata(&ready_path) else {
        return false;
    };
    if !ready_meta.file_type().is_file() {
        return false;
    }
    let Ok(marker) = fs::read_to_string(&ready_path) else {
        return false;
    };
    if marker.trim() != expected_hex {
        return false;
    }
    if is_runtime {
        #[cfg(not(windows))]
        {
            if check_trusted_dir(&target_dir.join("bin")).is_err() {
                return false;
            }
        }
        let node = node_binary_path(target_dir);
        let Ok(meta) = fs::symlink_metadata(&node) else {
            return false;
        };
        if !meta.file_type().is_file() {
            return false;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if (meta.mode() & 0o111) == 0 {
                return false;
            }
        }
    } else {
        let entry = target_dir.join("dist").join("bundle").join("node-runtime.js");
        let Ok(meta) = fs::symlink_metadata(&entry) else {
            return false;
        };
        if !meta.file_type().is_file() {
            return false;
        }
    }
    true
}

fn validate_relative_path(path: &Path) -> io::Result<()> {
    for comp in path.components() {
        match comp {
            Component::Normal(_) | Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("unsafe archive path: {}", path.display()),
                ));
            }
        }
    }
    Ok(())
}

fn validate_symlink_target(dest: &Path, link_target: &Path, root: &Path) -> io::Result<()> {
    if link_target.is_absolute() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("absolute symlink in archive: {}", link_target.display()),
        ));
    }
    let parent = dest.parent().unwrap_or(root);
    let mut normalized = PathBuf::new();
    for comp in parent.strip_prefix(root).unwrap_or(Path::new("")).components().chain(link_target.components()) {
        match comp {
            Component::CurDir => {}
            Component::Normal(part) => normalized.push(part),
            Component::ParentDir => {
                if !normalized.pop() {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!("symlink escapes root: {}", link_target.display()),
                    ));
                }
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "invalid symlink component"));
            }
        }
    }
    Ok(())
}

fn unpack_verified_targz(bytes: &[u8], expected_sha256: &[u8; 32], dest_root: &Path) -> io::Result<()> {
    let actual = Sha256::digest(bytes);
    if actual.as_slice() != expected_sha256 {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "embedded payload SHA-256 mismatch"));
    }
    let mut archive = Archive::new(GzDecoder::new(Cursor::new(bytes)));
    for entry_res in archive.entries()? {
        let mut entry = entry_res?;
        let rel = entry.path()?.into_owned();
        validate_relative_path(&rel)?;
        let out_path = dest_root.join(&rel);
        let entry_type = entry.header().entry_type();
        if entry_type.is_symlink() {
            if let Some(link) = entry.link_name()? {
                validate_symlink_target(&out_path, &link, dest_root)?;
            } else {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "symlink without target"));
            }
        }
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent)?;
        }
        entry.unpack(&out_path)?;
    }
    Ok(())
}

fn unique_nonce() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos()
}

fn ensure_extracted(
    exe_file: &mut File,
    parent_dir: &Path,
    offset: u64,
    len: u64,
    expected_sha256: &[u8; 32],
    is_runtime: bool,
) -> io::Result<PathBuf> {
    let sha_hex = hex_encode(expected_sha256);
    let target_dir = parent_dir.join(&sha_hex);
    if verify_ready(&target_dir, &sha_hex, is_runtime) {
        return Ok(target_dir);
    }

    exe_file.seek(SeekFrom::Start(offset))?;
    let mut bytes = vec![0u8; len as usize];
    exe_file.read_exact(&mut bytes)?;

    let staging = parent_dir.join(format!(".extract-{}-{}-{}", &sha_hex[..12], process::id(), unique_nonce()));
    fs::create_dir_all(&staging)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&staging, fs::Permissions::from_mode(0o700))?;
    }

    let extract_res = (|| -> io::Result<()> {
        unpack_verified_targz(&bytes, expected_sha256, &staging)?;
        let mut ready = OpenOptions::new().create_new(true).write(true).open(staging.join(".ready"))?;
        ready.write_all(sha_hex.as_bytes())?;
        ready.sync_all()?;
        Ok(())
    })();
    if let Err(err) = extract_res {
        let _ = fs::remove_dir_all(&staging);
        return Err(err);
    }

    if fs::rename(&staging, &target_dir).is_err() {
        if verify_ready(&target_dir, &sha_hex, is_runtime) {
            let _ = fs::remove_dir_all(&staging);
            return Ok(target_dir);
        }
        let invalid = parent_dir.join(format!(".invalid-{}-{}", process::id(), unique_nonce()));
        let _ = fs::rename(&target_dir, &invalid);
        let _ = fs::remove_dir_all(&invalid);
        if let Err(err) = fs::rename(&staging, &target_dir) {
            let _ = fs::remove_dir_all(&staging);
            if verify_ready(&target_dir, &sha_hex, is_runtime) {
                return Ok(target_dir);
            }
            return Err(err);
        }
    }

    if !verify_ready(&target_dir, &sha_hex, is_runtime) {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "extracted directory failed trust verification"));
    }
    Ok(target_dir)
}

fn prune_old_apps(apps_dir: &Path, active_name: &str) {
    let Ok(entries) = fs::read_dir(apps_dir) else {
        return;
    };
    let mut ready_dirs: Vec<(SystemTime, PathBuf)> = Vec::new();
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str == active_name {
            continue;
        }
        let path = entry.path();
        if name_str.starts_with(".extract-") || name_str.starts_with(".invalid-") {
            if let Ok(meta) = fs::symlink_metadata(&path) {
                if let Ok(modified) = meta.modified() {
                    if now.duration_since(modified).unwrap_or_default() > Duration::from_secs(300) {
                        let _ = fs::remove_dir_all(&path);
                    }
                }
            }
            continue;
        }
        if name_str.len() == 64 && name_str.bytes().all(|b| b.is_ascii_hexdigit()) {
            let mtime = fs::symlink_metadata(path.join(".ready"))
                .and_then(|m| m.modified())
                .unwrap_or(UNIX_EPOCH);
            ready_dirs.push((mtime, path));
        }
    }
    if ready_dirs.len() >= MAX_RETAINED_APPS {
        ready_dirs.sort_by_key(|(mtime, _)| *mtime);
        let remove_count = ready_dirs.len() + 1 - MAX_RETAINED_APPS;
        for (_, path) in ready_dirs.into_iter().take(remove_count) {
            let _ = fs::remove_dir_all(path);
        }
    }
}

/// Directory holding bundled ICU data (`icudt*.dat`) when the runtime ships external ICU data,
/// as the FreeBSD package builds do. Official builds embed ICU data and ship no such file.
fn bundled_icu_data_dir(runtime_dir: &Path) -> Option<PathBuf> {
    let lib = runtime_dir.join("lib");
    let entries = fs::read_dir(&lib).ok()?;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with("icudt") && name.ends_with(".dat") && entry.path().is_file() {
            return Some(lib);
        }
    }
    None
}

/// Bundled musl dynamic loader for Linux musl runtimes, if the runtime carries one.
#[cfg(all(unix, not(target_os = "freebsd")))]
fn bundled_musl_loader(runtime_dir: &Path) -> Option<PathBuf> {
    for name in ["ld-musl-x86_64.so.1", "ld-musl-aarch64.so.1"] {
        let candidate = runtime_dir.join("lib").join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

/// Point the bundled musl Node at the bundled musl loader by absolute path.
///
/// The official musl builds request `/lib/ld-musl-<arch>.so.1`, which does not exist on glibc
/// systems. Starting Node through the loader as an executable would make `process.execPath` the
/// loader, breaking child processes, npm and updates. The kernel loads the interpreter itself, so
/// rewriting PT_INTERP keeps `process.execPath` equal to the Node binary. The build reserves
/// space in PT_INTERP (NUL padded) so the extracted path fits. Runs on every start and is
/// idempotent, including runtimes extracted by an earlier launch.
#[cfg(all(unix, not(target_os = "freebsd")))]
fn relocate_musl_interpreter(runtime_dir: &Path) -> io::Result<()> {
    let Some(loader) = bundled_musl_loader(runtime_dir) else {
        return Ok(());
    };
    let node = node_binary_path(runtime_dir);
    let mut loader_bytes = loader.as_os_str().as_encoded_bytes().to_vec();
    if loader_bytes.contains(&0) {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "bundled musl loader path contains NUL"));
    }
    loader_bytes.push(0);
    let mut file = OpenOptions::new().read(true).write(true).open(&node)?;
    let mut ident = [0u8; 64];
    file.read_exact(&mut ident)?;
    if &ident[..4] != b"\x7fELF" || ident[4] != 2 || ident[5] != 1 {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "bundled musl node is not a little-endian ELF64 file"));
    }
    let phoff = u64::from_le_bytes(ident[32..40].try_into().unwrap());
    let phentsize = u16::from_le_bytes(ident[54..56].try_into().unwrap()) as u64;
    let phnum = u16::from_le_bytes(ident[56..58].try_into().unwrap()) as u64;
    for i in 0..phnum {
        let mut ph = [0u8; 56];
        file.seek(SeekFrom::Start(phoff + i * phentsize))?;
        file.read_exact(&mut ph)?;
        let p_type = u32::from_le_bytes(ph[0..4].try_into().unwrap());
        if p_type != 3 {
            continue;
        }
        let p_offset = u64::from_le_bytes(ph[8..16].try_into().unwrap());
        let p_filesz = u64::from_le_bytes(ph[32..40].try_into().unwrap()) as usize;
        if loader_bytes.len() > p_filesz {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "bundled musl loader path does not fit the reserved ELF interpreter space",
            ));
        }
        let mut current = vec![0u8; p_filesz];
        file.seek(SeekFrom::Start(p_offset))?;
        file.read_exact(&mut current)?;
        let mut updated = vec![0u8; p_filesz];
        updated[..loader_bytes.len()].copy_from_slice(&loader_bytes);
        if current != updated {
            file.seek(SeekFrom::Start(p_offset))?;
            file.write_all(&updated)?;
            file.sync_all()?;
        }
        return Ok(());
    }
    Err(io::Error::new(io::ErrorKind::InvalidData, "bundled musl node has no ELF interpreter header"))
}

fn build_isolated_command(
    node_path: &Path,
    entry_path: &Path,
    launcher_exe: &Path,
    runtime_dir: &Path,
) -> Command {
    let mut cmd = Command::new(node_path);
    cmd.arg(entry_path);
    cmd.args(env::args_os().skip(1));

    for &key in NODE_STARTUP_KEYS {
        let saved_key = format!("PI_SHELL_NODE_{}", key);
        cmd.env_remove(&saved_key);
        if let Some(val) = env::var_os(key) {
            cmd.env(&saved_key, val);
            cmd.env_remove(key);
        }
    }
    cmd.env("NODE_OPTIONS", "--no-global-search-paths");
    cmd.env("PI_LAUNCHER_EXECUTABLE", OsString::from(launcher_exe.as_os_str()));
    cmd.env("PI_PRIVATE_NODE_RUNTIME_DIR", OsString::from(runtime_dir.as_os_str()));
    // Host NODE_ICU_DATA was moved aside above; point Node at ICU data bundled with the runtime.
    if let Some(icu_dir) = bundled_icu_data_dir(runtime_dir) {
        cmd.env("NODE_ICU_DATA", icu_dir);
    }
    // Termux Node builds read OpenSSL config and CA roots from the Termux prefix, which other
    // Android users (adb shell, native apps) cannot read. Point them at the runtime's own copies.
    let tls = runtime_dir.join("etc").join("tls");
    let openssl_conf = tls.join("openssl.cnf");
    if openssl_conf.is_file() {
        cmd.env("OPENSSL_CONF", openssl_conf);
    }
    let cert = tls.join("cert.pem");
    if cert.is_file() {
        cmd.env("SSL_CERT_FILE", cert);
    }
    cmd
}

fn run() -> io::Result<i32> {
    let current_exe = fs::canonicalize(env::current_exe()?)?;
    let mut exe_file = File::open(&current_exe)?;
    let footer = read_footer(&mut exe_file)?;

    let root = cache_root()?;
    let runtime_parent = root.join("runtime");
    let app_parent = root.join("app");
    ensure_private_dir(&root)?;
    ensure_private_dir(&runtime_parent)?;
    ensure_private_dir(&app_parent)?;

    let runtime_dir = ensure_extracted(
        &mut exe_file,
        &runtime_parent,
        footer.runtime_offset,
        footer.runtime_len,
        &footer.runtime_sha256,
        true,
    )?;
    let app_dir = ensure_extracted(
        &mut exe_file,
        &app_parent,
        footer.app_offset,
        footer.app_len,
        &footer.app_sha256,
        false,
    )?;
    drop(exe_file);

    let app_hex = hex_encode(&footer.app_sha256);
    prune_old_apps(&app_parent, &app_hex);

    #[cfg(all(unix, not(target_os = "freebsd")))]
    relocate_musl_interpreter(&runtime_dir)?;
    let node_path = node_binary_path(&runtime_dir);
    let entry_path = app_dir.join("dist").join("bundle").join("node-runtime.js");
    let mut cmd = build_isolated_command(&node_path, &entry_path, &current_exe, &runtime_dir);

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let err = cmd.exec();
        Err(err)
    }

    #[cfg(not(unix))]
    {
        let status = cmd.status()?;
        Ok(status.code().unwrap_or(1))
    }
}

fn main() {
    match run() {
        Ok(code) => process::exit(code),
        Err(err) => {
            eprintln!("pi: launcher failed: {}", err);
            process::exit(1);
        }
    }
}
