import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { acpWorkerConfigFingerprint, NodeConfiguration } from '../src/configuration.js';
import { installedPackageManager } from '../src/release.js';
import { probeAcpV1Models, probeAcpWorkerDraft, readWorkerModelsCache, WorkerModelCatalogManager } from '../src/worker-models.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('Unit 3: ACP catalog generation fencing, batch probe failure classification, and PATH casing', () => {
  it('fences stale in-flight ACP probes and stale observe() calls when config changes A -> B', async () => {
    const ownerRoot = await makeTempDir('nano-acp-fence-');
    const configPath = join(ownerRoot, 'config.yaml');
    await writeFile(
      configPath,
      [
        'node:',
        '  node_id: node-fence',
        '  user_id: user-1',
        '  node_name: Fence Node',
        'im_service:',
        '  url: http://127.0.0.1:8080',
        'llm:',
        '  default_model: none',
        '  providers: []',
        'agents: []',
      ].join('\n'),
      'utf8',
    );
    const config = await NodeConfiguration.read(configPath);
    await config.upsertAcpWorker('acp:demo', {
      display_name: 'Demo ACP',
      command: process.execPath,
      args: ['--version-a'],
      enable: true,
    });
    const launchA = (await config.resolveAcpWorkerLaunchConfigs()).find(item => item.id === 'acp:demo')!;
    const fpA = acpWorkerConfigFingerprint(launchA);

    let releaseA!: () => void;
    const gateA = new Promise<void>(resolve => { releaseA = resolve; });
    const probedArgs: string[][] = [];

    const manager = new WorkerModelCatalogManager(
      () => ownerRoot,
      () => config.value,
      async () => [{
        runtime: 'acp:demo',
        display_name: 'Demo ACP',
        available: true,
        resolved_path: process.execPath,
        source: 'configured',
      }],
      () => ({ ...process.env }),
      {
        resolveAcpLaunches: () => config.resolveAcpWorkerLaunchConfigs(),
        probeCustomAcp: async (launch) => {
          probedArgs.push([...launch.args]);
          if (launch.args.includes('--version-a')) {
            await gateA;
            return {
              outcome: 'ready',
              default_model: 'only-A',
              models: [{ id: 'only-A', is_default: true }],
            };
          }
          return {
            outcome: 'ready',
            default_model: 'only-B',
            models: [{ id: 'only-B', is_default: true }],
          };
        },
      },
    );

    // Start probe for A (hangs on gateA).
    const refreshA = manager.refresh(undefined, ['acp:demo']);
    await new Promise(resolve => setTimeout(resolve, 25));

    // Mutate config A -> B while A is still in-flight, then refresh B.
    await config.upsertAcpWorker('acp:demo', {
      display_name: 'Demo ACP',
      command: process.execPath,
      args: ['--version-b'],
      enable: true,
    });
    const launchB = (await config.resolveAcpWorkerLaunchConfigs()).find(item => item.id === 'acp:demo')!;
    const fpB = acpWorkerConfigFingerprint(launchB);
    expect(fpB).not.toBe(fpA);

    const catalogB = await manager.refresh(undefined, ['acp:demo']);
    expect(probedArgs).toEqual([['--version-a'], ['--version-b']]);
    expect(catalogB.find(item => item.runtime === 'acp:demo')?.models.map(m => m.id)).toEqual(['only-B']);

    // Release stale probe A; it must NOT overwrite B's cached models!
    releaseA();
    await refreshA;
    const afterStaleProbe = await manager.snapshot();
    expect(afterStaleProbe.find(item => item.runtime === 'acp:demo')?.models.map(m => m.id)).toEqual(['only-B']);

    // Late observe() from stale worker A (wrong or missing fingerprint) must be rejected.
    expect(await manager.observe('acp:demo', [{ id: 'only-A', is_default: true }], 'only-A', undefined, fpA)).toBe(false);
    expect(await manager.observe('acp:demo', [{ id: 'only-A', is_default: true }], 'only-A')).toBe(false);
    expect((await manager.snapshot()).find(item => item.runtime === 'acp:demo')?.models.map(m => m.id)).toEqual(['only-B']);

    // Matching observe() for B is accepted.
    expect(await manager.observe('acp:demo', [{ id: 'only-B-v2', is_default: true }], 'only-B-v2', undefined, fpB)).toBe(true);
    expect((await manager.snapshot()).find(item => item.runtime === 'acp:demo')?.models.map(m => m.id)).toEqual(['only-B-v2']);
  });

  it('classifies synchronous probe spawn throws as handshake_failed instead of leaving ACP ready_for_main=true', async () => {
    const ownerRoot = await makeTempDir('nano-acp-throw-');
    const configPath = join(ownerRoot, 'config.yaml');
    await writeFile(
      configPath,
      [
        'node:',
        '  node_id: node-throw',
        '  user_id: user-1',
        '  node_name: Throw Node',
        'im_service:',
        '  url: http://127.0.0.1:8080',
        'llm:',
        '  default_model: none',
        '  providers: []',
        'agents: []',
      ].join('\n'),
      'utf8',
    );
    const config = await NodeConfiguration.read(configPath);
    await config.upsertAcpWorker('acp:bad', {
      display_name: 'Bad ACP',
      command: 'demo.cmd',
      args: ['--json={"a":1}'],
      enable: true,
    });

    const manager = new WorkerModelCatalogManager(
      () => ownerRoot,
      () => config.value,
      async () => [{
        runtime: 'acp:bad',
        display_name: 'Bad ACP',
        available: true,
        resolved_path: 'C:\\Tools\\demo.cmd',
        source: 'configured',
      }],
      () => ({ ...process.env }),
      {
        resolveAcpLaunches: () => config.resolveAcpWorkerLaunchConfigs(),
        probeCustomAcp: async () => {
          throw new Error('Invalid Windows batch worker argument');
        },
      },
    );

    const catalog = await manager.refresh(undefined, ['acp:bad']);
    const item = catalog.find(entry => entry.runtime === 'acp:bad');
    expect(item?.model_probe_status).toBe('unavailable');
    expect(item?.ready_for_main).toBe(false);
    expect(item?.detail).toContain('Invalid Windows batch worker argument');
    const cache = await readWorkerModelsCache(ownerRoot);
    expect(cache.runtimes['acp:bad']?.probe_outcome).toBe('handshake_failed');

    // probeAcpWorkerDraft must also convert synchronous/rejected spawn throws into handshake_failed.
    const draft = await probeAcpWorkerDraft({
      input: { command: process.execPath, args: ['--json={"a":1}'] },
      baseEnv: process.env,
      probeCustomAcp: async () => {
        throw new Error('Invalid Windows batch worker argument');
      },
    });
    expect(draft.outcome).toBe('handshake_failed');
    expect(draft.available).toBe(false);
    expect(draft.detail).toContain('Invalid Windows batch worker argument');

    // Direct probeAcpV1Models should never reject on missing executables either.
    const direct = await probeAcpV1Models('/nonexistent/binary/path', [], process.env, 1_000);
    expect(['not_found', 'handshake_failed', 'timeout']).toContain(direct.outcome);
  });

  it('uses case-matched PATH key in installedPackageManager()', () => {
    const pm = installedPackageManager({
      kind: 'managed',
      version: '1.0.0',
      sha256: 'a'.repeat(64),
      platform: 'desktop-win32-x64',
      updater_protocol: 1,
      data_epoch: 1,
    });
    expect(pm).toBeDefined();
    const pathKeys = Object.keys(pm!.env).filter(k => k.toUpperCase() === 'PATH');
    expect(pathKeys).toHaveLength(1);
  });
});
