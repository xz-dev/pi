use flate2::read::GzDecoder;
use sha2::{Digest, Sha256};
use std::env;
use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{self, Command};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tar::Archive;

const MAGIC: &[u8; 8] = b"PINODE01";
const FOOTER_LEN: usize = 8 + 8 + 8 + 32 + 8 + 8 + 32; // 104 bytes
const MAX_RETAINED_APPS: usize = 3;
const WRITE_BUF_BYTES: usize = 256 * 1024;
#[cfg(not(windows))]
const MAX_EXTRACTION_WRITERS: usize = 8;
#[cfg(any(windows, test))]
const WINDOWS_WRITERS: usize = 32;
const EXTRACTION_BATCH_BYTES: usize = 32 * 1024 * 1024;

struct Timing {
    enabled: bool,
    start: Instant,
}

impl Timing {
    fn from_env() -> Self {
        Self {
            enabled: env::var_os("PI_LAUNCHER_TIMING").is_some_and(|v| v == "1"),
            start: Instant::now(),
        }
    }

    fn mark(&self, phase: &str) {
        if self.enabled {
            eprintln!("pi-launcher-timing: {}={:.1}ms", phase, self.start.elapsed().as_secs_f64() * 1000.0);
        }
    }

    fn span(&self, phase: &str, started: Instant, detail: &str) {
        if self.enabled {
            eprintln!(
                "pi-launcher-timing: {}={:.1}ms (t={:.1}ms){}",
                phase,
                started.elapsed().as_secs_f64() * 1000.0,
                self.start.elapsed().as_secs_f64() * 1000.0,
                detail
            );
        }
    }
}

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

struct HashingReader<R> {
    inner: R,
    hasher: Sha256,
}

impl<R: Read> HashingReader<R> {
    fn new(inner: R) -> Self {
        Self {
            inner,
            hasher: Sha256::new(),
        }
    }

    fn finish(mut self) -> io::Result<[u8; 32]> {
        // Drain any remaining bytes in the bounded slice (e.g., tar trailing zero blocks)
        // so the digest always covers the entire embedded payload length.
        io::copy(&mut self, &mut io::sink())?;
        Ok(self.hasher.finalize().into())
    }
}

impl<R: Read> Read for HashingReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(buf)?;
        if n > 0 {
            self.hasher.update(&buf[..n]);
        }
        Ok(n)
    }
}

struct ExtractedFile {
    path: PathBuf,
    data: Vec<u8>,
    #[cfg(unix)]
    mode: u32,
}

#[cfg(not(windows))]
fn write_extracted_file(file: &ExtractedFile) -> io::Result<()> {
    let out = File::create(&file.path)?;
    let mut writer = io::BufWriter::with_capacity(WRITE_BUF_BYTES, out);
    writer.write_all(&file.data)?;
    writer.flush()?;
    drop(writer);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&file.path, fs::Permissions::from_mode(file.mode & 0o7777))?;
    }
    Ok(())
}

#[cfg(windows)]
use unpack_windows as unpack_verified_targz;

// Windows file creation is latency-bound even on four-core runners. Reuse the
// same bounded pool until the archive ends, including across directory barriers.
#[cfg(any(windows, test))]
fn unpack_windows<R: Read>(reader: R, digest: &[u8; 32], root: &Path) -> io::Result<u64> {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{mpsc::sync_channel, Arc};

    fn write_file(file: &ExtractedFile) -> io::Result<()> {
        // New Windows apps already list every parent. Older archives can omit them.
        let mut out = match File::create(&file.path) {
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                fs::create_dir_all(file.path.parent().ok_or(err)?)?;
                File::create(&file.path)?
            }
            result => result?,
        };
        out.write_all(&file.data)
    }

    std::thread::scope(|scope| {
        let mut workers = Vec::new();
        unpack_batches(reader, digest, root, WINDOWS_WRITERS, |batch| {
            if batch.len() < 2 {
                return batch.drain(..).try_for_each(|file| write_file(&file));
            }
            let count = WINDOWS_WRITERS.min(batch.len());
            while workers.len() < count {
                let (send, receive) = sync_channel::<Arc<(AtomicUsize, Vec<ExtractedFile>)>>(0);
                let (done, result) = sync_channel(0);
                std::thread::Builder::new().spawn_scoped(scope, move || {
                    while let Ok(jobs) = receive.recv() {
                        let (next, files) = &*jobs;
                        let mut status = Ok(());
                        while let Some(file) = files.get(next.fetch_add(1, Ordering::Relaxed)) {
                            if let Err(err) = write_file(file) {
                                next.store(files.len(), Ordering::Relaxed);
                                status = Err(err);
                                break;
                            }
                        }
                        drop(jobs);
                        if done.send(status).is_err() {
                            break;
                        }
                    }
                })?;
                workers.push((send, result));
            }
            let jobs = Arc::new((AtomicUsize::new(0), std::mem::take(batch)));
            for (send, _) in &workers[..count] {
                send.send(Arc::clone(&jobs)).map_err(|_| io::Error::other("archive writer stopped"))?;
            }
            // Drain every reply even on a failed write before the next entry or staging cleanup.
            let mut status = Ok(());
            for (_, result) in &workers[..count] {
                status = status.and(result.recv().map_err(|_| io::Error::other("archive writer stopped"))?);
            }
            status
        })
    })
}

