# macOS process ownership: native options

For an ordinary, unprivileged CLI, keep the [best-effort contract](platforms.md#macos-cleanup-scope).
None of the mechanisms reviewed here establishes a private, kernel-enforced
process tree for each command. An [x86_64 Sequoia probe](development.md#a-targeted-macos-discovery-experiment)
found a way to recognize some adopted workers. It did not establish a way to
recover an arbitrary chain of missing parents.

## Which descendants can we find?

- **kqueue:** [NOTE_FORK](https://github.com/apple-oss-distributions/xnu/blob/43a90889846e00bfb5cf1d255cdc0a701a1e05a4/bsd/man/man2/kqueue.2#L533-L548)
  reports that a watched process forked. Although the [internal hint](https://github.com/apple-oss-distributions/xnu/blob/43a90889846e00bfb5cf1d255cdc0a701a1e05a4/bsd/kern/kern_fork.c#L611)
  includes a child PID, the [filter masks off the extra data](https://github.com/apple-oss-distributions/xnu/blob/43a90889846e00bfb5cf1d255cdc0a701a1e05a4/bsd/kern/kern_event.c#L1185-L1192).
  XNU 11417.140.69 [rejects `NOTE_TRACK`, `NOTE_TRACKERR` and `NOTE_CHILD`](https://github.com/apple-oss-distributions/xnu/blob/43a90889846e00bfb5cf1d255cdc0a701a1e05a4/bsd/kern/kern_event.c#L1104-L1107)
  with `ENOTSUP`. Keep using events to wake scans, not as a list of children.
- **Parent identity:** For untraced processes, [the PPID filter](https://github.com/apple-oss-distributions/xnu/blob/43a90889846e00bfb5cf1d255cdc0a701a1e05a4/bsd/kern/proc_info.c#L418-L426)
  uses the current parent. But [libproc's identity record](https://github.com/apple-oss-distributions/xnu/blob/43a90889846e00bfb5cf1d255cdc0a701a1e05a4/bsd/kern/proc_info.c#L1507-L1515)
  also exposes `p_puniqueid`. In the probe this matched the saved parent ID
  after adoption, then changed to `1` after the worker called `exec`. The
  [non-PTY exit scan](platforms.md#macos-cleanup-scope) uses it for discovery,
  not as standalone permission to signal. An unrelated
  process whose identity cannot be queried is not a proven task member.
- **Endpoint Security:** A [fork notification identifies the child](https://developer.apple.com/documentation/endpointsecurity/es_event_fork_t/child),
  but a client requires an [Apple-granted entitlement](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.developer.endpoint-security.client),
  [root privileges](https://developer.apple.com/documentation/endpointsecurity/es_new_client_result_err_not_privileged)
  and [user approval](https://developer.apple.com/documentation/endpointsecurity/es_new_client_result_err_not_permitted).
  [Sequence numbers](https://developer.apple.com/documentation/endpointsecurity/es_message_t/seq_num)
  can reveal dropped events. Detecting a gap does not reconstruct the missing
  parent-child relationship. This is not a drop-in observer for the CLI.

## Can the kernel own a group for the command?

- **launchd:** Apple's [launchd-842.1.4 manual](https://github.com/apple-oss-distributions/launchd/blob/d448a1c8f70a61202f8705f94337f686b87c30c4/man/launchd.plist.5#L364-L368)
  describes cleanup of processes with the job's **same process group ID**.
  That rule does not cover a worker that already left the group.
- **Coalitions:** XNU [checks privileged coalition membership before creation](https://github.com/apple-oss-distributions/xnu/blob/43a90889846e00bfb5cf1d255cdc0a701a1e05a4/bsd/kern/sys_coalition.c#L221-L241).
  [Spawning into a specified coalition](https://github.com/apple-oss-distributions/xnu/blob/43a90889846e00bfb5cf1d255cdc0a701a1e05a4/bsd/kern/kern_exec.c#L3990-L4007)
  also requires privilege or a [private entitlement](https://github.com/apple-oss-distributions/xnu/blob/43a90889846e00bfb5cf1d255cdc0a701a1e05a4/osfmk/mach/coalition.h#L37).
  A normal CLI cannot assume it can allocate a coalition per task.

## Can signalling a known target be safer?

[Numeric `kill`](https://github.com/apple-oss-distributions/xnu/blob/43a90889846e00bfb5cf1d255cdc0a701a1e05a4/bsd/kern/kern_sig.c#L1386-L1407)
looks up a PID after procward's last identity check. The [private libproc interface](https://github.com/apple-oss-distributions/xnu/blob/43a90889846e00bfb5cf1d255cdc0a701a1e05a4/libsyscall/wrappers/libproc/libproc.h#L41-L44)
[`proc_signal_with_audittoken`](https://github.com/apple-oss-distributions/xnu/blob/43a90889846e00bfb5cf1d255cdc0a701a1e05a4/bsd/kern/proc_info.c#L3677-L3695)
uses a different path. XNU [checks the PID version and revalidates the process identity](https://github.com/apple-oss-distributions/xnu/blob/43a90889846e00bfb5cf1d255cdc0a701a1e05a4/bsd/kern/kern_proc.c#L437-L476),
then [checks permissions and signals a referenced target](https://github.com/apple-oss-distributions/xnu/blob/43a90889846e00bfb5cf1d255cdc0a701a1e05a4/bsd/kern/proc_info.c#L3584-L3621).
This could narrow the PID-reuse race **for an already identified process**.
It cannot discover a worker, authorize a denied signal or replace credential
checks. Token acquisition, interface availability and behavior across exec need
separate verification before any production use.
