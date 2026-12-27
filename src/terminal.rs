// SPDX-License-Identifier: BSD-3-Clause
use rustix::{
    fd::{AsRawFd, BorrowedFd, FromRawFd, OwnedFd},
    fs::{self, Mode, OFlags},
    io::{self as rio, Errno, FdFlags},
    process,
    termios::{self, OptionalActions, Termios},
};
use std::{
    ffi::{CString, OsStr, OsString},
    io,
    os::unix::{ffi::OsStrExt, process::CommandExt},
    process::Command,
};

// FreeBSD's openpty and login_tty live in libutil, whose soname changes between releases
// (libutil.so.9 on 14, .so.10 on 15). Build the same pair from libc calls there, as
// rustix-openpty already does on Linux, so one binary runs on every supported release.
#[cfg(target_os = "freebsd")]
mod pty {
    use rustix::{
        fd::{AsRawFd, OwnedFd},
        fs::{CWD, Mode, openat},
        io,
        pty::{OpenptFlags, grantpt, openpt, ptsname, unlockpt},
        termios::{OptionalActions, Termios, Winsize, tcsetattr, tcsetwinsize},
    };
    pub use rustix_openpty::Pty;

    pub fn openpty(termios: Option<&Termios>, winsize: Option<&Winsize>) -> io::Result<Pty> {
        let flags = OpenptFlags::RDWR | OpenptFlags::NOCTTY | OpenptFlags::CLOEXEC;
        let controller = openpt(flags)?;
        grantpt(&controller)?;
        unlockpt(&controller)?;
        let user = openat(
            CWD,
            ptsname(&controller, Vec::new())?,
            flags.into(),
            Mode::empty(),
        )?;
        if let Some(termios) = termios {
            tcsetattr(&user, OptionalActions::Now, termios)?;
        }
        if let Some(winsize) = winsize {
            tcsetwinsize(&user, *winsize)?;
        }
        Ok(Pty { controller, user })
    }

    // Same steps as FreeBSD libutil login_tty(3): new session (or keep the current one),
    // TIOCSCTTY, the terminal as stdio, then close the original descriptor.
    pub fn login_tty(fd: OwnedFd) -> io::Result<()> {
        let _ = rustix::process::setsid();
        rustix::process::ioctl_tiocsctty(&fd)?;
        rustix::stdio::dup2_stdin(&fd)?;
        rustix::stdio::dup2_stdout(&fd)?;
        rustix::stdio::dup2_stderr(&fd)?;
        if fd.as_raw_fd() <= 2 {
            std::mem::forget(fd);
        }
        Ok(())
    }
}
#[cfg(not(target_os = "freebsd"))]
use rustix_openpty as pty;

pub fn interactive() -> io::Result<bool> {
    let input = unsafe { BorrowedFd::borrow_raw(0) };
    let output = unsafe { BorrowedFd::borrow_raw(1) };
    if !termios::isatty(input) || !termios::isatty(output) {
        return Ok(false);
    }
    let a = fs::fstat(input)?;
    let b = fs::fstat(output)?;
    Ok(a.st_rdev == b.st_rdev && termios::tcgetsid(input)? == process::getsid(None)?)
}

pub struct SavedTerminal {
    physical: OwnedFd,
    saved: Termios,
}
impl SavedTerminal {
    pub fn open() -> io::Result<Self> {
        let physical = fs::open(
            "/dev/tty",
            OFlags::RDWR | OFlags::NOCTTY | OFlags::CLOEXEC | OFlags::NONBLOCK,
            Mode::empty(),
        )?;
        let saved = termios::tcgetattr(&physical)?;
        Ok(Self { physical, saved })
    }
    pub fn restore(&self) -> io::Result<()> {
        restore(&self.physical, &self.saved)
    }
}

fn restore(physical: &OwnedFd, saved: &Termios) -> io::Result<()> {
    // Kernel decides authority. No equality shortcut or TTIN/TTOU masking.
    if let Err(error) = termios::tcsetattr(physical, OptionalActions::Now, saved)
        && termios::tcgetpgrp(physical)? == process::getpgrp()
    {
        return Err(error.into());
    }
    Ok(())
}

pub fn restore_saved(saved: &Termios) -> io::Result<()> {
    let physical = fs::open(
        "/dev/tty",
        OFlags::RDWR | OFlags::NOCTTY | OFlags::CLOEXEC | OFlags::NONBLOCK,
        Mode::empty(),
    )?;
    restore(&physical, saved)
}

const MODE_LEN: usize = std::mem::size_of::<libc::tcflag_t>();
pub const SNAPSHOT_RECORD_LEN: usize =
    1 + 4 * MODE_LEN + 8 + 1 + std::mem::size_of::<termios::SpecialCodes>();

