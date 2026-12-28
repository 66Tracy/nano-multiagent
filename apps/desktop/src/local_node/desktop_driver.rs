//! Bundled macOS `CuaDriver.app` and Windows `cua-driver.exe` extraction, reuse, silent launch, and macOS System Settings navigation.
use super::archive::extract_zip;
use super::assets::{default_seed_archives_dir, file_sha256};
use crate::config::{append_host_log, append_private_jsonl, write_private_json, DesktopPaths};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

pub const CUA_DRIVER_VERSION: &str = "0.87.0";
pub const CUA_DRIVER_DESCRIPTOR_NAME: &str = "desktop-cua-driver-darwin-arm64.json";
pub const CUA_DRIVER_WIN32_DESCRIPTOR_NAME: &str = "desktop-cua-driver-win32-x64.json";
pub const CUA_DRIVER_APP_NAME: &str = "CuaDriver.app";
pub const CUA_DRIVER_WIN32_DIR_NAME: &str = "cua-driver";
const CUA_DRIVER_READY_MARKER: &str = ".cua-driver-ready.json";
const CUA_DRIVER_LOCK_DIR: &str = ".cua-driver-extract.lock";

static ACTIVE_SEED_DIR: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();

pub fn record_active_seed_archives_dir(seed_dir: Option<&Path>) {
    let slot = ACTIVE_SEED_DIR.get_or_init(|| Mutex::new(None));
    if let Ok(mut guard) = slot.lock() {
        *guard = seed_dir.filter(|p| p.is_dir()).map(Path::to_path_buf);
    }
}

pub(crate) fn resolved_seed_archives_dir(explicit: Option<&Path>) -> Option<PathBuf> {
    if let Some(dir) = explicit.filter(|p| p.is_dir()) {
        return Some(dir.to_path_buf());
    }
    if let Some(dir) = ACTIVE_SEED_DIR
        .get()
        .and_then(|slot| slot.lock().ok())
        .and_then(|guard| guard.clone())
        .filter(|p| p.is_dir())
    {
        return Some(dir);
    }
    default_seed_archives_dir(None)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CuaDriverReadyMarker {
    version: String,
    sha256: String,
    app_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    binary_path: Option<String>,
}

struct ExtractLockGuard(PathBuf);

impl Drop for ExtractLockGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir(&self.0);
    }
}

fn acquire_extract_lock(helpers_dir: &Path) -> Result<ExtractLockGuard, String> {
    let lock_dir = helpers_dir.join(CUA_DRIVER_LOCK_DIR);
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        match fs::create_dir(&lock_dir) {
            Ok(()) => return Ok(ExtractLockGuard(lock_dir)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                let stale = fs::metadata(&lock_dir)
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|t| SystemTime::now().duration_since(t).ok())
                    .is_some_and(|age| age > Duration::from_secs(60));
                if stale {
                    let _ = fs::remove_dir(&lock_dir);
                    continue;
                }
                if Instant::now() >= deadline {
                    return Err("Timed out waiting for CuaDriver extraction lock".to_string());
                }
                std::thread::sleep(Duration::from_millis(80));
            }
            Err(e) => return Err(format!("Create CuaDriver extraction lock: {e}")),
        }
    }
}

fn windows_system_cua_candidates() -> Vec<PathBuf> {
    if let Ok(explicit) = std::env::var("CREWDEN_SYSTEM_CUA_DRIVER_EXE") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return vec![PathBuf::from(trimmed)];
        }
    }
    let mut out = Vec::new();
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        let root = PathBuf::from(local_app_data.trim());
        out.push(root.join("Programs").join("Cua").join("cua-driver").join("bin").join("cua-driver.exe"));
        out.push(root.join("Programs").join("trycua").join("cua-driver-rs").join("bin").join("cua-driver.exe"));
        out.push(root.join("cua-driver").join("cua-driver.exe"));
    }
    if let Ok(profile) = std::env::var("USERPROFILE") {
        let trimmed = profile.trim();
        if !trimmed.is_empty() {
            out.push(PathBuf::from(trimmed).join(".local").join("bin").join("cua-driver.exe"));
        }
    }
    if let Ok(path_env) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_env) {
            out.push(dir.join("cua-driver.exe"));
        }
    }
    out
}

