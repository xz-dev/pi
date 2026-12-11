// SPDX-License-Identifier: BSD-3-Clause
use rustix::{
    io::{Errno, Result},
    process::{KillResult, Pid, Signal},
};

// FreeBSD <sys/procctl.h>: buffer for PROC_REAP_KILL.
#[repr(C)]
struct ReaperKill {
    signal: libc::c_int,
    flags: libc::c_uint,
    subtree: libc::pid_t,
    killed: libc::c_uint,
    first_failed: libc::pid_t,
    reserved: [libc::c_uint; 15],
}

pub fn signal_reaper_domain(signal: Signal) -> Result<KillResult> {
    let mut request = ReaperKill {
        signal: signal.as_raw(),
        flags: 0,
        subtree: 0,
        killed: 0,
        first_failed: -1,
        reserved: [0; 15],
    };
    // SAFETY: The request is writable and matches the FreeBSD procctl ABI.
    // P_PID/0 targets the current reaper; flags=0 selects its entire domain.
    if unsafe {
        libc::procctl(
            libc::P_PID,
            0,
            libc::PROC_REAP_KILL,
            std::ptr::from_mut(&mut request).cast(),
        )
    } == -1
    {
        return Err(Errno::from_io_error(&std::io::Error::last_os_error())
            .expect("procctl failure must set errno"));
    }
    // rustix 1.1.6 treats FreeBSD's -1 success sentinel as a PID.
    Ok(KillResult {
        killed: request.killed as usize,
        first_failed: if request.first_failed > 0 {
            Pid::from_raw(request.first_failed)
        } else {
            None
        },
    })
}
