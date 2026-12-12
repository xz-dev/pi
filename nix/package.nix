{
  buildFHSEnv,
  fd,
  fetchurl,
  lib,
  makeWrapper,
  ripgrep,
  source ? null,
  stdenv,
  unzip,
  wl-clipboard,
  xclip,
}:

let
  version = "1.10.0-xz.493.1.ga951b076";
  tag = "xz-v1.10.0-xz.493.1.ga951b076";

  packageJson =
    if source != null && builtins.pathExists (source + "/packages/coding-agent/package.json") then
      lib.importJSON (source + "/packages/coding-agent/package.json")
    else
      {
        description = "Pi coding agent";
      };

  targetMap = {
    "aarch64-darwin" = "darwin-arm64";
    "x86_64-darwin" = "darwin-x64-baseline";
    "aarch64-linux" = if stdenv.hostPlatform.isMusl then "linux-arm64-musl" else "linux-arm64-gnu";
    "x86_64-linux" = if stdenv.hostPlatform.isMusl then "linux-x64-musl-baseline" else "linux-x64-gnu-baseline";
    "aarch64-freebsd" = "freebsd-arm64";
    "x86_64-freebsd" = "freebsd-x64";
  };

  system = stdenv.hostPlatform.system;
  target = targetMap.${system} or (throw "Unsupported platform for pi: ${system}");

  # Pre-built release archive checksums for each platform from xz-dev/pi
  hashes = {
    "darwin-arm64" = "sha256-jm8uonJD0uxvskRe2YejAsKDV9SUVfaX2gl4WlMIcyA=";
    "darwin-x64-baseline" = "sha256-OWf9jQgJhpXFnu1cSdZ1hnaSzdVz8aRSkXXn7emeAeU=";
    "linux-arm64-gnu" = "sha256-Av3JHGrOSn6rhm0UmTv8ZMo30yPfIG8qRP30LxY69JQ=";
    "linux-x64-gnu-baseline" = "sha256-lqwNEqPdRsB2rQ7ptigCrte6UMyrd8PZdhQXhSaEvfY=";
    "linux-arm64-musl" = "sha256-aCe1zaR7RUmTuqKZtpQ7fJK/c9wpf0MsWR475fUhEL8=";
    "linux-x64-musl-baseline" = "sha256-yS6mqyc9buGhMJBBitItLJPU4TP3ap1dpV+s0ybsLho=";
    "freebsd-arm64" = "sha256-tkdwfn7eWd/4NCn5xm0SKnnWxchwwzd+3dfb9J5XyEI=";
    "freebsd-x64" = "sha256-JHWpsVR71ehrVBUzZa5UqIzqVP1wUZ2ovY0vCV5LjfU=";
  };

  tools = [ fd ripgrep ] ++ lib.optionals stdenv.hostPlatform.isLinux [ wl-clipboard xclip ];
  meta = {
    description = packageJson.description;
    homepage = "https://github.com/xz-dev/pi";
    license = lib.licenses.mit;
    mainProgram = "pi";
    platforms = builtins.attrNames targetMap;
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
  };

  # pi writes startup state under HOME; builders set HOME=/homeless-shelter, read-only on Darwin.
  installCheckPhase = ''
    # Explicit template path: bare `mktemp -d` does not reliably honor TMPDIR on
    # BSD/macos, so HOME would leak out of the private build tmp. TMPDIR is always
    # set in nix builders; if it is ever empty, mktemp fails loudly at the root.
    HOME="$(mktemp -d "$TMPDIR/pi-install-check.XXXXXX")"
    export HOME
    runHook preInstallCheck
    test "$("$out/bin/pi" --version)" = "${version}"
    PI_OFFLINE=1 "$out/bin/pi" --help > /dev/null
    runHook postInstallCheck
  '';

  raw = stdenv.mkDerivation {
    pname = "pi-unwrapped";
    inherit version meta;
    src = fetchurl {
      url = "https://github.com/xz-dev/pi/releases/download/${tag}/pi-${target}.zip";
      hash = hashes.${target} or (throw "Missing pre-built binary hash for target: ${target}");
    };
    nativeBuildInputs = [ unzip makeWrapper ];
    sourceRoot = ".";
    dontBuild = true;
    dontStrip = true;
    dontPatchELF = true;
    installPhase = ''
      runHook preInstall
      mkdir -p "$out/libexec" "$out/bin"
      install -m755 pi "$out/libexec/pi"
      touch "$out/libexec/.nix.managed.lock"
      makeWrapper "$out/libexec/pi" "$out/bin/pi" \
        --prefix PATH : ${lib.makeBinPath tools}
      runHook postInstall
    '';
    doInstallCheck = !stdenv.hostPlatform.isLinux;
    inherit installCheckPhase;
  };
in
if stdenv.hostPlatform.isLinux then
  # The embedded owner helper needs an FHS loader too; patching only pi is insufficient.
  buildFHSEnv {
    pname = "pi";
    inherit version meta;
    targetPkgs = pkgs: [ pkgs.glibc pkgs.stdenv.cc.cc.lib pkgs.libxcb ] ++ tools;
    runScript = "${raw}/bin/pi";
    extraInstallCommands = installCheckPhase;
    passthru.unwrapped = raw;
  }
else
  raw
