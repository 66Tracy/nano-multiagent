import net from 'node:net';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  localBridgeRequests,
  type DesktopLocalInspectResponse,
} from '@nano/product-contracts/desktop-local-wire';
import type { WorkerRuntimeCatalogItem } from '@nano/product-contracts';
import { NodeConfiguration, type NodeConfigurationFile } from '../src/configuration.js';
import { atomicPrivate, processBirth } from '../src/lifecycle.js';
import { desktopActiveFilePath } from '../src/local-admin.js';
import { LocalNodeBridge } from '../src/local-bridge.js';
import { createLocalNodeService } from '../src/local-node-service.js';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

function sampleCatalog(enabled: string[] = ['dsh']): WorkerRuntimeCatalogItem[] {
  return [
    {
      runtime: 'dsh',
      enabled: enabled.includes('dsh'),
      available: true,
      resolved_path: process.execPath,
      detail: 'ready',
      model_probe_status: 'ready',
      default_model: 'deepseek:deepseek-chat',
      models: [{ id: 'deepseek:deepseek-chat', display_name: 'DeepSeek Chat', is_default: true }],
      checked_at: '2026-12-28T00:00:00.000Z',
    },
    {
      runtime: 'codex',
      enabled: enabled.includes('codex'),
      available: false,
      resolved_path: null,
      detail: 'not installed',
      model_probe_status: 'unavailable',
      default_model: null,
      models: [],
      checked_at: null,
    },
  ];
}

function baseConfig(ownerRoot: string, extraEnv?: Record<string, string>): NodeConfigurationFile {
  return {
    node: { node_id: 'node-fast-1', node_name: 'Fast Node', user_id: 'owner-1' },
    im_service: { url: 'http://127.0.0.1:8011', token: 'tok-1' },
    llm: {
      default_model: 'deepseek:deepseek-chat',
      tool_approval_model: 'deepseek:deepseek-chat',
      providers: [
        {
          name: 'deepseek',
          type: 'openai',
          base_url: 'https://api.deepseek.com/v1',
          api_key_env: 'DEEPSEEK_API_KEY',
          models: [
            { name: 'deepseek:deepseek-chat', id: 'deepseek-chat', display_name: 'DeepSeek Chat' },
            { name: 'deepseek:deepseek-reasoner', id: 'deepseek-reasoner', display_name: 'DeepSeek Reasoner' },
          ],
        },
      ],
    },
    gateway: {
      autostart: true,
      workspace_base: ownerRoot,
      worker_runtimes: ['dsh'],
      environment: {
        NANO_OWNER_CONFIG_ROOT: ownerRoot,
        FOO: 'bar',
        ...(extraEnv ?? {}),
      },
    },
    agents: [
      {
        agent_id: 'agent-1',
        title: 'Main Agent',
        workspace_root: ownerRoot,
        skills_selection_mode: 'explicit_denylist',
      },
    ],
  };
}

async function sendBridgeRpc(endpoint: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  return await new Promise((resolve, reject) => {
    const socket = net.createConnection(endpoint);
    const rl = createInterface({ input: socket, crlfDelay: Infinity });
    const timer = setTimeout(() => {
      rl.close();
      socket.destroy();
      reject(new Error('bridge rpc timed out'));
    }, 5_000);
    socket.once('error', (error) => {
      clearTimeout(timer);
      rl.close();
      reject(error);
    });
    rl.once('line', (line) => {
      clearTimeout(timer);
      rl.close();
      socket.end();
      try {
        resolve(JSON.parse(line) as Record<string, unknown>);
      } catch (error) {
        reject(error);
      }
    });
    socket.once('connect', () => {
      socket.write(JSON.stringify(payload) + '\n');
    });
  });
}

