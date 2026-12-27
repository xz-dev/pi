// SPDX-License-Identifier: BSD-3-Clause
use crate::{
    config::Config,
    inventory::{Inventory, children},
    policy::{Phase, Policy},
};
use process_wrap::std::{CommandWrap, ProcessGroup};
use rustix::{
    io::Errno,
    process::{self, Pid, WaitId, WaitIdOptions, WaitOptions},
};
use signal_hook::{
    consts::{SIGCHLD, SIGHUP, SIGINT, SIGTERM},
    iterator::Signals,
};
use std::{
    ffi::{OsStr, OsString},
    io,
    process::Command,
    thread,
    time::Duration,
};

pub fn acquire() -> io::Result<()> {
    #[cfg(target_os = "linux")]
    process::set_child_subreaper(Some(Pid::INIT))?;
    #[cfg(target_os = "freebsd")]
    {
        process::set_reaper_status(true)?;
        if !process::get_reaper_status(None)?
            .flags
            .contains(process::ReaperStatusFlags::OWNED)
        {
            return Err(io::Error::other("required FreeBSD reaper was not acquired"));
        }
    }
    Ok(())
}

pub fn run_owned(
    command: &OsStr,
    args: &[OsString],
    lease: &rustix::fd::OwnedFd,
    notice: &rustix::fd::OwnedFd,
    config: Config,
    retain_descendants: bool,
) -> io::Result<u8> {
    acquire()?;
    #[cfg(target_os = "linux")]
    let scope = crate::cgroup::Scope::inherited()?;
    let mut terminal =
        if std::env::var_os("PROCWARD_PRIVATE_TASK").as_deref() == Some(OsStr::new("1")) {
            None
        } else {
            crate::terminal::Terminal::open(notice)?
        };
    let mut signals = Signals::new([
        SIGCHLD,
        SIGHUP,
        SIGINT,
        SIGTERM,
        signal_hook::consts::SIGTTIN,
        signal_hook::consts::SIGTTOU,
        signal_hook::consts::SIGTSTP,
        signal_hook::consts::SIGCONT,
    ])?;
    // A background anchor's TOSTOP-denied diagnostic fails once instead of restarting.
    #[cfg(target_os = "linux")]
    crate::terminal::interrupt_job_control()?;
    children()?;
    let mut handoff = if terminal.is_none() {
        Some(crate::contract::Handoff::new()?)
    } else {
        None
    };
    let mut payload = if let Some(terminal) = &mut terminal {
        terminal.command(command, args, config.deadline)?
    } else {
        let mut payload = Command::new(command);
        payload.args(args);
        #[cfg(target_os = "linux")]
        if scope.is_some() {
            // A trusted stage joins the group before the untrusted command can fork.
            payload = Command::new(std::env::current_exe()?);
            payload.arg("__cgroup_exec").arg(command).args(args);
        }
        payload
    };
    #[cfg(target_os = "linux")]
    {
        payload.env_remove(crate::cgroup::ENV);
        if let Some(scope) = &scope {
            scope.pass(&mut payload);
        }
    }
    crate::contract::clear(&mut payload);
    payload.env_remove("PROCWARD_PRIVATE_TASK");
    payload.env_remove("PROCWARD_PRIVATE_RETAIN_DESCENDANTS");
    if let Some(handoff) = &handoff {
        payload.envs(handoff.environment()?);
    }
    if !crate::owner::alive(lease)? {
        return Err(io::Error::other(
            "owner lost before payload launch permission",
        ));
    }
    // No pre_exec on the untrusted command: libc execvp adds an ENOEXEC shell fallback.
    let child = if terminal.is_some() {
        CommandWrap::from(payload).spawn()?
    } else {
        CommandWrap::from(payload)
            .wrap(ProcessGroup::leader())
            .spawn()?
    };
    let primary = Pid::from_raw(child.id() as i32).expect("spawn returned a positive PID");
    let ready = handoff
        .as_mut()
        .map_or(Ok(()), |handoff| handoff.ready(child.id()));
    let mut inventory = Inventory::new();
    #[cfg(target_os = "macos")]
    if terminal.is_none() {
        inventory.pin_task_group(primary);
    }
    #[cfg(target_os = "linux")]
    if let Some(scope) = scope {
        inventory.own(scope);
    }
    inventory.progress().publish_to(notice)?;
    let mut result = None;
    let mut requested = None;
    let mut owner_lost = false;
    let mut paused = false;
    let mut waiting_resume = false;
    #[cfg(target_os = "macos")]
    let mut wakeups = crate::inventory::Wakeups::new(terminal.is_none());
    let observed = (|| -> io::Result<()> {
        loop {
            if !paused && let Some(terminal) = &mut terminal {
                terminal.pump()?;
            }
            #[cfg(target_os = "macos")]
            wakeups.refresh(&mut inventory, false)?;
            #[cfg(not(target_os = "macos"))]
            inventory.refresh()?;
            let (alive, acknowledged) = crate::owner::lease_state(lease)?;
            if acknowledged {
                waiting_resume = false;
            }
            if !alive {
                owner_lost = true;
                return Ok(());
            }
            if let Some(terminal) = &mut terminal
                && let Some(code) = terminal.result()?
            {
                result = Some(code);
                let _ = rustix::io::write(notice, &[b'X', code]);
                return Ok(());
            }
            if result.is_none() {
                match process::waitid(
                    WaitId::Pid(primary),
                    WaitIdOptions::EXITED | WaitIdOptions::NOHANG | WaitIdOptions::NOWAIT,
                ) {
                    Ok(Some(status)) => {
                        if let Some(code) = status
                            .exit_status()
                            .or_else(|| status.terminating_signal().map(|signal| 128 + signal))
                        {
                            result = Some(code as u8);
                            let _ = rustix::io::write(notice, &[b'X', code as u8]);
                            if !retain_descendants {
                                return Ok(());
                            }
                        } else if status.raw_code() != 0
                            && !status.stopped()
                            && !status.continued()
                            && !status.trapped()
                        {
                            // Darwin can report an empty/nonterminal WNOHANG notification.
                            return Err(io::Error::other(format!(
                                "unexpected waitid code {}",
                                status.raw_code()
                            )));
                        }
                    }
                    Ok(None) | Err(Errno::INTR) => {}
                    Err(error) => return Err(error.into()),
                }
            }
            // In retained task mode, X ends the command, not its ownership. Reap
            // ready exits without signalling live work; Darwin pins the primary
            // until a post-exit inventory scan finds no remaining work.
            let retained_primary = (result.is_none() || !retain_descendants).then_some(primary);
            reap_adopted(retained_primary, &mut inventory)?;
            if retain_descendants
                && result.is_some()
                && children()?.is_empty()
                && inventory.settled()?
            {
                #[cfg(not(target_os = "macos"))]
                return Ok(());
                #[cfg(target_os = "macos")]
                {
                    // A skipped or event-triggered scan is not completion evidence.
                    inventory.refresh()?;
                    if inventory.settled()? {
                        return Ok(());
                    }
                }
            }
            // Fatal requests select one immutable policy now, even if primary ignores TERM.
            let events: Vec<_> = signals.pending().collect();
            if let Some(signal) = events
                .iter()
                .copied()
                .find(|signal| matches!(*signal, SIGHUP | SIGINT | SIGTERM))
            {
                requested = Some(signal);
                return Ok(());
            }
            if let Some(terminal) = &mut terminal {
                let was_paused = paused;
                let stop =
                    terminal.pause_requested() || events.contains(&signal_hook::consts::SIGTSTP);
                let resume = events.contains(&signal_hook::consts::SIGCONT);
                if resume && paused {
                    inventory.freeze(false)?;
                    paused = false;
                    waiting_resume = true;
                    rustix::io::write(notice, b"R")?;
                }
                if stop && !was_paused {
                    inventory.freeze(true)?;
                    terminal.restore()?;
                    paused = true;
                    waiting_resume = false;
                    if rustix::io::write(notice, b"S")? != 1 {
                        return Err(io::Error::other("incomplete native pause acknowledgement"));
                    }
                }
                if paused {
                    inventory.freeze(true)?;
                } else if waiting_resume {
                    // Own live group anchors identity; repeat until outer acknowledges its STOP returned.
                    process::kill_process_group(process::getpgrp(), process::Signal::CONT)?;
                }
            }
            if let Some(terminal) = &terminal {
                terminal.wait(lease, !paused)?;
            } else {
                #[cfg(target_os = "macos")]
                wakeups.wait();
                #[cfg(not(target_os = "macos"))]
                thread::sleep(Duration::from_millis(5));
            }
        }
    })();
    #[cfg(target_os = "macos")]
    drop(wakeups);
    let policy = Policy::new(config, false);
    let published = crate::owner::publish(notice, policy);
    let primary_released = retain_descendants && result.is_some();
    let notified = if (owner_lost || requested.is_some() || observed.is_err()) && !primary_released
    {
        handoff
            .as_mut()
            .map_or(Ok(()), |handoff| handoff.owner_lost())
    } else {
        Ok(())
    };
    let forwarded = match requested {
        Some(signal) if !primary_released => child.signal(signal),
        _ => Ok(()),
    };
    let mut fatal = observed.is_err() || requested.is_some() || owner_lost;
    let result_sent = result.is_some();
    let cleaned = cleanup(
        &mut inventory,
        (!primary_released).then_some(primary),
        &mut result,
        policy,
        |inventory| {
            if let Some(terminal) = &mut terminal
                && !fatal
            {
                if !crate::owner::alive(lease)?
                    || signals
                        .pending()
                        .any(|signal| matches!(signal, SIGHUP | SIGINT | SIGTERM))
                {
                    fatal = true;
                } else {
                    terminal.drain()?;
                    if inventory.empty_except(primary)? {
                        terminal.release_if_drained()?;
                    }
                    terminal.wait(lease, true)?;
                    return Ok(Some(primary));
                }
            }
            Ok(None)
        },
    );
    if let Err(error) = cleaned {
        // The owner checks this same expired policy after reaping the anchor.
        if CleanupTimeout::get(&error).is_some()
            && !owner_lost
            && crate::owner::owner_will_report(&published, |buf| rustix::io::read(lease, buf))
        {
            return Ok(125);
        }
        return Err(error);
    }
    // Cleanup confirmed the group empty. A lost owner can no longer remove it, so this
    // surviving anchor does; a live owner keeps removal after its own completion check.
    #[cfg(target_os = "linux")]
    if owner_lost || matches!(crate::owner::alive(lease), Ok(false)) {
        inventory.arm_orphan_removal();
    }
    if !result_sent && let Some(code) = result {
        let _ = rustix::io::write(notice, &[b'X', code]);
    }
    if let Some(terminal) = &mut terminal {
        if !fatal {
            terminal.finish_output();
            while !terminal.drained() {
                if !crate::owner::alive(lease)?
                    || signals
                        .pending()
                        .any(|s| matches!(s, SIGHUP | SIGINT | SIGTERM))
                {
                    break;
                }
                terminal.drain()?;
                if !terminal.drained() {
                    terminal.wait(lease, true)?;
                }
            }
        }
        terminal.restore()?;
    }
    if let Err(error) = published
        && (!owner_lost || error.raw_os_error() != Some(Errno::PIPE.raw_os_error()))
    {
        return Err(error);
    }
    ready?;
    notified?;
    forwarded?;
    observed?;
    if owner_lost {
        return Ok(125);
    }
    result.ok_or_else(|| io::Error::other("primary result missing after cleanup"))
}