#[cfg(not(windows))]
fn unpack_verified_targz<R: Read>(
    reader: R,
    expected_sha256: &[u8; 32],
    dest_root: &Path,
) -> io::Result<u64> {
    let writer_threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(2)
        .clamp(1, MAX_EXTRACTION_WRITERS);
    unpack_batches(reader, expected_sha256, dest_root, writer_threads, |batch| {
        if batch.is_empty() {
            return Ok(());
        }
        let jobs = std::mem::take(batch);
        if writer_threads <= 1 || jobs.len() == 1 {
            for job in &jobs {
                write_extracted_file(job)?;
            }
            return Ok(());
        }
        let next = std::sync::atomic::AtomicUsize::new(0);
        let first_error: std::sync::Mutex<Option<io::Error>> = std::sync::Mutex::new(None);
        std::thread::scope(|scope| {
            for _ in 0..writer_threads.min(jobs.len()) {
                scope.spawn(|| loop {
                    let index = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    let Some(job) = jobs.get(index) else { break };
                    if let Err(err) = write_extracted_file(job) {
                        let mut slot = first_error.lock().unwrap_or_else(|p| p.into_inner());
                        if slot.is_none() {
                            *slot = Some(err);
                        }
                    }
                });
            }
        });
        match first_error.into_inner().unwrap_or_else(|p| p.into_inner()) {
            Some(err) => Err(err),
            None => Ok(()),
        }
    })
}

fn unpack_batches<R: Read>(
    reader: R,
    expected_sha256: &[u8; 32],
    dest_root: &Path,
    writer_threads: usize,
    mut flush_batch: impl FnMut(&mut Vec<ExtractedFile>) -> io::Result<()>,
) -> io::Result<u64> {
    let buffered = BufReader::with_capacity(WRITE_BUF_BYTES, reader);
    let mut hashing = HashingReader::new(buffered);
    let mut files_extracted: u64 = 0;
    // Batches keep archive order between entry kinds: every queued file is on disk
    // before a following directory, symlink or other non-file entry is unpacked.
    let batch_limit = writer_threads * 16;
    let mut batch: Vec<ExtractedFile> = Vec::new();
    let mut batch_bytes = 0usize;
    {
        let mut archive = Archive::new(GzDecoder::new(&mut hashing));
        // Extracted trees are content-addressed by SHA-256; archive mtimes are never read and
        // skipping per-entry utimes/futimens syscalls avoids thousands of metadata updates.
        archive.set_preserve_mtime(false);
        let mut last_parent: Option<PathBuf> = None;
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
            if !cfg!(windows) || !entry_type.is_file() {
                if let Some(parent) = out_path.parent() {
                    if last_parent.as_deref() != Some(parent) {
                        fs::create_dir_all(parent)?;
                        last_parent = Some(parent.to_path_buf());
                    }
                }
            }
            if entry_type.is_file() {
                #[cfg(unix)]
                let mode = entry.header().mode()?;
                let mut data = Vec::with_capacity(entry.size() as usize);
                entry.read_to_end(&mut data)?;
                batch_bytes += data.len();
                batch.push(ExtractedFile {
                    path: out_path,
                    data,
                    #[cfg(unix)]
                    mode,
                });
                files_extracted += 1;
                if batch.len() >= batch_limit || batch_bytes >= EXTRACTION_BATCH_BYTES {
                    flush_batch(&mut batch)?;
                    batch_bytes = 0;
                }
            } else {
                flush_batch(&mut batch)?;
                batch_bytes = 0;
                entry.unpack(&out_path)?;
            }
        }
    }
    flush_batch(&mut batch)?;
    let actual = hashing.finish()?;
    if actual.as_slice() != expected_sha256 {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "embedded payload SHA-256 mismatch"));
    }
    Ok(files_extracted)
}

fn unique_nonce() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos()
}

fn ensure_extracted(
    exe_path: &Path,
    parent_dir: &Path,
    offset: u64,
    len: u64,
    expected_sha256: &[u8; 32],
    is_runtime: bool,
    timing: &Timing,
) -> io::Result<PathBuf> {
    let label = if is_runtime { "runtime" } else { "app" };
    let sha_hex = hex_encode(expected_sha256);
    let target_dir = parent_dir.join(&sha_hex);
    if verify_ready(&target_dir, &sha_hex, is_runtime) {
        timing.span(&format!("{}_extract", label), Instant::now(), " cached=true");
        return Ok(target_dir);
    }

    let extract_start = Instant::now();
    let mut exe_file = File::open(exe_path)?;
    exe_file.seek(SeekFrom::Start(offset))?;
    let bounded = exe_file.take(len);

    let staging = parent_dir.join(format!(".extract-{}-{}-{}", &sha_hex[..12], process::id(), unique_nonce()));
    fs::create_dir_all(&staging)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&staging, fs::Permissions::from_mode(0o700))?;
    }

    let extract_res = (|| -> io::Result<u64> {
        let files = unpack_verified_targz(bounded, expected_sha256, &staging)?;
        #[cfg(all(unix, not(target_os = "freebsd")))]
        if is_runtime {
            relocate_staged_interpreter(&staging, &target_dir)?;
        }
        let ready_start = Instant::now();
        let mut ready = OpenOptions::new().create_new(true).write(true).open(staging.join(".ready"))?;
        ready.write_all(sha_hex.as_bytes())?;
        ready.sync_all()?;
        timing.span(&format!("{}_ready", label), ready_start, "");
        Ok(files)
    })();
    let files = match &extract_res {
        Ok(n) => *n,
        Err(_) => 0,
    };
    timing.span(
        &format!("{}_extract", label),
        extract_start,
        &format!(" cached=false bytes={} files={}", len, files),
    );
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

/// Bundled dynamic loader for portable Linux runtimes (musl or glibc), if present.
#[cfg(all(unix, not(target_os = "freebsd")))]
fn bundled_runtime_loader(runtime_dir: &Path) -> Option<&'static str> {
    for name in [
        "ld-musl-x86_64.so.1",
        "ld-musl-aarch64.so.1",
        "ld-linux-x86-64.so.2",
        "ld-linux-aarch64.so.1",
    ] {
        let candidate = runtime_dir.join("lib").join(name);
        if candidate.is_file() {
            return Some(name);
        }
    }
    None
}