async function createServiceHarness(opts?: {
  extraEnv?: Record<string, string>;
  withDesktopActive?: boolean;
  gatewayPid?: number;
  gatewayConfigPath?: string;
}) {
  const dir = await mkdtemp(join(tmpdir(), 'nano-bridge-fast-'));
  tempDirs.push(dir);
  const configPath = join(dir, 'config.yaml');
  await writeFile(configPath, JSON.stringify(baseConfig(dir, opts?.extraEnv), null, 2), 'utf8');
  if (opts?.withDesktopActive !== false) {
    await atomicPrivate(desktopActiveFilePath(configPath), { active: true });
  }
  const birth = await processBirth(process.pid);
  await atomicPrivate(join(dir, '.gateway-state.json'), {
    pid: opts?.gatewayPid ?? process.pid,
    process_start: birth ?? 'test-birth',
    config_path: opts?.gatewayConfigPath ?? configPath,
    ready: true,
    runtime_pid: process.pid + 1000,
    desktop_proxy_generation: 'gen-42',
    release: { version: '1.2.3' },
  });
  await writeFile(join(dir, 'gateway.log'), 'line-1 hello\nline-2 world\n', 'utf8');

  const configuration = await NodeConfiguration.read(configPath);
  let liveCatalog = sampleCatalog(['dsh']);
  const applyNodeRuntimeSettings = vi.fn(async (patch: { worker_runtimes?: string[]; tool_approval_model?: string | null }) => {
    await configuration.persistRuntimeSettings({
      ...(patch.tool_approval_model !== undefined ? { tool_approval_model: patch.tool_approval_model } : {}),
      ...(patch.worker_runtimes !== undefined ? { worker_runtimes: patch.worker_runtimes as ('dsh' | 'codex')[] } : {}),
    });
    if (patch.worker_runtimes !== undefined) {
      liveCatalog = sampleCatalog(patch.worker_runtimes);
    }
    return {
      worker_runtimes: liveCatalog,
      tool_approval_model: configuration.value.llm.tool_approval_model ?? null,
      guardrail: configuration.guardrailStatus(),
    };
  });
  const refreshWorkerCatalogAndBroadcast = vi.fn(async () => liveCatalog);
  const probeNodeAcpWorker = vi.fn(async () => ({
    outcome: 'ready' as const,
    available: true,
    detail: 'ok',
    resolved_path: process.execPath,
    models: [],
    default_model: null,
    available_modes: [],
    default_mode: null,
    checked_at: '2026-12-28T00:00:00.000Z',
  }));
  const applyNodeAcpWorkerUpsert = vi.fn(async () => ({
    worker_runtimes: liveCatalog,
    catalog_item: liveCatalog[0],
  }));
  const applyNodeAcpWorkerDelete = vi.fn(async () => ({
    worker_runtimes: liveCatalog,
  }));

  const service = createLocalNodeService({
    configPath,
    configuration,
    agents: [],
    home: dir,
    modelSetup: { busy: false } as never,
    hosts: {
      runtime: { request: async () => ({}) },
      runningSessionsByPartition: new Map(),
    } as never,
    workers: {
      applyNodeRuntimeSettings,
      probeNodeAcpWorker,
      applyNodeAcpWorkerUpsert,
      applyNodeAcpWorkerDelete,
      refreshWorkerCatalogAndBroadcast,
    } as never,
    workerModelCatalog: {
      cachedSnapshot: async () => liveCatalog,
      snapshot: async () => liveCatalog,
    } as never,
    store: {
      bindings: () => [],
      lifecycle: { snapshot: () => undefined },
    } as never,
    inbox: {
      quarantinedCount: 0,
      journalSeq: 1,
      isDeletedAgent: () => false,
      readAgentHealth: () => ({ state: 'healthy' }),
      workStore: { query: () => ({ ok: false }), allRegisteredSessions: () => [] },
    } as never,
    deletionLedger: { read: () => undefined } as never,
    connection: {
      relay: { ready: true, registration: { node_epoch: 7 } },
      localWorkHub: { latestProgress: () => undefined },
      lan: {},
      health: { relay: undefined, inspections: [] },
      workSync: { diagnostic: undefined },
    } as never,
    updating: () => false,
    stopping: () => false,
    trackAdmission: async (fn) => fn(),
    prepareChange: async () => true,
    resumeChange: async () => {},
    reportError: () => {},
    activeProductTasks: () => 2,
  });

  await service.start();
  return {
    dir,
    configPath,
    configuration,
    service,
    endpoint: service.address,
    spies: {
      applyNodeRuntimeSettings,
      refreshWorkerCatalogAndBroadcast,
      probeNodeAcpWorker,
      applyNodeAcpWorkerUpsert,
      applyNodeAcpWorkerDelete,
    },
  };
}

