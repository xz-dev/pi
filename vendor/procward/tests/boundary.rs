// SPDX-License-Identifier: BSD-3-Clause
// Descendants across an access boundary: payload status must propagate; cleanup kills what
// the OS allows and reports what it denies (docs/platforms.md).
#[cfg(any(unix, windows))]
#[path = "support/fixture_path.rs"]
mod fixture_path;

#[cfg(unix)]
mod unix {
    use rustix::{
        io::Errno,
        process::{self, Pid, Signal},
    };
    use std::{
        fs,
        os::unix::{
            fs::{PermissionsExt, chown},
            net::UnixStream,
            process::CommandExt,
        },
        path::{Path, PathBuf},
        process::{Child, Command, Stdio},
        thread,
        time::{Duration, Instant},
    };

    const SCRIPT: &str = r#""$1" boundary "$2" keep &
    "$1" boundary "$2" root &
    if [ "$(uname)" = Linux ]; then "$3" boundary "$2" nondumpable & fi
    "$3" await "$2/go"
    exit 23"#;
    // The intermediate shell exits at once, so the subshell is orphaned to procward's reaper
    // before it execs the setuid helper (which keeps our real UID, like ps).
    #[cfg(not(target_os = "macos"))]
    const ORPHAN: &str = r#"/bin/sh -c '( "$3" await "$2/exec"; exec "$1" boundary "$2" orphan ) &' sh "$1" "$2" "$3"
: > "$2/orphaned"
"$3" await "$2/go"
exit 23"#;
    // The fully root guardian outlives cleanup; only its dropped child is signalable.
    #[cfg(target_os = "linux")]
    const GUARDED: &str = r#""$1" boundary "$2" guardian &
    "$3" await "$2/go"
    exit 23"#;
    const DENIED: &str = "denied signals to privileged descendant";
    const CLEANUP_TIMEOUT: &str = "procward: cleanup deadline expired: owned children remain";
    // Startup diagnostic when Linux selects the subreaper/pidfd backend instead of cgroup v2.
    const FALLBACK: &str = "procward: Linux cgroup v2 workload group unavailable (";
    // A real cgroup.kill is a kernel kill that credential checks cannot deny.
    fn cgroup_backend(stderr: &str) -> bool {
        cfg!(target_os = "linux") && !stderr.contains(FALLBACK)
    }
    // Conventional unprivileged account; only used when the test itself runs as root.
    const NOBODY: u32 = 65534;

    fn poll(limit: Duration, phase: &str, mut predicate: impl FnMut() -> bool) {
        let deadline = Instant::now() + limit;
        while !predicate() {
            assert!(Instant::now() < deadline, "deadline expired: {phase}");
            thread::sleep(Duration::from_millis(5));
        }
    }
    fn alive(pid: i32) -> bool {
        let pid = Pid::from_raw(pid).unwrap();
        // Orphans reach this test process when it is a container's PID 1; reap them here.
        let _ = process::waitpid(Some(pid), process::WaitOptions::NOHANG);
        match process::test_kill_process(pid) {
            Ok(()) | Err(Errno::PERM) => true,
            Err(Errno::SRCH) => false,
            Err(error) => panic!("existence probe for {pid} failed: {error}"),
        }
    }
    // A killed child of a live non-reaping parent stays a zombie: terminated, not running.
    fn running(pid: i32) -> bool {
        if !alive(pid) {
            return false;
        }
        #[cfg(target_os = "linux")]
        if let Ok(stat) = fs::read_to_string(format!("/proc/{pid}/stat")) {
            let state = stat
                .rsplit_once(')')
                .and_then(|(_, rest)| rest.split_whitespace().next());
            return state != Some("Z");
        }
        true
    }
    fn fixture() -> PathBuf {
        crate::fixture_path::fixture()
    }
    fn install(from: &Path, to: &Path, mode: u32) {
        fs::copy(from, to).unwrap();
        chown(to, Some(0), Some(0)).unwrap();
        fs::set_permissions(to, fs::Permissions::from_mode(mode)).unwrap();
    }

    struct Boundary {
        dir: PathBuf,
        child: Child,
        #[cfg(target_os = "linux")]
        capture: Option<PipeCapture>,
        // Real UID procward runs with; helpers that keep it remain signalable.
        user: u32,
        pids: Vec<(&'static str, i32)>,
        unsupported: bool,
    }
    #[cfg(target_os = "linux")]
    struct PipeCapture {
        reader: rustix::fd::OwnedFd,
        writer: rustix::fd::OwnedFd,
        flags: rustix::fs::OFlags,
    }

    #[cfg(target_os = "linux")]
    impl PipeCapture {
        fn attach(command: &mut Command, user: u32, reopen: bool) -> Self {
            use rustix::{fs, io, pipe};
            assert!(
                process::geteuid().is_root(),
                "pipe ownership requires guest root"
            );
            let (reader, writer) = pipe::pipe_with(pipe::PipeFlags::CLOEXEC).unwrap();
            fs::fcntl_setfl(&reader, fs::OFlags::NONBLOCK).unwrap();
            // Both children can write via fd 2. Only the owner can reopen it via procfs.
            if reopen {
                fs::fchown(&writer, Some(process::Uid::from_raw(user)), None).unwrap();
            }
            let flags = fs::fcntl_getfl(&writer).unwrap();
            command.stderr(Stdio::from(io::fcntl_dupfd_cloexec(&writer, 3).unwrap()));
            Self {
                reader,
                writer,
                flags,
            }
        }

