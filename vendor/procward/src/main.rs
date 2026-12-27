// SPDX-License-Identifier: BSD-3-Clause
use std::{
    env,
    ffi::{OsStr, OsString},
    process::ExitCode,
    sync::atomic::{AtomicBool, Ordering},
};
#[cfg(target_os = "linux")]
mod cgroup;
mod config;
mod contract;
#[cfg(target_os = "freebsd")]
mod freebsd_reaper;
#[cfg(target_os = "linux")]
#[path = "linux_inventory.rs"]
mod inventory;
#[cfg(target_os = "freebsd")]
#[path = "freebsd_inventory.rs"]
mod inventory;
#[cfg(target_os = "macos")]
#[path = "darwin.rs"]
mod inventory;
#[cfg(any(target_os = "linux", target_os = "freebsd", target_os = "macos"))]
mod owner;
#[cfg(any(target_os = "linux", target_os = "freebsd", target_os = "macos"))]
mod policy;
#[cfg(any(target_os = "linux", target_os = "freebsd", target_os = "macos"))]
mod reaper;
mod task;
#[cfg(unix)]
mod terminal;
#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
mod test_artifacts;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
mod windows_wait;

const USAGE: &str = concat!(
    "procward ",
    env!("CARGO_PKG_VERSION"),
    "\n\nUsage: procward run [options] -- <command> [args...]\n       procward --help\n       procward --version\n\nOptions: --grace <dur> --fatal-grace <dur> --cleanup-deadline <dur>\nDurations: integer ms or s suffix (for example 750ms, 6s).\n\nUnix terminal jobs use a private PTY; redirected streams retain their destinations.\nTask control: --control-fd <fd> (Unix/native or Windows/CRT descriptor), --control-handle <handle> (Windows raw HANDLE).\nPROCWARD_DEBUG=1 shows routine notices on stderr.\n--quiet suppresses nonfatal cleanup warnings, not debug notices, command output or fatal errors.\n--retain-descendants keeps task descendants alive after the primary exits (requires task control)."
);
// Cargo fixes this at compile time. Renaming procward cannot enable the test probe.
const TIMEOUT_PROBE: bool = matches!(env!("CARGO_BIN_NAME").as_bytes(), b"timeout_probe");

