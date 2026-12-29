import {
  isCustomAcpWorkerRuntime,
  isExternalCliMainRuntime,
  inheritedWorkerRuntime,
  type AgentConfiguration,
  type WorkerRuntimeCatalogItem,
  type ExternalCliMainRuntime,
  type ResolvedAcpWorkerLaunchConfig,
} from '@nano/product-contracts';
import { resolveWorkerDispatch, resolveWorkerModelForRuntime } from '../drivers/policy.js';
import { hashAcpLaunchSignature, type WorkerRuntimeFingerprint } from './worker-warm-pool.js';

export interface WorkerRuntimeSelectionInput {
  runtime: ExternalCliMainRuntime;
  requestedModel?: string;
  requestedReasoningEffort?: string;
  hasThread: boolean;
}

export interface SyncableAcpWorker {
  runtime: ExternalCliMainRuntime;
  state: 'starting' | 'running' | 'completed' | 'interrupted' | 'failed';
  runtimeFingerprint?: WorkerRuntimeFingerprint;
  configDirty?: boolean;
  driver?: unknown;
  bridge?: unknown;
}

/** Resolve an allowed external CLI worker runtime against the agent's worker policy and node catalog. */
function resolveAllowedWorkerRuntime(
  config: AgentConfiguration,
  requested?: string,
): ExternalCliMainRuntime {
  const enabled = config.workerRuntimes ?? (config.workerRuntime ? [config.workerRuntime] : []);
  const policy = config.workerPolicy;
  const runtime = requested ?? policy?.default_runtime ?? inheritedWorkerRuntime(enabled, config.mainRuntime ?? 'dsh');
  if (!runtime) throw new Error('No external CLI worker runtime is available on this node.');
  if (runtime === 'dsh') throw new Error('External CLI main agents cannot delegate to DSH workers.');
  if (!isExternalCliMainRuntime(runtime)) throw new Error(`Unsupported worker runtime: ${runtime}`);
  if (!enabled.includes(runtime) || (policy && !policy.allowed_runtimes.includes(runtime))) {
    throw new Error(`Worker runtime "${runtime}" is not allowed by worker_policy or is disabled on this node.`);
  }
  return runtime;
}

/**
 * Resolve current grants and defaults for a new CLI worker.
 * Store only the caller's choices so policy changes invalidate warm drivers.
 */
export function resolveCliWorkerSelection(
  config: AgentConfiguration,
  catalog: readonly WorkerRuntimeCatalogItem[] | undefined,
  requested: { runtime?: string; model?: string; reasoningEffort?: string },
) {
  const enabled = catalog
    ? catalog.filter(row => row.enabled && row.runtime !== 'dsh').map(row => row.runtime)
    : config.workerRuntimes;
  const current = { ...config, workerRuntimes: enabled };
  const runtime = resolveAllowedWorkerRuntime(current, requested.runtime);
  const decision = resolveWorkerDispatch(current, catalog ?? [], [], { ...requested, runtime });
  if (!decision.ok) throw new Error(decision.message);
  return { ...decision, runtime };
}

/** Build the launch/capability fingerprint used to decide warm worker reuse vs. rebuild. */
export function computeWorkerRuntimeFingerprint(params: {
  config: AgentConfiguration;
  worker: WorkerRuntimeSelectionInput;
  catalog?: readonly WorkerRuntimeCatalogItem[];
  isResume: boolean;
  hasComputerHost: boolean;
  executableOverrides?: Partial<Record<ExternalCliMainRuntime, string>>;
  resolveAcpLaunch?: (runtime: ExternalCliMainRuntime) => ResolvedAcpWorkerLaunchConfig | undefined;
}): WorkerRuntimeFingerprint {
  const { config, worker } = params;
  const acpLaunch = isCustomAcpWorkerRuntime(worker.runtime)
    ? params.resolveAcpLaunch?.(worker.runtime)
    : undefined;
  // A continuation retains the assigned runtime, while model restrictions still apply.
  const request = { runtime: worker.runtime, model: worker.requestedModel, reasoningEffort: worker.requestedReasoningEffort };
  const selection = params.isResume
    ? resolveWorkerModelForRuntime(config, params.catalog ?? [], [], worker.runtime, request)
    : resolveCliWorkerSelection(config, params.catalog, request);
  if (!selection.ok) throw new Error(selection.message);
  const { cliModel: model, cliReasoningEffort: reasoningEffort } = selection;
  const hasComputer = Boolean(params.hasComputerHost && config.toolAllowlist?.includes('computer_use'));
  return {
    hasThread: worker.hasThread,
    hasComputer,
    model,
    reasoningEffort,
    acpSignature: hashAcpLaunchSignature(acpLaunch, params.executableOverrides?.[worker.runtime]),
  };
}

/** Gently invalidate warm or running custom ACP workers whose launch configuration changed. */
export function syncWorkerAcpLaunches<W extends SyncableAcpWorker>(params: {
  workers: Iterable<W>;
  executableOverrides?: Partial<Record<ExternalCliMainRuntime, string>>;
  resolveAcpLaunch?: (runtime: ExternalCliMainRuntime) => ResolvedAcpWorkerLaunchConfig | undefined;
  closeIdleWorker: (worker: W) => void;
}): void {
  for (const worker of params.workers) {
    if (!isCustomAcpWorkerRuntime(worker.runtime)) continue;
    const nextLaunch = params.resolveAcpLaunch?.(worker.runtime);
    // Only invalidate when the engine still exists with a changed launch signature; never interrupt deleted engines.
    if (!nextLaunch) continue;
    const currentSig = worker.runtimeFingerprint?.acpSignature;
    if (!currentSig) continue;
    const nextSig = hashAcpLaunchSignature(nextLaunch, params.executableOverrides?.[worker.runtime]);
    if (currentSig === nextSig) continue;
    if (worker.state === 'running' || worker.state === 'starting') {
      worker.configDirty = true;
    } else if (worker.driver || worker.bridge) {
      params.closeIdleWorker(worker);
    }
  }
}