/// Locate PT_INTERP in an ELF64 little-endian image header read from `file`.
#[cfg(all(unix, not(target_os = "freebsd")))]
fn read_interpreter_slot(file: &mut File) -> io::Result<(u64, usize)> {
    let mut ident = [0u8; 64];
    file.read_exact(&mut ident)?;
    if &ident[..4] != b"\x7fELF" || ident[4] != 2 || ident[5] != 1 {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "bundled runtime node is not a little-endian ELF64 file"));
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
        return Ok((p_offset, p_filesz));
    }
    Err(io::Error::new(io::ErrorKind::InvalidData, "bundled runtime node has no ELF interpreter header"))
}

#[cfg(all(unix, not(target_os = "freebsd")))]
fn padded_interpreter(loader_bytes: &[u8], p_filesz: usize) -> io::Result<Vec<u8>> {
    if loader_bytes.len() > p_filesz {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "bundled runtime loader path does not fit the reserved ELF interpreter space",
        ));
    }
    let mut updated = vec![0u8; p_filesz];
    updated[..loader_bytes.len()].copy_from_slice(loader_bytes);
    Ok(updated)
}

#[cfg(all(unix, not(target_os = "freebsd")))]
fn interpreter_bytes(runtime_dir: &Path, name: &str) -> io::Result<Vec<u8>> {
    let loader = runtime_dir.join("lib").join(name);
    let mut bytes = loader.as_os_str().as_encoded_bytes().to_vec();
    if bytes.contains(&0) {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "bundled runtime loader path contains NUL"));
    }
    bytes.push(0);
    Ok(bytes)
}

/// Only staging is private. Close the writer before publishing so concurrent execs cannot hit ETXTBSY.
#[cfg(all(unix, not(target_os = "freebsd")))]
fn relocate_staged_interpreter(staging: &Path, target: &Path) -> io::Result<()> {
    let Some(name) = bundled_runtime_loader(staging) else {
        return Ok(());
    };
    let loader = interpreter_bytes(target, name)?;
    check_trusted_dir(&staging.join("bin"))?;
    let node = node_binary_path(staging);
    let meta = fs::symlink_metadata(&node)?;
    if !meta.is_file() {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "expected a regular staged node binary"));
    }
    let mut file = OpenOptions::new().read(true).write(true).open(node)?;
    let (offset, size) = read_interpreter_slot(&mut file)?;
    if offset.checked_add(size as u64).is_none_or(|end| end > meta.len()) {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "ELF interpreter extends beyond node binary"));
    }
    file.seek(SeekFrom::Start(offset))?;
    file.write_all(&padded_interpreter(&loader, size)?)
}

/// Replace `node` with a copy whose PT_INTERP is `updated`, without ever opening the
/// published inode for writing. Linux refuses to exec a file that any process holds open
/// for writing, and refuses to open for writing a file that is being executed (ETXTBSY), so
/// an in-place rewrite breaks concurrent starts. The copy is written beside `node`, keeps
/// its permission bits, and is renamed over it atomically; a running process keeps the old
/// inode.
#[cfg(all(unix, not(target_os = "freebsd")))]
fn replace_node_interpreter(node: &Path, updated: &[u8]) -> io::Result<()> {
    let parent = node
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "bundled runtime node has no parent directory"))?;
    let temp = parent.join(format!(".node-interp-{}-{}", process::id(), unique_nonce()));
    let result = (|| -> io::Result<()> {
        let mode = fs::metadata(node)?.permissions();
        // create_new: never reuse or follow an existing path.
        let mut out = OpenOptions::new().write(true).create_new(true).open(&temp)?;
        let mut input = File::open(node)?;
        io::copy(&mut input, &mut out)?;
        drop(input);
        let (p_offset, p_filesz) = {
            let mut check = File::open(&temp)?;
            read_interpreter_slot(&mut check)?
        };
        if updated.len() != p_filesz {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "bundled runtime node interpreter space changed during relocation"));
        }
        out.seek(SeekFrom::Start(p_offset))?;
        out.write_all(updated)?;
        out.sync_all()?;
        drop(out);
        fs::set_permissions(&temp, mode)?;
        fs::rename(&temp, node)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

/// Read the current PT_INTERP slot of `bin/node` and the padded slot it should contain.
#[cfg(all(unix, not(target_os = "freebsd")))]
fn read_interpreter_state(node: &Path, loader_bytes: &[u8]) -> io::Result<(Vec<u8>, Vec<u8>)> {
    let mut file = File::open(node)?;
    let (p_offset, p_filesz) = read_interpreter_slot(&mut file)?;
    let updated = padded_interpreter(loader_bytes, p_filesz)?;
    let mut current = vec![0u8; p_filesz];
    file.seek(SeekFrom::Start(p_offset))?;
    file.read_exact(&mut current)?;
    Ok((current, updated))
}

/// Take the runtime's exclusive relocation lock. The returned handle releases it on drop.
#[cfg(all(unix, not(target_os = "freebsd")))]
fn lock_interpreter_relocation(runtime_dir: &Path) -> io::Result<File> {
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(runtime_dir.join(".node-interp.lock"))?;
    lock.lock()?;
    Ok(lock)
}