fn main() -> ExitCode {
    if TIMEOUT_PROBE && let Some(role) = env::args_os().nth(1) {
        println!("probe role={}", role.display());
    }
    DEBUG.store(
        env::var_os("PROCWARD_DEBUG").as_deref() == Some(OsStr::new("1")),
        Ordering::Relaxed,
    );
    match cli(env::args_os().skip(1).collect()) {
        Ok(code) => {
            #[cfg(windows)]
            std::process::exit(code as i32);
            #[cfg(not(windows))]
            ExitCode::from(code as u8)
        }
        Err((code, message)) => {
            Diagnostic::Error.emit(|| message);
            std::process::exit(i32::from(code));
        }
    }
}
fn cli(args: Vec<OsString>) -> Result<u32, (u8, String)> {
    match args.as_slice() {
        [flag] if flag == "--help" || flag == "-h" => write_stdout(format_args!("{USAGE}\n")),
        [flag] if flag == "--version" || flag == "-V" => {
            write_stdout(format_args!("procward {}\n", env!("CARGO_PKG_VERSION")))
        }
        #[cfg(any(target_os = "linux", target_os = "freebsd", target_os = "macos"))]
        [role, rest @ ..] if role == "__anchor" => owner::anchor(rest)
            .map(u32::from)
            .map_err(|error| (125, error.to_string())),
        #[cfg(target_os = "linux")]
        [role, rest @ ..] if role == "__cgroup_exec" => cgroup::exec(rest)
            .map(u32::from)
            .map_err(|error| (125, error.to_string())),
        #[cfg(unix)]
        [role, rest @ ..] if role == "__terminal_exec" => terminal::exec_ready(rest)
            .map(u32::from)
            .map_err(|error| (125, error.to_string())),
        #[cfg(unix)]
        [role, rest @ ..] if role == "__terminal" => terminal::exec(rest)
            .map(u32::from)
            .map_err(|error| (125, error.to_string())),
        [run, options @ ..] if run == "run" => {
            let config::RunOptions {
                cleanup: config,
                control,
                retain_descendants,
                quiet,
                command_index: index,
            } = config::options(options)?;
            let [command, rest @ ..] = &options[index..] else {
                return Err((125, "missing command after --".into()));
            };
            if command.is_empty() {
                return Err((125, "command must not be empty".into()));
            }
            set_quiet(quiet);
            contract::discard_inherited();
            let mut task = control
                .map(task::Task::open)
                .transpose()
                .map_err(|error| (125, error.to_string()))?;
            #[cfg(any(target_os = "linux", target_os = "freebsd", target_os = "macos"))]
            let result = owner::run(
                command,
                rest,
                config,
                retain_descendants,
                quiet,
                task.as_mut(),
            )
            .map(u32::from);
            #[cfg(windows)]
            let result = windows::run(command, rest, config, retain_descendants, task.as_mut());
            #[cfg(any(
                target_os = "linux",
                target_os = "freebsd",
                target_os = "macos",
                windows
            ))]
            {
                // A failing control drain must not replace the timeout or turn it into X 125.
                #[cfg(any(target_os = "linux", target_os = "freebsd", target_os = "macos"))]
                let timeout = result.as_ref().err().and_then(reaper::CleanupTimeout::get);
                #[cfg(any(target_os = "linux", target_os = "freebsd", target_os = "macos"))]
                if let Some(error) = timeout {
                    Diagnostic::Error.emit(|| error.to_string());
                }
                if let Some(task) = &mut task {
                    task.complete(result.as_ref().ok().copied(), config.deadline)
                        .map_err(|error| (125, error.to_string()))?;
                }
                #[cfg(any(target_os = "linux", target_os = "freebsd", target_os = "macos"))]
                if timeout.is_some() {
                    return Ok(125);
                }
                result.map_err(|error| (125, error.to_string()))
            }
            #[cfg(not(any(
                target_os = "linux",
                target_os = "freebsd",
                target_os = "macos",
                windows
            )))]
            {
                let _ = (rest, config);
                Err((125, "unsupported platform".into()))
            }
        }
        _ => Err((
            125,
            "expected run [options] -- <command> [args...]; see --help".into(),
        )),
    }
}

fn write_stdout(message: std::fmt::Arguments<'_>) -> Result<u32, (u8, String)> {
    use std::io::{self, Write};
    let mut stdout = io::stdout().lock();
    match stdout.write_fmt(message).and_then(|()| stdout.flush()) {
        Ok(()) => Ok(0),
        Err(error) if error.kind() == io::ErrorKind::BrokenPipe => Ok(0),
        Err(error) => Err((125, format!("cannot write to stdout: {error}"))),
    }
}

static DEBUG: AtomicBool = AtomicBool::new(false);
static QUIET: AtomicBool = AtomicBool::new(false);

pub(crate) fn set_quiet(quiet: bool) {
    QUIET.store(quiet, Ordering::Relaxed);
}

pub(crate) enum Diagnostic {
    Notice,
    #[cfg(any(unix, test))]
    Warning,
    Error,
}

impl Diagnostic {
    fn enabled(self, debug: bool, _quiet: bool) -> bool {
        match self {
            Self::Notice => debug,
            #[cfg(any(unix, test))]
            Self::Warning => !_quiet,
            Self::Error => true,
        }
    }

    pub(crate) fn emit(self, message: impl FnOnce() -> String) {
        if self.enabled(DEBUG.load(Ordering::Relaxed), QUIET.load(Ordering::Relaxed)) {
            diagnostic(message());
        }
    }
}

