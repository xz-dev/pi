// SPDX-License-Identifier: BSD-3-Clause
use crate::windows_wait::DescendantWaits;
use process_wrap::tokio::{ChildWrapper, CommandWrap, JobObject, KillOnDrop};
use std::{
    ffi::{OsStr, OsString},
    io,
    time::Duration,
};

use std::sync::atomic::{AtomicBool, Ordering};
use windows_sys::Win32::System::Console::{CTRL_BREAK_EVENT, CTRL_C_EVENT, SetConsoleCtrlHandler};
static CLOSING: AtomicBool = AtomicBool::new(false);
unsafe extern "system" fn console_control(event: u32) -> i32 {
    if event != CTRL_C_EVENT && event != CTRL_BREAK_EVENT {
        CLOSING.store(true, Ordering::SeqCst);
    }
    // The console delivers C/Break to the payload itself; forwarding would duplicate it.
    1
}

const POLL_INTERVAL: Duration = Duration::from_millis(5);

fn cleanup_timeout() -> io::Error {
    io::Error::other("Job completion deadline expired")
}

fn terminate_job(
    child: &mut dyn ChildWrapper,
    primary: u32,
    deadline: tokio::time::Instant,
) -> io::Result<DescendantWaits> {
    let waits = DescendantWaits::capture(child, primary, deadline);
    // Individual confirmation is optional; Job termination must still be attempted.
    child.start_kill()?;
    Ok(waits)
}

pub fn run(
    command: &OsStr,
    args: &[OsString],
    config: crate::config::Config,
    retain_descendants: bool,
    mut task: Option<&mut crate::task::Task>,
) -> io::Result<u32> {
    if unsafe { SetConsoleCtrlHandler(Some(console_control), 1) } == 0 {
        let error = io::Error::last_os_error();
        if error.raw_os_error() != Some(windows_sys::Win32::Foundation::ERROR_INVALID_HANDLE as i32)
        {
            return Err(error);
        }
    }
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let result = runtime.block_on(async {
        let mut handoff = crate::contract::Handoff::new()?;
        let mut command = tokio::process::Command::new(command);
        command.args(args);
        crate::contract::clear(command.as_std_mut());
        command.envs(handoff.environment()?);
        let mut child = CommandWrap::from(command)
            .wrap(KillOnDrop)
            .wrap(JobObject)
            .spawn()?;
        let primary = child
            .id()
            .ok_or_else(|| io::Error::other("primary PID missing"))?;
        let ready = handoff.ready(primary);
        let mut cleanup = None;
        // JobObject::wait waits for the entire Job; observe only its immediate inner primary first.
        let status = loop {
            if cleanup.is_none()
                && (CLOSING.load(Ordering::SeqCst) || task.as_mut().is_some_and(|task| task.poll()))
            {
                let deadline = tokio::time::Instant::now() + config.deadline;
                let _ = handoff.owner_lost();
                cleanup = Some((deadline, terminate_job(child.as_mut(), primary, deadline)?));
            }
            let now = tokio::time::Instant::now();
            let next_poll = if let Some((deadline, _)) = &cleanup {
                if now >= *deadline {
                    return Err(cleanup_timeout());
                }
                (now + POLL_INTERVAL).min(*deadline)
            } else {
                now + POLL_INTERVAL
            };
            if let Some(status) = child.inner_mut().try_wait()? {
                if let Some(task) = &mut task {
                    task.primary(status.code().expect("native process status") as u32)?;
                }
                break status;
            }
            tokio::time::sleep_until(next_poll).await;
        };
        if retain_descendants && cleanup.is_none() {
            loop {
                if CLOSING.load(Ordering::SeqCst) || task.as_mut().is_some_and(|task| task.poll()) {
                    break;
                }
                // Job accounting includes still-active descendants, not just the primary.
                // Keep polling control while the retained Job runs naturally.
                if child.try_wait()?.is_some() {
                    ready?;
                    return Ok(status.code().expect("native process status") as u32);
                }
                tokio::time::sleep(POLL_INTERVAL).await;
            }
        }
        let (deadline, mut waits) = match cleanup {
            Some(cleanup) => cleanup,
            None => {
                let deadline = tokio::time::Instant::now() + config.deadline;
                (deadline, terminate_job(child.as_mut(), primary, deadline)?)
            }
        };
        if tokio::time::Instant::now() >= deadline {
            return Err(cleanup_timeout());
        }
        let completion = tokio::time::timeout_at(deadline, async {
            child.wait().await?;
            waits.wait().await
        })
        .await;
        completion.map_err(|_| cleanup_timeout())??;
        // Tokio polls the wrapped future first, so two ready futures favor completion.
        if tokio::time::Instant::now() >= deadline {
            return Err(cleanup_timeout());
        }
        waits.debug_report();
        ready?;
        Ok(status
            .code()
            .expect("Windows process has a native exit code") as u32)
    });
    // A timed-out completion-port blocking task must not make runtime destruction unbounded.
    runtime.shutdown_timeout(Duration::from_millis(50));
    result
}