/// Point the bundled portable Node binary at its bundled dynamic loader by absolute path.
///
/// Official Linux builds request `/lib/ld-musl-<arch>.so.1` (musl) or
/// `/lib64/ld-linux-x86-64.so.2` / `/lib/ld-linux-aarch64.so.1` (glibc), which may be absent
/// or incompatible on the host. Starting Node through the loader as an executable would make
/// `process.execPath` the loader, breaking child processes, npm and updates. The kernel loads
/// the interpreter itself, so rewriting PT_INTERP keeps `process.execPath` equal to the Node
/// binary without setting `LD_LIBRARY_PATH`. The build reserves space in PT_INTERP (NUL
/// padded) so the extracted path fits. Runs on every start and is idempotent, including runtimes
/// extracted by an earlier launch.
///
/// Concurrent starts must not fail with ETXTBSY: the common case (already relocated) only reads
/// `bin/node` through a read-only handle, and a required rewrite replaces the file by rename
/// instead of writing the published inode.
#[cfg(all(unix, not(target_os = "freebsd")))]
fn relocate_runtime_interpreter(runtime_dir: &Path) -> io::Result<()> {
    let Some(loader) = bundled_runtime_loader(runtime_dir) else {
        return Ok(());
    };
    let node = node_binary_path(runtime_dir);
    let loader_bytes = interpreter_bytes(runtime_dir, loader)?;
    let (current, updated) = read_interpreter_state(&node, &loader_bytes)?;
    if current == updated {
        return Ok(());
    }
    // Two cold starts can both observe the original interpreter. Replacing `bin/node` a second
    // time would unlink the inode that the first start may already be executing, and that
    // process then sees `process.execPath` as `.../bin/node (deleted)`, which procward cannot
    // exec. Serialize rewrites and re-read under the lock so only the first start replaces.
    let _lock = lock_interpreter_relocation(runtime_dir)?;
    let (current, updated) = read_interpreter_state(&node, &loader_bytes)?;
    if current == updated {
        return Ok(());
    }
    replace_node_interpreter(&node, &updated)?;
    // A concurrent start may have replaced the file meanwhile; the result must be relocated.
    let mut file = File::open(&node)?;
    let (p_offset, p_filesz) = read_interpreter_slot(&mut file)?;
    let mut current = vec![0u8; p_filesz];
    file.seek(SeekFrom::Start(p_offset))?;
    file.read_exact(&mut current)?;
    if current != padded_interpreter(&loader_bytes, p_filesz)? {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "bundled runtime node interpreter was not relocated"));
    }
    Ok(())
}

fn build_isolated_command(
    node_path: &Path,
    entry_path: &Path,
    launcher_exe: &Path,
    runtime_dir: &Path,
) -> Command {
    let mut cmd = isolated_node(node_path, launcher_exe, runtime_dir);
    // Probe with the same private runtime and isolation. Do not pass the host budget to shell tools.
    #[cfg(target_pointer_width = "64")]
    if let Ok(output) = isolated_node(node_path, launcher_exe, runtime_dir)
        .args(["-e", include_str!("../heap-budget.cjs")])
        .output()
    {
        if output.status.success() {
            if let Ok(mib @ 4097..=8192) = String::from_utf8_lossy(&output.stdout).trim().parse::<u32>() {
                cmd.arg(format!("--max-old-space-size={mib}"));
            }
        }
    }
    cmd.arg(entry_path);
    cmd.args(env::args_os().skip(1));
    cmd
}

