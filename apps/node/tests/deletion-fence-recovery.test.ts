import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentDeletionLedger,
  NodeAgentDeletions,
  reconcileOrphanDeletionFences,
} from '../src/agent-deletion.js';

const temps: string[] = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'nano-node-del-fence-'));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('feat-1247 two-stage deletion fence rollback and orphan reconciliation', () => {
  it('auto-rolls back ledger and runtime fence on pre-purge plan failure', async () => {
    const dir = tempDir();
    const ledger = new AgentDeletionLedger(join(dir, 'deletions.sqlite3'));
    const reports: unknown[] = [];
    const rollback = vi.fn(async () => {});
    const deletions = new NodeAgentDeletions(ledger, {
      assertStopped: () => {},
      plan: async () => {
        throw new Error('Historical session identity conflicts with binding');
      },
      purge: vi.fn(async () => {}),
      finalize: vi.fn(async () => {}),
      rollback,
      isTouched: () => false,
      report: async (_intent, state, detail, meta) => {
        reports.push({ state, detail, meta });
      },
    });

    await deletions.apply({ agent_id: 'a1', operation_id: 'op-plan-fail', revision: 2 });
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(ledger.read('a1')).toBeUndefined();
    expect(reports).toContainEqual({
      state: 'failed',
      detail: 'Historical session identity conflicts with binding',
      meta: { purged: false, failure_stage: 'plan' },
    });
    await deletions.close();
  });

  it('retains fence and skips assertStopped on retry after post-purge finalize EPERM failure', async () => {
    const dir = tempDir();
    const ledger = new AgentDeletionLedger(join(dir, 'deletions.sqlite3'));
    const reports: unknown[] = [];
    const assertStopped = vi.fn();
    let failFinalize = true;
    const deletions = new NodeAgentDeletions(ledger, {
      assertStopped,
      plan: async () => ({ sessionIds: ['s1'] }),
      purge: async () => {},
      finalize: async () => {
        if (failFinalize) {
          failFinalize = false;
          throw new Error('EPERM: operation not permitted, rename agents/a2');
        }
      },
      rollback: vi.fn(async () => {}),
      isTouched: () => true,
      report: async (_intent, state, detail, meta) => {
        reports.push({ state, detail, meta });
      },
    });

    const intent = {
      agent_id: 'a2',
      operation_id: 'op-eperm',
      revision: 3,
      workspace: { path: '/tmp/ws/a2', witness: 'w-a2' },
    };
    await deletions.apply(intent);
    expect(ledger.read('a2')?.runtimePurged).toBe(true);
    expect(ledger.remove('a2')).toBe(false);
    expect(reports.at(-1)).toEqual({
      state: 'failed',
      detail: 'EPERM: operation not permitted, rename agents/a2',
      meta: { purged: true, failure_stage: 'cleanup' },
    });

    await deletions.apply(intent);
    expect(assertStopped).toHaveBeenCalledTimes(1);
    expect(ledger.read('a2')?.complete).toBe(true);
    expect(reports.at(-1)).toEqual({
      state: 'deleted',
      detail: undefined,
      meta: { purged: true },
    });
    await deletions.close();
  });

  it('reconciles orphan fences before runtime.start: recovers unpurged orphans and reports touched orphans with workspace', async () => {
    const dir = tempDir();
    const ledger = new AgentDeletionLedger(join(dir, 'deletions.sqlite3'));
    ledger.save({
      intent: { agent_id: 'orphan-clean', operation_id: 'op-clean', revision: 2 },
    });
    ledger.save({
      intent: {
        agent_id: 'orphan-half',
        operation_id: 'op-half',
        revision: 4,
        workspace: { path: '/tmp/ws/half', witness: 'w-half' },
      },
      runtimePurged: true,
    });
    ledger.save({
      intent: { agent_id: 'known-active', operation_id: 'op-known', revision: 5 },
    });

    const ensured: string[] = [];
    const rolledBack: string[] = [];
    const reported: unknown[] = [];
    const outcome = await reconcileOrphanDeletionFences({
      ledger,
      knownDeletionAgentIds: new Set(['known-active']),
      isTouched: (id) => id === 'orphan-half',
      ensureDirectories: async (id) => {
        ensured.push(id);
      },
      rollbackRuntimeFence: async (id) => {
        rolledBack.push(id);
      },
      reconcileDormantOwners: async () => ({ removed: ['dormant-only-orphan'], retainedPurged: [] }),
      reportOrphanIncomplete: async (receipt) => {
        reported.push(receipt.intent);
      },
      onError: (err) => {
        throw err;
      },
    });

    expect(ledger.read('orphan-clean')).toBeUndefined();
    expect(ledger.read('orphan-half')?.runtimePurged).toBe(true);
    expect(ledger.read('known-active')).toBeDefined();
    expect(rolledBack).toEqual(['orphan-clean']);
    expect(ensured).toEqual(['orphan-clean', 'dormant-only-orphan']);
    expect(reported).toEqual([
      {
        agent_id: 'orphan-half',
        operation_id: 'op-half',
        revision: 4,
        workspace: { path: '/tmp/ws/half', witness: 'w-half' },
      },
    ]);
    expect(outcome.recovered.sort()).toEqual(['dormant-only-orphan', 'orphan-clean']);
    expect(outcome.reportedIncomplete).toEqual(['orphan-half']);
    ledger.close();
  });
});