fn reap_adopted(primary: Option<Pid>, inventory: &mut Inventory) -> io::Result<()> {
    for pid in children()? {
        if Some(pid) != primary {
            #[cfg(target_os = "macos")]
            if !inventory.may_reap(pid)? {
                continue;
            }
            match process::waitpid(Some(pid), WaitOptions::NOHANG) {
                Ok(Some((_, status)))
                    if status.exit_status().is_some() || status.terminating_signal().is_some() =>
                {
                    inventory.forget(pid)
                }
                Ok(Some(_)) | Ok(None) | Err(Errno::INTR) => {}
                Err(error) => return Err(error.into()),
            }
        }
    }
    Ok(())
}

#[derive(Debug)]
pub(crate) struct CleanupTimeout;

impl CleanupTimeout {
    pub(crate) fn get(error: &io::Error) -> Option<&Self> {
        error.get_ref()?.downcast_ref()
    }
}

impl std::fmt::Display for CleanupTimeout {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("cleanup deadline expired: owned children remain")
    }
}

impl std::error::Error for CleanupTimeout {}

pub(crate) fn cleanup(
    inventory: &mut Inventory,
    primary: Option<Pid>,
    result: &mut Option<u8>,
    policy: Policy,
    mut before_advance: impl FnMut(&mut Inventory) -> io::Result<Option<Pid>>,
) -> io::Result<()> {
    // Every Linux walk inside a pass also stops at this original deadline.
    #[cfg(target_os = "linux")]
    inventory.bound(policy);
    'cleanup: loop {
        let phase = policy.phase(crate::policy::now());
        if phase == Phase::Expired {
            return Err(io::Error::other(CleanupTimeout));
        }
        inventory.refresh()?;
        let protected = before_advance(inventory)?;
        inventory.advance(phase, protected)?;
        // Drain ready exits before another tree walk; rescanning for every zombie makes
        // teardown quadratic and can spend the whole deadline after the work already died.
        #[cfg(target_os = "linux")]
        let mut reaped = false;
        loop {
            if policy.phase(crate::policy::now()) == Phase::Expired {
                continue 'cleanup;
            }
            #[cfg(target_os = "macos")]
            let waited = inventory.wait();
            #[cfg(not(target_os = "macos"))]
            let waited = process::wait(WaitOptions::NOHANG).map_err(io::Error::from);
            match waited {
                Ok(Some((pid, status))) => {
                    if let Some(code) = status
                        .exit_status()
                        .or_else(|| status.terminating_signal().map(|signal| 128 + signal))
                    {
                        #[cfg(target_os = "linux")]
                        {
                            reaped = true;
                        }
                        inventory.forget(pid);
                        if Some(pid) == primary {
                            if let Some(expected) =
                                result.filter(|expected| *expected != code as u8)
                            {
                                return Err(io::Error::other(format!(
                                    "terminal keeper result mismatch: expected {expected}, got {code}, phase {phase:?}"
                                )));
                            }
                            *result = Some(code as u8);
                        }
                    } else if !status.stopped() && !status.continued() {
                        return Err(io::Error::other("unexpected nonterminal child wait status"));
                    }
                    continue;
                }
                Err(error) if error.raw_os_error() == Some(Errno::INTR.raw_os_error()) => continue,
                Err(error) if error.raw_os_error() == Some(Errno::CHILD.raw_os_error()) => {
                    // No reapable child is not enough while the owned workload group is populated.
                    #[cfg(target_os = "linux")]
                    if !inventory.settled()? {
                        thread::sleep(Duration::from_millis(5));
                        continue 'cleanup;
                    }
                    #[cfg(target_os = "macos")]
                    if !inventory.is_empty() {
                        thread::sleep(Duration::from_millis(5));
                        continue 'cleanup;
                    }
                    return Ok(());
                }
                Err(error) => return Err(error),
                Ok(None) => break,
            }
        }
        // Fresh adoptions must not pay a fixed delay for each tree generation.
        #[cfg(target_os = "linux")]
        if phase == Phase::Kill && reaped {
            thread::yield_now();
            continue;
        }
        if protected.is_some() {
            thread::yield_now();
        } else {
            thread::sleep(Duration::from_millis(5));
        }
    }
}
