// SPDX-License-Identifier: BSD-3-Clause
use super::{Identity, Inventory, current};
use rustix::{
    event::kqueue::{Event, EventFilter, EventFlags, ProcessEvents, kevent, kqueue},
    fd::OwnedFd,
    io::{self as rio, Errno, FdFlags},
    process::Pid,
};
use std::{
    collections::HashMap,
    io, thread,
    time::{Duration, Instant},
};

const CONTROL_TICK: Duration = Duration::from_millis(5);
const RECONCILE_INTERVAL: Duration = Duration::from_millis(40);
const MAX_WATCHES: usize = 256;

/// Each noninteractive role owns its own queue. Only Inventory authorizes cleanup.
pub(crate) struct Wakeups {
    queue: Option<Queue>,
    next_scan: Option<Instant>,
}

impl Wakeups {
    pub(crate) fn new(noninteractive: bool) -> Self {
        Self {
            queue: if noninteractive {
                Queue::new().ok()
            } else {
                None
            },
            next_scan: None,
        }
    }

    pub(crate) fn refresh(&mut self, inventory: &mut Inventory, cleanup: bool) -> io::Result<()> {
        if cleanup {
            self.queue = None;
            self.next_scan = None;
        }
        let now = Instant::now();
        if self.next_scan.is_some_and(|deadline| now < deadline) {
            return Ok(());
        }
        inventory.refresh()?;
        self.schedule_after_scan(inventory, now);
        Ok(())
    }

    fn schedule_after_scan(&mut self, inventory: &Inventory, now: Instant) {
        self.next_scan = match self.queue.as_mut().map(|q| q.sync(inventory)) {
            Some(Ok(true)) => Some(now + RECONCILE_INTERVAL),
            Some(Ok(false)) | None => None,
            Some(Err(_)) => {
                self.queue = None;
                None
            }
        };
    }

    pub(crate) fn wait(&mut self) {
        let (Some(queue), Some(deadline)) = (&self.queue, self.next_scan) else {
            thread::sleep(CONTROL_TICK);
            return;
        };
        match queue.wait(wait_budget(deadline, Instant::now())) {
            Ok(false) => {}
            Ok(true) | Err(Errno::INTR) => self.next_scan = None,
            Err(_) => {
                self.queue = None;
                self.next_scan = None;
            }
        }
    }
}

fn wait_budget(deadline: Instant, now: Instant) -> Duration {
    CONTROL_TICK.min(deadline.saturating_duration_since(now))
}

struct Queue {
    fd: OwnedFd,
    watched: HashMap<Pid, u64>,
}

impl Queue {
    fn new() -> io::Result<Self> {
        let fd = kqueue()?;
        rio::fcntl_setfd(&fd, FdFlags::CLOEXEC)?;
        Ok(Self {
            fd,
            watched: HashMap::new(),
        })
    }

    fn sync(&mut self, inventory: &Inventory) -> io::Result<bool> {
        if inventory.0.len() > MAX_WATCHES {
            return Err(Errno::NOSPC.into());
        }
        let mut removal_error = None;
        self.watched.retain(|&pid, birth| {
            if inventory
                .0
                .get(&pid)
                .is_some_and(|t| t.identity.birth == *birth)
            {
                return true;
            }
            if let Err(error) = change(&self.fd, pid, EventFlags::DELETE)
                && !matches!(error, Errno::SRCH | Errno::NOENT)
            {
                removal_error = Some(error);
            }
            false
        });
        if let Some(error) = removal_error {
            return Err(error.into());
        }
        let mut covered = !inventory.0.is_empty() && inventory.1.is_empty();
        for (&pid, target) in &inventory.0 {
            let identity = target.identity;
            if self.watched.get(&pid) == Some(&identity.birth) {
                continue;
            }
            // A scan and a PID subscription are not atomic. Scan again at the
            // fast cadence after adding a watch or seeing a disappearing PID.
            covered = false;
            if !still_same(pid, identity)? {
                continue;
            }
            match change(&self.fd, pid, EventFlags::ADD | EventFlags::CLEAR) {
                Ok(()) => {
                    // Keep track even if the PID changed: delete the old
                    // watch when the next inventory reports the new birth.
                    self.watched.insert(pid, identity.birth);
                }
                Err(Errno::SRCH | Errno::NOENT) if !still_same(pid, identity)? => {}
                Err(error) => return Err(error.into()),
            }
        }
        Ok(covered)
    }

    fn wait(&self, timeout: Duration) -> rio::Result<bool> {
        let mut events = [proc_event(Pid::INIT, EventFlags::empty()); 32];
        // SAFETY: only process filters are registered; no fd or udata is passed.
        let count = unsafe { kevent(&self.fd, &[], &mut events[..], Some(timeout)) }?;
        if events[..count]
            .iter()
            .any(|event| event.flags().contains(EventFlags::ERROR))
        {
            return Err(Errno::IO);
        }
        // One fork bit may represent many children. Never infer identity or
        // task completion from readiness or absence of a notification.
        Ok(count != 0)
    }
}

fn still_same(pid: Pid, identity: Identity) -> io::Result<bool> {
    Ok(current(pid)?.is_some_and(|now| now.same_process(identity)))
}

fn proc_event(pid: Pid, action: EventFlags) -> Event {
    Event::new(
        EventFilter::Proc {
            pid,
            flags: ProcessEvents::FORK | ProcessEvents::EXIT,
        },
        action,
        std::ptr::null_mut(),
    )
}

