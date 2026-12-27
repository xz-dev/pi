# SPDX-License-Identifier: BSD-3-Clause
"""Read-only proof that two non-publishing runs built the same release bytes."""
import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import subprocess
import tempfile
import zipfile
import importlib.util

_spec = importlib.util.spec_from_file_location("release_assets", Path(__file__).with_name("release-assets.py"))
assets = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(assets)

ANNOTATION = "Procward-Rehearsals:"
WORKFLOW = ".github/workflows/release.yml"
REQUIRED = {"eligibility", "manifest", "Adversarial regression (separate 10s full-system VM)"} | {
    target + (" (full-system QEMU)" if target.startswith("riscv64") else "") for target in assets.TARGETS
}
SKIPPED = {"attest-packages", "attest", "publish"}


def references(values):
    if len(values) != 2 or any(not re.fullmatch(r"[1-9][0-9]*/[1-9][0-9]*", v) for v in values):
        raise ValueError("expected exactly two numeric run/attempt references")
    result = [tuple(map(int, v.split("/"))) for v in values]
    if result[0][0] == result[1][0]:
        raise ValueError("rehearsals require distinct run IDs, not two attempts of one run")
    return result


def annotation_refs(text):
    lines = [line for line in text.splitlines() if line.startswith(ANNOTATION)]
    if len(lines) != 1:
        raise ValueError("annotated tag must identify exactly one pair of rehearsals")
    return references(lines[0].removeprefix(ANNOTATION).split())


def source_lock_digests(source):
    # Check against the committed lockfile, not whichever line endings the
    # verifier's own checkout used. Git for Windows may check out CRLF.
    blob = subprocess.check_output(["git", "show", f"{source}:Cargo.lock"])
    lf = blob.replace(b"\r\n", b"\n")
    return (hashlib.sha256(lf).hexdigest(), hashlib.sha256(lf.replace(b"\n", b"\r\n")).hexdigest())


def release_inputs(root, source, lock_digests):
    inputs = {}
    for target in assets.TARGETS:
        path = root / target / "build-inputs.json"
        try:
            data = json.loads(path.read_bytes())
        except (OSError, ValueError) as error:
            raise ValueError(f"missing or invalid build inputs: {target}") from error
        expected_locks = lock_digests if target.endswith("-windows-msvc") else lock_digests[:1]
        if (not isinstance(data, dict) or data.get("schema") != 1 or data.get("source") != source
                or data.get("target") != target or data.get("lockfile_sha256") not in expected_locks
                or not all(data.get(k) for k in ("rustc", "cargo", "dist_opt_level", "os", "packaging", "native_tools"))):
            raise ValueError(f"wrong source, lockfile or incomplete build inputs: {target}")
        inputs[target] = data
    return inputs


def compare_inputs(first, other, source, lock_digests):
    a, b = release_inputs(first, source, lock_digests), release_inputs(other, source, lock_digests)
    differences = []
    for target in assets.TARGETS:
        keys = [k for k in sorted(a[target].keys() | b[target].keys()) if a[target].get(k) != b[target].get(k)]
        if keys:
            differences.append(f"{target}: {', '.join(keys)}")
    if differences:
        raise ValueError("build input drift:\n" + "\n".join(differences))


def request(path, pages=False):
    args = ["--paginate", "--slurp"] if pages else []
    return json.loads(subprocess.check_output(["gh", "api", *args, path]))


