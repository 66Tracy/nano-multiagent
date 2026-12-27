# Review: `bugfix-1193-desktop-lifecycle-seed-and-solo-reliability`

- **Verdict**: `Approved`
- **Reviewer**: Independent Code Reviewer (`research` subagent `ec7b2fe1-d8f0-466d-9252-e5bdabca75fe`)
- **Base Ref**: `origin/develop` (`66c80c9f565ebaa7b1aef7ac21b531fa60d7e0bb`)
- **Reviewed HEAD**: `cd028a58c204d87197b3ba0b1f43608b6f0f6df2`
- **Validated At**: `cd028a58c204d87197b3ba0b1f43608b6f0f6df2`

## Review Results

| Gate / Check | Verdict | Summary |
|---|---|---|
| Independent Code Review (`cd028a58c`) | Approved | Round 1 (`df83f2451`) raised 4 blocking + 2 non-blocking items; Round 2 (`cd028a58c`) verified all 6 closed, 0 remaining |
| Automated Desktop Rust & Contract Verification | Pass | 203 lib + 9 attachment_transfer + 1 instance_lock Rust tests + 19 contract pytests + source size & docs checks pass |

## Closed Findings

1. **Finding 1 (`apps/desktop/src/host_server/workspaces.rs`) — Closed**: `action == "remove"` now clears and persists `keep_alive_in_background = false` in `host_config` before calling `stop_managed_node_for_storage_key_async`, closing the lock-handoff resurrection window.
2. **Finding 2 (`apps/desktop/src/local_im/tests.rs`) — Closed**: Replaced `/bin/sh -c "sleep 30"` with `/bin/sh -c "sleep 30; true"`, awaited stable `ps` identity, reaped child on a background thread during real `reap_persisted_solo_im`, and asserted `<10s` exit + `!is_os_pid_alive` + `.solo-im.pid` removal.
3. **Finding 3 (`apps/desktop/src/host_server/solo_network.rs`) — Closed**: Deferred `lan::disable(&state)` until commit, reverted applied Tailscale `serve` and Solo IM LAN restart side effects on `sync_solo_access_policy` failure, and synchronized committed LAN state when combined LAN restart + `serve off` failure occurs.
4. **Finding 4 (`solo_network.rs`, `local_im/tailscale.rs`, `local_im/network.rs`) — Closed**: Added `disable_tailscale_serve_for_solo_explicit(&state, prev_ts)` and `reconcile_or_inspect_solo_network_with_intent(..., disabling_tailscale)` so disabling Tailscale never skips cleanup or swallows daemon/query errors when `cfg.solo_tailscale_enabled` has already been toggled.
5. **Non-blocking 1 (`apps/desktop/src/local_node/archive.rs`) — Closed**: `retire_broken_runtime_slot` delegates broken link/junction removal to `crate::file_io::remove_dir_all_with_retry`.
6. **Non-blocking 2 (`apps/desktop/src/local_node/seed_tests.rs`) — Closed**: Added `seed_withholds_ready_when_layout_verify_fails_and_recovers_damaged_ready_slot`.

## Verification Evidence

- `cargo test --manifest-path apps/desktop/Cargo.toml` -> 203 passed (lib) + 9 passed (`attachment_transfer`) + 1 passed (`instance_lock`), 0 failed
- `python3 scripts/check_source_size.py --base origin/develop` -> 0 blocking
- `./scripts/docs-check` -> passed
- `NANO_TEST_BASE_REF=origin/develop pytest tests/contract/test_runtime_dependency_contract.py tests/contract/test_test_naming_and_size_contract.py -q` -> 19 passed
- Platform note: Windows-only compilation and runtime paths (`MessageBoxW`, `SHOpenFolderAndSelectItems`, `taskkill.exe`, NTFS junctions) were statically audited and will execute on Windows CI.
