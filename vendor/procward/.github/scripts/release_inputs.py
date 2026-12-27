# SPDX-License-Identifier: BSD-3-Clause
"""Comparable inputs for existing native and guest release builds."""
import hashlib
import json
import os
from pathlib import Path
import platform
import subprocess
import sys
import zlib


def command(*args):
    return subprocess.check_output(args, text=True, stderr=subprocess.STDOUT).strip()


def windows_linkers(target, libraries):
    arch = "arm64" if target.startswith("aarch64-") else "x64"
    toolsets = {p.parents[1] for entry in libraries if len((p := Path(entry)).parents) >= 3
                and p.name.lower() == arch and p.parent.name.lower() == "lib"
                and p.parents[2].name.lower() == "msvc"}
    binaries = sorted({exe for root in toolsets for exe in root.glob(f"bin/Host*/{arch}/link.exe")})
    if not binaries:
        raise RuntimeError("could not identify native link.exe in the selected MSVC toolset")
    return {str(path): hashlib.sha256(path.read_bytes()).hexdigest() for path in binaries}


def input_record(target, opt_level, env, dist_env=None):
    key = "CARGO_TARGET_" + target.replace("-", "_").upper()
    flags = ("RUSTFLAGS", "CARGO_ENCODED_RUSTFLAGS", "CARGO_INCREMENTAL", "CARGO_PROFILE_DEV_LTO",
             "CARGO_PROFILE_DEV_OPT_LEVEL", key + "_LINKER", key + "_RUSTFLAGS")
    root = Path.cwd()
    source = command("git", "-c", f"safe.directory={root}", "rev-parse", "HEAD")
    record = {
        "schema": 1,
        "source": source,
        "target": target,
        "lockfile_sha256": hashlib.sha256(Path("Cargo.lock").read_bytes()).hexdigest(),
        "rustc": command("rustc", "-vV"),
        "cargo": command("cargo", "-V"),
        "dist_opt_level": opt_level,
        "dist_flags": {name: dist_env[name] for name in flags if dist_env is not None and name in dist_env},
        "debug_flags": {name: env[name] for name in flags if name in env},
        "packaging": {"python": platform.python_version(), "zlib": zlib.ZLIB_RUNTIME_VERSION},
        "os": {"system": platform.system(), "release": platform.release(), "version": platform.version()},
    }
    # A plain copy of os.environ is case-sensitive, and Python uppercases its
    # keys on Windows. Keep the actual hosted image even there.
    uppercase = {name.upper(): value for name, value in env.items()}
    if "IMAGEOS" in uppercase and "IMAGEVERSION" in uppercase:
        record["hosted_image"] = [uppercase["IMAGEOS"], uppercase["IMAGEVERSION"]]
    if sys.platform == "win32":
        lld = env["PROCWARD_WINDOWS_LLD"]
        record["native_tools"] = {
            "lld": command(lld, "-flavor", "link", "--version"),
            "lld_sha256": hashlib.sha256(Path(lld).read_bytes()).hexdigest(),
            "library_search": (Path(env["PROCWARD_WINDOWS_NATVIS"]) / "library-search.txt").read_text().splitlines(),
            "canonical_source": str(root),
            "canonical_target": env["CARGO_TARGET_DIR"],
        }
        libraries = record["native_tools"]["library_search"]
        if not libraries:
            raise RuntimeError("missing Windows VC/SDK library search record")
        record["native_tools"]["msvc_linkers"] = windows_linkers(target, libraries)
    elif target.startswith("android-"):
        linker = Path(command("rustc", "--print", "target-libdir")).parent / "bin" / "rust-lld"
        record["native_tools"] = {"linker": command(str(linker), "-flavor", "gnu", "--version"),
                                  "linker_sha256": hashlib.sha256(linker.read_bytes()).hexdigest(),
                                  "readelf": command("readelf", "--version")}
    elif sys.platform == "darwin":
        record["native_tools"] = {"compiler": command("xcrun", "clang", "--version"),
                                  "sdk_build": command("xcrun", "--show-sdk-build-version"),
                                  "xcode": command("xcodebuild", "-version")}
    else:
        if sys.platform.startswith("freebsd"):
            packages = command("pkg", "query", "-a", "%n=%v")
        else:
            guest_release = Path("/etc/os-release").read_text()
            record["guest_release"] = guest_release
            packages = (command("apk", "info", "-v") if "ID=alpine" in guest_release
                        else command("dpkg-query", "-W", "--showformat=${binary:Package}=${Version}\\n"))
        record["packages"] = sorted(packages.splitlines())
        record["native_tools"] = {"compiler": command(env.get(key + "_LINKER", "cc"), "--version"),
                                  "linker": command("ld", "--version")}
    return record


def write_inputs(output, target, opt_level, env, dist_env=None):
    record = input_record(target, opt_level, env, dist_env)
    (output / "build-inputs.json").write_bytes((json.dumps(record, sort_keys=True, indent=2) + "\n").encode("utf-8"))
