// SPDX-License-Identifier: BSD-3-Clause
// Build the real entry point, including current_exe() re-exec, without duplicating its unit tests.
#[cfg(all(unix, not(test)))]
include!("../../src/main.rs");

#[cfg(any(not(unix), test))]
fn main() {}
