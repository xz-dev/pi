// SPDX-License-Identifier: BSD-3-Clause
// Stabilize rustc's temporary Natvis paths before the Windows release link.
use std::env;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::process::{self, Command};

fn natvis(arg: &str, dest: &Path) -> io::Result<Option<String>> {
    let Some((flag, value)) = arg.split_once(':') else {
        return Ok(None);
    };
    if !flag.eq_ignore_ascii_case("/natvis") {
        return Ok(None);
    }
    let path = Path::new(value);
    let Some(file) = path.file_name().and_then(OsStr::to_str) else {
        return Ok(None);
    };
    let Some(index) = file
        .strip_prefix("procward-")
        .and_then(|name| name.strip_suffix(".natvis"))
    else {
        return Ok(None);
    };
    let Some(suffix) = path
        .parent()
        .and_then(Path::file_name)
        .and_then(OsStr::to_str)
        .and_then(|name| name.strip_prefix("rustc"))
    else {
        return Ok(None);
    };
    if index.is_empty()
        || !index.bytes().all(|c| c.is_ascii_digit())
        || suffix.len() != 6
        || !suffix.bytes().all(|c| c.is_ascii_alphanumeric())
    {
        return Ok(None);
    }
    fs::create_dir_all(dest)?;
    let copy = dest.join(file);
    fs::copy(path, &copy)?;
    Ok(Some(format!("{flag}:{}", copy.display())))
}

fn unquote(arg: &str) -> &str {
    arg.strip_prefix('"')
        .and_then(|word| word.strip_suffix('"'))
        .unwrap_or(arg)
}

fn option<'a>(arg: &'a str, expected: &str) -> Option<&'a str> {
    let (name, value) = unquote(arg).split_once(':')?;
    name.eq_ignore_ascii_case(expected).then_some(value)
}

fn shipping_output(arg: &str) -> bool {
    option(arg, "/out").and_then(|name| Path::new(name).file_name())
        == Some(OsStr::new("procward.exe"))
}

fn capture_library_search<'a>(dest: &Path, args: impl Iterator<Item = &'a str>) -> io::Result<()> {
    let mut paths: Vec<_> = args
        .filter_map(|arg| option(arg, "/libpath"))
        .map(str::to_owned)
        .collect();
    if let Some(lib) = env::var_os("LIB") {
        paths.extend(env::split_paths(&lib).map(|p| p.display().to_string()));
    }
    fs::write(dest.join("library-search.txt"), paths.join("\n"))
}

fn response(source: &Path, dest: &Path) -> io::Result<PathBuf> {
    let bytes = fs::read(source)?;
    let le = bytes
        .strip_prefix(&[0xff, 0xfe])
        .filter(|b| b.len() % 2 == 0)
        .ok_or_else(|| {
            io::Error::new(
                ErrorKind::InvalidData,
                "expected rustc UTF-16LE linker response",
            )
        })?;
    let args = String::from_utf16(
        &le.chunks_exact(2)
            .map(|b| u16::from_le_bytes([b[0], b[1]]))
            .collect::<Vec<_>>(),
    )
    .map_err(|e| io::Error::new(ErrorKind::InvalidData, e))?;
    if !args.lines().any(shipping_output) {
        return Ok(source.to_owned());
    }
    let mut changed = false;
    let mut mapped = String::new();
    for line in args.split_inclusive('\n') {
        let (value, ending) = line
            .strip_suffix('\n')
            .map_or((line, ""), |val| (val, "\n"));
        let quoted = value.strip_prefix('"').and_then(|s| s.strip_suffix('"'));
        if let Some(rewrite) = natvis(quoted.unwrap_or(value), dest)? {
            changed = true;
            if quoted.is_some() {
                mapped.push('"');
            }
            mapped.push_str(&rewrite);
            if quoted.is_some() {
                mapped.push('"');
            }
            mapped.push_str(ending);
        } else {
            mapped.push_str(line);
        }
    }
    if !changed {
        return Ok(source.to_owned());
    }
    capture_library_search(dest, args.lines())?;
    let path = dest.join("normalized-linker-arguments");
    let normalized: Vec<u8> = std::iter::once(0xfeff)
        .chain(mapped.encode_utf16())
        .flat_map(u16::to_le_bytes)
        .collect();
    fs::write(&path, normalized)?;
    Ok(path)
}

fn run() -> io::Result<i32> {
    let var = |key| {
        env::var_os(key)
            .map(PathBuf::from)
            .ok_or_else(|| io::Error::new(ErrorKind::InvalidInput, key))
    };
    let lld = var("PROCWARD_WINDOWS_LLD")?;
    let dest = var("PROCWARD_WINDOWS_NATVIS")?;
    let args: Vec<_> = env::args_os().skip(1).collect();
    let direct_shipping = args
        .iter()
        .filter_map(|arg| arg.to_str())
        .any(shipping_output);
    let mut direct_changed = false;
    let mut cmd = Command::new(lld);
    cmd.args(["-flavor", "link"]);
    for arg in &args {
        let mut replacement = None;
        if let Some(text) = arg.to_str() {
            if let Some(path) = text
                .strip_prefix('@')
                .map(Path::new)
                .filter(|p| p.file_name() == Some(OsStr::new("linker-arguments")))
            {
                let file = response(path, &dest)?;
                let mut parameter = OsString::from("@");
                parameter.push(file);
                replacement = Some(parameter);
            } else if direct_shipping && let Some(mapped) = natvis(text, &dest)? {
                direct_changed = true;
                replacement = Some(mapped.into());
            }
        }
        cmd.arg(replacement.as_deref().unwrap_or(arg));
    }
    if direct_changed {
        capture_library_search(&dest, args.iter().filter_map(|arg| arg.to_str()))?;
    }
    Ok(cmd.status()?.code().unwrap_or(1))
}

fn main() {
    match run() {
        Ok(code) => process::exit(code),
        Err(error) => {
            eprintln!("Windows Natvis input normalization: {error}");
            process::exit(1);
        }
    }
}
