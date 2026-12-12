// SPDX-License-Identifier: BSD-3-Clause
use std::path::{Path, PathBuf};

pub fn fixture() -> PathBuf {
    Path::new(env!("CARGO_BIN_EXE_procward"))
        .parent()
        .expect("procward binary path has a profile directory")
        .join(format!("examples/fixture{}", std::env::consts::EXE_SUFFIX))
}