        fn output(&self) -> String {
            assert_eq!(rustix::fs::fcntl_getfl(&self.writer).unwrap(), self.flags);
            let mut bytes = [0; 8192];
            let n = rustix::io::read(&self.reader, &mut bytes).unwrap();
            assert!(n < bytes.len(), "truncated stderr");
            String::from_utf8(bytes[..n].to_vec()).unwrap()
        }
    }

    impl Boundary {
        fn start(tag: &str, options: &[&str], script: &str) -> Option<Self> {
            Self::start_with_debug(tag, options, script, cfg!(target_os = "linux"))
        }
        fn start_with_debug(
            tag: &str,
            options: &[&str],
            script: &str,
            debug: bool,
        ) -> Option<Self> {
            Self::launch(tag, options, script, debug, None, None)
        }
        fn launch(
            tag: &str,
            options: &[&str],
            script: &str,
            debug: bool,
            probe: Option<&str>,
            control: Option<UnixStream>,
        ) -> Option<Self> {
            #[cfg(target_os = "freebsd")]
            let _spawn = {
                // A concurrent fork can inherit a writable copy until exec, which
                // FreeBSD can reject with ETXTBSY. Serialize copy through spawn.
                static SPAWN_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
                SPAWN_LOCK
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
            };
            let dir = std::env::temp_dir()
                .join(format!("procward-boundary-{}-{tag}", std::process::id()));
            fs::create_dir(&dir).unwrap();
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o777)).unwrap();
            let helper = dir.join("setuid-fixture");
            let executable = if probe.is_some() {
                fixture().with_file_name("timeout_probe")
            } else {
                PathBuf::from(env!("CARGO_BIN_EXE_procward"))
            };
            let (procward, plain, user) = if process::geteuid().is_root() {
                // Drop procward to an unprivileged user so the boundary is real; copies stay reachable.
                install(fixture().as_path(), &helper, 0o4755);
                let (procward, plain) = (dir.join("procward"), dir.join("fixture"));
                install(&executable, &procward, 0o755);
                install(fixture().as_path(), &plain, 0o755);
                (procward, plain, NOBODY)
            } else {
                let installed = Command::new("sudo")
                    .args(["-n", "install", "-o", "root", "-m", "4755"])
                    .arg(fixture())
                    .arg(&helper)
                    .stdin(Stdio::null())
                    .status()
                    .is_ok_and(|status| status.success());
                if !installed {
                    fs::remove_dir_all(&dir).unwrap();
                    assert!(
                        std::env::var_os("CI").is_none(),
                        "CI needs root or passwordless sudo for the access-boundary test"
                    );
                    eprintln!(
                        "BOUNDARY-NOT-RUN: needs root or passwordless sudo for a setuid-root helper"
                    );
                    return None;
                }
                (executable, fixture(), process::getuid().as_raw())
            };
            let mut command = Command::new(&procward);
            command.env_remove("PROCWARD_DEBUG");
            if debug {
                command.env("PROCWARD_DEBUG", "1");
            }
            command.arg("run").args(options);
            if let Some(fd) = control {
                use std::os::fd::AsRawFd;
                command.arg("--control-fd").arg(fd.as_raw_fd().to_string());
                // Only this child inherits the endpoint. fcntl is async-signal-safe.
                unsafe {
                    command.pre_exec(move || {
                        rustix::io::fcntl_setfd(&fd, rustix::io::FdFlags::empty())?;
                        Ok(())
                    });
                }
            }
            command
                .args(["--", "/bin/sh", "-c", script, "sh"])
                .arg(&helper)
                .arg(&dir)
                .arg(plain)
                .arg(&procward)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(fs::File::create(dir.join("stderr.log")).unwrap());
            #[cfg(target_os = "linux")]
            let capture = match probe {
                Some("pipe-direct" | "pipe-worker") => Some(PipeCapture::attach(
                    &mut command,
                    user,
                    probe == Some("pipe-direct"),
                )),
                _ => None,
            };
            if let Some(mode) = probe {
                let delay = if mode.starts_with("pipe-") {
                    "late"
                } else {
                    mode
                };
                command
                    .env("PROCWARD_ACK_PROBE", delay)
                    .stdout(fs::File::create(dir.join("probe.log")).unwrap());
            }
            if process::geteuid().is_root() {
                command.uid(NOBODY).gid(NOBODY);
            }
            Some(Self {
                child: command.spawn().unwrap(),
                #[cfg(target_os = "linux")]
                capture,
                dir,
                user,
                pids: Vec::new(),
                unsupported: false,
            })
        }
        fn stderr(&self) -> String {
            fs::read_to_string(self.dir.join("stderr.log")).unwrap()
        }
        // Waits for each helper and checks its UIDs; false means qemu-user ignored setuid.
        fn ready(&mut self, kinds: &[&'static str]) -> bool {
            for &kind in kinds {
                let path = self.dir.join(format!("{kind}.pid"));
                poll(Duration::from_secs(20), "helper readiness", || {
                    path.try_exists().unwrap()
                });
                let ids: Vec<u32> = fs::read_to_string(&path)
                    .unwrap()
                    .split_whitespace()
                    .map(|value| value.parse().unwrap())
                    .collect();
                self.pids.push((kind, ids[0] as i32));
                let wanted = match kind {
                    "root" | "guardian" => (0, 0),
                    "nondumpable" | "ward" => (self.user, self.user),
                    _ => (self.user, 0),
                };
                if (ids[1], ids[2]) != wanted {
                    if kind != "nondumpable"
                        && std::env::var_os("PROCWARD_TEST_QEMU_USER").is_some()
                    {
                        self.unsupported = true;
                        println!(
                            "EMULATOR-UNSUPPORTED: descendant_across_access_boundary: qemu-user binfmt did not honour setuid (helper uid {}/{})",
                            ids[1], ids[2]
                        );
                        return false;
                    }
                    panic!(
                        "{kind} helper has real/effective UID {}/{}, expected {wanted:?}",
                        ids[1], ids[2]
                    );
                }
            }
            assert!(
                self.child.try_wait().unwrap().is_none(),
                "procward exited while descendants crossed the boundary: {}",
                self.stderr()
            );
            true
        }
    }
    impl Drop for Boundary {
        fn drop(&mut self) {
            if thread::panicking() {
                eprintln!(
                    "access-boundary failure facts: pids={:?}; procward stderr={:?}",
                    self.pids,
                    fs::read_to_string(self.dir.join("stderr.log"))
                );
            }
            let _ = fs::write(self.dir.join("release"), b"go");
            let _ = fs::write(self.dir.join("go"), b"go");
            let _ = self.child.kill();
            let _ = self.child.wait();
            let mut rescued = Vec::new();
            for (kind, pid) in &self.pids {
                // A released root helper exits by itself; anything else left is a survivor.
                if !matches!(*kind, "root" | "guardian") && running(*pid) {
                    process::kill_process(Pid::from_raw(*pid).unwrap(), Signal::KILL).unwrap();
                    rescued.push(*kind);
                }
            }
            poll(Duration::from_secs(3), "harness cleanup", || {
                self.pids.iter().all(|(_, pid)| !alive(*pid))
            });
            if !rescued.is_empty() {
                eprintln!(
                    "HARNESS RESCUE: {rescued:?} survived; NOT product cleanup; stderr={:?}",
                    fs::read_to_string(self.dir.join("stderr.log"))
                );
            }
            fs::remove_dir_all(&self.dir).unwrap();
            assert!(
                rescued.is_empty() || self.unsupported || thread::panicking(),
                "access-boundary descendants needed rescue"
            );
        }
    }

