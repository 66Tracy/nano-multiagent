# bugfix-1218: Runtime Settings Hot-Update Timeout, Blocking Partition Fan-Out, and Fallback Feedback

## Problem Summary

On Windows intranet environments, modifying the safety review model (`llm.tool_approval_model`) or enabled worker runtimes (`worker_runtimes`) in Desktop Local Node settings—which is designed to hot-apply immediately without restarting—frequently timed out after 10s on the local bridge IPC and silently fell back to restarting the entire local Gateway service (~1 minute wall time with a silent spinner before displaying "已保存并重启本机服务生效").

### Root Causes (baseline `f99394e57`)

1. **Unbounded blocking inside `applyNodeRuntimeSettings` (`apps/node/src/worker-catalog-service.ts`)**:
   - After persisting `config.yaml` and updating in-memory `projectedAgents()`, `applyNodeRuntimeSettings` sequentially awaited:
     - `workerModelCatalog.snapshot()` — which blocks on cold executable discovery (`probeDesktopWorkers`) and CLI auth probes (`probeCliAuthStatus`, up to 5s each) when auth cache is cold or an auth probe is in flight;
     - `fanOutWorkerCatalog(...)` — called even when `workerRuntimesChanged === false` (e.g. only `tool_approval_model` changed), and sending `runtime.workers.catalog.updated` with no per-RPC timeout;
     - `Promise.all(partition.runtime.request('runtime.approval.reviewer.updated', ...))` — with no per-RPC timeout or bounded wait;
     - `syncGuardrailRuntimeState()` — awaiting `cliPartition.runtime.request('runtime.guardrail.updated', ...)` with no timeout and synchronously awaiting `reclaimDormantOrdinary()` (which can stop/suspend a DSH child process on Windows).
   - Any slow probe, congested partition RPC, or dormant DSH teardown pushed the handler past the 10s bridge timeout even though the setting had already been persisted and applied in memory.
2. **Bridge timeout conflated with bridge unreachable (`apps/node/src/local-admin.ts` & `apps/node/src/solo-bridge.ts`)**:
   - `requestBridgeUpdateRuntimeSettings` used a 10s default timeout and returned `null` for both timeout and unreachable/error sockets (and did not settle early on premature `close`).
   - `updateLocalNodeConfig` treated `null` as "bridge unavailable" and fell through to `config.persistNodeSettings` + `manageGateway(..., 'restart')`, restarting the entire local daemon (killing running tasks and triggering ~18s restart + ~19s server `catalog_refresh`).
   - `solo-bridge.ts` similarly treated timeout as unreachable and re-wrote `config.yaml` from disk.
3. **Unnecessary `ConfigurationInspector` invalidation (`apps/node/src/worker-catalog-service.ts`)**:
   - `applyNodeRuntimeSettings` called `publishCatalogChange()`, which invoked `inspector.invalidate()` in addition to `notifyImCapabilitiesChanged()`. Because `tool_approval_model`, `guardrail`, and `worker_runtimes` are projected outside `ConfigurationInspector` (in `projectModelCatalog`), invalidating the inspector unnecessarily killed the warm resident inspection worker and aborted in-flight tool/skill inspections, forcing a ~19s cold DSH `catalog_refresh` on Windows immediately after saving.
4. **Silent spinner during slow save or restart (`src/IM/frontend/src/desktop/`)**:
   - `DesktopLocalSaveBar` displayed only `"正在保存…"` while pending, without indicating when a restart is in progress (~30–60s) or when a hot-apply is taking longer than expected.
   - `localizeConfigSaveError` had no dedicated localized message for `runtime_settings_bridge_timeout`.

## Planned Changes

- **`apps/node/src/worker-models.ts`**:
  - Add `WorkerModelCatalogManager.immediateSnapshot()`: returns the current catalog immediately using cached probes and auth cache (triggering `startColdWarmup()` in the background if cold) without blocking on executable discovery or CLI auth probes.