describe('LocalNodeBridge direct fast-path RPCs', () => {
  it('serves local.inspect directly from live daemon state and filters logs', async () => {
    const h = await createServiceHarness();
    try {
      const reply = await sendBridgeRpc(h.endpoint, {
        id: 'inspect-1',
        method: localBridgeRequests.inspect.shape.method.value,
        ownerId: 'owner-1',
        logQuery: 'world',
      });
      expect(reply.ok).toBe(true);
      const result = reply.result as DesktopLocalInspectResponse;
      expect(result.ownership).toBe('managed_online');
      expect(result.node_id).toBe('node-fast-1');
      expect(result.owner_id).toBe('owner-1');
      expect(result.desktop_managed).toBe(true);
      expect(result.running).toBe(true);
      expect(result.ready).toBe(true);
      expect(result.connected).toBe(true);
      expect(result.active_tasks).toBe(2);
      expect(result.pid).toBe(process.pid);
      expect(result.runtime_pid).toBe(process.pid + 1000);
      expect(result.desktop_proxy_generation).toBe('gen-42');
      expect(result.version).toBe('1.2.3');
      expect(result.tool_approval_model).toBe('deepseek:deepseek-chat');
      expect(result.environment).toEqual([{ key: 'FOO', value: 'bar' }]);
      expect(result.registered_models).toHaveLength(2);
      expect(result.workers?.some((w) => w.runtime === 'dsh')).toBe(true);
      expect(result.logs.some((line) => line.includes('world'))).toBe(true);
      expect(result.logs.some((line) => line.includes('hello'))).toBe(false);

      const foreign = await sendBridgeRpc(h.endpoint, {
        id: 'inspect-foreign',
        method: localBridgeRequests.inspect.shape.method.value,
        ownerId: 'other-owner',
      });
      expect(foreign.ok).toBe(false);
      expect(foreign.code).toBe('foreign_owner');
    } finally {
      await h.service.close();
    }
  });

  it('rejects local.inspect with not_desktop_managed or state_mismatch so host falls back to CLI', async () => {
    const unmanaged = await createServiceHarness({ withDesktopActive: false });
    try {
      const res = await sendBridgeRpc(unmanaged.endpoint, {
        id: 'unmanaged',
        method: localBridgeRequests.inspect.shape.method.value,
        ownerId: 'owner-1',
      });
      expect(res.ok).toBe(false);
      expect(res.code).toBe('not_desktop_managed');
    } finally {
      await unmanaged.service.close();
    }

    const mismatched = await createServiceHarness({ gatewayPid: process.pid + 99999 });
    try {
      const res = await sendBridgeRpc(mismatched.endpoint, {
        id: 'mismatch',
        method: localBridgeRequests.inspect.shape.method.value,
        ownerId: 'owner-1',
      });
      expect(res.ok).toBe(false);
      expect(res.code).toBe('state_mismatch');
    } finally {
      await mismatched.service.close();
    }

    const wrongPath = await createServiceHarness({ gatewayConfigPath: join(tmpdir(), 'other-config.yaml') });
    try {
      const res = await sendBridgeRpc(wrongPath.endpoint, {
        id: 'mismatch-path',
        method: localBridgeRequests.inspect.shape.method.value,
        ownerId: 'owner-1',
      });
      expect(res.ok).toBe(false);
      expect(res.code).toBe('state_mismatch');
    } finally {
      await wrongPath.service.close();
    }

    const emptyPath = await createServiceHarness({ gatewayConfigPath: '' });
    try {
      const res = await sendBridgeRpc(emptyPath.endpoint, {
        id: 'mismatch-empty-path',
        method: localBridgeRequests.inspect.shape.method.value,
        ownerId: 'owner-1',
      });
      expect(res.ok).toBe(false);
      expect(res.code).toBe('state_mismatch');
    } finally {
      await emptyPath.service.close();
    }
  });

  it('syncs out-of-band autostart edits on config.yaml without clobbering on later hot runtime saves', async () => {
    const h = await createServiceHarness();
    try {
      const first = await sendBridgeRpc(h.endpoint, {
        id: 'inspect-a',
        method: localBridgeRequests.inspect.shape.method.value,
        ownerId: 'owner-1',
      });
      expect((first.result as DesktopLocalInspectResponse).autostart).toBe(true);

      // Simulate external `local-admin autostart-off` CLI updating config.yaml on disk.
      const disk = await NodeConfiguration.read(h.configPath);
      disk.value.gateway = { ...disk.value.gateway, autostart: false };
      await writeFile(h.configPath, JSON.stringify(disk.value, null, 2), 'utf8');
      const future = new Date(Date.now() + 5_000);
      await utimes(h.configPath, future, future);

      const second = await sendBridgeRpc(h.endpoint, {
        id: 'inspect-b',
        method: localBridgeRequests.inspect.shape.method.value,
        ownerId: 'owner-1',
      });
      expect((second.result as DesktopLocalInspectResponse).autostart).toBe(false);

      // Hot-apply tool_approval_model and verify autostart: false was NOT clobbered.
      const updated = await sendBridgeRpc(h.endpoint, {
        id: 'update-1',
        method: localBridgeRequests.updateRuntimeSettings.shape.method.value,
        ownerId: 'owner-1',
        tool_approval_model: 'deepseek:deepseek-reasoner',
        environment: [{ key: 'FOO', value: 'bar' }],
      });
      expect(updated.ok).toBe(true);
      const reread = await NodeConfiguration.read(h.configPath);
      expect(reread.value.gateway?.autostart).toBe(false);
      expect(reread.value.llm.tool_approval_model).toBe('deepseek:deepseek-reasoner');
    } finally {
      await h.service.close();
    }
  });

  it('guards environment edits in local.runtime_settings.update: hot-applies unchanged env (preserving legacy proxy keys), rejects invalid_env_var, returns restart_required on change', async () => {
    const h = await createServiceHarness({
      extraEnv: {
        NODE_USE_ENV_PROXY: '1',
        HTTP_PROXY: 'http://proxy.corp:8080',
        HTTPS_PROXY: 'http://proxy.corp:8080',
        NO_PROXY: 'localhost,127.0.0.1',
      },
    });
    try {
      // Unchanged user env (FOO=bar) with legacy proxy keys preserved -> hot apply!
      const ok = await sendBridgeRpc(h.endpoint, {
        id: 'env-ok',
        method: localBridgeRequests.updateRuntimeSettings.shape.method.value,
        ownerId: 'owner-1',
        tool_approval_model: 'deepseek:deepseek-reasoner',
        environment: [{ key: 'FOO', value: 'bar' }],
      });
      expect(ok.ok).toBe(true);
      expect(h.spies.applyNodeRuntimeSettings).toHaveBeenCalledTimes(1);

      // Invalid env var -> invalid_env_var without calling applyNodeRuntimeSettings
      const invalid = await sendBridgeRpc(h.endpoint, {
        id: 'env-invalid',
        method: localBridgeRequests.updateRuntimeSettings.shape.method.value,
        ownerId: 'owner-1',
        environment: [{ key: '123BAD=KEY', value: 'x' }],
      });
      expect(invalid.ok).toBe(false);
      expect(invalid.code).toBe('invalid_env_var');
      expect(h.spies.applyNodeRuntimeSettings).toHaveBeenCalledTimes(1);

      // Changed user env -> restart_required without calling applyNodeRuntimeSettings
      const changed = await sendBridgeRpc(h.endpoint, {
        id: 'env-changed',
        method: localBridgeRequests.updateRuntimeSettings.shape.method.value,
        ownerId: 'owner-1',
        environment: [{ key: 'FOO', value: 'baz' }],
      });
      expect(changed.ok).toBe(false);
      expect(changed.code).toBe('restart_required');
      expect(h.spies.applyNodeRuntimeSettings).toHaveBeenCalledTimes(1);
    } finally {
      await h.service.close();
    }
  });

  it('returns annotated workers from refreshWorkers/upsertAcpWorker/deleteAcpWorker and keeps bare-array compatibility on LocalNodeBridge', async () => {
    const h = await createServiceHarness();
    try {
      const refreshed = await sendBridgeRpc(h.endpoint, {
        id: 'ref-1',
        method: localBridgeRequests.refreshWorkers.shape.method.value,
        ownerId: 'owner-1',
      });
      expect(refreshed.ok).toBe(true);
      const refResult = refreshed.result as { worker_runtimes: unknown[]; workers?: unknown[] };
      expect(refResult.worker_runtimes).toHaveLength(2);
      expect(refResult.workers).toHaveLength(2);

      const upserted = await sendBridgeRpc(h.endpoint, {
        id: 'up-1',
        method: localBridgeRequests.upsertAcpWorker.shape.method.value,
        ownerId: 'owner-1',
        runtime_id: 'acp:demo',
        display_name: 'Demo',
        command: 'demo-cli',
        args: [],
        mode: 'acp',
        env_updates: [],
        enable: true,
      });
      expect(upserted.ok).toBe(true);
      expect((upserted.result as { workers?: unknown[] }).workers).toHaveLength(2);

      const deleted = await sendBridgeRpc(h.endpoint, {
        id: 'del-1',
        method: localBridgeRequests.deleteAcpWorker.shape.method.value,
        ownerId: 'owner-1',
        runtime_id: 'acp:demo',
      });
      expect(deleted.ok).toBe(true);
      expect((deleted.result as { workers?: unknown[] }).workers).toHaveLength(2);
    } finally {
      await h.service.close();
    }

    // Bare-array refreshWorkers callback compatibility on LocalNodeBridge
    const dir = await mkdtemp(join(tmpdir(), 'nano-bridge-compat-'));
    tempDirs.push(dir);
    const bridge = new LocalNodeBridge({
      configPath: join(dir, 'config.yaml'),
      nodeId: 'n-compat',
      ownerId: () => 'owner-1',
      nodeEpoch: () => 1,
      ready: () => true,
      connected: () => true,
      bindings: () => [],
      refreshWorkers: async () => sampleCatalog(['dsh']),
      runtime: { request: async () => ({}) },
    });
    await bridge.start();
    try {
      const reply = await sendBridgeRpc(bridge.address, {
        id: 'compat-1',
        method: localBridgeRequests.refreshWorkers.shape.method.value,
        ownerId: 'owner-1',
      });
      expect(reply.ok).toBe(true);
      expect((reply.result as { worker_runtimes: unknown[] }).worker_runtimes).toHaveLength(2);
    } finally {
      await bridge.close();
    }
  });
});