/// Resolve an already-installed system `CuaDriver.app` (macOS) or `cua-driver.exe` (Windows).
pub fn resolve_existing_system_cua_driver() -> Option<PathBuf> {
    if cfg!(target_os = "macos") {
        let app_path = std::env::var("CREWDEN_SYSTEM_CUA_DRIVER_APP")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/Applications/CuaDriver.app"));
        if app_path.join("Contents/MacOS/cua-driver").is_file() {
            return Some(app_path);
        }
        return None;
    }
    if cfg!(target_os = "windows") {
        for candidate in windows_system_cua_candidates() {
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        return None;
    }
    None
}

fn find_extracted_app(stage_root: &Path) -> Option<PathBuf> {
    let direct = stage_root.join(CUA_DRIVER_APP_NAME);
    if direct.join("Contents/MacOS/cua-driver").is_file() {
        return Some(direct);
    }
    let entries = fs::read_dir(stage_root).ok()?;
    for entry in entries.flatten() {
        let candidate = entry.path().join(CUA_DRIVER_APP_NAME);
        if candidate.join("Contents/MacOS/cua-driver").is_file() {
            return Some(candidate);
        }
    }
    None
}

fn has_windows_driver_files(dir: &Path) -> bool {
    dir.join("cua-driver.exe").is_file() && dir.join("cua-driver-uia.exe").is_file()
}

fn find_extracted_windows_dir(stage_root: &Path) -> Option<PathBuf> {
    if has_windows_driver_files(stage_root) {
        return Some(stage_root.to_path_buf());
    }
    let entries = fs::read_dir(stage_root).ok()?;
    for entry in entries.flatten() {
        let candidate = entry.path();
        if candidate.is_dir() && has_windows_driver_files(&candidate) {
            return Some(candidate);
        }
    }
    None
}

/// Extract a SHA-256-verified Windows `cua-driver` zip archive into `<helpers>/cua-driver/`.
pub(crate) fn extract_bundled_windows_cua_driver(
    helpers_dir: &Path,
    seed_root: &Path,
) -> Result<Option<PathBuf>, String> {
    let descriptor_path = seed_root.join(CUA_DRIVER_WIN32_DESCRIPTOR_NAME);
    if !descriptor_path.is_file() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&descriptor_path)
        .map_err(|e| format!("Read {}: {e}", descriptor_path.display()))?;
    let desc: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    let archive_name = desc["archive"]
        .as_str()
        .filter(|s| !s.is_empty() && *s != "." && *s != ".." && !s.contains('/') && !s.contains('\\'))
        .ok_or_else(|| "Windows CuaDriver descriptor missing archive".to_string())?;
    let expected_sha = desc["sha256"]
        .as_str()
        .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .map(str::to_ascii_lowercase)
        .ok_or_else(|| "Windows CuaDriver descriptor missing sha256".to_string())?;
    let version = desc["version"].as_str().unwrap_or(CUA_DRIVER_VERSION).to_string();
    let archive_path = seed_root.join(archive_name);
    if !archive_path.is_file() {
        return Err(format!("Missing bundled Windows CuaDriver archive {}", archive_path.display()));
    }

    fs::create_dir_all(helpers_dir)
        .map_err(|e| format!("Create helpers dir {}: {e}", helpers_dir.display()))?;
    let _lock = acquire_extract_lock(helpers_dir)?;

    let target_dir = helpers_dir.join(CUA_DRIVER_WIN32_DIR_NAME);
    let ready_marker = helpers_dir.join(CUA_DRIVER_READY_MARKER);
    if has_windows_driver_files(&target_dir) {
        if let Ok(marker_raw) = fs::read_to_string(&ready_marker) {
            if let Ok(marker) = serde_json::from_str::<CuaDriverReadyMarker>(&marker_raw) {
                if marker.sha256.eq_ignore_ascii_case(&expected_sha) {
                    return Ok(Some(target_dir.join("cua-driver.exe")));
                }
            }
        }
    }

    let actual_sha = file_sha256(&archive_path)
        .map_err(|e| format!("Hash {}: {e}", archive_path.display()))?
        .to_ascii_lowercase();
    if actual_sha != expected_sha {
        return Err(format!(
            "Bundled Windows CuaDriver archive SHA-256 mismatch: expected {expected_sha}, got {actual_sha}"
        ));
    }

    let stage = tempfile::Builder::new()
        .prefix(".cua-driver-stage-")
        .tempdir_in(helpers_dir)
        .map_err(|e| format!("Create Windows CuaDriver staging dir: {e}"))?;
    let unpacked = stage.path().join("unpacked");
    fs::create_dir_all(&unpacked)
        .map_err(|e| format!("Create Windows CuaDriver unpack dir: {e}"))?;
    extract_zip(&archive_path, &unpacked)?;
    let staged_dir = find_extracted_windows_dir(&unpacked)
        .ok_or_else(|| "Extracted Windows CuaDriver archive missing cua-driver.exe or cua-driver-uia.exe".to_string())?;

    let backup_dir = stage.path().join("previous");
    let had_previous = target_dir.exists();
    if had_previous {
        crate::file_io::rename_with_retry(&target_dir, &backup_dir)
            .map_err(|e| format!("Stage previous Windows cua-driver dir: {e}"))?;
    }
    if let Err(err) = crate::file_io::rename_with_retry(&staged_dir, &target_dir) {
        if had_previous {
            let _ = crate::file_io::rename_with_retry(&backup_dir, &target_dir);
        }
        return Err(format!("Install extracted Windows cua-driver dir: {err}"));
    }
    let binary_path = target_dir.join("cua-driver.exe");
    write_private_json(
        &ready_marker,
        &CuaDriverReadyMarker {
            version,
            sha256: expected_sha,
            app_path: target_dir.to_string_lossy().to_string(),
            binary_path: Some(binary_path.to_string_lossy().to_string()),
        },
    )?;
    Ok(Some(binary_path))
}

