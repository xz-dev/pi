// Print GitHub Actions matrix outputs before scheduling native runners.
const [suite, scope] = process.argv.slice(2);
if (!["all", "non-macos"].includes(scope)) throw new Error(`Unknown runner scope: ${scope}`);
const selected = (rows) => rows.filter(({ runner }) => scope === "all" || !runner.startsWith("macos-"));

if (suite === "env") {
	const daemons = selected([
		{ runner: "ubuntu-latest", target: "x86_64-unknown-linux-musl", name: "linux-x64" },
		{ runner: "ubuntu-24.04-arm", target: "aarch64-unknown-linux-musl", name: "linux-arm64" },
		{ runner: "ubuntu-latest", target: "aarch64-linux-android", name: "android-arm64", android: "aarch64-linux-android24" },
		{ runner: "ubuntu-latest", target: "x86_64-linux-android", name: "android-x64", android: "x86_64-linux-android24" },
		{ runner: "macos-latest", target: "aarch64-apple-darwin", name: "darwin-arm64" },
		{ runner: "macos-latest", target: "x86_64-apple-darwin", name: "darwin-x64" },
		{ runner: "windows-latest", target: "x86_64-pc-windows-msvc", name: "windows-x64" },
		{ runner: "windows-11-arm", target: "aarch64-pc-windows-msvc", name: "windows-arm64" },
	]);
	console.log(`build=${JSON.stringify({ include: daemons })}`);
	const native = daemons.filter((row) => !row.android).map(({ runner: os, name }) => ({ os, name }));
	console.log(`native=${JSON.stringify({ include: native })}`);
	console.log(`test-runners=${JSON.stringify([...new Set(native.map(({ os }) => os))])}`);
	console.log(`names=${JSON.stringify(daemons.map(({ name }) => name))}`);
} else if (suite === "nix") {
	console.log(`build=${JSON.stringify({ include: selected([
		{ runner: "ubuntu-latest", system: "x86_64-linux" },
		{ runner: "ubuntu-24.04-arm", system: "aarch64-linux" },
		{ runner: "macos-latest", system: "aarch64-darwin" },
		{ runner: "macos-15-intel", system: "x86_64-darwin" },
	]) })}`);
} else {
	throw new Error(`Unknown CI suite: ${suite}`);
}
