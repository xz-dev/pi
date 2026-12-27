# SPDX-License-Identifier: BSD-3-Clause
"""External release boundaries: tag eligibility, missing targets, tampered bytes."""
import importlib.util
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import stat
import tempfile
import unittest
from unittest.mock import patch
import zipfile


def load(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


release = load("release-assets")
dist = load("build-dist")
reproduction = load("check-release-reproduction")
release_inputs = load("release_inputs")
windows_release = load("build-windows-release")


def build_fixture_set(root):
    root.mkdir(exist_ok=True)
    for target in release.TARGETS:
        output = root / target
        output.mkdir()
        binary = root / ("procward.exe" if "windows" in target else "procward")
        binary.write_bytes(b"newly-authored test binary\n")
        dist.package(binary, target, False, output)
        binary.write_bytes(b"debug fixture with symbols\n")
        if "windows" in target:
            binary.with_suffix(".pdb").write_bytes(b"test PDB" * 256)
        elif "darwin" in target:
            dwarf = binary.with_name(binary.name + ".dSYM") / "Contents/Resources/DWARF" / binary.name
            dwarf.parent.mkdir(parents=True, exist_ok=True)
            dwarf.write_bytes(b"test DWARF" * 256)
        dist.package(binary, target, True, output)
        binary.unlink()
    release.manifest(root, write=True)


class ReleaseTests(unittest.TestCase):
    def test_android_release_targets_and_architecture(self):
        android = load("build-android")
        self.assertEqual({t for t in release.TARGETS if t.startswith("android-")}, set(android.TARGETS))
        self.assertTrue(set(android.TARGETS) <= reproduction.REQUIRED)
        with tempfile.TemporaryDirectory() as directory:
            binary = Path(directory) / "procward"
            binary.write_bytes(b"\x7fELF\x02\x01" + bytes(12) + b"\x3e\x00")
            with self.assertRaisesRegex(RuntimeError, "e_machine"):
                android.verify_static_elf(binary, *android.TARGETS["android-arm64"][1:])
            with patch.object(android.subprocess, "check_output", return_value="INTERP"):
                with self.assertRaisesRegex(RuntimeError, "not fully static"):
                    android.verify_static_elf(binary, *android.TARGETS["android-x64"][1:])
    def test_only_matching_stable_tag_push_can_publish(self):
        self.assertTrue(release.eligible("push", "refs/tags/v0.1.0", "0.1.0"))
        for ref in ("refs/heads/main", "refs/tags/v0.1.1", "refs/tags/v0.1.0-rc.1", "refs/tags/v00.1.0", "refs/tags/v0.1.0/extra"):
            with self.assertRaises(ValueError):
                release.eligible("push", ref, "0.1.0")
        with self.assertRaises(ValueError):
            release.eligible("pull_request", "refs/tags/v0.1.0", "0.1.0")
        # A dispatch on a real release tag still cannot sign or publish.
        self.assertFalse(release.eligible("workflow_dispatch", "refs/tags/v0.1.0", "0.1.0"))

    def test_linux_measurement_refuses_before_any_product_probe(self):
        with (patch.object(dist.sys, 'platform', 'linux'),
              patch.object(dist, 'run', side_effect=RuntimeError('guard refused')) as command):
            with self.assertRaisesRegex(RuntimeError, 'guard refused'):
                dist.startup(Path('/nonexistent/product'), '')
        command.assert_called_once_with(dist.sys.executable, 'ci/linux-test-guard.py', '--check-only')

    def test_dynamic_dependencies_are_read_in_every_readelf_format(self):
        gnu = " 0x0000000000000001 (NEEDED)             Shared library: [libc.so.6]\n"
        elftc = " 0x0000000000000001 NEEDED               Shared library: [libutil.so.9]\n 0x0000000000000001 NEEDED               Shared library: [libc.so.7]\n"
        self.assertEqual(dist.needed_libraries(gnu), ["libc.so.6"])
        self.assertEqual(dist.needed_libraries(elftc), ["libutil.so.9", "libc.so.7"])
        # libutil's soname differs across supported FreeBSD releases.
        self.assertNotIn("libutil.so.9", dist.ALLOWED_NEEDED)
        self.assertNotIn("libutil.so.7", dist.ALLOWED_NEEDED)

    def test_rehearsals_are_distinct_and_explicit_in_annotations(self):
        self.assertEqual(reproduction.annotation_refs("release\n\nProcward-Rehearsals: 123/1 456/2"), [(123, 1), (456, 2)])
        for lines in ("release", "Procward-Rehearsals: 123/1 123/2", "Procward-Rehearsals: 123/0 456/1",
                      "Procward-Rehearsals: 123/1 456/1\nProcward-Rehearsals: 789/1 456/1"):
            with self.subTest(lines=lines), self.assertRaises(ValueError):
                reproduction.annotation_refs(lines)

    def test_only_successful_exact_attempt_may_supply_evidence(self):
        repo, source = "owner/project", "a" * 40
        run = dict(id=123, run_attempt=2, path=reproduction.WORKFLOW, head_repository={"full_name": repo},
                   event="workflow_dispatch", head_sha=source, head_branch="main", status="completed", conclusion="success")
        jobs = [dict(name=name, conclusion=conclusion, head_sha=source, status="completed", run_attempt=2)
                for names, conclusion in [(reproduction.REQUIRED, "success"), (reproduction.SKIPPED, "skipped")] for name in names]
        artifact = dict(name="release-dry-run-attempt-2", id=8, expired=False, digest="sha256:" + "a" * 64)

        def retrieve(run=run, jobs=jobs, listed=None):
            pages = [run, [{"jobs": jobs}], [{"artifacts": [artifact] if listed is None else listed}]]
            with patch.object(reproduction, "request", side_effect=pages):
                return reproduction.successful_rehearsal(repo, (123, 2), source, "main")

        self.assertEqual(retrieve(), artifact)
        for differences in (dict(head_sha="b" * 40), dict(head_branch="wrong"), dict(conclusion="failure"),
                            dict(event="push"), dict(run_attempt=1), dict(path=".github/workflows/other.yml")):
            with self.subTest(differences=differences), self.assertRaisesRegex(ValueError, "not a successful"):
                retrieve(run={**run, **differences})
        for invalid_jobs in (jobs[1:], [{**jobs[0], "run_attempt": 1}, *jobs[1:]], [{**jobs[0], "conclusion": "failure"}, *jobs[1:]]):
            with self.assertRaisesRegex(ValueError, "incomplete matrix"):
                retrieve(jobs=invalid_jobs)
        for invalid_artifacts in ([], [artifact, artifact], [{**artifact, "expired": True}], [{**artifact, "name": "release-dry-run-attempt-1"}]):
            with self.assertRaisesRegex(ValueError, "missing, expired or ambiguous"):
                retrieve(listed=invalid_artifacts)

    def test_rehearsal_artifact_digest_is_verified_before_extracting(self):
        data = io.BytesIO()
        with zipfile.ZipFile(data, "w") as bundle:
            bundle.writestr("SHA256SUMS", "test manifest")
        blob = data.getvalue()
        artifact = dict(id=7, digest="sha256:" + hashlib.sha256(blob).hexdigest())
        with (tempfile.TemporaryDirectory() as directory,
              patch.object(reproduction.subprocess, "run", side_effect=lambda *a, stdout, **k: stdout.write(blob))):
            root = Path(directory) / "verified"
            reproduction.download("owner/project", artifact, root)
            self.assertEqual((root / "SHA256SUMS").read_text(), "test manifest")
            wrong = Path(directory) / "unverified"
            with self.assertRaisesRegex(ValueError, "digest mismatch"):
                reproduction.download("owner/project", {**artifact, "digest": "sha256:" + "b" * 64}, wrong)
            self.assertFalse(wrong.exists())

    def test_valid_rehearsals_and_formal_build_must_share_inputs_and_outputs(self):
        source = reproduction.git("rev-parse", "HEAD")
        native_lock, windows_lock = reproduction.source_lock_digests(source)
        self.assertNotEqual(native_lock, windows_lock)
        with tempfile.TemporaryDirectory() as directory:
            parent = Path(directory)
            first, second, formal = (parent / name for name in ("first", "second", "formal"))
            build_fixture_set(first)
            for target in release.TARGETS:
                lock = windows_lock if target.endswith("-windows-msvc") else native_lock
                record = dict(schema=1, target=target, source=source, lockfile_sha256=lock, rustc="pinned", cargo="pinned",
                              dist_opt_level="z", os={"version": "1"}, packaging={"zlib": "1"}, native_tools={"linker": "1"})
                (first / target / "build-inputs.json").write_text(json.dumps(record))
            shutil.copytree(first, second)
            shutil.copytree(first, formal)

            def verify():
                inputs = [(first, 1), (second, 2)]
                with (patch.object(reproduction, "successful_rehearsal", side_effect=[i for _, i in inputs]),
                      patch.object(reproduction, "download", side_effect=lambda repo, index, root: shutil.copytree(inputs[index - 1][0], root))):
                    return reproduction.verify("owner/project", [(123, 1), (456, 1)], source, "main", formal)

            self.assertEqual(verify(), release.digest(first / "SHA256SUMS"))
            target = release.TARGETS[0]
            inputs = formal / target / "build-inputs.json"
            good = inputs.read_bytes()
            inputs.unlink()
            with self.assertRaisesRegex(ValueError, "missing or invalid"):
                verify()
            changed = json.loads(good)
            changed["packaging"]["zlib"] = "different"
            inputs.write_text(json.dumps(changed))
            with self.assertRaisesRegex(ValueError, f"{target}: packaging"):
                verify()
            inputs.write_bytes(good)
            win = formal / "x86_64-pc-windows-msvc" / "build-inputs.json"
            win_data = json.loads(win.read_bytes())
            win.write_text(json.dumps({**win_data, "lockfile_sha256": "0" * 64}))
            with self.assertRaisesRegex(ValueError, "wrong source, lockfile"):
                verify()
            win.write_text(json.dumps({**win_data, "lockfile_sha256": native_lock}))
            with self.assertRaisesRegex(ValueError, "x86_64-pc-windows-msvc: lockfile_sha256"):
                verify()
            win.write_text(json.dumps(win_data))
            document = formal / "SHA256SUMS"
            document.write_bytes(document.read_bytes() + b"tamper")
            with self.assertRaisesRegex(ValueError, "SHA256SUMS mismatch"):
                verify()

    def test_windows_release_keeps_static_crt_flags(self):
        for target in windows_release.ARCH:
            ordinary = windows_release.encoded_flags(Path.cwd(), target).split("\x1f")
            debugging = windows_release.encoded_flags(Path.cwd(), target, debug_linker=Path("probe-linker.exe")).split("\x1f")
            self.assertEqual(ordinary[:2], ["-C", "target-feature=+crt-static"])
            self.assertIn("-Clink-arg=/Brepro", ordinary)
            self.assertFalse(any(flag.startswith("-Clinker=") for flag in ordinary))
            self.assertEqual(debugging[:len(ordinary)], ordinary)
            self.assertIn("-Clinker=probe-linker.exe", debugging)

    def test_windows_release_fingerprints_the_selected_msvc_toolset(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / "MSVC" / "14.52.37025"
            lib = root / "lib" / "arm64"
            link = root / "bin" / "Hostarm64" / "arm64" / "link.exe"
            link.parent.mkdir(parents=True)
            link.write_bytes(b"first native linker")
            one = release_inputs.windows_linkers("aarch64-pc-windows-msvc", [str(lib)])
            self.assertEqual(one, {str(link): release.digest(link)})
            link.write_bytes(b"changed native linker")
            self.assertNotEqual(one, release_inputs.windows_linkers("aarch64-pc-windows-msvc", [str(lib)]))
            link.unlink()
            with self.assertRaisesRegex(RuntimeError, "could not identify native link.exe"):
                release_inputs.windows_linkers("aarch64-pc-windows-msvc", [str(lib)])

    def test_release_input_records_ignore_run_identity_but_track_effective_tools(self):
        commands = {"rustc": "rustc 1.100.1", "cargo": "cargo 1.100.1", "git": "a" * 40,
                    "xcrun": "Apple SDK 123", "xcodebuild": "Xcode 17"}
        target = "aarch64-apple-darwin"
        with (patch.object(release_inputs.sys, "platform", "darwin"),
              patch.object(release_inputs, "command", side_effect=lambda name, *_: commands[name])):
            one = release_inputs.input_record(target, "z", {"GITHUB_RUN_ID": "123", "GITHUB_WORKSPACE": "/a"})
            with patch.object(release_inputs.Path, "cwd", return_value=Path("/different-checkout")):
                two = release_inputs.input_record(target, "z", {"GITHUB_RUN_ID": "456", "GITHUB_WORKSPACE": "/b"})
            self.assertEqual(one, two)
            for tool, version in (("rustc", "new Rust"), ("xcrun", "new SDK")):
                with patch.dict(commands, {tool: version}):
                    self.assertNotEqual(one, release_inputs.input_record(target, "z", {}))
            image = release_inputs.input_record(target, "z", {"ImageOS": "native", "ImageVersion": "1"})
            self.assertNotEqual(one, image)
            self.assertEqual(image, release_inputs.input_record(target, "z", {"IMAGEOS": "native", "IMAGEVERSION": "1"}))
            self.assertNotEqual(image, release_inputs.input_record(target, "z", {"IMAGEOS": "native", "IMAGEVERSION": "2"}))
            self.assertNotEqual(one, release_inputs.input_record(target, "z", {"RUSTFLAGS": "-C opt-level=2"}))
            with patch.object(release_inputs.zlib, "ZLIB_RUNTIME_VERSION", "changed"):
                self.assertNotEqual(one, release_inputs.input_record(target, "z", {}))

    def test_windows_debugger_requires_pdb_symbol_and_rust_line(self):
        lines = [
            r"(private pdb symbols) C:\fixture\procward.pdb",
            "00007ff7`489360b0 procward!procward::main (void)",
            r"C:\procward-src\src\main.rs(39)",
        ]
        with patch.dict(windows_release.os.environ, {"ProgramFiles(x86)": "C:/Program Files (x86)"}):
            with patch.object(windows_release.subprocess, "check_output", return_value="\n".join(lines)):
                windows_release.verify_symbols(Path("procward.exe"), "x64")
            for i in range(len(lines)):
                with (patch.object(windows_release.subprocess, "check_output", return_value="\n".join(lines[:i] + lines[i + 1:])),
                      self.assertRaisesRegex(RuntimeError, "did not load the PDB")):
                    windows_release.verify_symbols(Path("procward.exe"), "arm64")

    def test_packaging_requires_unchanged_measured_binary(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory)
            binary = output / "procward"
            binary.write_bytes(b"measured executable")
            report = {"dist_sha256": hashlib.sha256(binary.read_bytes()).hexdigest()}
            (output / "measurements.json").write_text(json.dumps(report))
            self.assertEqual(dist.tested_measurement(binary, output), report)
            binary.write_bytes(b"rebuilt or changed executable")
            with self.assertRaisesRegex(RuntimeError, "binary changed"):
                dist.tested_measurement(binary, output)

    def test_all_targets_and_frozen_embedded_bytes_required(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            build_fixture_set(root)
            release.manifest(root)
            archive = root / release.TARGETS[0] / f"procward-{release.TARGETS[0]}.zip"
            original = archive.read_bytes()
            archive.unlink()
            with self.assertRaises(ValueError):
                release.manifest(root)  # A successful subset is not publishable.
            archive.write_bytes(original + b"tampered after attestation")
            with self.assertRaisesRegex(ValueError, "SHA256SUMS mismatch"):
                release.manifest(root)
            archive.write_bytes(original)
            binary = root / release.TARGETS[0] / "procward"
            binary.write_bytes(b"changed extracted binary")
            with self.assertRaisesRegex(ValueError, "binary differs"):
                release.manifest(root)

    def test_packaging_is_independent_of_path_and_mtime(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            targets = ("x86_64-unknown-linux-gnu", "aarch64-apple-darwin", "aarch64-pc-windows-msvc")
            for target in targets:
                with self.subTest(target=target):
                    archives = []
                    for index, mtime in enumerate((1_600_000_000, 1_700_000_000)):
                        source = root / target / f"build-{index}"
                        output = source / "output"
                        output.mkdir(parents=True)
                        binary = source / ("procward.exe" if "windows" in target else "procward")
                        inputs = {binary: b"fixture"}
                        if "windows" in target:
                            inputs[binary.with_suffix(".pdb")] = b"PDB"
                        elif "darwin" in target:
                            symbols = source / "procward.dSYM" / "Contents"
                            inputs[symbols / "Resources" / "DWARF" / "procward"] = b"DWARF"
                            inputs[symbols / "Info.plist"] = b"plist"
                        for path, data in inputs.items():
                            path.parent.mkdir(parents=True, exist_ok=True)
                            path.write_bytes(data)
                            path.chmod(0o700 if index else 0o640)
                            os.utime(path, (mtime, mtime))
                        dist.package(binary, target, True, output)
                        archives.append(output / f"procward-{target}-debug.zip")
                    self.assertEqual(archives[0].read_bytes(), archives[1].read_bytes())
                    with zipfile.ZipFile(archives[0]) as bundle:
                        names = {binary.name, "LICENSE", "README.md", "third-party-licenses.md"}
                        names.update(p.relative_to(source).as_posix() for p in inputs if p != binary)
                        self.assertEqual(bundle.namelist(), sorted(names))
                        for info in bundle.infolist():
                            mode = 0o755 if info.filename == binary.name else 0o644
                            self.assertEqual(info.external_attr >> 16, stat.S_IFREG | mode)
                            self.assertEqual(info.date_time, (1980, 1, 1, 0, 0, 0))

    def test_release_comparison_distinguishes_bytes_and_invalid_evidence(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            first, second = root / "first", root / "second"
            build_fixture_set(first)
            shutil.copytree(first, second)
            release.compare_archives(first, second)
            target = release.TARGETS[0]
            output = second / target
            binary = output / "procward"
            archive = output / f"procward-{target}.zip"
            original = archive.read_bytes()
            with zipfile.ZipFile(archive) as bundle:
                entries = [(i, bundle.read(i)) for i in bundle.infolist()]
            info, data = entries[0]
            info.date_time = (2020, 1, 1, 0, 0, 0)
            with zipfile.ZipFile(archive, "w") as bundle:
                for entry, payload in entries:
                    bundle.writestr(entry, payload)
            with self.assertRaisesRegex(ValueError, "SHA256SUMS mismatch"):
                release.compare_archives(first, second)
            release.manifest(second, write=True)
            with self.assertRaisesRegex(ValueError, "ZIP metadata or encoding differs"):
                release.compare_archives(first, second)
            binary.write_bytes(data + b"changed payload")
            with zipfile.ZipFile(archive, "w") as bundle:
                for entry, payload in entries:
                    bundle.writestr(entry, binary.read_bytes() if entry.filename == binary.name else payload)
            release.manifest(second, write=True)
            with self.assertRaisesRegex(ValueError, "different members: procward"):
                release.compare_archives(first, second)
            archive.unlink()
            with self.assertRaisesRegex(ValueError, "missing.*packages"):
                release.compare_archives(first, second)


if __name__ == "__main__":
    unittest.main()
