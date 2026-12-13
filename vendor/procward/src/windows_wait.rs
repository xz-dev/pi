// SPDX-License-Identifier: BSD-3-Clause
use process_wrap::tokio::{ChildWrapper, JobObjectChild};
use std::{
    any::Any,
    io,
    os::windows::io::{AsHandle, AsRawHandle, BorrowedHandle, FromRawHandle, OwnedHandle},
    time::Duration,
};
use windows_sys::Win32::{
    Foundation::{ERROR_MORE_DATA, WAIT_OBJECT_0, WAIT_TIMEOUT},
    System::{
        JobObjects::{
            JOBOBJECT_BASIC_PROCESS_ID_LIST, JobObjectBasicProcessIdList, QueryInformationJobObject,
        },
        Threading::{OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject},
    },
};

#[derive(Default)]
pub(super) struct DescendantWaits {
    handles: Vec<(u32, OwnedHandle)>,
    skipped: usize,
    incomplete: bool,
}

impl DescendantWaits {
    pub(super) fn capture(
        child: &dyn ChildWrapper,
        primary: u32,
        deadline: tokio::time::Instant,
    ) -> Self {
        let mut waits = Self::default();
        let Some(child) = (child as &dyn Any).downcast_ref::<JobObjectChild>() else {
            waits.incomplete = true;
            return waits;
        };
        let job = child.job_handle().as_handle();
        let Ok(members) = member_ids(job, deadline) else {
            waits.incomplete = true;
            return waits;
        };
        for pid in members.into_iter().filter(|&pid| pid != primary) {
            if tokio::time::Instant::now() >= deadline {
                waits.incomplete = true;
                break;
            }
            // SAFETY: OpenProcess takes a value PID and returns a new owned handle or null.
            let raw = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
            if raw.is_null() {
                waits.skipped += 1;
            } else {
                // SAFETY: The successful OpenProcess returned ownership of this handle.
                waits
                    .handles
                    .push((pid, unsafe { OwnedHandle::from_raw_handle(raw) }));
            }
        }
        if !waits.handles.is_empty() {
            // Holding the handle pins its PID. Recheck membership now, so a PID reused
            // between the first snapshot and OpenProcess cannot make us wait on an outsider.
            if let Ok(members) = member_ids(job, deadline) {
                waits
                    .handles
                    .retain(|(pid, _)| members.binary_search(pid).is_ok());
            } else {
                waits.incomplete = true;
                waits.handles.clear();
            }
        }
        waits
    }

    pub(super) fn debug_report(&self) {
        if (self.skipped != 0 || self.incomplete)
            && std::env::var_os("PROCWARD_DEBUG").as_deref() == Some(std::ffi::OsStr::new("1"))
        {
            crate::diagnostic(format!(
                "info: Windows descendant exit confirmation unavailable for some Job members ({} could not be opened, incomplete inventory: {}); using Job cleanup",
                self.skipped, self.incomplete,
            ));
        }
    }

    pub(super) async fn wait(&mut self) -> io::Result<()> {
        while !self.handles.is_empty() {
            let mut error = None;
            self.handles.retain(|(_, handle)| {
                // SAFETY: The handle is owned here and has SYNCHRONIZE access.
                match unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) } {
                    WAIT_OBJECT_0 => false,
                    WAIT_TIMEOUT => true,
                    _ => {
                        error = Some(io::Error::last_os_error());
                        false
                    }
                }
            });
            if let Some(error) = error {
                return Err(error);
            }
            if !self.handles.is_empty() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }
        Ok(())
    }
}

fn member_ids(job: BorrowedHandle<'_>, deadline: tokio::time::Instant) -> io::Result<Vec<u32>> {
    // The ABI uses two DWORDs followed by a variable-sized array of ULONG_PTRs.
    const HEADER: usize = std::mem::offset_of!(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList);
    const WORD: usize = std::mem::size_of::<usize>();
    let mut capacity = 16_usize;
    for _ in 0..4 {
        if tokio::time::Instant::now() >= deadline {
            return Err(io::ErrorKind::TimedOut.into());
        }
        let bytes = HEADER + capacity * WORD;
        let mut buffer = Vec::<usize>::new();
        buffer
            .try_reserve_exact(bytes / WORD)
            .map_err(io::Error::other)?;
        buffer.resize(bytes / WORD, 0);
        let ptr = buffer
            .as_mut_ptr()
            .cast::<JOBOBJECT_BASIC_PROCESS_ID_LIST>();
        // SAFETY: The aligned buffer is zero initialized and includes space for capacity PIDs.
        let result = unsafe {
            QueryInformationJobObject(
                job.as_raw_handle(),
                JobObjectBasicProcessIdList,
                ptr.cast(),
                bytes as u32,
                std::ptr::null_mut(),
            )
        };
        if result == 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(ERROR_MORE_DATA as i32) {
                return Err(error);
            }
        }
        // SAFETY: Both header fields fit in every allocated buffer, including on ERROR_MORE_DATA.
        let (assigned, returned) = unsafe {
            (
                (*ptr).NumberOfAssignedProcesses as usize,
                (*ptr).NumberOfProcessIdsInList as usize,
            )
        };
        if result != 0 && returned <= capacity && returned == assigned {
            let mut pids: Vec<_> = buffer[HEADER / WORD..][..returned]
                .iter()
                .map(|&pid| pid as u32)
                .collect();
            pids.sort_unstable();
            pids.dedup();
            return Ok(pids);
        }
        capacity = (capacity * 2)
            .max(assigned)
            .min((u32::MAX as usize - HEADER) / WORD);
    }
    Err(io::Error::other("Job process list did not fit"))
}