#[cfg(test)]
#[test]
fn diagnostic_visibility_is_independent_of_quiet_and_debug_for_errors() {
    use Diagnostic::{Error, Notice, Warning};
    for (debug, quiet, notice, warning) in [
        (false, false, false, true),
        (false, true, false, false),
        (true, false, true, true),
        (true, true, true, false),
    ] {
        assert_eq!(Notice.enabled(debug, quiet), notice);
        assert_eq!(Warning.enabled(debug, quiet), warning);
        assert!(Error.enabled(debug, quiet));
    }
}

fn diagnostic(message: String) {
    use std::{sync::mpsc, time::Duration};
    let probe = TIMEOUT_PROBE && message == "cleanup deadline expired: owned children remain";
    #[cfg(target_os = "linux")]
    {
        use std::{
            fs::OpenOptions,
            io::Write,
            os::unix::fs::{FileTypeExt, OpenOptionsExt},
        };
        if std::fs::metadata("/proc/self/fd/2").is_ok_and(|metadata| metadata.file_type().is_fifo())
        {
            // A captured pipe must not depend on a new thread being scheduled.
            // Reopening gives an independent open-file description; dup plus
            // O_NONBLOCK would change the caller's inherited flags.
            if let Ok(mut pipe) = OpenOptions::new()
                .write(true)
                .custom_flags(libc::O_NONBLOCK | libc::O_CLOEXEC)
                .open("/proc/self/fd/2")
            {
                let line = format!("procward: {message}\n");
                let written = pipe
                    .write(line.as_bytes())
                    .is_ok_and(|written| written == line.len());
                if TIMEOUT_PROBE && probe && written {
                    println!("probe pipe-written");
                }
                return;
            }
        }
    }
    let (send, receive) = mpsc::sync_channel(1);
    // Only the probe waits for a real write before starting the acknowledgement timer.
    let (milestone, ready) = if TIMEOUT_PROBE && probe {
        let (tx, rx) = mpsc::channel();
        (Some(tx), Some(rx))
    } else {
        (None, None)
    };
    // A full inherited stderr must not retain a cleaned controller or block failover.
    if std::thread::Builder::new()
        .name("procward-diagnostic".into())
        .spawn(move || {
            let line = format!("procward: {message}\n");
            // One bounded attempt; the kernel, not procward, decides terminal authority.
            // A TOSTOP background job keeps a single standard SIGTTOU stop and the line
            // is dropped. No SIGTTOU masking, and no write_all/EINTR/EIO retry storm.
            #[cfg(unix)]
            let written =
                unsafe { libc::write(2, line.as_ptr().cast(), line.len()) == line.len() as isize };
            #[cfg(not(unix))]
            let written = {
                use std::io::Write;
                std::io::stderr().write_all(line.as_bytes()).is_ok()
            };
            if TIMEOUT_PROBE
                && written
                && let Some(milestone) = milestone
            {
                println!(
                    "probe worker-written role={}",
                    env::args_os().nth(1).unwrap().display()
                );
                if env::var("PROCWARD_ACK_PROBE").as_deref() == Ok("late") {
                    let (release, wait) = mpsc::channel::<()>();
                    milestone.send(Some(release)).unwrap();
                    wait.recv_timeout(Duration::from_secs(3)).unwrap();
                } else {
                    send.send(written).unwrap();
                    milestone.send(None).unwrap();
                    return;
                }
            }
            let _ = send.send(written);
        })
        .is_ok()
    {
        let release = ready.and_then(|rx| rx.recv_timeout(Duration::from_secs(2)).unwrap());
        let ack = receive.recv_timeout(Duration::from_millis(50));
        if TIMEOUT_PROBE && probe {
            if let Some(release) = release {
                release.send(()).unwrap();
            }
            println!("probe ack={ack:?}");
            if ack == Ok(true) && env::var("PROCWARD_ACK_PROBE").as_deref() == Ok("after") {
                std::thread::sleep(Duration::from_millis(100));
                println!("probe delayed-after");
            }
        }
    }
}