    fn kinds() -> &'static [&'static str] {
        if cfg!(target_os = "linux") {
            &["keep", "root", "nondumpable"]
        } else {
            &["keep", "root"]
        }
    }

    const DEADLINE_OPTIONS: &[&str] = &[
        "--grace",
        "300ms",
        "--fatal-grace",
        "150ms",
        "--cleanup-deadline",
        "1500ms",
    ];

    #[test]
    fn denied_survivor_past_cleanup_deadline_fails_closed() {
        deadline_case("deadline", None);
    }

    #[test]
    fn timeout_confirmation_file() {
        for mode in ["prompt", "after", "late"] {
            deadline_case(mode, Some(mode));
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn timeout_confirmation_pipe() {
        for mode in ["pipe-direct", "pipe-worker"] {
            deadline_case(mode, Some(mode));
        }
    }

    fn deadline_case(tag: &str, probe: Option<&str>) {
        let Some(mut run) = Boundary::launch(
            tag,
            DEADLINE_OPTIONS,
            SCRIPT,
            cfg!(target_os = "linux"),
            probe,
            None,
        ) else {
            return;
        };
        if !run.ready(kinds()) {
            return;
        }
        fs::write(run.dir.join("go"), b"go").unwrap();
        poll(Duration::from_secs(8), "deadline failure", || {
            run.child.try_wait().unwrap().is_some()
        });
        #[cfg(target_os = "linux")]
        if let Some(capture) = &run.capture {
            fs::write(run.dir.join("stderr.log"), capture.output()).unwrap();
        }
        let stderr = run.stderr();
        eprintln!("access-boundary deadline stderr: {stderr:?}");
        let root = run.pids[1].1;
        if cgroup_backend(&stderr) {
            // TERM was still denied, but the workload group's kill covers the root helper.
            assert_eq!(run.child.wait().unwrap().code(), Some(23), "{stderr}");
            assert!(!alive(root), "cgroup.kill left the root helper alive");
            assert!(!stderr.contains(CLEANUP_TIMEOUT));
            if probe.is_some() {
                assert!(
                    std::env::var_os("PROCWARD_TEST_CGROUP_PARENT").is_some(),
                    "expected forced fallback"
                );
                eprintln!("CGROUP-REAL: successful cleanup, not timeout coverage");
            }
        } else {
            assert_eq!(run.child.wait().unwrap().code(), Some(125), "{stderr}");
            assert!(stderr.contains(DENIED), "{stderr}");
            assert!(alive(root), "denied survivor was not alive at the deadline");
        }
        for (kind, pid) in &run.pids {
            assert!(
                *kind == "root" || !alive(*pid),
                "{kind} survived the deadline"
            );
        }
        if !cgroup_backend(&stderr) {
            if let Some(mode) = probe {
                let trace = fs::read_to_string(run.dir.join("probe.log")).unwrap();
                eprintln!("{tag}: {trace}");
                assert!(trace.contains("probe role=run") && trace.contains("probe role=__anchor"));
                if mode == "pipe-direct" {
                    assert!(trace.contains("probe pipe-written"));
                    assert!(!trace.contains("probe worker-written"));
                } else {
                    assert!(trace.contains("probe worker-written"));
                    assert!(!trace.contains("probe pipe-written"));
                    if matches!(mode, "late" | "pipe-worker") {
                        assert!(trace.contains("probe ack=Err(Timeout)"));
                    } else {
                        assert!(trace.contains("probe ack=Ok(true)"));
                        assert_eq!(trace.contains("probe delayed-after"), mode == "after");
                    }
                }
            }
            assert_eq!(stderr.matches(CLEANUP_TIMEOUT).count(), 1, "{stderr}");
            assert_eq!(
                stderr.lines().filter(|l| *l == CLEANUP_TIMEOUT).count(),
                1,
                "{stderr}"
            );
        }
    }

    #[test]
    fn task_timeout_is_not_a_primary_exit_125() {
        use std::io::{BufRead, BufReader, Read, Write};
        let scope = if cfg!(target_os = "macos") {
            "best-effort"
        } else {
            "kernel"
        };
        let mut options = DEADLINE_OPTIONS.to_vec();
        options.push("--quiet");
        let payload = format!("echo '{CLEANUP_TIMEOUT}' >&2; exit 125");
        for tag in [
            "primary-125",
            "task-expiry",
            "invalid-at-expiry",
            "closed-at-expiry",
        ] {
            let primary = tag == "primary-125";
            let script = if primary { &payload } else { SCRIPT };
            let (controller, endpoint) = UnixStream::pair().unwrap();
            controller
                .set_read_timeout(Some(Duration::from_secs(8)))
                .unwrap();
            let mut control = BufReader::new(controller);
            let Some(mut run) =
                Boundary::launch(tag, &options, script, !primary, None, Some(endpoint))
            else {
                return;
            };
            let mut record = String::new();
            control.read_line(&mut record).unwrap();
            assert_eq!(record, format!("PROCWARD/1 S {} {scope}\n", run.child.id()));
            if !primary {
                if !run.ready(kinds()) {
                    return;
                }
                fs::write(run.dir.join("go"), b"go").unwrap();
            }
            record.clear();
            control.read_line(&mut record).unwrap();
            let code = if primary { 125 } else { 23 };
            assert_eq!(record, format!("PROCWARD/1 X {code}\n"));
            let expired = !primary && !cgroup_backend(&run.stderr());
            let invalid = expired && tag == "invalid-at-expiry";
            if invalid {
                control.get_mut().write_all(b"INVALID\n").unwrap();
            }
            let closed = expired && tag == "closed-at-expiry";
            if closed {
                drop(control);
            } else {
                record.clear();
                control.read_to_string(&mut record).unwrap();
                let expected = if expired {
                    "E 125".to_string()
                } else {
                    format!("C {scope}")
                };
                assert_eq!(record, format!("PROCWARD/1 {expected}\n"));
            }
            poll(Duration::from_secs(8), "task exit", || {
                run.child.try_wait().unwrap().is_some()
            });
            let stderr = run.stderr();
            if closed {
                assert!(
                    stderr.contains(&std::io::Error::from_raw_os_error(libc::EPIPE).to_string()),
                    "{stderr}"
                );
            }
            assert_eq!(
                run.child.wait().unwrap().code(),
                Some(if expired { 125 } else { code })
            );
            if primary {
                assert_eq!(stderr, format!("{CLEANUP_TIMEOUT}\n"));
            } else {
                assert_eq!(alive(run.pids[1].1), expired);
                assert!(!stderr.contains(DENIED));
                assert_eq!(
                    stderr.contains("task primary result or valid control missing"),
                    invalid,
                    "{stderr}"
                );
                assert_eq!(
                    stderr.matches(CLEANUP_TIMEOUT).count(),
                    usize::from(expired),
                    "{tag}: {stderr}"
                );
            }
        }
    }

    #[test]
    fn quiet_does_not_confirm_cleanup_of_a_denied_survivor() {
        for (tag, debug) in [("quiet-default", false), ("quiet-debug", true)] {
            let options = [
                "--quiet",
                "--grace",
                "300ms",
                "--fatal-grace",
                "150ms",
                "--cleanup-deadline",
                "1500ms",
            ];
            let Some(mut run) = Boundary::start_with_debug(tag, &options, SCRIPT, debug) else {
                return;
            };
            if !run.ready(kinds()) {
                return;
            }
            fs::write(run.dir.join("go"), b"go").unwrap();
            poll(
                Duration::from_secs(8),
                "quiet cleanup deadline failure",
                || run.child.try_wait().unwrap().is_some(),
            );
            let stderr = run.stderr();
            assert!(!stderr.contains(DENIED), "{stderr}");
            let root = run.pids[1].1;
            let result = run.child.wait().unwrap().code();
            if cfg!(target_os = "linux") && result == Some(23) {
                assert!(!alive(root), "cgroup.kill left the root helper alive");
                assert!(!stderr.contains(FALLBACK), "{stderr}");
            } else {
                assert_eq!(result, Some(125), "{stderr}");
                assert!(
                    alive(root),
                    "denied survivor disappeared before the deadline"
                );
                assert_eq!(stderr.matches(CLEANUP_TIMEOUT).count(), 1, "{stderr}");
                assert_eq!(
                    stderr.contains(FALLBACK),
                    cfg!(target_os = "linux") && debug,
                    "{stderr}"
                );
            }
            assert!(
                run.pids
                    .iter()
                    .all(|(kind, pid)| *kind == "root" || !alive(*pid))
            );
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn surviving_role_reports_expiry_once() {
        use process::{PidfdFlags, pidfd_open, pidfd_send_signal};
        for (tag, kill_owner, during) in [
            ("anchor-before", false, false),
            ("anchor-during", false, true),
            ("owner-during", true, true),
        ] {
            let Some(mut run) = Boundary::start(tag, DEADLINE_OPTIONS, SCRIPT) else {
                return;
            };
            if !run.ready(kinds()) {
                return;
            }
            let owner = run.child.id();
            let anchor: i32 = fs::read_to_string(format!("/proc/{owner}/task/{owner}/children"))
                .unwrap()
                .trim()
                .parse()
                .unwrap();
            let fd = pidfd_open(Pid::from_raw(anchor).unwrap(), PidfdFlags::empty()).unwrap();
            let fallback = !cgroup_backend(&run.stderr());
            if during {
                fs::write(run.dir.join("go"), b"go").unwrap();
                poll(Duration::from_secs(2), "first denied signal", || {
                    run.stderr().contains(DENIED)
                });
                assert!(alive(run.pids[1].1));
            }
            if kill_owner {
                run.child.kill().unwrap();
                assert!(!run.child.wait().unwrap().success());
                poll(Duration::from_secs(8), "anchor exit", || !alive(anchor));
            } else {
                pidfd_send_signal(&fd, Signal::KILL).unwrap();
                poll(Duration::from_secs(8), "owner exit", || {
                    run.child.try_wait().unwrap().is_some()
                });
                assert_eq!(run.child.wait().unwrap().code(), Some(125));
            }
            let stderr = run.stderr();
            assert_eq!(
                stderr.matches(CLEANUP_TIMEOUT).count(),
                usize::from(fallback),
                "{tag}: {stderr}"
            );
            for &(kind, pid) in &run.pids {
                assert_eq!(alive(pid), fallback && kind == "root", "{tag}: {kind}");
            }
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn anchor_inherits_quiet_after_owner_loss() {
        for (tag, options, quiet) in [
            ("anchor-default", &[][..], false),
            ("anchor-quiet", &["--quiet"][..], true),
        ] {
            let Some(mut run) = Boundary::start(tag, options, SCRIPT) else {
                return;
            };
            if !run.ready(kinds()) {
                return;
            }
            let owner = run.child.id();
            let anchor: i32 = fs::read_to_string(format!("/proc/{owner}/task/{owner}/children"))
                .unwrap()
                .trim()
                .parse()
                .unwrap();
            let fallback = run.stderr().contains(FALLBACK);
            assert!(!run.stderr().contains(DENIED));
            run.child.kill().unwrap();
            assert!(!run.child.wait().unwrap().success());
            poll(Duration::from_secs(8), "surviving anchor cleanup", || {
                !alive(anchor)
            });
            let stderr = run.stderr();
            assert!(
                run.pids
                    .iter()
                    .all(|(kind, pid)| *kind == "root" || !alive(*pid)),
                "{stderr}"
            );
            assert_eq!(alive(run.pids[1].1), fallback, "{stderr}");
            assert_eq!(
                stderr.matches(CLEANUP_TIMEOUT).count(),
                usize::from(fallback),
                "{stderr}"
            );
            assert_eq!(stderr.contains(DENIED), !quiet && fallback, "{stderr}");
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn nested_run_does_not_inherit_quiet() {
        let script = format!(
            r#"exec "$4" run --grace 300ms --fatal-grace 150ms --cleanup-deadline 1500ms -- /bin/sh -c '{SCRIPT}' sh "$1" "$2" "$3""#
        );
        let Some(mut run) = Boundary::start("nested-quiet", &["--quiet"], &script) else {
            return;
        };
        if !run.ready(kinds()) {
            return;
        }
        fs::write(run.dir.join("go"), b"go").unwrap();
        poll(Duration::from_secs(8), "inner denial report", || {
            run.stderr().contains(DENIED)
        });
        poll(
            Duration::from_secs(6),
            "inner signalable descendants removed",
            || {
                run.pids
                    .iter()
                    .all(|(kind, pid)| *kind == "root" || !alive(*pid))
            },
        );
        fs::write(run.dir.join("release"), b"go").unwrap();
        poll(Duration::from_secs(8), "nested owner completion", || {
            run.child.try_wait().unwrap().is_some()
        });
        assert_eq!(
            run.child.wait().unwrap().code(),
            Some(23),
            "{}",
            run.stderr()
        );
        assert!(!alive(run.pids[1].1));
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn orphan_that_execs_setuid_after_adoption_is_still_cleaned() {
        let Some(mut run) = Boundary::start("orphan", &[], ORPHAN) else {
            return;
        };
        // The foreground intermediate has exited, so the subshell is already an orphan; only
        // now does it exec the setuid helper and change credentials under procward.
        let orphaned = run.dir.join("orphaned");
        poll(Duration::from_secs(20), "orphan adoption", || {
            orphaned.try_exists().unwrap()
        });
        fs::write(run.dir.join("exec"), b"go").unwrap();
        if !run.ready(&["orphan"]) {
            return;
        }
        fs::write(run.dir.join("go"), b"go").unwrap();
        poll(Duration::from_secs(8), "owner completion", || {
            run.child.try_wait().unwrap().is_some()
        });
        assert_eq!(
            run.child.wait().unwrap().code(),
            Some(23),
            "{}",
            run.stderr()
        );
        let orphan = run.pids[0].1;
        assert!(!alive(orphan), "orphan survived after its setuid exec");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn denied_live_ancestor_does_not_shield_signalable_descendant() {
        let options = [
            "--grace",
            "300ms",
            "--fatal-grace",
            "150ms",
            "--cleanup-deadline",
            "1500ms",
        ];
        let mut unrelated = Command::new("sleep").arg("30").spawn().unwrap();
        let Some(mut run) = Boundary::start("guarded", &options, GUARDED) else {
            let _ = unrelated.kill();
            let _ = unrelated.wait();
            return;
        };
        if !run.ready(&["guardian", "ward"]) {
            return;
        }
        let (guardian, ward) = (run.pids[0].1, run.pids[1].1);
        let parent = fs::read_to_string(format!("/proc/{ward}/stat")).unwrap();
        let parent = parent.rsplit_once(')').unwrap().1.split_whitespace().nth(1);
        assert_eq!(parent, Some(guardian.to_string().as_str()));
        let start = Instant::now();
        fs::write(run.dir.join("go"), b"go").unwrap();
        poll(Duration::from_secs(8), "procward completion", || {
            run.child.try_wait().unwrap().is_some()
        });
        let elapsed = start.elapsed();
        let stderr = run.stderr();
        eprintln!("guarded descendant stderr: {stderr:?} after {elapsed:?}");
        let code = run.child.wait().unwrap().code();
        assert!(
            !running(ward),
            "signalable descendant of a live denied ancestor survived"
        );
        if cgroup_backend(&stderr) {
            assert_eq!(code, Some(23), "{stderr}");
            assert!(!alive(guardian), "cgroup.kill left the root guardian alive");
        } else {
            // The guardian never exited, so the descendant was killed without adoption.
            assert!(
                alive(guardian),
                "denied guardian was not alive at the deadline"
            );
            assert_eq!(code, Some(125), "{stderr}");
            assert!(stderr.contains(DENIED), "{stderr}");
            assert!(stderr.contains("cleanup deadline expired"), "{stderr}");
        }
        assert!(elapsed < Duration::from_millis(1500 + 1000), "{elapsed:?}");
        assert!(
            unrelated.try_wait().unwrap().is_none(),
            "unrelated process was hit"
        );
        unrelated.kill().unwrap();
        unrelated.wait().unwrap();
    }

    #[test]
    fn descendant_across_access_boundary_keeps_status_and_reports_denial() {
        let Some(mut run) = Boundary::start_with_debug("status", &[], SCRIPT, false) else {
            return;
        };
        if !run.ready(kinds()) {
            return;
        }
        fs::write(run.dir.join("go"), b"go").unwrap();
        poll(Duration::from_secs(6), "denial report", || {
            run.stderr().contains(DENIED) || run.child.try_wait().unwrap().is_some()
        });
        assert!(
            run.child.try_wait().unwrap().is_none(),
            "procward stopped cleanup instead of reporting the denied descendant: {}",
            run.stderr()
        );
        assert!(run.stderr().contains(DENIED), "{}", run.stderr());
        assert!(!run.stderr().contains(FALLBACK), "{}", run.stderr());
        let allowed: Vec<i32> = run
            .pids
            .iter()
            .filter(|(kind, _)| *kind != "root")
            .map(|(_, pid)| *pid)
            .collect();
        poll(
            Duration::from_secs(6),
            "signalable descendants removed",
            || allowed.iter().all(|pid| !alive(*pid)),
        );
        assert!(run.child.try_wait().unwrap().is_none(), "{}", run.stderr());
        fs::write(run.dir.join("release"), b"go").unwrap();
        poll(Duration::from_secs(8), "owner completion", || {
            run.child.try_wait().unwrap().is_some()
        });
        assert_eq!(
            run.child.wait().unwrap().code(),
            Some(23),
            "{}",
            run.stderr()
        );
        eprintln!("access-boundary procward stderr: {:?}", run.stderr());
        let root = run.pids[1].1;
        poll(Duration::from_secs(3), "released root helper exit", || {
            !alive(root)
        });
    }
}

#[cfg(windows)]
mod windows {
    use std::{
        fs,
        os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
        path::PathBuf,
        process::{Child, Command, Stdio},
        thread,
        time::{Duration, Instant},
    };
    use windows_sys::Win32::{
        Foundation::{CloseHandle, ERROR_ACCESS_DENIED, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT},
        System::Threading::{
            OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
            TerminateProcess, WaitForSingleObject,
        },
    };

    fn poll(limit: Duration, phase: &str, mut predicate: impl FnMut() -> bool) {
        let deadline = Instant::now() + limit;
        while !predicate() {
            assert!(Instant::now() < deadline, "deadline expired: {phase}");
            thread::sleep(Duration::from_millis(5));
        }
    }
    // Remove SeDebugPrivilege (enabled on hosted runners) so the inherited controller token
    // obeys process DACLs like an ordinary user's token. Returns whether it was held.
    fn drop_debug_privilege() -> bool {
        use windows_sys::Win32::{
            Foundation::{ERROR_NOT_ALL_ASSIGNED, GetLastError},
            Security::{
                AdjustTokenPrivileges, LUID_AND_ATTRIBUTES, LookupPrivilegeValueW, SE_DEBUG_NAME,
                SE_PRIVILEGE_REMOVED, TOKEN_ADJUST_PRIVILEGES, TOKEN_PRIVILEGES,
            },
            System::Threading::{GetCurrentProcess, OpenProcessToken},
        };
        unsafe {
            let mut token = std::ptr::null_mut();
            assert_ne!(
                OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES, &mut token),
                0
            );
            let mut privileges = TOKEN_PRIVILEGES {
                PrivilegeCount: 1,
                Privileges: [LUID_AND_ATTRIBUTES {
                    Luid: std::mem::zeroed(),
                    Attributes: SE_PRIVILEGE_REMOVED,
                }],
            };
            assert_ne!(
                LookupPrivilegeValueW(
                    std::ptr::null(),
                    SE_DEBUG_NAME,
                    &mut privileges.Privileges[0].Luid
                ),
                0
            );
            let adjusted = AdjustTokenPrivileges(
                token,
                0,
                &privileges,
                0,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            );
            let held = adjusted != 0 && GetLastError() != ERROR_NOT_ALL_ASSIGNED;
            assert_ne!(adjusted, 0, "{}", std::io::Error::last_os_error());
            CloseHandle(token);
            held
        }
    }
    struct Run {
        child: Child,
        dir: PathBuf,
        // Opened before the descendant's DACL change; existing handle rights survive it.
        helper: HANDLE,
    }
    impl Drop for Run {
        fn drop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
            if !self.helper.is_null() {
                let survived = unsafe { WaitForSingleObject(self.helper, 3000) } != WAIT_OBJECT_0;
                if survived {
                    eprintln!(
                        "HARNESS RESCUE: DACL-protected descendant survived; NOT product cleanup"
                    );
                    unsafe { TerminateProcess(self.helper, 1) };
                }
                unsafe { CloseHandle(self.helper) };
                assert!(!survived || thread::panicking(), "descendant needed rescue");
            }
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn descendant_denying_controller_access_keeps_status_and_job_cleanup() {
        // This binary's only Windows test, so the token change cannot affect other tests.
        eprintln!(
            "SeDebugPrivilege removed before launch: {}",
            drop_debug_privilege()
        );
        for debug in [false, true] {
            check_denied_wait_handle(debug);
        }
        check_locked_tree();
    }

    fn assert_access_denied(pid: u32) {
        for rights in [
            PROCESS_TERMINATE,
            PROCESS_QUERY_LIMITED_INFORMATION,
            PROCESS_SYNCHRONIZE,
        ] {
            let denied = unsafe { OpenProcess(rights, 0, pid) };
            let error = std::io::Error::last_os_error();
            if !denied.is_null() {
                unsafe { CloseHandle(denied) };
                panic!("controller still opens protected process {pid} with rights {rights:#x}");
            }
            assert_eq!(error.raw_os_error(), Some(ERROR_ACCESS_DENIED as i32));
        }
    }

    fn check_denied_wait_handle(debug: bool) {
        let dir =
            std::env::temp_dir().join(format!("procward-boundary-{}-{debug}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let fixture = crate::fixture_path::fixture();
        let mut command = Command::new(env!("CARGO_BIN_EXE_procward"));
        command.env_remove("PROCWARD_DEBUG");
        if debug {
            command.env("PROCWARD_DEBUG", "1");
        }
        let child = command
            .args(["run", "--"])
            .arg(fixture)
            .arg("boundary-tree")
            .arg(&dir)
            .stdin(Stdio::null())
            .stderr(fs::File::create(dir.join("stderr.log")).unwrap())
            .spawn()
            .unwrap();
        let mut run = Run {
            child,
            dir,
            helper: std::ptr::null_mut(),
        };
        let pid_path = run.dir.join("deny.pid");
        poll(Duration::from_secs(20), "helper readiness", || {
            pid_path.exists()
        });
        let pid: u32 = fs::read_to_string(&pid_path).unwrap().parse().unwrap();
        run.helper = unsafe { OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_TERMINATE, 0, pid) };
        assert!(!run.helper.is_null(), "{}", std::io::Error::last_os_error());
        fs::write(run.dir.join("apply"), b"go").unwrap();
        poll(Duration::from_secs(20), "DACL applied", || {
            run.dir.join("denied").exists()
        });
        assert_access_denied(pid);
        assert!(run.child.try_wait().unwrap().is_none());
        assert_eq!(
            unsafe { WaitForSingleObject(run.helper, 0) },
            WAIT_TIMEOUT,
            "access-denying descendant exited before Job cleanup"
        );
        fs::write(run.dir.join("go"), b"go").unwrap();
        poll(Duration::from_secs(8), "owner completion", || {
            run.child.try_wait().unwrap().is_some()
        });
        let status = run.child.wait().unwrap();
        let stderr = fs::read_to_string(run.dir.join("stderr.log")).unwrap();
        assert_eq!(status.code(), Some(23), "{stderr:?}");
        if debug {
            let lines: Vec<_> = stderr.lines().collect();
            assert_eq!(lines.len(), 1, "{stderr:?}");
            assert!(lines[0].contains("info: Windows descendant exit confirmation unavailable"));
            assert!(lines[0].contains("1 could not be opened, incomplete inventory: false"));
        } else {
            assert!(stderr.is_empty(), "{stderr:?}");
        }
        assert_eq!(
            unsafe { WaitForSingleObject(run.helper, 3000) },
            WAIT_OBJECT_0,
            "Job left the access-denying descendant alive"
        );
    }

    struct LockedTree {
        owner: Child,
        dir: PathBuf,
        witnesses: Vec<OwnedHandle>,
    }

    impl Drop for LockedTree {
        fn drop(&mut self) {
            let _ = self.owner.kill();
            let _ = self.owner.wait();
            for handle in &self.witnesses {
                if unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) } != WAIT_OBJECT_0 {
                    assert!(thread::panicking(), "Job cleanup required harness rescue");
                    unsafe { TerminateProcess(handle.as_raw_handle(), 99) };
                }
            }
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    fn check_locked_tree() {
        let dir = std::env::temp_dir().join(format!("procward-locked-tree-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let owner = Command::new(env!("CARGO_BIN_EXE_procward"))
            .env_remove("PROCWARD_DEBUG")
            .args(["run", "--"])
            .arg(crate::fixture_path::fixture())
            .arg("boundary-locked-tree")
            .arg(&dir)
            .arg(std::process::id().to_string())
            .arg("1")
            .stdin(Stdio::null())
            .stderr(fs::File::create(dir.join("stderr.log")).unwrap())
            .spawn()
            .unwrap();
        let mut run = LockedTree {
            owner,
            dir,
            witnesses: Vec::new(),
        };
        let records: Vec<_> = (1..=31)
            .map(|node| run.dir.join(format!("{node}.ready")))
            .collect();
        poll(
            Duration::from_secs(20),
            "all locked processes started",
            || records.iter().all(|record| record.exists()),
        );
        for record in records {
            let line = fs::read_to_string(record).unwrap();
            let (pid, raw) = line.split_once(' ').unwrap();
            // The fixture duplicated this handle into the harness with inheritance disabled.
            let handle =
                unsafe { OwnedHandle::from_raw_handle(raw.parse::<usize>().unwrap() as HANDLE) };
            assert_eq!(
                unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) },
                WAIT_TIMEOUT
            );
            run.witnesses.push(handle);
            assert_access_denied(pid.parse().unwrap());
        }
        assert!(run.owner.try_wait().unwrap().is_none());
        let deadline = Instant::now() + Duration::from_secs(8);
        fs::write(run.dir.join("go"), b"go").unwrap();
        loop {
            let completed = run.owner.try_wait().unwrap().is_some()
                && run.witnesses.iter().all(|handle| unsafe {
                    WaitForSingleObject(handle.as_raw_handle(), 0) == WAIT_OBJECT_0
                });
            assert!(
                Instant::now() < deadline,
                "Job and all locked descendants must exit within eight seconds"
            );
            if completed {
                break;
            }
            thread::sleep(Duration::from_millis(5));
        }
        let status = run.owner.wait().unwrap();
        let stderr = fs::read_to_string(run.dir.join("stderr.log")).unwrap();
        assert_eq!(status.code(), Some(23), "{stderr:?}");
        assert!(stderr.is_empty(), "{stderr:?}");
    }
}