def successful_rehearsal(repo, ref, source, branch):
    run_id, attempt = ref
    api = f"repos/{repo}/actions/runs/{run_id}"
    run = request(f"{api}/attempts/{attempt}")
    if (run.get("id") != run_id or run.get("run_attempt") != attempt or run.get("path") != WORKFLOW
            or (run.get("head_repository") or {}).get("full_name") != repo or run.get("event") != "workflow_dispatch"
            or run.get("head_sha") != source or run.get("head_branch") != branch
            or run.get("status") != "completed" or run.get("conclusion") != "success"):
        raise ValueError(f"run {run_id}/{attempt}: not a successful same-source non-publishing rehearsal")
    jobs = [job for page in request(f"{api}/attempts/{attempt}/jobs?per_page=100", pages=True) for job in page["jobs"]]
    expected = {**dict.fromkeys(REQUIRED, "success"), **dict.fromkeys(SKIPPED, "skipped")}
    if (len(jobs) != len(expected) or {j["name"]: j["conclusion"] for j in jobs} != expected
            or any(j["status"] != "completed" or j["head_sha"] != source or j["run_attempt"] != attempt for j in jobs)):
        raise ValueError(f"run {run_id}/{attempt}: incomplete matrix or unexpected signing/publication jobs")
    name = f"release-dry-run-attempt-{attempt}"
    artifacts = [f for page in request(f"{api}/artifacts?per_page=100", pages=True)
                 for f in page["artifacts"] if f["name"] == name]
    if (len(artifacts) != 1 or artifacts[0]["expired"] or type(artifacts[0]["id"]) is not int
            or not re.fullmatch(r"sha256:[0-9a-f]{64}", artifacts[0].get("digest") or "")):
        raise ValueError(f"run {run_id}/{attempt}: missing, expired or ambiguous {name}")
    return artifacts[0]


def download(repo, artifact, root):
    path = root.with_suffix(".zip")
    with path.open("wb") as output:
        subprocess.run(["gh", "api", f"repos/{repo}/actions/artifacts/{artifact['id']}/zip"], stdout=output, check=True)
    with path.open("rb") as stream:
        actual = "sha256:" + hashlib.file_digest(stream, "sha256").hexdigest()
    if actual != artifact["digest"]:
        raise ValueError(f"downloaded artifact {artifact['id']} digest mismatch")
    with zipfile.ZipFile(path) as bundle:
        seen = set()
        for member in bundle.infolist():
            name = PurePosixPath(member.filename)
            if (name.is_absolute() or not name.parts or ".." in name.parts or "\\" in member.filename
                    or ":" in member.filename or name in seen
                    or (name.parts[0] not in assets.TARGETS and (str(name) != "SHA256SUMS" or member.is_dir()))):
                raise ValueError(f"unexpected rehearsal artifact path: {member.filename}")
            seen.add(name)
        bundle.extractall(root)


def verify(repo, refs, source, branch, formal=None):
    lock_digests = source_lock_digests(source)
    with tempfile.TemporaryDirectory() as temp:
        dirs = [Path(temp) / f"rehearsal-{slot}" for slot in range(2)]
        for ref, root in zip(refs, dirs, strict=True):
            artifact = successful_rehearsal(repo, ref, source, branch)
            download(repo, artifact, root)
        for root in [dirs[1]] + ([formal] if formal is not None else []):
            compare_inputs(dirs[0], root, source, lock_digests)
            assets.compare_archives(dirs[0], root)
        return assets.digest(dirs[0] / "SHA256SUMS")


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", required=True)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--rehearsals", nargs=2, metavar="RUN/ATTEMPT")
    mode.add_argument("--tag")
    parser.add_argument("--candidate-branch", default="main", help="non-publishing verification only; tags always require main")
    parser.add_argument("--against", type=Path, help="also compare an official candidate's local artifact directory")
    args = parser.parse_args()
    if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", args.repo):
        parser.error("expected owner/repository")
    source = git("rev-parse", "HEAD")
    if args.tag:
        if not re.fullmatch(r"v(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", args.tag):
            parser.error("expected a stable release tag")
        full = "refs/tags/" + args.tag
        if (args.candidate_branch != "main" or args.against is None
                or git("cat-file", "-t", full) != "tag" or git("rev-parse", full + "^{commit}") != source):
            parser.error("tag verification requires an annotated tag on HEAD and the actual rebuilt artifact directory")
        refs = annotation_refs(git("for-each-ref", "--format=%(contents)", full))
    else:
        refs = references(args.rehearsals)
    digest = verify(args.repo, refs, source, args.candidate_branch, args.against)
    print(f"Verified {2 * len(assets.TARGETS)} reproducible ZIPs and SHA256SUMS at {source} (manifest SHA-256 {digest})")
    print(ANNOTATION, *(f"{r}/{a}" for r, a in refs))


if __name__ == "__main__":
    main()