fn change(fd: &OwnedFd, pid: Pid, action: EventFlags) -> rio::Result<()> {
    let mut unused: [Event; 0] = [];
    // SAFETY: EVFILT_PROC takes a PID, not a file descriptor; udata is null.
    unsafe {
        kevent(
            fd,
            &[proc_event(pid, action)],
            &mut unused[..],
            Some(Duration::ZERO),
        )
    }?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::owner::tests::PROCESS_LOCK;
    use std::{
        io::{BufRead, BufReader, Write},
        os::unix::process::CommandExt,
        process::{Child, Command, Stdio},
    };

    #[test]
    fn waiting_for_hints_does_not_extend_the_control_tick() {
        let now = Instant::now();
        assert_eq!(wait_budget(now + RECONCILE_INTERVAL, now), CONTROL_TICK);
        assert_eq!(
            wait_budget(now + Duration::from_millis(1), now),
            Duration::from_millis(1)
        );
        assert_eq!(wait_budget(now, now), Duration::ZERO);
    }

    #[test]
    fn incomplete_coverage_keeps_fast_scans_and_excess_watches_close_the_queue() {
        let mut wakeups = Wakeups::new(true);
        let mut inventory = Inventory::new();
        assert!(wakeups.queue.is_some());
        wakeups.schedule_after_scan(&inventory, Instant::now());
        assert!(wakeups.next_scan.is_none(), "no observed targets");
        for raw in 1..=MAX_WATCHES + 1 {
            let pid = Pid::from_raw(raw as i32).unwrap();
            inventory.0.insert(
                pid,
                super::super::Target {
                    identity: Identity {
                        pid: raw as u32,
                        birth: raw as u64,
                        uid: 501,
                        real_uid: 501,
                        saved_uid: 501,
                    },
                    term_sent: false,
                    denied: false,
                },
            );
        }
        wakeups.schedule_after_scan(&inventory, Instant::now());
        assert!(wakeups.queue.is_none());
        assert!(
            wakeups.next_scan.is_none(),
            "resource fallback must not retain a slow timer"
        );
    }

    #[test]
    fn fork_hint_and_periodic_deadline_reconcile_the_inventory() {
        use rustix::event::{PollFd, PollFlags, Timespec, poll};

        struct Fixture(Child);
        impl Drop for Fixture {
            fn drop(&mut self) {
                let group = Pid::from_raw(self.0.id() as i32).unwrap();
                let _ = rustix::process::kill_process_group(group, rustix::process::Signal::KILL);
                self.0.wait().unwrap();
            }
        }
        fn line(output: &mut BufReader<std::process::ChildStdout>) -> String {
            let mut read = [PollFd::new(output.get_ref(), PollFlags::IN)];
            assert_eq!(
                poll(
                    &mut read,
                    Some(&Timespec {
                        tv_sec: 4,
                        tv_nsec: 0
                    })
                )
                .unwrap(),
                1
            );
            let mut result = String::new();
            assert!(output.read_line(&mut result).unwrap() > 0);
            result
        }

        let _lock = PROCESS_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut fixture = Fixture(
            Command::new("/bin/sh")
                .args([
                    "-c",
                    "echo ready; read go || exit 1; /bin/sleep 5 & echo $!; wait",
                ])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .process_group(0)
                .spawn()
                .unwrap(),
        );
        let mut output = BufReader::new(fixture.0.stdout.take().unwrap());
        assert_eq!(line(&mut output).trim(), "ready");
        let parent = Pid::from_raw(fixture.0.id() as i32).unwrap();
        let mut inventory = Inventory::new();
        let mut wakeups = Wakeups::new(true);
        let fd = &wakeups.queue.as_ref().unwrap().fd;
        assert!(rio::fcntl_getfd(fd).unwrap().contains(FdFlags::CLOEXEC));
        wakeups.refresh(&mut inventory, false).unwrap();
        assert!(inventory.knows(parent), "the initial scan is immediate");
        wakeups.refresh(&mut inventory, false).unwrap();
        assert!(
            wakeups.next_scan.is_some(),
            "stable watches allow slower scans"
        );
        // Force the no-hint timer to expire without a scheduling-dependent sleep.
        wakeups.next_scan = Some(Instant::now());
        wakeups.refresh(&mut inventory, false).unwrap();
        assert!(wakeups.next_scan.is_some_and(|next| next > Instant::now()));
        fixture
            .0
            .stdin
            .as_mut()
            .unwrap()
            .write_all(b"go\n")
            .unwrap();
        let worker = Pid::from_raw(line(&mut output).trim().parse().unwrap()).unwrap();
        assert!(!inventory.knows(worker));
        wakeups.next_scan = Some(Instant::now() + RECONCILE_INTERVAL);
        wakeups.wait();
        assert!(wakeups.queue.is_some(), "the event wait must not fail back");
        assert!(
            wakeups.next_scan.is_none(),
            "a registered parent fork requests a scan"
        );
        wakeups.refresh(&mut inventory, false).unwrap();
        assert!(inventory.knows(worker));
        let queue = wakeups.queue.as_mut().unwrap();
        assert!(queue.watched.contains_key(&worker));
        inventory.forget(worker);
        queue.sync(&inventory).unwrap();
        assert!(!queue.watched.contains_key(&worker));
        wakeups.refresh(&mut inventory, true).unwrap();
        assert!(wakeups.queue.is_none(), "cleanup closes the event queue");
        assert!(wakeups.next_scan.is_none());
    }
}