fn isolated_node(node_path: &Path, launcher_exe: &Path, runtime_dir: &Path) -> Command {
    let mut cmd = Command::new(node_path);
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


/// Windows does not end child processes when their parent is terminated, and the
/// launcher (unlike Unix, which execs Node) stays alive as Node's parent. Put the
/// launcher in a Job Object with KILL_ON_JOB_CLOSE before it starts Node, so the
/// Node runtime and everything it owns inherit that job and the kernel ends them
/// when the launcher exits or is terminated. The job handle is deliberately kept
/// open until the launcher process ends.
#[cfg(windows)]
fn bind_runtime_lifetime_to_launcher() -> io::Result<()> {
    use std::ffi::c_void;
    type Handle = *mut c_void;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;
    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: i32 = 9;

    #[repr(C)]
    #[derive(Default)]
    struct BasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct IoCounters {
        counters: [u64; 6],
    }

    #[repr(C)]
    #[derive(Default)]
    struct ExtendedLimitInformation {
        basic: BasicLimitInformation,
        io: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(attributes: *mut c_void, name: *const u16) -> Handle;
        fn SetInformationJobObject(job: Handle, class: i32, info: *const c_void, length: u32) -> i32;
        fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
        fn GetCurrentProcess() -> Handle;
        fn CloseHandle(handle: Handle) -> i32;
    }

    unsafe {
        let job = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
        if job.is_null() {
            return Err(io::Error::last_os_error());
        }
        let mut info = ExtendedLimitInformation::default();
        info.basic.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok = SetInformationJobObject(
            job,
            JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
            &info as *const ExtendedLimitInformation as *const c_void,
            std::mem::size_of::<ExtendedLimitInformation>() as u32,
        );
        if ok == 0 || AssignProcessToJobObject(job, GetCurrentProcess()) == 0 {
            let error = io::Error::last_os_error();
            CloseHandle(job);
            return Err(error);
        }
    }
    // Do not close `job`: the kernel closes it when this process ends, which is
    // exactly when the bound runtime tree must end too.
    Ok(())
}

fn run() -> io::Result<i32> {
    let timing = Timing::from_env();
    timing.mark("entry");
    let current_exe = fs::canonicalize(env::current_exe()?)?;
    let mut exe_file = File::open(&current_exe)?;
    let footer = read_footer(&mut exe_file)?;
    timing.mark("footer");

    let root = cache_root()?;
    let runtime_parent = root.join("runtime");
    let app_parent = root.join("app");
    ensure_private_dir(&root)?;
    ensure_private_dir(&runtime_parent)?;
    ensure_private_dir(&app_parent)?;

    drop(exe_file);
    let runtime_hex = hex_encode(&footer.runtime_sha256);
    let app_hex = hex_encode(&footer.app_sha256);
    let runtime_ready = verify_ready(&runtime_parent.join(&runtime_hex), &runtime_hex, true);
    let app_ready = verify_ready(&app_parent.join(&app_hex), &app_hex, false);
    timing.mark("dirs");
    let (runtime_dir, app_dir) = if !runtime_ready && !app_ready {
        std::thread::scope(|scope| {
            let app_handle = scope.spawn(|| {
                ensure_extracted(
                    &current_exe,
                    &app_parent,
                    footer.app_offset,
                    footer.app_len,
                    &footer.app_sha256,
                    false,
                    &timing,
                )
            });
            let runtime_res = ensure_extracted(
                &current_exe,
                &runtime_parent,
                footer.runtime_offset,
                footer.runtime_len,
                &footer.runtime_sha256,
                true,
                &timing,
            );
            let app_res = app_handle
                .join()
                .map_err(|_| io::Error::new(io::ErrorKind::Other, "app extraction thread panicked"))?;
            Ok::<_, io::Error>((runtime_res?, app_res?))
        })?
    } else {
        let runtime_dir = if runtime_ready {
            runtime_parent.join(&runtime_hex)
        } else {
            ensure_extracted(
                &current_exe,
                &runtime_parent,
                footer.runtime_offset,
                footer.runtime_len,
                &footer.runtime_sha256,
                true,
                &timing,
            )?
        };
        let app_dir = if app_ready {
            app_parent.join(&app_hex)
        } else {
            ensure_extracted(
                &current_exe,
                &app_parent,
                footer.app_offset,
                footer.app_len,
                &footer.app_sha256,
                false,
                &timing,
            )?
        };
        (runtime_dir, app_dir)
    };
    prune_old_apps(&app_parent, &app_hex);
    timing.mark("prune");

    #[cfg(all(unix, not(target_os = "freebsd")))]
    relocate_runtime_interpreter(&runtime_dir)?;
    #[cfg(windows)]
    bind_runtime_lifetime_to_launcher()?;
    let node_path = node_binary_path(&runtime_dir);
    let entry_path = app_dir.join("dist").join("bundle").join("node-runtime.js");
    let mut cmd = build_isolated_command(&node_path, &entry_path, &current_exe, &runtime_dir);
    timing.mark("spawn_handoff");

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

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use std::io::Cursor;

    fn make_targz_with_padding(entries: &[(&str, &[u8])], trailing: &[u8]) -> (Vec<u8>, [u8; 32]) {
        let mut tar_buf = Vec::new();
        {
            let mut builder = tar::Builder::new(&mut tar_buf);
            for (path, data) in entries {
                let mut header = tar::Header::new_gnu();
                header.set_size(data.len() as u64);
                header.set_mode(if *path == "bin/node" { 0o755 } else { 0o644 });
                header.set_cksum();
                builder.append_data(&mut header, path, *data).unwrap();
            }
            builder.finish().unwrap();
        }
        let mut gz_buf = Vec::new();
        {
            let mut enc = GzEncoder::new(&mut gz_buf, Compression::fast());
            enc.write_all(&tar_buf).unwrap();
            enc.finish().unwrap();
        }
        gz_buf.extend_from_slice(trailing);
        let digest: [u8; 32] = Sha256::digest(&gz_buf).into();
        (gz_buf, digest)
    }

    fn temp_dir(name: &str) -> PathBuf {
        let dir = env::temp_dir().join(format!("pi-launcher-test-{}-{}-{}", name, process::id(), unique_nonce()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn heap_budget_is_scoped_to_the_host_command() {
        let dir = temp_dir("heap-budget");
        let probe = dir.join("heap.cjs");
        fs::write(&probe, r#"
            const assert = require('node:assert/strict');
            assert.equal(process.env.NODE_OPTIONS, '--no-global-search-paths');
            const flag = process.execArgv.find(x => x.startsWith('--max-old-space-size='));
            if (flag) {
                const requested = Number(flag.split('=')[1]);
                assert.ok(requested > 4096 && requested <= 8192);
                assert.ok(require('node:v8').getHeapStatistics().heap_size_limit >= requested * 1048576);
            } else if (['x64', 'arm64'].includes(process.arch) && process.availableMemory() > 10 * 1024 ** 3) {
                assert.ok(require('node:v8').getHeapStatistics().heap_size_limit > 4096 * 1048576 + 256 * 1048576);
            }
        "#).unwrap();
        let status = build_isolated_command(Path::new("node"), &probe, &dir.join("pi"), &dir).status().unwrap();
        fs::remove_dir_all(dir).unwrap();
        assert!(status.success());
    }

    #[test]
    fn unpack_verified_targz_extracts_and_hashes_trailing_bytes() {
        let (payload, digest) = make_targz_with_padding(
            &[("dir/a.txt", b"hello"), ("dir/b.txt", b"world")],
            b"trailing-padding-bytes",
        );
        let dest = temp_dir("valid");
        unpack_verified_targz(Cursor::new(&payload), &digest, &dest).unwrap();
        assert_eq!(fs::read(dest.join("dir/a.txt")).unwrap(), b"hello");
        assert_eq!(fs::read(dest.join("dir/b.txt")).unwrap(), b"world");
        let _ = fs::remove_dir_all(&dest);
    }

    #[test]
    fn unpack_verified_targz_writes_every_file_across_parallel_batches() {
        // More files than one writer batch, spread over several directories, with
        // distinct contents so a lost or misplaced write is detected.
        let bodies: Vec<Vec<u8>> = (0..600).map(|i| format!("file-{i}-{}", "x".repeat(i % 97)).into_bytes()).collect();
        let names: Vec<String> = (0..600).map(|i| format!("pkg/d{}/f{}.js", i % 7, i)).collect();
        let entries: Vec<(&str, &[u8])> = names.iter().zip(bodies.iter()).map(|(n, b)| (n.as_str(), b.as_slice())).collect();
        let (payload, digest) = make_targz_with_padding(&entries, b"");
        let dest = temp_dir("parallel-batches");
        let files = unpack_verified_targz(Cursor::new(&payload), &digest, &dest).unwrap();
        assert_eq!(files, 600);
        for (name, body) in names.iter().zip(bodies.iter()) {
            assert_eq!(&fs::read(dest.join(name)).unwrap(), body, "{name}");
        }
        let _ = fs::remove_dir_all(&dest);
    }

    #[test]
    fn windows_writers_stop_at_the_failed_batch_and_release_all_files() {
        let count = WINDOWS_WRITERS * 16;
        let names: Vec<_> = (0..3 * count).map(|i| format!("pkg/{i}")).collect();
        let entries: Vec<_> = names.iter().map(|name| (name.as_str(), b"body".as_slice())).collect();
        let (payload, digest) = make_targz_with_padding(&entries, b"");
        let dest = temp_dir("windows-writers");
        let failure = dest.join(&names[count]);
        fs::create_dir_all(&failure).unwrap();
        assert!(unpack_windows(Cursor::new(&payload), &digest, &dest).is_err());
        assert!(dest.join(&names[count - 1]).is_file());
        assert!(!dest.join(&names[count * 2]).exists());
        fs::remove_dir_all(&dest).unwrap();
        fs::create_dir(&dest).unwrap();
        let written = unpack_windows(Cursor::new(&payload), &digest, &dest).unwrap();
        assert_eq!(written, names.len() as u64);
        for name in names {
            assert_eq!(fs::read(dest.join(name)).unwrap(), b"body");
        }
        fs::remove_dir_all(dest).unwrap();
    }

    #[test]
    fn unpack_verified_targz_rejects_bad_digest_even_in_trailing_bytes() {
        let (payload, mut digest) = make_targz_with_padding(&[("dir/a.txt", b"hello")], b"trailing");
        digest[0] ^= 0xff;
        let dest = temp_dir("bad-digest");
        let err = unpack_verified_targz(Cursor::new(&payload), &digest, &dest).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
        let _ = fs::remove_dir_all(&dest);
    }

    #[test]
    fn ensure_extracted_cleans_staging_on_hash_mismatch() {
        let (payload, mut digest) = make_targz_with_padding(&[("bin/node", b"fake")], b"");
        digest[0] ^= 0x01;
        let root = temp_dir("mismatch-clean");
        let exe = root.join("exe");
        fs::write(&exe, &payload).unwrap();
        let parent = root.join("runtime");
        fs::create_dir_all(&parent).unwrap();
        let timing = Timing { enabled: false, start: Instant::now() };
        let err = ensure_extracted(&exe, &parent, 0, payload.len() as u64, &digest, true, &timing).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
        assert!(fs::read_dir(&parent).unwrap().next().is_none());
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn unpack_verified_targz_preserves_executable_mode() {
        use std::os::unix::fs::PermissionsExt;
        let mut tar_buf = Vec::new();
        {
            let mut builder = tar::Builder::new(&mut tar_buf);
            let mut exec_hdr = tar::Header::new_gnu();
            exec_hdr.set_size(4);
            exec_hdr.set_mode(0o755);
            exec_hdr.set_cksum();
            builder.append_data(&mut exec_hdr, "bin/node", &b"exec"[..]).unwrap();
            let mut data_hdr = tar::Header::new_gnu();
            data_hdr.set_size(4);
            data_hdr.set_mode(0o644);
            data_hdr.set_cksum();
            builder.append_data(&mut data_hdr, "lib/data", &b"data"[..]).unwrap();
            builder.finish().unwrap();
        }
        let mut gz_buf = Vec::new();
        {
            let mut enc = GzEncoder::new(&mut gz_buf, Compression::fast());
            enc.write_all(&tar_buf).unwrap();
            enc.finish().unwrap();
        }
        let digest: [u8; 32] = Sha256::digest(&gz_buf).into();
        let dest = temp_dir("modes");
        let files = unpack_verified_targz(Cursor::new(&gz_buf), &digest, &dest).unwrap();
        assert_eq!(files, 2);
        assert_eq!(fs::metadata(dest.join("bin/node")).unwrap().permissions().mode() & 0o777, 0o755);
        assert_eq!(fs::metadata(dest.join("lib/data")).unwrap().permissions().mode() & 0o777, 0o644);
        let _ = fs::remove_dir_all(&dest);
    }

    /// Minimal ELF64 LE image: header, one PT_LOAD and one PT_INTERP of `interp_size` bytes.
    #[cfg(all(unix, not(target_os = "freebsd")))]
    fn fake_musl_node(interp: &[u8], interp_size: usize) -> Vec<u8> {
        let mut image = vec![0u8; 64 + 2 * 56];
        image[..4].copy_from_slice(b"\x7fELF");
        image[4] = 2;
        image[5] = 1;
        image[32..40].copy_from_slice(&64u64.to_le_bytes());
        image[54..56].copy_from_slice(&56u16.to_le_bytes());
        image[56..58].copy_from_slice(&2u16.to_le_bytes());
        image[64..68].copy_from_slice(&1u32.to_le_bytes());
        let ph = 64 + 56;
        let offset = image.len() as u64;
        image[ph..ph + 4].copy_from_slice(&3u32.to_le_bytes());
        image[ph + 8..ph + 16].copy_from_slice(&offset.to_le_bytes());
        image[ph + 32..ph + 40].copy_from_slice(&(interp_size as u64).to_le_bytes());
        let mut slot = vec![0u8; interp_size];
        slot[..interp.len()].copy_from_slice(interp);
        image.extend_from_slice(&slot);
        image.extend_from_slice(&[0xAB; 128]);
        image
    }

    #[cfg(all(unix, not(target_os = "freebsd")))]
    fn fake_musl_runtime(name: &str, interp: &[u8]) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let runtime = temp_dir(name);
        fs::create_dir_all(runtime.join("bin")).unwrap();
        fs::create_dir_all(runtime.join("lib")).unwrap();
        fs::write(runtime.join("lib/ld-musl-x86_64.so.1"), b"loader").unwrap();
        let node = runtime.join("bin/node");
        fs::write(&node, fake_musl_node(interp, 4096)).unwrap();
        fs::set_permissions(&node, fs::Permissions::from_mode(0o755)).unwrap();
        runtime
    }

    #[cfg(all(unix, not(target_os = "freebsd")))]
    fn expected_interp(runtime: &Path) -> Vec<u8> {
        let mut bytes = runtime.join("lib/ld-musl-x86_64.so.1").as_os_str().as_encoded_bytes().to_vec();
        bytes.push(0);
        bytes.resize(4096, 0);
        bytes
    }

    #[cfg(all(unix, not(target_os = "freebsd")))]
    fn interp_of(node: &Path) -> Vec<u8> {
        let mut file = File::open(node).unwrap();
        let (offset, size) = read_interpreter_slot(&mut file).unwrap();
        let mut slot = vec![0u8; size];
        file.seek(SeekFrom::Start(offset)).unwrap();
        file.read_exact(&mut slot).unwrap();
        slot
    }

    #[cfg(all(unix, not(target_os = "freebsd")))]
    #[test]
    fn extraction_publishes_relocated_node_without_legacy_replacement() {
        use std::os::unix::fs::MetadataExt;
        let root = temp_dir("publish");
        let node = fake_musl_node(b"/lib/ld-musl-x86_64.so.1\0", 4096);
        let (payload, digest) = make_targz_with_padding(
            &[("bin/node", &node), ("lib/ld-musl-x86_64.so.1", b"loader")], b"",
        );
        let exe = root.join("exe");
        fs::write(&exe, &payload).unwrap();
        let extract = || ensure_extracted(&exe, &root, 0, payload.len() as u64, &digest, true, &Timing::from_env());
        let runtime = extract().unwrap();
        let published = runtime.join("bin/node");
        assert_eq!(interp_of(&published), expected_interp(&runtime));
        let ino = fs::metadata(&published).unwrap().ino();
        relocate_runtime_interpreter(&extract().unwrap()).unwrap();
        assert_eq!(fs::metadata(&published).unwrap().ino(), ino);
        assert!(!runtime.join(".node-interp.lock").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(all(unix, not(target_os = "freebsd")))]
    #[test]
    fn extraction_rejects_short_interpreter_slot_before_publication() {
        let root = temp_dir("short-slot");
        let node = fake_musl_node(b"/ld\0", 4);
        let (payload, digest) = make_targz_with_padding(
            &[("bin/node", &node), ("lib/ld-linux-x86-64.so.2", b"loader")], b"",
        );
        let exe = root.join("exe");
        fs::write(&exe, &payload).unwrap();
        let parent = root.join("runtime");
        let err = ensure_extracted(&exe, &parent, 0, payload.len() as u64, &digest, true, &Timing::from_env()).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
        assert!(fs::read_dir(parent).unwrap().next().is_none());
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(all(unix, not(target_os = "freebsd")))]
    #[test]
    fn relocate_musl_interpreter_rewrites_by_replacement_and_keeps_mode() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let runtime = fake_musl_runtime("reloc-rewrite", b"/lib/ld-musl-x86_64.so.1\0");
        let node = runtime.join("bin/node");
        let before = fs::metadata(&node).unwrap();
        let original = fs::read(&node).unwrap();
        relocate_runtime_interpreter(&runtime).unwrap();
        let after = fs::metadata(&node).unwrap();
        assert_eq!(interp_of(&node), expected_interp(&runtime));
        assert_eq!(after.permissions().mode() & 0o7777, 0o755);
        assert_ne!(before.ino(), after.ino(), "rewrite must publish a new inode, not write the live one");
        let rewritten = fs::read(&node).unwrap();
        assert_eq!(rewritten.len(), original.len());
        assert_eq!(&rewritten[rewritten.len() - 128..], &[0xAB; 128]);
        let leftovers: Vec<_> = fs::read_dir(runtime.join("bin")).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(leftovers.len(), 1, "temporary copy must not be left behind: {leftovers:?}");
        let _ = fs::remove_dir_all(&runtime);
    }

    #[cfg(all(unix, not(target_os = "freebsd")))]
    #[test]
    fn relocate_musl_interpreter_fast_path_never_opens_node_for_writing() {
        use std::os::unix::fs::MetadataExt;
        let runtime = fake_musl_runtime("reloc-fast", b"/lib/ld-musl-x86_64.so.1\0");
        let node = runtime.join("bin/node");
        relocate_runtime_interpreter(&runtime).unwrap();
        let ino = fs::metadata(&node).unwrap().ino();
        // Hold the relocated image open for execution-like reading while others relocate it;
        // the fast path must succeed even when the file is being executed, which an
        // open for writing would not (ETXTBSY).
        let mut holder = Command::new("sleep").arg("5").spawn().unwrap();
        let threads: Vec<_> = (0..8)
            .map(|_| {
                let runtime = runtime.clone();
                std::thread::spawn(move || {
                    for _ in 0..50 {
                        relocate_runtime_interpreter(&runtime).unwrap();
                    }
                })
            })
            .collect();
        for thread in threads {
            thread.join().unwrap();
        }
        let _ = holder.kill();
        let _ = holder.wait();
        assert_eq!(fs::metadata(&node).unwrap().ino(), ino, "fast path must not replace the file");
        assert_eq!(interp_of(&node), expected_interp(&runtime));
        let _ = fs::remove_dir_all(&runtime);
    }

    #[cfg(all(unix, not(target_os = "freebsd")))]
    #[test]
    fn relocate_musl_interpreter_succeeds_while_node_is_executing() {
        // Use the real extracted musl node when PI_TEST_MUSL_RUNTIME points at a runtime dir.
        let Some(source) = env::var_os("PI_TEST_MUSL_RUNTIME") else {
            return;
        };
        let source = PathBuf::from(source);
        let runtime = temp_dir("reloc-exec");
        let _ = fs::remove_dir_all(&runtime);
        copy_tree(&source, &runtime);
        let node = runtime.join("bin/node");
        // Force the rewrite path too: reset PT_INTERP is not needed; run once to relocate.
        relocate_runtime_interpreter(&runtime).unwrap();
        let mut children: Vec<_> = (0..4)
            .map(|_| Command::new(&node).arg("-e").arg("setTimeout(() => {}, 4000)").spawn().unwrap())
            .collect();
        std::thread::sleep(Duration::from_millis(800));
        let threads: Vec<_> = (0..8)
            .map(|_| {
                let runtime = runtime.clone();
                std::thread::spawn(move || {
                    for _ in 0..20 {
                        relocate_runtime_interpreter(&runtime).expect("relocate while node executes");
                    }
                })
            })
            .collect();
        for thread in threads {
            thread.join().unwrap();
        }
        for child in &mut children {
            let _ = child.kill();
            let _ = child.wait();
        }
        let _ = fs::remove_dir_all(&runtime);
    }

    #[cfg(all(unix, not(target_os = "freebsd")))]
    fn copy_tree(from: &Path, to: &Path) {
        fs::create_dir_all(to).unwrap();
        for entry in fs::read_dir(from).unwrap() {
            let entry = entry.unwrap();
            let dest = to.join(entry.file_name());
            if entry.file_type().unwrap().is_dir() {
                copy_tree(&entry.path(), &dest);
            } else if entry.file_type().unwrap().is_symlink() {
                std::os::unix::fs::symlink(fs::read_link(entry.path()).unwrap(), &dest).unwrap();
            } else {
                fs::copy(entry.path(), &dest).unwrap();
            }
        }
    }

    #[cfg(all(unix, not(target_os = "freebsd")))]
    #[test]
    fn relocate_musl_interpreter_concurrent_cold_starts_replace_node_once() {
        use std::os::unix::fs::MetadataExt;
        use std::sync::{Arc, Barrier};
        for round in 0..20 {
            let runtime = fake_musl_runtime(&format!("reloc-concurrent-{round}"), b"/lib/ld-musl-x86_64.so.1\0");
            let node = runtime.join("bin/node");
            let barrier = Arc::new(Barrier::new(8));
            let threads: Vec<_> = (0..8)
                .map(|_| {
                    let runtime = runtime.clone();
                    let barrier = Arc::clone(&barrier);
                    std::thread::spawn(move || {
                        barrier.wait();
                        relocate_runtime_interpreter(&runtime).unwrap();
                        // Inode observed once this start may exec `bin/node`.
                        fs::metadata(runtime.join("bin/node")).unwrap().ino()
                    })
                })
                .collect();
            let inodes: Vec<u64> = threads.into_iter().map(|t| t.join().unwrap()).collect();
            let published = fs::metadata(&node).unwrap().ino();
            assert!(
                inodes.iter().all(|&ino| ino == published),
                "a later relocation replaced the inode another start could be executing: {inodes:?} vs {published}"
            );
            assert_eq!(interp_of(&node), expected_interp(&runtime));
            let _ = fs::remove_dir_all(&runtime);
        }
    }

    #[cfg(all(unix, not(target_os = "freebsd")))]
    #[test]
    fn relocate_musl_interpreter_rejects_bad_images_without_leaving_temp_files() {
        let runtime = fake_musl_runtime("reloc-bad", b"/lib/ld-musl-x86_64.so.1\0");
        let node = runtime.join("bin/node");
        fs::write(&node, b"not an elf").unwrap();
        let err = relocate_runtime_interpreter(&runtime).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::UnexpectedEof);
        let leftovers: Vec<_> = fs::read_dir(runtime.join("bin")).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(leftovers.len(), 1);
        let _ = fs::remove_dir_all(&runtime);
    }

    #[cfg(all(unix, not(target_os = "freebsd")))]
    fn fake_portable_runtime(name: &str, loader_name: &str, interp: &[u8]) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let runtime = temp_dir(name);
        fs::create_dir_all(runtime.join("bin")).unwrap();
        fs::create_dir_all(runtime.join("lib")).unwrap();
        fs::write(runtime.join("lib").join(loader_name), b"loader").unwrap();
        let node = runtime.join("bin/node");
        fs::write(&node, fake_musl_node(interp, 4096)).unwrap();
        fs::set_permissions(&node, fs::Permissions::from_mode(0o755)).unwrap();
        runtime
    }

    #[cfg(all(unix, not(target_os = "freebsd")))]
    #[test]
    fn bundled_runtime_loader_detects_musl_and_glibc_loaders() {
        for (loader_name, orig_interp) in [
            ("ld-musl-x86_64.so.1", &b"/lib/ld-musl-x86_64.so.1\0"[..]),
            ("ld-musl-aarch64.so.1", &b"/lib/ld-musl-aarch64.so.1\0"[..]),
            ("ld-linux-x86-64.so.2", &b"/lib64/ld-linux-x86-64.so.2\0"[..]),
            ("ld-linux-aarch64.so.1", &b"/lib/ld-linux-aarch64.so.1\0"[..]),
        ] {
            let runtime = fake_portable_runtime(&format!("detect-{loader_name}"), loader_name, orig_interp);
            assert_eq!(bundled_runtime_loader(&runtime), Some(loader_name));
            relocate_runtime_interpreter(&runtime).unwrap();
            let mut expected = runtime.join("lib").join(loader_name).as_os_str().as_encoded_bytes().to_vec();
            expected.push(0);
            expected.resize(4096, 0);
            assert_eq!(interp_of(&runtime.join("bin/node")), expected);
            let _ = fs::remove_dir_all(&runtime);
        }
        let plain = temp_dir("detect-none");
        fs::create_dir_all(plain.join("lib")).unwrap();
        assert_eq!(bundled_runtime_loader(&plain), None);
        relocate_runtime_interpreter(&plain).unwrap();
        let _ = fs::remove_dir_all(&plain);
    }
}