fn snapshot_record(saved: &Termios) -> [u8; SNAPSHOT_RECORD_LEN] {
    let mut bytes = [0; SNAPSHOT_RECORD_LEN];
    bytes[0] = b'A';
    for (chunk, mode) in bytes[1..1 + 4 * MODE_LEN]
        .as_chunks_mut::<MODE_LEN>()
        .0
        .iter_mut()
        .zip([
            saved.input_modes.bits(),
            saved.output_modes.bits(),
            saved.control_modes.bits(),
            saved.local_modes.bits(),
        ])
    {
        chunk.copy_from_slice(&mode.to_ne_bytes());
    }
    let offset = 1 + 4 * MODE_LEN;
    bytes[offset..offset + 4].copy_from_slice(&saved.input_speed().to_ne_bytes());
    bytes[offset + 4..offset + 8].copy_from_slice(&saved.output_speed().to_ne_bytes());
    #[cfg(target_os = "linux")]
    {
        bytes[offset + 8] = saved.line_discipline;
    }
    // SpecialCodes is repr(transparent) over a byte array, with no padding.
    let codes = unsafe {
        std::slice::from_raw_parts(
            std::ptr::from_ref(&saved.special_codes).cast::<u8>(),
            std::mem::size_of::<termios::SpecialCodes>(),
        )
    };
    bytes[offset + 9..].copy_from_slice(codes);
    bytes
}

pub fn saved_from_record(bytes: &[u8]) -> io::Result<Termios> {
    if bytes.len() != SNAPSHOT_RECORD_LEN || bytes[0] != b'A' {
        return Err(io::Error::other("invalid terminal acquisition record"));
    }
    // Termios contains only integer fields and bitflags; zero is valid for each.
    let mut saved: Termios = unsafe { std::mem::zeroed() };
    let offset = 1 + 4 * MODE_LEN;
    saved.set_input_speed(u32::from_ne_bytes(
        bytes[offset..offset + 4].try_into().unwrap(),
    ))?;
    saved.set_output_speed(u32::from_ne_bytes(
        bytes[offset + 4..offset + 8].try_into().unwrap(),
    ))?;
    let mut modes = bytes[1..offset]
        .as_chunks::<MODE_LEN>()
        .0
        .iter()
        .map(|chunk| libc::tcflag_t::from_ne_bytes(*chunk));
    saved.input_modes = termios::InputModes::from_bits_retain(modes.next().unwrap());
    saved.output_modes = termios::OutputModes::from_bits_retain(modes.next().unwrap());
    saved.control_modes = termios::ControlModes::from_bits_retain(modes.next().unwrap());
    saved.local_modes = termios::LocalModes::from_bits_retain(modes.next().unwrap());
    #[cfg(target_os = "linux")]
    {
        saved.line_discipline = bytes[offset + 8];
    }
    // Same byte-array representation as snapshot_record; arbitrary control bytes are valid.
    let codes = unsafe {
        std::slice::from_raw_parts_mut(
            std::ptr::from_mut(&mut saved.special_codes).cast::<u8>(),
            std::mem::size_of::<termios::SpecialCodes>(),
        )
    };
    codes.copy_from_slice(&bytes[offset + 9..]);
    Ok(saved)
}

fn publish_terminal(fd: &OwnedFd, bytes: &[u8]) -> io::Result<bool> {
    loop {
        match rio::write(fd, bytes) {
            Ok(count) if count == bytes.len() => return Ok(true),
            Err(Errno::INTR) => continue,
            Err(Errno::AGAIN) => return Ok(false),
            Err(Errno::PIPE) => return Ok(true), // No surviving outer needs the record.
            Ok(_) => return Err(io::Error::other("incomplete terminal state publication")),
            Err(error) => return Err(error.into()),
        }
    }
}

