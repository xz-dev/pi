# Codemode in the standalone binary

The xz-dev Release executable runs a codemode script without a Pi source checkout. The worker is embedded in `pi`. It is not loaded from `./src/extensions/codemode/worker.ts` in the current directory.

Copy the extracted binary anywhere, run it from a directory that has no Pi tree, and a script that returns fixed text still returns that text. A missing worker source file is not the failure.

Publish acceptance runs this check on every target's built binary, in a directory with no source tree. The script result is the pass condition. A target that does not return it fails acceptance.

Spec: [codemode-standalone-worker](../openspec/specs/codemode-standalone-worker/spec.md).

Patch branch: [`patch/codemode-standalone-worker`](https://github.com/xz-dev/pi/tree/patch/codemode-standalone-worker).