/// Ensure the bundled macOS `CuaDriver.app` or Windows `cua-driver.exe` is extracted under
/// `<desktop_home>/helpers/` unless an existing system installation is already available to reuse.
pub fn ensure_bundled_cua_driver_extracted(
    paths: &DesktopPaths,
    seed_dir: Option<&Path>,
) -> Result<Option<PathBuf>, String> {
    if !cfg!(target_os = "macos") && !cfg!(target_os = "windows") {
        return Ok(None);
    }
    if let Some(system_driver) = resolve_existing_system_cua_driver() {
        return Ok(Some(system_driver));
    }
    let Some(seed_root) = resolved_seed_archives_dir(seed_dir) else {
        return Ok(None);
    };
    let helpers_dir = paths.desktop_home.join("helpers");

    if cfg!(target_os = "windows") {
        return extract_bundled_windows_cua_driver(&helpers_dir, &seed_root);
    }

    let descriptor_path = seed_root.join(CUA_DRIVER_DESCRIPTOR_NAME);
    if !descriptor_path.is_file() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&descriptor_path)
        .map_err(|e| format!("Read {}: {e}", descriptor_path.display()))?;
    let desc: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    let archive_name = desc["archive"]
        .as_str()
        .filter(|s| !s.is_empty() && *s != "." && *s != ".." && !s.contains('/') && !s.contains('\\'))
        .ok_or_else(|| "CuaDriver descriptor missing archive".to_string())?;
    let expected_sha = desc["sha256"]
        .as_str()
        .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .map(str::to_ascii_lowercase)
        .ok_or_else(|| "CuaDriver descriptor missing sha256".to_string())?;
    let version = desc["version"].as_str().unwrap_or(CUA_DRIVER_VERSION).to_string();
    let archive_path = seed_root.join(archive_name);
    if !archive_path.is_file() {
        return Err(format!("Missing bundled CuaDriver archive {}", archive_path.display()));
    }

    fs::create_dir_all(&helpers_dir)
        .map_err(|e| format!("Create helpers dir {}: {e}", helpers_dir.display()))?;
    let _lock = acquire_extract_lock(&helpers_dir)?;

    if let Some(system_app) = resolve_existing_system_cua_driver() {
        return Ok(Some(system_app));
    }
    let target_app = helpers_dir.join(CUA_DRIVER_APP_NAME);
    let ready_marker = helpers_dir.join(CUA_DRIVER_READY_MARKER);
    if target_app.join("Contents/MacOS/cua-driver").is_file() {
        if let Ok(marker_raw) = fs::read_to_string(&ready_marker) {
            if let Ok(marker) = serde_json::from_str::<CuaDriverReadyMarker>(&marker_raw) {
                if marker.sha256.eq_ignore_ascii_case(&expected_sha) {
                    return Ok(Some(target_app));
                }
            }
        }
    }

    let actual_sha = file_sha256(&archive_path)
        .map_err(|e| format!("Hash {}: {e}", archive_path.display()))?
        .to_ascii_lowercase();
    if actual_sha != expected_sha {
        return Err(format!(
            "Bundled CuaDriver archive SHA-256 mismatch: expected {expected_sha}, got {actual_sha}"
        ));
    }

    let stage = tempfile::Builder::new()
        .prefix(".cua-driver-stage-")
        .tempdir_in(&helpers_dir)
        .map_err(|e| format!("Create CuaDriver staging dir: {e}"))?;
    let tar_out = Command::new("/usr/bin/tar")
        .arg("-xzf")
        .arg(&archive_path)
        .arg("-C")
        .arg(stage.path())
        .output()
        .map_err(|e| format!("Execute tar for CuaDriver: {e}"))?;
    if !tar_out.status.success() {
        return Err(format!(
            "Extract CuaDriver archive failed: {}",
            String::from_utf8_lossy(&tar_out.stderr).trim()
        ));
    }
    let staged_app = find_extracted_app(stage.path())
        .ok_or_else(|| "Extracted CuaDriver archive missing CuaDriver.app executable".to_string())?;

    // Preserve macOS extended attributes / Gatekeeper assessment without stripping com.apple.quarantine.
    let backup_app = stage.path().join("previous.app");
    let had_previous = target_app.exists();
    if had_previous {
        fs::rename(&target_app, &backup_app)
            .map_err(|e| format!("Stage previous CuaDriver.app: {e}"))?;
    }
    if let Err(err) = fs::rename(&staged_app, &target_app) {
        if had_previous {
            let _ = fs::rename(&backup_app, &target_app);
        }
        return Err(format!("Install extracted CuaDriver.app: {err}"));
    }
    write_private_json(
        &ready_marker,
        &CuaDriverReadyMarker {
            version,
            sha256: expected_sha,
            app_path: target_app.to_string_lossy().to_string(),
            binary_path: Some(target_app.join("Contents/MacOS/cua-driver").to_string_lossy().to_string()),
        },
    )?;
    Ok(Some(target_app))
}