pub struct Terminal {
    state: SavedTerminal,
    notice: OwnedFd,
    master: OwnedFd,
    user: Option<OwnedFd>,
    input: Vec<u8>,
    output: Vec<u8>,
    eof: bool,
    raw: bool,
    pause: bool,
    size: termios::Winsize,
    control: Option<std::os::unix::net::UnixStream>,
    result_bytes: Vec<u8>,
    released: bool,
}
impl Terminal {
    pub fn open(notice: &OwnedFd) -> io::Result<Option<Self>> {
        if !interactive()? {
            return Ok(None);
        }
        let state = SavedTerminal::open()?;
        let size = termios::tcgetwinsize(&state.physical)?;
        let pty = pty::openpty(Some(&state.saved), Some(&size))?;
        fs::fcntl_setfl(&pty.controller, OFlags::NONBLOCK)?;
        Ok(Some(Self {
            state,
            notice: rio::fcntl_dupfd_cloexec(notice, 3)?,
            master: pty.controller,
            user: Some(pty.user),
            input: Vec::new(),
            output: Vec::new(),
            eof: false,
            raw: false,
            pause: false,
            size,
            control: None,
            result_bytes: Vec::new(),
            released: false,
        }))
    }
    pub fn command(
        &mut self,
        command: &OsStr,
        args: &[OsString],
        deadline: std::time::Duration,
    ) -> io::Result<Command> {
        interrupt_job_control()?;
        let raw = self.user.as_ref().unwrap().as_raw_fd();
        let (control, peer) = std::os::unix::net::UnixStream::pair()?;
        control.set_nonblocking(true)?;
        peer.set_nonblocking(true)?;
        let peer_raw = peer.as_raw_fd();
        self.control = Some(control);
        let mut launch = Command::new(std::env::current_exe()?);
        launch
            .arg("__terminal")
            .arg(raw.to_string())
            .arg(peer_raw.to_string())
            .arg(deadline.as_millis().to_string())
            .arg(command)
            .args(args);
        // Trusted bootstrap alone performs login_tty; no ProcessGroup/ProcessSession is stacked.
        // The command owns the peer until spawn completes, then only the private keeper inherits it.
        unsafe {
            launch.pre_exec(move || {
                let _keep_peer = &peer;
                for fd in [raw, peer_raw] {
                    rio::fcntl_setfd(BorrowedFd::borrow_raw(fd), FdFlags::empty())?;
                }
                Ok(())
            });
        }
        Ok(launch)
    }
    pub fn result(&mut self) -> io::Result<Option<u8>> {
        use std::io::Read;
        if self.result_bytes.len() < 2 {
            let mut bytes = [0; 3];
            match self.control.as_mut().unwrap().read(&mut bytes) {
                Ok(0) => {
                    return Err(io::Error::other(
                        "terminal keeper closed before primary result",
                    ));
                }
                Ok(count) => self.result_bytes.extend_from_slice(&bytes[..count]),
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                    ) => {}
                Err(error) => return Err(error),
            }
        }
        match self.result_bytes.as_slice() {
            [] | [b'X'] => Ok(None),
            [b'X', code] => Ok(Some(*code)),
            _ => Err(io::Error::other("invalid terminal primary result")),
        }
    }
    pub fn release_if_drained(&mut self) -> io::Result<()> {
        use std::io::Write;
        if self.released || !self.output.is_empty() || rio::ioctl_fionread(&self.master)? != 0 {
            return Ok(());
        }
        let mut queued: libc::c_int = 0;
        if unsafe {
            libc::ioctl(
                self.user.as_ref().unwrap().as_raw_fd(),
                libc::TIOCOUTQ,
                &mut queued,
            )
        } < 0
        {
            return Err(io::Error::last_os_error());
        }
        if queued == 0 {
            self.control.as_mut().unwrap().write_all(b"D")?;
            self.released = true;
        }
        Ok(())
    }
    pub fn finish_output(&mut self) {
        self.user.take();
    }
    pub fn foreground(&self) -> io::Result<bool> {
        Ok(termios::tcgetpgrp(&self.state.physical)? == process::getpgrp())
    }
    pub fn pump(&mut self) -> io::Result<()> {
        if !self.foreground()? {
            return Ok(());
        }
        if !self.raw {
            self.state.saved = termios::tcgetattr(&self.state.physical)?;
            // Write-ahead acquisition intent: never leave raw mode without a survivor's snapshot.
            if !publish_terminal(&self.notice, &snapshot_record(&self.state.saved))? {
                return Ok(());
            }
            self.raw = true;
            let mut raw = self.state.saved.clone();
            raw.make_raw();
            termios::tcsetattr(&self.state.physical, OptionalActions::Now, &raw)?;
        }
        let size = termios::tcgetwinsize(&self.state.physical)?;
        if (size.ws_row, size.ws_col, size.ws_xpixel, size.ws_ypixel)
            != (
                self.size.ws_row,
                self.size.ws_col,
                self.size.ws_xpixel,
                self.size.ws_ypixel,
            )
        {
            termios::tcsetwinsize(&self.master, size)?;
            self.size = size;
        }
        read_buffer(&self.state.physical, &mut self.input, false)?;
        let suspend = self.state.saved.special_codes[termios::SpecialCodeIndex::VSUSP];
        if suspend != 0 && self.input.contains(&suspend) {
            self.input.retain(|byte| *byte != suspend);
            self.pause = true;
            return Ok(());
        }
        write_buffer(&self.master, &mut self.input)?;
        self.drain()
    }
    pub fn drain(&mut self) -> io::Result<()> {
        if self.foreground()? {
            // Batch up to 64 KiB per turn without starving ownership/signal checks.
            let mut emitted = 0;
            for _ in 0..16 {
                let (eof, read) = read_buffer(&self.master, &mut self.output, true)?;
                self.eof |= eof;
                let written = write_buffer(&self.state.physical, &mut self.output)?;
                emitted += written;
                if (read == 0 && written == 0) || emitted >= 65536 {
                    break;
                }
            }
        }
        Ok(())
    }
    pub fn wait(&self, lease: &OwnedFd, active: bool) -> io::Result<usize> {
        #[cfg(not(target_os = "macos"))]
        use rustix::event::{PollFd, poll};
        use rustix::{
            event::{PollFlags, Timespec},
            fd::AsFd,
        };
        let mut fds = Vec::with_capacity(6);
        let mut watch = |fd, flag| {
            #[cfg(target_os = "macos")]
            fds.push((fd, flag));
            #[cfg(not(target_os = "macos"))]
            fds.push(PollFd::from_borrowed_fd(fd, flag));
        };
        watch(lease.as_fd(), PollFlags::IN);
        watch(self.control.as_ref().unwrap().as_fd(), PollFlags::IN);
        if active && self.foreground()? {
            if self.output.len() < 65536 && !(cfg!(target_os = "macos") && self.eof) {
                watch(self.master.as_fd(), PollFlags::IN);
            }
            if !self.output.is_empty() {
                watch(self.state.physical.as_fd(), PollFlags::OUT);
            }
            if self.result_bytes.is_empty() {
                if !cfg!(target_os = "macos") || self.input.len() < 65536 {
                    watch(self.state.physical.as_fd(), PollFlags::IN);
                }
                if !self.input.is_empty() {
                    watch(self.master.as_fd(), PollFlags::OUT);
                }
            }
        }
        let timeout = Timespec {
            tv_sec: 0,
            tv_nsec: 5_000_000,
        };
        #[cfg(target_os = "macos")]
        let ready = {
            use rustix::event::{FdSetElement, fd_set_insert, fd_set_num_elements, select};
            // Darwin poll can reject the /dev/tty alias even when fd 0 and 1
            // also refer to it. select forwards readiness to the underlying tty.
            let nfds = fds.iter().map(|(fd, _)| fd.as_raw_fd()).max().unwrap() + 1;
            let len = fd_set_num_elements(fds.len(), nfds);
            let mut read = vec![FdSetElement::default(); len];
            let mut write = vec![FdSetElement::default(); len];
            for (fd, flag) in fds {
                fd_set_insert(
                    if flag == PollFlags::IN {
                        &mut read
                    } else {
                        &mut write
                    },
                    fd.as_raw_fd(),
                );
            }
            // SAFETY: The sets are sized for the highest borrowed fd plus one,
            // and Terminal and its lease keep each registered descriptor open.
            unsafe {
                select(
                    nfds,
                    Some(&mut read),
                    Some(&mut write),
                    None,
                    Some(&timeout),
                )
            }
            .map(|count| count as usize)
        };
        #[cfg(not(target_os = "macos"))]
        let ready = poll(&mut fds, Some(&timeout));
        match ready {
            Ok(ready) => Ok(ready),
            Err(Errno::INTR) => Ok(0),
            Err(error) => Err(error.into()),
        }
    }
    pub fn pause_requested(&mut self) -> bool {
        std::mem::take(&mut self.pause)
    }
    pub fn drained(&self) -> bool {
        self.eof && self.output.is_empty()
    }
    pub fn restore(&mut self) -> io::Result<()> {
        if self.raw {
            self.state.restore()?;
            // Restore (or relinquish after kernel denial) before clearing the obligation.
            if publish_terminal(&self.notice, b"D")? {
                self.raw = false;
            } else {
                return Err(io::Error::other("terminal release publication would block"));
            }
        }
        Ok(())
    }
}
impl Drop for Terminal {
    fn drop(&mut self) {
        let _ = self.restore();
    }
}
fn read_buffer(fd: &OwnedFd, target: &mut Vec<u8>, pty: bool) -> io::Result<(bool, usize)> {
    if target.len() >= 65536 {
        return Ok((false, 0));
    }
    let mut bytes = [0; 4096];
    let size = bytes.len().min(65536 - target.len());
    match rio::read(fd, &mut bytes[..size]) {
        Ok(0) if pty => Ok((true, 0)),
        Ok(0) => Err(io::Error::other("terminal input ended")),
        Ok(count) => {
            target.extend_from_slice(&bytes[..count]);
            Ok((false, count))
        }
        Err(Errno::IO) if pty => Ok((true, 0)),
        Err(Errno::AGAIN | Errno::INTR) => Ok((false, 0)),
        Err(error) => Err(error.into()),
    }
}
fn write_buffer(fd: &OwnedFd, source: &mut Vec<u8>) -> io::Result<usize> {
    if !source.is_empty() {
        match rio::write(fd, source) {
            Ok(count) => {
                source.drain(..count);
                return Ok(count);
            }
            Err(Errno::AGAIN | Errno::INTR) => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(0)
}

pub fn exec(args: &[OsString]) -> io::Result<u8> {
    let [raw, control, deadline, command, rest @ ..] = args else {
        return Err(io::Error::other("invalid terminal bootstrap"));
    };
    let raw = raw
        .to_str()
        .and_then(|v| v.parse::<i32>().ok())
        .filter(|v| *v > 2)
        .ok_or_else(|| io::Error::other("invalid terminal endpoint"))?;
    let control_raw = control
        .to_str()
        .and_then(|v| v.parse::<i32>().ok())
        .filter(|v| *v > 2 && *v != raw)
        .ok_or_else(|| io::Error::other("invalid terminal control endpoint"))?;
    let control_fd = unsafe { BorrowedFd::borrow_raw(control_raw) };
    if rustix::net::sockopt::socket_type(control_fd)? != rustix::net::SocketType::STREAM
        || rustix::net::getsockname(control_fd)?.address_family()
            != rustix::net::AddressFamily::UNIX
    {
        return Err(io::Error::other("invalid terminal control transport"));
    }
    rio::fcntl_setfd(control_fd, FdFlags::CLOEXEC)?;
    let control = unsafe { std::os::unix::net::UnixStream::from_raw_fd(control_raw) };
    control.set_nonblocking(true)?;
    let deadline = deadline
        .to_str()
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|v| *v > 0)
        .map(std::time::Duration::from_millis)
        .ok_or_else(|| io::Error::other("invalid terminal drain deadline"))?;
    let fd = unsafe { BorrowedFd::borrow_raw(raw) };
    termios::tcgetattr(fd)?;
    let stderr = unsafe { BorrowedFd::borrow_raw(2) };
    let stdout = unsafe { BorrowedFd::borrow_raw(1) };
    let redirected =
        !termios::isatty(stderr) || fs::fstat(stderr)?.st_rdev != fs::fstat(stdout)?.st_rdev;
    let saved_stderr = if redirected {
        Some(rio::fcntl_dupfd_cloexec(stderr, 3)?)
    } else {
        None
    };
    pty::login_tty(unsafe { OwnedFd::from_raw_fd(raw) })?;
    if let Some(stderr) = saved_stderr {
        rustix::stdio::dup2_stderr(stderr)?;
    }
    run_keeper(control, deadline, command, rest)
}

fn reset_payload_signals() -> io::Result<()> {
    // Native handlers/masks and shell-ignored job-control dispositions must not reach payload.
    unsafe {
        let mut empty = std::mem::zeroed();
        libc::sigemptyset(&mut empty);
        if libc::sigprocmask(libc::SIG_SETMASK, &empty, std::ptr::null_mut()) != 0 {
            return Err(io::Error::last_os_error());
        }
        for signal in [libc::SIGTTIN, libc::SIGTTOU, libc::SIGTSTP, libc::SIGPIPE] {
            libc::signal(signal, libc::SIG_DFL);
        }
    }
    Ok(())
}

pub fn exec_ready(args: &[OsString]) -> io::Result<u8> {
    let [grant, command, rest @ ..] = args else {
        return Err(io::Error::other("invalid terminal launch invocation"));
    };
    let grant = crate::owner::inherited_fd(grant, OFlags::RDONLY)?;
    let expected = std::env::var("PROCWARD_OWNER_PID")
        .ok()
        .and_then(|v| v.parse::<i32>().ok())
        .filter(|pid| *pid > 0)
        .and_then(process::Pid::from_raw)
        .ok_or_else(|| io::Error::other("invalid terminal launch parent"))?;
    loop {
        let mut byte = [0];
        match rio::read(&grant, &mut byte) {
            Ok(1) if byte[0] == b'R' => break,
            Err(Errno::AGAIN | Errno::INTR) => {
                std::thread::sleep(std::time::Duration::from_millis(1))
            }
            _ => return Err(io::Error::other("terminal launch permission ended")),
        }
    }
    if process::getppid() != Some(expected) {
        return Err(io::Error::other("terminal launch parent lost"));
    }
    drop(grant);
    // The payload joins the owned workload group before it can run or fork.
    #[cfg(target_os = "linux")]
    crate::cgroup::join()?;
    reset_payload_signals()?;
    let result = exec_payload(command, rest);
    unsafe {
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
    }
    result
}

pub(crate) fn exec_payload(command: &OsStr, args: &[OsString]) -> io::Result<u8> {
    let cstring = |v: &OsStr| {
        CString::new(v.as_bytes()).map_err(|_| io::Error::other("NUL in command/environment"))
    };
    let argv: Vec<CString> = std::iter::once(command)
        .chain(args.iter().map(OsString::as_os_str))
        .map(cstring)
        .collect::<io::Result<_>>()?;
    let env: Vec<CString> = std::env::vars_os()
        // The private workload group handle never reaches the payload.
        .filter(|(key, _)| key != "PROCWARD_PRIVATE_CGROUP")
        .map(|(key, value)| {
            let mut pair = key;
            pair.push("=");
            pair.push(value);
            cstring(&pair)
        })
        .collect::<io::Result<_>>()?;
    let pointers = |strings: &[CString]| {
        strings
            .iter()
            .map(|v| v.as_ptr())
            .chain([std::ptr::null()])
            .collect::<Vec<_>>()
    };
    let argv_ptr = pointers(&argv);
    let env_ptr = pointers(&env);
    let paths = if command.as_bytes().contains(&b'/') {
        vec![std::path::PathBuf::from(command)]
    } else {
        std::env::split_paths(
            &std::env::var_os("PATH").unwrap_or_else(|| OsString::from("/bin:/usr/bin")),
        )
        .map(|dir| dir.join(command))
        .collect()
    };
    let mut denied = false;
    for path in paths {
        // execve (not execvp) preserves the no-ENOEXEC-shell-fallback contract on every Unix.
        unsafe {
            libc::execve(
                cstring(path.as_os_str())?.as_ptr(),
                argv_ptr.as_ptr(),
                env_ptr.as_ptr(),
            );
        }
        let error = io::Error::last_os_error();
        match error.raw_os_error() {
            Some(libc::ENOENT | libc::ENOTDIR) => {}
            Some(libc::EACCES) => denied = true,
            _ => return Err(error),
        }
    }
    Err(io::Error::from_raw_os_error(if denied {
        libc::EACCES
    } else {
        libc::ENOENT
    }))
}

fn run_keeper(
    mut control: std::os::unix::net::UnixStream,
    deadline: std::time::Duration,
    command: &OsStr,
    args: &[OsString],
) -> io::Result<u8> {
    use process_wrap::std::{CommandWrap, ProcessGroup};
    use signal_hook::{
        consts::{SIGCHLD, SIGHUP, SIGINT, SIGTERM, SIGTTIN, SIGTTOU},
        iterator::Signals,
    };
    use std::{
        io::{Read, Write},
        os::unix::process::ExitStatusExt,
        time::Instant,
    };
    let mut signals = Signals::new([SIGCHLD, SIGHUP, SIGINT, SIGTERM, SIGTTIN, SIGTTOU])?;
    let (grant_read, grant_write) = crate::owner::pipe()?;
    let raw = grant_read.as_raw_fd();
    let mut handoff = crate::contract::Handoff::new()?;
    let mut payload = Command::new(std::env::current_exe()?);
    payload
        .arg("__terminal_exec")
        .arg(raw.to_string())
        .arg(command)
        .args(args);
    crate::contract::clear(&mut payload);
    payload.envs(handoff.environment()?);
    unsafe {
        payload.pre_exec(move || {
            let _keep_grant = &grant_read;
            rio::fcntl_setfd(BorrowedFd::borrow_raw(raw), FdFlags::empty())?;
            Ok(())
        });
    }
    let mut child = CommandWrap::from(payload)
        .wrap(ProcessGroup::leader())
        .spawn()?;
    let primary = process::Pid::from_raw(child.id() as i32).unwrap();
    termios::tcsetpgrp(unsafe { BorrowedFd::borrow_raw(0) }, primary)?;
    handoff.ready(child.id())?;
    let mut byte = [0];
    match control.read(&mut byte) {
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
        _ => return Err(io::Error::other("terminal relay lost before launch grant")),
    }
    if signals
        .pending()
        .any(|signal| matches!(signal, SIGHUP | SIGINT | SIGTERM))
    {
        return Err(io::Error::other("terminal launch cancelled"));
    }
    rio::write(&grant_write, b"R")?;
    drop(grant_write);
    let mut result = None;
    let mut closing = false;
    let mut started: Option<Instant> = None;
    loop {
        if result.is_none()
            && let Some(status) = child.inner_mut().try_wait()?
        {
            let code = status
                .code()
                .or_else(|| status.signal().map(|v| 128 + v))
                .ok_or_else(|| io::Error::other("terminal primary result missing"))?
                as u8;
            control.write_all(&[b'X', code])?;
            result = Some(code);
            started.get_or_insert_with(Instant::now);
        }
        let request = signals
            .pending()
            .find(|signal| matches!(*signal, SIGHUP | SIGINT | SIGTERM));
        let mut drained = false;
        let relay_alive = match control.read(&mut byte) {
            Ok(0) => false,
            Ok(1) if byte[0] == b'D' && result.is_some() => {
                drained = true;
                true
            }
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                ) =>
            {
                true
            }
            Err(error) => return Err(error),
            _ => return Err(io::Error::other("invalid terminal drain acknowledgement")),
        };
        if !closing && (!relay_alive || request.is_some()) {
            closing = true;
            started.get_or_insert_with(Instant::now);
            handoff.owner_lost()?;
            if result.is_none() {
                let mut forward = Vec::new();
                if let Some(signal) = request.filter(|v| *v != SIGTERM) {
                    forward.push(process::Signal::from_named_raw(signal).unwrap());
                }
                forward.extend([process::Signal::TERM, process::Signal::CONT]);
                for signal in forward {
                    match process::kill_process_group(primary, signal) {
                        Ok(()) | Err(Errno::SRCH) => {}
                        Err(error) => return Err(error.into()),
                    }
                }
            }
        }
        if let Some(code) = result
            && (drained || closing)
        {
            return Ok(code);
        }
        if started.is_some_and(|start| start.elapsed() >= deadline) {
            return Err(io::Error::other("terminal drain deadline expired"));
        }
        if relay_alive {
            let mut readiness = [rustix::event::PollFd::new(
                &control,
                rustix::event::PollFlags::IN,
            )];
            match rustix::event::poll(
                &mut readiness,
                Some(&rustix::event::Timespec {
                    tv_sec: 0,
                    tv_nsec: 2_000_000,
                }),
            ) {
                Ok(_) | Err(Errno::INTR) => {}
                Err(error) => return Err(error.into()),
            }
        } else {
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
    }
}

pub(crate) fn interrupt_job_control() -> io::Result<()> {
    // signal-hook uses SA_RESTART; tty authority denial must return to ownership checks.
    unsafe {
        for signal in [libc::SIGTTIN, libc::SIGTTOU] {
            let mut action = std::mem::zeroed();
            if libc::sigaction(signal, std::ptr::null(), &mut action) != 0 {
                return Err(io::Error::last_os_error());
            }
            action.sa_flags &= !libc::SA_RESTART;
            if libc::sigaction(signal, &action, std::ptr::null_mut()) != 0 {
                return Err(io::Error::last_os_error());
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        process::Stdio,
        thread,
        time::{Duration, Instant},
    };

    // libc openpty implementations may use ptsname's shared static buffer.
    // Keep these PTY allocations apart so each slave belongs to its master.
    static PTY_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn acquisition_record_round_trips_all_terminal_settings() {
        let _guard = PTY_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let pty = pty::openpty(None, None).unwrap();
        let mut saved = termios::tcgetattr(&pty.user).unwrap();
        saved.local_modes ^= termios::LocalModes::ECHO;
        saved.special_codes[termios::SpecialCodeIndex::VINTR] = 7;
        saved.set_input_speed(9600).unwrap();
        saved.set_output_speed(19200).unwrap();
        let bytes = snapshot_record(&saved);
        assert!(bytes.len() <= 512, "record must fit minimum POSIX PIPE_BUF");
        let received = saved_from_record(&bytes).unwrap();
        assert_eq!(format!("{received:?}"), format!("{saved:?}"));
        assert!(saved_from_record(&bytes[..bytes.len() - 1]).is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn darwin_idle_terminal_waits_for_input() {
        const TEST: &str = "terminal::tests::darwin_idle_terminal_waits_for_input";
        const PROBE: &str = "PROCWARD_TEST_DARWIN_IDLE_TTY";
        let _guard = PTY_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(mode) = std::env::var_os(PROBE) {
            use std::io::Write;

            let tty = unsafe { BorrowedFd::borrow_raw(0) };
            pty::login_tty(rio::fcntl_dupfd_cloexec(tty, 3).unwrap()).unwrap();
            if mode == "alias" {
                let alias = SavedTerminal::open().unwrap();
                rustix::stdio::dup2_stdin(&alias.physical).unwrap();
                rustix::stdio::dup2_stdout(&alias.physical).unwrap();
            }
            let (lease, _lease_peer) = crate::owner::pipe().unwrap();
            let (_notice_reader, notice) = crate::owner::pipe().unwrap();
            let mut terminal = Terminal::open(&notice).unwrap().unwrap();
            let (control, _control_peer) = std::os::unix::net::UnixStream::pair().unwrap();
            terminal.control = Some(control);
            terminal.pump().unwrap();
            assert!(terminal.foreground().unwrap());
            let mut stdout = std::io::stdout().lock();
            stdout.write_all(b"IDLE-TTY-READY\n").unwrap();
            stdout.flush().unwrap();
            let wakeups: usize = (0..5).map(|_| terminal.wait(&lease, true).unwrap()).sum();
            assert_eq!(wakeups, 0, "idle PTY reported readiness with no I/O");
            stdout.write_all(b"SEND-TTY-INPUT\n").unwrap();
            stdout.flush().unwrap();
            let deadline = Instant::now() + Duration::from_secs(4);
            loop {
                assert!(
                    Instant::now() < deadline,
                    "tagged input did not wake the relay"
                );
                if terminal.wait(&lease, true).unwrap() > 0 {
                    terminal.pump().unwrap();
                    assert_eq!(
                        rio::ioctl_fionread(terminal.user.as_ref().unwrap()).unwrap(),
                        8
                    );
                    let mut reply = [0; 8];
                    assert_eq!(
                        rio::read(terminal.user.as_ref().unwrap(), &mut reply),
                        Ok(8)
                    );
                    assert_eq!(&reply, b"tty-tag\n");
                    break;
                }
            }
            return;
        }

        for mode in ["direct", "alias"] {
            let pty = pty::openpty(None, None).unwrap();
            fs::fcntl_setfl(&pty.controller, OFlags::NONBLOCK).unwrap();
            let mut host = Command::new(std::env::current_exe().unwrap())
                .args(["--exact", TEST, "--nocapture"])
                .env(PROBE, mode)
                .stdin(Stdio::from(pty.user))
                .stdout(Stdio::null())
                .spawn()
                .unwrap();
            let mut transcript = Vec::new();
            let mut sent_input = false;
            let deadline = Instant::now() + Duration::from_secs(8);
            let status = loop {
                read_buffer(&pty.controller, &mut transcript, true).unwrap();
                if !sent_input && transcript.windows(14).any(|w| w == b"SEND-TTY-INPUT") {
                    rio::write(&pty.controller, b"tty-tag\n").unwrap();
                    sent_input = true;
                }
                if let Some(status) = host.try_wait().unwrap() {
                    break Some(status);
                }
                if Instant::now() >= deadline {
                    host.kill().unwrap();
                    host.wait().unwrap();
                    break None;
                }
                thread::sleep(Duration::from_millis(2));
            };
            assert!(
                sent_input && status.is_some_and(|status| status.success()),
                "idle Darwin PTY regression ({mode}): {status:?}; transcript={}",
                String::from_utf8_lossy(&transcript)
            );
        }
    }

    #[test]
    fn background_read_after_foreground_reclaim_returns_to_cleanup() {
        #[cfg(target_os = "macos")]
        let _process_guard = crate::owner::tests::PROCESS_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let _guard = PTY_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if std::env::var_os("PROCWARD_READ_RACE").is_some() {
            pty::login_tty(
                rio::fcntl_dupfd_cloexec(unsafe { BorrowedFd::borrow_raw(0) }, 3).unwrap(),
            )
            .unwrap();
            let _signals =
                signal_hook::iterator::Signals::new([libc::SIGTTIN, libc::SIGTTOU]).unwrap();
            interrupt_job_control().unwrap();
            let (go_read, go_write) = crate::owner::pipe().unwrap();
            let (ready_read, ready_write) = crate::owner::pipe().unwrap();
            let tty = unsafe { BorrowedFd::borrow_raw(0) };
            let child = unsafe { libc::fork() };
            assert!(child >= 0);
            if child == 0 {
                // Only async-signal-safe calls after fork. One thread receives the tty signal,
                // matching the real relay rather than libtest's process-directed signal routing.
                unsafe {
                    if libc::setpgid(0, 0) != 0 {
                        libc::_exit(10);
                    }
                    let mut token = [0];
                    let receive = || {
                        let mut token = [0];
                        while rio::read(&go_read, &mut token) != Ok(1) {
                            libc::sched_yield();
                        }
                        token[0]
                    };
                    let _ = libc::write(ready_write.as_raw_fd(), b"R".as_ptr().cast(), 1);
                    if receive() != b'F' || libc::tcgetpgrp(0) != libc::getpgrp() {
                        libc::_exit(11);
                    }
                    let _ = libc::write(ready_write.as_raw_fd(), b"F".as_ptr().cast(), 1);
                    if receive() != b'B' {
                        libc::_exit(12);
                    }
                    let result = rio::read(tty, &mut token);
                    if result != Err(Errno::INTR) {
                        libc::_exit(13);
                    }
                    for signal in [libc::SIGTTIN, libc::SIGTTOU] {
                        let mut action = std::mem::zeroed::<libc::sigaction>();
                        if libc::sigaction(signal, std::ptr::null(), &mut action) != 0
                            || action.sa_flags & libc::SA_RESTART != 0
                        {
                            libc::_exit(14);
                        }
                    }
                    libc::_exit(0);
                }
            }
            struct Reader(Option<process::Pid>);
            impl Drop for Reader {
                fn drop(&mut self) {
                    if let Some(pid) = self.0 {
                        let _ = process::kill_process(pid, process::Signal::KILL);
                        let _ = process::waitpid(Some(pid), process::WaitOptions::empty());
                    }
                }
            }
            let pid = process::Pid::from_raw(child).unwrap();
            let mut reader = Reader(Some(pid));
            // Shell fixture alone may reclaim while in background; reader keeps caught TTOU.
            unsafe {
                libc::signal(libc::SIGTTOU, libc::SIG_IGN);
            }
            let deadline = Instant::now() + Duration::from_secs(2);
            let receive = || {
                let mut byte = [0];
                while rio::read(&ready_read, &mut byte) != Ok(1) {
                    assert!(Instant::now() < deadline, "reader phase handshake deadline");
                    thread::sleep(Duration::from_millis(1));
                }
                byte[0]
            };
            assert_eq!(receive(), b'R');
            termios::tcsetpgrp(tty, pid).unwrap();
            rio::write(&go_write, b"F").unwrap();
            assert_eq!(receive(), b'F');
            termios::tcsetpgrp(tty, process::getpgrp()).unwrap();
            rio::write(&go_write, b"B").unwrap();
            let status = loop {
                if let Some((_, status)) =
                    process::waitpid(Some(pid), process::WaitOptions::NOHANG).unwrap()
                {
                    reader.0 = None;
                    break status;
                }
                assert!(
                    Instant::now() < deadline,
                    "background read did not return after foreground reclaim"
                );
                thread::sleep(Duration::from_millis(1));
            };
            assert_eq!(
                status.exit_status(),
                Some(0),
                "background read must return EINTR: {status:?}"
            );
            return;
        }
        let pty = pty::openpty(None, None).unwrap();
        let mut host = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "terminal::tests::background_read_after_foreground_reclaim_returns_to_cleanup",
                "--nocapture",
            ])
            .env("PROCWARD_READ_RACE", "1")
            .stdin(Stdio::from(pty.user))
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(8);
        let status = loop {
            if let Some(status) = host.try_wait().unwrap() {
                break Some(status);
            }
            if Instant::now() >= deadline {
                break None;
            }
            thread::sleep(Duration::from_millis(2));
        };
        if status.is_none() {
            host.kill().unwrap();
            host.wait().unwrap();
        }
        fs::fcntl_setfl(&pty.controller, OFlags::NONBLOCK).unwrap();
        let mut transcript = Vec::new();
        let _ = read_buffer(&pty.controller, &mut transcript, true);
        assert!(
            status.is_some_and(|status| status.success()),
            "foreground reclaim read regression: {status:?}; transcript={}",
            String::from_utf8_lossy(&transcript)
        );
    }
}
