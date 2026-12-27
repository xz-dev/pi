#!/usr/bin/env python3
# SPDX-License-Identifier: BSD-3-Clause
"""Build and statically verify Android musl procward helpers (no device runtime tests)."""
import argparse
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys

# (target triple, ELF class byte: 1=ELF32 / 2=ELF64, ELF e_machine uint16)
TARGETS = {
    "android-arm64": ("aarch64-unknown-linux-musl", 2, 183),
    "android-arm": ("armv7-unknown-linux-musleabihf", 1, 40),
    "android-x64": ("x86_64-unknown-linux-musl", 2, 62),
    "android-x86": ("i686-unknown-linux-musl", 1, 3),
}


STATIC_FLAGS = "-C target-feature=+crt-static -C linker=rust-lld"


def verify_static_elf(binary, expected_class, expected_machine):
    data = binary.read_bytes()
    if len(data) < 20 or data[:4] != b"\x7fELF":
        raise RuntimeError(f"not an ELF binary: {binary}")
    elf_class = data[4]
    elf_data = data[5]
    if elf_data != 1:
        raise RuntimeError(f"expected little-endian ELF (EI_DATA=1), got {elf_data}: {binary}")
    if elf_class != expected_class:
        raise RuntimeError(f"expected ELF class {expected_class}, got {elf_class}: {binary}")
    (machine,) = struct.unpack_from("<H", data, 18)
    if machine != expected_machine:
        raise RuntimeError(f"expected e_machine {expected_machine}, got {machine}: {binary}")
    text = subprocess.check_output(["readelf", "-l", "-d", str(binary)], text=True)
    if "INTERP" in text or "NEEDED" in text:
        raise RuntimeError(f"Android musl binary is not fully static: {binary}\n{text}")
    return len(data), elf_class, machine


def build_one(name, out_dir=None, offline=False):
    triple, expected_class, expected_machine = TARGETS[name]
    env = os.environ.copy()
    env["RUSTFLAGS"] = " ".join(part for part in (env.get("RUSTFLAGS"), STATIC_FLAGS) if part)
    target_dir = Path(env.get("CARGO_TARGET_DIR", "target")).resolve()
    cmd = [
        "cargo", "build", "--locked", "--profile", "dist",
        "--target-dir", str(target_dir), "--target", triple,
    ]
    if offline:
        cmd.append("--offline")
    print(f"Building {name} ({triple})...", flush=True)
    subprocess.run(cmd, env=env, check=True)
    binary = target_dir / triple / "dist" / "procward"
    size, elf_class, machine = verify_static_elf(binary, expected_class, expected_machine)
    bits = 64 if elf_class == 2 else 32
    print(f"OK {name}: {triple} | ELF{bits} e_machine={machine} | static (no INTERP/NEEDED) | {size} bytes", flush=True)
    if out_dir is not None:
        dest = out_dir / name
        dest.mkdir(parents=True, exist_ok=True)
        shutil.copy2(binary, dest / "procward")
        os.chmod(dest / "procward", 0o755)
        shutil.copy2("LICENSE", dest / "LICENSE")
    return binary, size


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("targets", nargs="*", choices=sorted(TARGETS), help="Android target id(s) to build")
    parser.add_argument("--all", action="store_true", help="Build all four Android static musl targets")
    parser.add_argument("--out-dir", type=Path, help="Optional directory to copy verified helpers into")
    parser.add_argument("--offline", action="store_true", help="Pass --offline to cargo build")
    args = parser.parse_args()
    selected = list(TARGETS) if args.all else args.targets
    if not selected:
        parser.error("specify one or more targets or --all")
    for name in selected:
        build_one(name, out_dir=args.out_dir, offline=args.offline)


if __name__ == "__main__":
    sys.exit(main() or 0)
