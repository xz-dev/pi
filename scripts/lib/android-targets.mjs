// Android distribution targets for Termux and native apps. These are packaged separately from
// the release acceptance matrix in bun-targets.mjs, which keeps its existing targets unchanged.
// Each Android architecture gets its own Termux Node 26.15.1 runtime, launcher and session lock.
export const ANDROID_TARGETS = Object.freeze(
	[
		{ id: "android-arm64", arch: "arm64", nodeArch: "arm64", termuxArch: "aarch64", cargoTarget: "aarch64-linux-android", ndkClang: "aarch64-linux-android24-clang" },
		{ id: "android-arm", arch: "arm", nodeArch: "arm", termuxArch: "arm", cargoTarget: "armv7-linux-androideabi", ndkClang: "armv7a-linux-androideabi24-clang" },
		{ id: "android-x64", arch: "x64", nodeArch: "x64", termuxArch: "x86_64", cargoTarget: "x86_64-linux-android", ndkClang: "x86_64-linux-android24-clang" },
		{ id: "android-x86", arch: "x86", nodeArch: "ia32", termuxArch: "i686", cargoTarget: "i686-linux-android", ndkClang: "i686-linux-android24-clang" },
	].map((t) => Object.freeze({ ...t, os: "android", libc: "bionic" })),
);

export function androidTarget(id) {
	return ANDROID_TARGETS.find((t) => t.id === id);
}
