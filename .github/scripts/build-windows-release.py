# SPDX-License-Identifier: BSD-3-Clause
"""Build, test, and package a native Windows release in a canonical worktree."""
import argparse
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tomllib

TOOLCHAIN = Path(__file__).with_name("release-rust-version").read_text().strip()
ARCH = {"x86_64-pc-windows-msvc": "x64", "aarch64-pc-windows-msvc": "arm64"}


def verify_symbols(executable, arch):
    cdb = Path(os.environ["ProgramFiles(x86)"]) / "Windows Kits" / "10" / "Debuggers" / arch / "cdb.exe"
    output = subprocess.check_output([
        str(cdb), "-sins", "-netsyms:no", "-ses", "-y", str(executable.parent),
        "-c", ".lines -e; .reload /f procward.exe; lmvm procward; x procward!procward::main; ln procward!procward::main; q",
        str(executable), "--version",
    ], cwd=executable.parent, text=True, errors="replace", stderr=subprocess.STDOUT)
    pdb = re.search(r"\((?:private )?pdb symbols(?: & lines)?\)[^\r\n]*[\\/]procward\.pdb", output, re.IGNORECASE)
    symbol = re.search(r"(?im)^\s*[\da-f`]+\s+procward!procward::main(?:\s|$)", output)
    line = re.search(r"(?i)src[\\/]main\.rs(?:\(\d+\)|\s*@\s*\d+)", output)
    if not (pdb and symbol and line):
        raise RuntimeError(f"CDB did not load the PDB and resolve procward::main to a Rust source line:\n{output}")
    print(pdb.group(0).strip(), symbol.group(0).strip(), line.group(0), flush=True)


def encoded_flags(root, target, debug_linker=None):
    # CARGO_ENCODED_RUSTFLAGS replaces target rustflags, including CRT linkage.
    config = tomllib.loads((root / ".cargo/config.toml").read_text())
    flags = [
        *config["target"][target]["rustflags"],
        f"--remap-path-prefix={root}=C:/procward-src",
        "-Clink-arg=/Brepro", "-Clink-arg=/INCREMENTAL:NO", "-Clink-arg=/PDBALTPATH:%_PDB%",
    ]
    if debug_linker is not None:
        flags += [f"-Clinker={debug_linker}", "-Clinker-flavor=msvc", "-Clink-arg=/pdbsourcepath:C:/procward-src"]
    return "\x1f".join(flags)


def build(workspace, target):
    subprocess.run(["rustup", "toolchain", "install", TOOLCHAIN, "--profile", "minimal", "--no-self-update"], check=True)
    env = dict(os.environ, RUSTUP_TOOLCHAIN=TOOLCHAIN, CARGO_INCREMENTAL="0")
    # The ordinary and debug flavours must run under the same pinned native compiler.
    rustc = subprocess.check_output(["rustc", "-vV"], env=env, text=True)
    print(rustc, flush=True)
    if f"host: {target}" not in rustc.splitlines() or not rustc.startswith(f"rustc {TOOLCHAIN} "):
        raise RuntimeError("release Rust toolchain must be native and match its exact pin")

    source = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=workspace, text=True).strip()
    if source != os.environ["GITHUB_SHA"]:
        raise RuntimeError("not building the exact event source commit")
    root = workspace / "canonical-build-root"
    subprocess.run(["git", "worktree", "add", "--detach", str(root), source], cwd=workspace, check=True)
    try:
        work = root / "target"
        work.mkdir()
        linker = work / "procward-linker.exe"
        subprocess.run(["rustc", "--edition=2024", str(root / ".github/scripts/windows-natvis-linker.rs"), "-o", str(linker)],
                       cwd=root, env=env, check=True)
        sysroot = Path(subprocess.check_output(["rustc", "--print", "sysroot"], cwd=root, env=env, text=True).strip())
        lld = sysroot / "lib" / "rustlib" / target / "bin" / "rust-lld.exe"
        if not lld.is_file():
            raise RuntimeError(f"missing MSVC-mode LLD in the pinned Rust toolchain: {lld}")
        stable_natvis = work / "stable-natvis"
        env.update(CARGO_TARGET_DIR=str(work), PROCWARD_WINDOWS_LLD=str(lld), PROCWARD_WINDOWS_NATVIS=str(stable_natvis),
                   CARGO_ENCODED_RUSTFLAGS=encoded_flags(root, target),
                   PROCWARD_WINDOWS_DEBUG_RUSTFLAGS=encoded_flags(root, target, debug_linker=linker))
        print(f"Canonical Windows release source: {root}; target: {work}; LLD: {lld}", flush=True)
        dist = [sys.executable, ".github/scripts/build-dist.py", target]
        subprocess.run([*dist, "--measure"], cwd=root, env=env, check=True)
        artifacts = root / "artifacts" / target
        env["CARGO_PROFILE_DIST_OPT_LEVEL"] = (artifacts / "opt-level").read_text().strip()
        subprocess.run(["cargo", "test", "--locked", "--profile", "dist", "--target", target,
                        "--all-targets", "--no-fail-fast", "--", "--nocapture"], cwd=root, env=env, check=True)
        subprocess.run([*dist, "--package"], cwd=root, env=env, check=True)
        if not list(stable_natvis.glob("procward-*.natvis")):
            raise RuntimeError("Windows debug build did not stage any generated Rust Natvis inputs")
        verify_symbols(work / target / "debug" / "procward.exe", ARCH[target])
        shutil.copytree(artifacts, workspace / "artifacts" / target)
    finally:
        subprocess.run(["git", "worktree", "remove", "--force", str(root)], cwd=workspace, check=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target", choices=ARCH)
    args = parser.parse_args()
    build(Path(os.environ["GITHUB_WORKSPACE"]).resolve(), args.target)