- **`apps/node/src/worker-catalog-service.ts`**:
  - Use `workerModelCatalog.immediateSnapshot()` inside `applyNodeRuntimeSettings` (still triggering background refresh if newly enabled runtimes are unprobed).
  - Add bounded per-RPC timeouts (`DEFAULT_PARTITION_SETTINGS_RPC_TIMEOUT_MS = 5_000`) to `runtime.workers.catalog.updated`, `runtime.approval.reviewer.updated`, and `runtime.guardrail.updated`, plus 1-time background retry with revision fencing (`approvalRevision`) for `runtime.approval.reviewer.updated` on failure/timeout.
  - Skip `fanOutWorkerCatalog` inside `applyNodeRuntimeSettings` when `workerRuntimesChanged === false`.
  - Make `reclaimDormantOrdinary()` asynchronous inside `syncGuardrailRuntimeState()` so DSH process teardown never blocks hot-apply responses.
  - Bound the synchronous propagation wait inside `applyNodeRuntimeSettings` (`DEFAULT_HOT_APPLY_PROPAGATION_WAIT_MS = 1_500`, configurable for tests) so healthy partitions complete before returning (~ms) while slow/congested partitions finish asynchronously without tripping the bridge timeout.
  - Call `notifyImCapabilitiesChanged()` instead of `publishCatalogChange()` inside `applyNodeRuntimeSettings` so modifying `tool_approval_model` or `worker_runtimes` notifies IM without killing the warm `ConfigurationInspector` or triggering a cold ~19s tool/skill re-inspection.
- **`apps/node/src/local-admin.ts` & `apps/node/src/solo-bridge.ts`**:
  - Change `requestBridgeUpdateRuntimeSettings` to return a discriminated union `{ kind: 'ok' | 'error' | 'timeout' | 'unreachable' }`, raise default timeout to `20_000`ms, handle premature `close` immediately as `unreachable`, and accept optional `bridgeTimeoutMs` in `updateLocalNodeConfig`.
  - In `updateLocalNodeConfig`: on `kind === 'timeout'`, throw `LocalAdminHttpError(504, 'runtime_settings_bridge_timeout', ...)` instead of falling through to a full daemon restart; only fall through to persist + active-task-gated restart when `kind === 'unreachable'`.
  - In `solo-bridge.ts`: align with the discriminated union and propagate `504 runtime_settings_bridge_timeout` instead of clobbering disk config on timeout.
- **`src/IM/frontend/src/desktop/use-desktop-local-node.ts` & `src/IM/frontend/src/desktop/desktop-local-save-bar.tsx`**:
  - Add localized Chinese/English guidance in `localizeConfigSaveError` for `runtime_settings_bridge_timeout`.
  - Improve `DesktopLocalSaveBar` pending state to distinguish hot-apply vs explicit restart (~30–60s) and surface a clear status hint if a hot-apply save stays pending past 4s (e.g., slow node or unreachable-bridge restart fallback).

## Platform Parity

Platform-Parity-Exempt: Changes under `src/IM/frontend/src/desktop/` are exclusive to Desktop Local Node settings (`use-desktop-local-node.ts` and `desktop-local-save-bar.tsx`); Web IM and native iOS do not manage the local Desktop daemon bridge or local-node restart save bar.

## Verification Plan

- Add unit/regression tests in `apps/node/tests/node-runtime-settings.test.ts` covering:
  1. `applyNodeRuntimeSettings` returning quickly when `workerModelCatalog` probes/auth are cold or hanging, when a partition's `runtime.approval.reviewer.updated` / `runtime.workers.catalog.updated` hangs, and skipping unnecessary `fanOutWorkerCatalog` when only `tool_approval_model` changes.
  2. `requestBridgeUpdateRuntimeSettings` & `updateLocalNodeConfig` returning `504 runtime_settings_bridge_timeout` (without restarting or rewriting `config.yaml`) on a hanging bridge socket, while returning `unreachable` when the bridge socket is closed/absent.
- Add frontend unit tests for `localizeConfigSaveError` (`runtime_settings_bridge_timeout`) and `DesktopLocalSaveBar` pending states (restart notice & slow-save fallback hint).
- Run `pnpm build`, `pnpm typecheck`, targeted backend & frontend Vitest suites, `python scripts/check_source_size.py`, `python scripts/check_platform_parity.py`, and `python scripts/check_change_unit_archived.py` after archiving.
