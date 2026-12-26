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
  version = "1.12.0-xz.546.1.gf1097bb2";
  tag = "xz-v1.12.0-xz.546.1.gf1097bb2";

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
    "darwin-arm64" = "sha256-nO9Ub+rSEhVEcTfymJbmZPduFhJ6yJ6wh9Mca/Trulo=";
    "darwin-x64-baseline" = "sha256-rw3v9PGGaeNm2otVq8BpGByrzeWdYkrKDckRb4YygQs=";
    "linux-arm64-gnu" = "sha256-Z8FVe+Zdzg8Bt6Y5kWL1qRtwt8DEh35Vyb6sn1igkbQ=";
    "linux-x64-gnu-baseline" = "sha256-mdkdf5pficyVR2U+8qXqjxAIxJuq04O0Sb6jr1Tzqhw=";
    "linux-arm64-musl" = "sha256-A3uU9kc4L9IsaqC+pXKpoBvW59MS2ciL6xHyhUqs+Uk=";
    "linux-x64-musl-baseline" = "sha256-8ieIkouStnGWA/svke+etLa3Kfgdm6EZlxY88hvG+IY=";
    "freebsd-arm64" = "sha256-by8Hv9qGoA3lEpYpOUreaJo4gTLGvse2GzNyumFyPCw=";
    "freebsd-x64" = "sha256-i4y2Ju+zVAyr5fFFsRY1opSS7GQi5w9sVo0XjPWDv20=";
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
