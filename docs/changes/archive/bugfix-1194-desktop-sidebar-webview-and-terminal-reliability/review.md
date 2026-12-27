# Review — bugfix-1194-desktop-sidebar-webview-and-terminal-reliability

- Reviewed HEAD: `4fc75f9699f99e31970ca5048b234fe28b883528`
- Validated At: `4fc75f9699f99e31970ca5048b234fe28b883528`
- Base: `origin/develop`

## Review Results

| Gate | Verdict | Notes |
|---|---|---|
| Independent Code Review (`change-code-review`) | Approved | Round 1 (`9cd14a664`) & Round 2 (`3d7483a27`) blocking/non-blocking findings all resolved and verified closed in Round 3 (`4fc75f969`). |
| Desktop Rust Test Suite | Pass | `cargo test --manifest-path apps/desktop/Cargo.toml`: 216 passed (206 lib + 9 `attachment_transfer` + 1 `instance_lock`), 0 failed. |
| Frontend Vitest & Typecheck | Pass | 6 test files / 25 tests passed (`desktop-terminal-stream`, `sidebar-browser`, `sidebar-terminal`, `sidebar-terminal-runtime`, `sidebar-shell`, `desktop-sidebar-host-panel`); `tsc -b --noEmit` passed. |
| Repo Gates (`docs-check`, `check_source_size`, `check_platform_parity`, contracts) | Pass | All checks passed with 0 blockers (`Platform-Parity-Exempt` declared for Desktop-only sidebar WebView & local PTY UI). |

## Summary of Addressed Review Findings

- Windows `cancel_download` clones `ICoreWebView2DownloadOperation` and drops `active_downloads()` mutex prior to COM `State()` / `Cancel()` calls, preventing UI STA self-deadlock and propagating `Cancel()` errors.
- macOS `cancel_download` preserves `DOWNLOAD_ID_BY_PTR` until either `downloadDidFinish:` completes or the cancel completion handler removes its own entry before `finalize_download_cancelled`, preventing deletion of racing completed downloads.
- `handle_download_action("cancel")` emits `download_updated(status: "completed")` when hitting `AlreadyCompleted`.
- `open_or_activate_tab` emits `nav_state(is_loading: true)` prior to `wv.navigate(target)`; `SidebarBrowserView::openOrNavigateUrl` includes `isBlank` in dependencies, gates pre-await optimistic transition on `!isBlank && forceCreate`, and guards post-await updates against clobbering fast `navigation_failed`.
- Added orphan PTY cleanup when a terminal tab closes during an in-flight reconnect, `restartingRef` double-click serialization in `SidebarTerminalView`, synchronous main-thread `cleanup_tab_delegates_on_main_thread`, and URL validation prior to clearing `last_nav_failed`.