/// Silently launch `CuaDriver.app` in background via LaunchServices (`com.trycua.driver` TCC identity).
pub fn start_cua_driver_silently(app_path: &Path) -> Result<(), String> {
    if !cfg!(target_os = "macos") {
        return Ok(());
    }
    if std::env::var("CREWDEN_SUPPRESS_OS_OPEN").as_deref() == Ok("1") {
        return Ok(());
    }
    let status = Command::new("/usr/bin/open")
        .args(["-g", "-j", "-a"])
        .arg(app_path)
        .args(["--args", "serve", "--no-permissions-gate"])
        .status()
        .map_err(|e| format!("Launch CuaDriver silently: {e}"))?;
    if !status.success() {
        return Err(format!("open CuaDriver exited with {status}"));
    }
    Ok(())
}

/// Map a strict permission target enum to its static macOS System Settings URL.
pub fn macos_desktop_permissions_url(target: &str) -> Option<&'static str> {
    match target {
        "screen_recording" => {
            Some("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
        }
        "accessibility" => {
            Some("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
        }
        "privacy" => Some("x-apple.systempreferences:com.apple.preference.security?Privacy"),
        _ => None,
    }
}

/// Open the exact macOS System Settings privacy pane (strict static allowlist, zero interpolation).
pub fn open_macos_desktop_permissions(
    paths: &DesktopPaths,
    seed_dir: Option<&Path>,
    target: &str,
    ensure_running: bool,
) -> Result<(), (&'static str, String)> {
    let Some(url) = macos_desktop_permissions_url(target) else {
        return Err((
            "invalid_target",
            "Target must be one of accessibility, screen_recording, or privacy".to_string(),
        ));
    };
    if !cfg!(target_os = "macos") {
        return Err((
            "unsupported_platform",
            "Desktop permissions settings are only available on macOS".to_string(),
        ));
    }
    append_private_jsonl(
        &paths.open_actions_log_path(),
        &json!({
            "action": "open_desktop_permissions",
            "target": target,
            "url": url,
            "ensure_running": ensure_running,
        }),
    );
    if ensure_running {
        match ensure_bundled_cua_driver_extracted(paths, seed_dir) {
            Ok(Some(app_path)) => {
                if let Err(err) = start_cua_driver_silently(&app_path) {
                    append_host_log(Some(paths), "WARN", &format!("ensure CuaDriver before settings open failed: {err}"));
                }
            }
            Ok(None) => {}
            Err(err) => {
                append_host_log(Some(paths), "WARN", &format!("extract bundled CuaDriver failed: {err}"));
            }
        }
    }
    if std::env::var("CREWDEN_SUPPRESS_OS_OPEN").as_deref() == Ok("1") {
        return Ok(());
    }
    let status = Command::new("/usr/bin/open")
        .arg(url)
        .status()
        .map_err(|e| ("desktop_launch_failed", format!("Failed to open System Settings: {e}")))?;
    if !status.success() {
        return Err((
            "desktop_launch_failed",
            format!("System Settings exited with status {status}"),
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(target_os = "macos")]
    use std::sync::Mutex;

    #[cfg(target_os = "macos")]
    static ENV_LOCK: Mutex<()> = Mutex::new(());

    #[cfg(target_os = "macos")]
    fn make_paths(root: &Path) -> DesktopPaths {
        DesktopPaths::resolve(&crate::config::DesktopCliOptions {
            isolated_root: Some(root.to_path_buf()),
            ..Default::default()
        })
        .unwrap()
    }

    #[test]
    fn allowlist_maps_only_expected_macos_targets() {
        assert_eq!(
            macos_desktop_permissions_url("screen_recording"),
            Some("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
        );
        assert_eq!(
            macos_desktop_permissions_url("accessibility"),
            Some("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
        );
        assert_eq!(
            macos_desktop_permissions_url("privacy"),
            Some("x-apple.systempreferences:com.apple.preference.security?Privacy")
        );
        assert_eq!(macos_desktop_permissions_url("file:///etc/passwd"), None);
        assert_eq!(macos_desktop_permissions_url("arbitrary"), None);
    }

    #[test]
    fn extracts_bundled_windows_zip_and_verifies_both_executables() {
        let tmp = tempfile::tempdir().unwrap();
        let helpers_dir = tmp.path().join("helpers");
        let seed_dir = tmp.path().join("seed-archives");
        fs::create_dir_all(&seed_dir).unwrap();

        let src_dir = tmp.path().join("src/cua-driver-rs-0.87.0-windows-x86_64-cli");
        fs::create_dir_all(&src_dir).unwrap();
        fs::write(src_dir.join("cua-driver.exe"), b"MZ-driver").unwrap();
        fs::write(src_dir.join("cua-driver-uia.exe"), b"MZ-uia").unwrap();

        let archive = seed_dir.join("desktop-cua-driver-win32-x64.zip");
        // Create a real zip archive with Python zipfile (avoiding the Windows Store python3 alias stub).
        let python_bin = if cfg!(windows) { "python" } else { "python3" };
        let py_status = Command::new(python_bin)
            .args([
                "-c",
                "import sys, zipfile, pathlib; root=pathlib.Path(sys.argv[1]); out=sys.argv[2]; z=zipfile.ZipFile(out,'w'); [z.write(p, p.relative_to(root).as_posix()) for p in root.rglob('*') if p.is_file()]; z.close()",
            ])
            .arg(tmp.path().join("src"))
            .arg(&archive)
            .status()
            .unwrap();
        assert!(py_status.success());

        let sha = file_sha256(&archive).unwrap();
        fs::write(
            seed_dir.join(CUA_DRIVER_WIN32_DESCRIPTOR_NAME),
            serde_json::to_vec(&json!({
                "version": CUA_DRIVER_VERSION,
                "archive": "desktop-cua-driver-win32-x64.zip",
                "sha256": sha,
                "size": fs::metadata(&archive).unwrap().len(),
                "app_name": "Cua Driver",
            }))
            .unwrap(),
        )
        .unwrap();

        let extracted = extract_bundled_windows_cua_driver(&helpers_dir, &seed_dir)
            .unwrap()
            .expect("windows bundled driver extracted");
        assert_eq!(extracted, helpers_dir.join("cua-driver/cua-driver.exe"));
        assert!(helpers_dir.join("cua-driver/cua-driver.exe").is_file());
        assert!(helpers_dir.join("cua-driver/cua-driver-uia.exe").is_file());
        let marker: Value = serde_json::from_str(
            &fs::read_to_string(helpers_dir.join(CUA_DRIVER_READY_MARKER)).unwrap(),
        )
        .unwrap();
        assert_eq!(marker["version"], CUA_DRIVER_VERSION);
        assert_eq!(marker["sha256"], sha);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn extracts_bundled_archive_on_clean_mac_and_reuses_system_app_when_present() {
        let _guard = ENV_LOCK.lock().unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let paths = make_paths(&tmp.path().join("home"));
        let seed_dir = tmp.path().join("seed-archives");
        fs::create_dir_all(&seed_dir).unwrap();

        // Build a synthetic CuaDriver.app tarball.
        let src_dir = tmp.path().join("src");
        let bin = src_dir.join("CuaDriver.app/Contents/MacOS/cua-driver");
        fs::create_dir_all(bin.parent().unwrap()).unwrap();
        fs::write(&bin, "#!/bin/sh\necho ok\n").unwrap();
        let archive = seed_dir.join("desktop-cua-driver-darwin-arm64.tar.gz");
        let status = Command::new("/usr/bin/tar")
            .args(["-czf"])
            .arg(&archive)
            .args(["-C"])
            .arg(&src_dir)
            .arg("CuaDriver.app")
            .status()
            .unwrap();
        assert!(status.success());
        let sha = file_sha256(&archive).unwrap();
        fs::write(
            seed_dir.join(CUA_DRIVER_DESCRIPTOR_NAME),
            serde_json::to_vec(&json!({
                "version": CUA_DRIVER_VERSION,
                "archive": "desktop-cua-driver-darwin-arm64.tar.gz",
                "sha256": sha,
                "size": fs::metadata(&archive).unwrap().len(),
                "bundle_id": "com.trycua.driver",
                "app_name": "Cua Driver",
            }))
            .unwrap(),
        )
        .unwrap();

        // Clean Mac simulation: override system path to nonexistent.
        let nonexistent = tmp.path().join("no-system-cua.app");
        unsafe {
            std::env::set_var("CREWDEN_SYSTEM_CUA_DRIVER_APP", &nonexistent);
            std::env::set_var("CREWDEN_SUPPRESS_OS_OPEN", "1");
        }
        let extracted = ensure_bundled_cua_driver_extracted(&paths, Some(&seed_dir))
            .unwrap()
            .expect("bundled app extracted");
        assert_eq!(extracted, paths.desktop_home.join("helpers/CuaDriver.app"));
        assert!(extracted.join("Contents/MacOS/cua-driver").is_file());

        // Open permissions action records audit log without launching OS window.
        open_macos_desktop_permissions(&paths, Some(&seed_dir), "screen_recording", true).unwrap();
        let log_raw = fs::read_to_string(paths.open_actions_log_path()).unwrap();
        assert!(log_raw.contains("Privacy_ScreenCapture"));

        // Upgrade Mac simulation: system app exists -> reused without unpacking into fresh home.
        let fake_sys = tmp.path().join("sys/CuaDriver.app");
        fs::create_dir_all(fake_sys.join("Contents/MacOS")).unwrap();
        fs::write(fake_sys.join("Contents/MacOS/cua-driver"), "#!/bin/sh\n").unwrap();
        let upgrade_paths = make_paths(&tmp.path().join("upgrade-home"));
        unsafe {
            std::env::set_var("CREWDEN_SYSTEM_CUA_DRIVER_APP", &fake_sys);
        }
        let reused = ensure_bundled_cua_driver_extracted(&upgrade_paths, Some(&seed_dir))
            .unwrap()
            .expect("system app reused");
        assert_eq!(reused, fake_sys);
        assert!(!upgrade_paths.desktop_home.join("helpers/CuaDriver.app").exists());

        unsafe {
            std::env::remove_var("CREWDEN_SYSTEM_CUA_DRIVER_APP");
            std::env::remove_var("CREWDEN_SUPPRESS_OS_OPEN");
        }
    }
}
