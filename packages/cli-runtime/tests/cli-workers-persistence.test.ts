import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentConfiguration, RuntimeWorkCatalog, RuntimeWorkPage } from '@nano/product-contracts';
import { CliMainRuntime, HostEventLedger, LocalCliWorkers } from '../src/index.js';
import * as driversMod from '../src/drivers/drivers.js';
import * as reportBridgeMod from '../src/drivers/report-bridge.js';
import * as cliSkillsMod from '../src/drivers/cli-skills.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function setupWorkerMocks() {
  vi.spyOn(cliSkillsMod, 'buildCliSkillContext').mockResolvedValue({ instructionsSuffix: '', addDirs: [] });
  vi.spyOn(reportBridgeMod, 'workerReportBridge').mockImplementation(async (onReport) => ({
    mcp: { command: process.execPath, args: ['--mcp'], env: {} },
    computer: undefined,
    tools: undefined,
    thread: undefined,
    close: vi.fn(async () => {}),
    // Expose report hook for assertions via test harness closure when needed.
    _onReport: onReport,
  } as unknown as Awaited<ReturnType<typeof reportBridgeMod.workerReportBridge>>));

  const drivers: Array<{
    options: driversMod.CliWorkerOptions;
    ended: boolean;
    sendCalls: string[];
    closeCalls: number;
  }> = [];
  vi.spyOn(driversMod, 'openCliWorker').mockImplementation(async options => {
    const state = { options, ended: false, sendCalls: [] as string[], closeCalls: 0 };
    drivers.push(state);
    return {
      get ended() {
        return state.ended;
      },
      sessionId: options.sessionId ?? `cli-sess-${drivers.length}`,
      send: async (prompt: string) => {
        state.sendCalls.push(prompt);
        return `turn-${state.sendCalls.length}`;
      },
      stop: async () => {},
      close: async () => {
        state.closeCalls += 1;
        state.ended = true;
      },
    };
  });
  return { drivers };
}

describe('CLI worker SQLite persistence, hot-Map eviction, pagination, and cold-restart playback (R2-P13)', () => {
  it('persists 120 completed workers to SQLite, evicts hot Map on closeIdle, supports send resume, and paginates children/events with 0-based throughSeq', async () => {
    const { drivers } = setupWorkerMocks();
    const home = makeTempDir('nano-worker-persist-');
    const ledger = new HostEventLedger(home);
    const rootSessionId = 'root-persist-1';
    const agentId = 'agent-persist';
    let clockMs = 1_700_000_000_000;

    const cfg: AgentConfiguration = {
      agentId,
      agentHome: home,
      workspace: home,
      mainRuntime: 'codex',
      provider: 'codex',
      model: 'gpt-5',
      revision: 'r1',
      mode: 'global',
      workerRuntimes: ['codex'],
    };

    const workers = new LocalCliWorkers({
      agentId,
      rootSessionId,
      getConfig: () => cfg,
      ledger,
      onWorkChanged: vi.fn(),
      onProductCall: async () => ({ ok: true }),
      onWorkerCallback: vi.fn(),
      onThreadTerminated: vi.fn(),
      warmPoolPolicy: { maxWarmIdle: 4, backgroundIdleMs: 60_000 },
      nowMs: () => ++clockMs,
    });

    const workerIds: string[] = [];
    const totalWorkers = 120;
    const heavyEventCount = 450;

    try {
      for (let i = 0; i < totalWorkers; i += 1) {
        const started = await workers.delegate(
          { action: 'start', runtime: 'codex', label: `worker-${i}`, prompt: `task ${i}` },
          `call-${i}`,
          new AbortController().signal,
        );
        const wid = String(started.worker_id);
        workerIds.push(wid);
        const drv = drivers[drivers.length - 1]!;

        // Worker 0 emits 450 events + 3 reports; Worker 1 emits 0 events (tests throughSeq = -1); others emit 2 events + 1 report.
        await drv.options.onDetail(`d-start-${i}`, { turnId: `t-${i}-1`, fact: { type: 'turn_started', payload: {} } });
        // Duplicate turn_started must be deduplicated in cli_worker_turns.
        await drv.options.onDetail(`d-dup-${i}`, { turnId: `t-${i}-1`, fact: { type: 'turn_started', payload: {} } });

        if (i === 0) {
          for (let e = 0; e < heavyEventCount; e += 1) {
            await drv.options.onDetail(`d-${e}`, {
              turnId: `t-0-1`,
              fact: { type: 'message', payload: { role: 'assistant', text: `heavy-event-${e}` } },
            });
          }
          for (let r = 0; r < 3; r += 1) {
            await drv.options.onReport(`rep-0-${r}`, `milestone ${r}`);
          }
        } else if (i >= 2) {
          await drv.options.onDetail(`d-m1-${i}`, {
            turnId: `t-${i}-1`,
            fact: { type: 'message', payload: { role: 'assistant', text: `msg-a-${i}` } },
          });
          await drv.options.onDetail(`d-m2-${i}`, {
            turnId: `t-${i}-1`,
            fact: { type: 'message', payload: { role: 'assistant', text: `msg-b-${i}` } },
          });
          await drv.options.onReport(`rep-${i}`, `progress ${i}`);
        }

        // Verify hot handles do NOT retain events[] or reports[] in V8 RAM when SQLite-backed.
        const internalMap = (workers as unknown as {
          workers: Map<string, { events: unknown[]; reports: unknown[] }>;
        }).workers;
        const hot = internalMap.get(wid);
        expect(hot?.events).toHaveLength(0);
        expect(hot?.reports).toHaveLength(0);

        await drv.options.onEnd(`t-${i}-1`, 'completed', `summary-${i}`, 10);
      }

      // Close idle warm processes and verify ALL 120 completed workers are evicted from the hot Map.
      await workers.closeIdle();
      const hotMap = (workers as unknown as { workers: Map<string, unknown> }).workers;
      expect(hotMap.size).toBe(0);

      // Zero pollution of foreground sessions/events tables (Dreaming isolation).
      expect(ledger.headSeq(rootSessionId)).toBe(-1);
      expect(ledger.listSessionsForAgent(agentId)).toEqual([]);

      // read_worker works after eviction without re-populating hot Map.
      const listRes = (await workers.read({})) as { workers: Array<Record<string, unknown>> };
      expect(listRes.workers).toHaveLength(totalWorkers);
      expect(listRes.workers[0]).toMatchObject({
        worker_id: workerIds[0],
        label: 'worker-0',
        state: 'completed',
        summary: 'summary-0',
        reports_count: 3,
      });
      const detailRes = (await workers.read({ worker_id: workerIds[0] })) as {
        worker_id: string;
        summary: string;
        reports: Array<{ id: string; text: string }>;
      };
      expect(detailRes.summary).toBe('summary-0');
      expect(detailRes.reports.map(r => r.text)).toEqual(['milestone 0', 'milestone 1', 'milestone 2']);
      expect(hotMap.size).toBe(0);

      // session.work.children keyset pagination (default 100 per page -> 100 + 20) & exact 0-based throughSeq.
      const page1 = workers.listWorkChildren();
      expect(page1.children).toHaveLength(100);
      expect(page1.next).toBe(workerIds[99]);
      expect(page1.children[0]).toMatchObject({ id: workerIds[0], throughSeq: heavyEventCount - 1 });
      expect(page1.children[1]).toMatchObject({ id: workerIds[1], throughSeq: -1 });
      expect(page1.children[2]).toMatchObject({ id: workerIds[2], throughSeq: 1 });

      const page2 = workers.listWorkChildren(page1.next);
      expect(page2.children).toHaveLength(20);
      expect(page2.next).toBeUndefined();
      expect(page2.children.at(-1)?.id).toBe(workerIds[totalWorkers - 1]);

      // session.work.child pagination across 450 events (200 + 200 + 50).
      const collectedSeqs: number[] = [];
      let afterSeq = -1;
      let pages = 0;
      let more = true;
      while (more) {
        const p = workers.workChildPage(workerIds[0]!, afterSeq);
        pages += 1;
        collectedSeqs.push(...p.events.map(e => e.seq));
        if (p.events.length > 0) expect(p.throughSeq).toBe(p.events.at(-1)!.seq);
        afterSeq = p.throughSeq;
        more = p.more;
      }
      expect(pages).toBe(3);
      expect(collectedSeqs).toHaveLength(heavyEventCount);
      expect(collectedSeqs[0]).toBe(0);
      expect(collectedSeqs.at(-1)).toBe(heavyEventCount - 1);
      // Matches catalog throughSeq exactly so GlobalAgent short-circuits!
      expect(afterSeq).toBe(page1.children[0]!.throughSeq);

      // Hydrating an evicted worker on delegate(action='send') resumes its durable cliSessionId.
      const resumed = await workers.delegate(
        { action: 'send', worker_id: workerIds[0], prompt: 'follow up after eviction' },
        'call-resume',
        new AbortController().signal,
      );
      expect(resumed).toMatchObject({ worker_id: workerIds[0], state: 'running' });
      const resumedDriver = drivers.at(-1)!;
      expect(resumedDriver.options.sessionId).toBe('cli-sess-1');
      await resumedDriver.options.onDetail('d-t2', { turnId: 't-0-2', fact: { type: 'turn_started', payload: {} } });
      await resumedDriver.options.onDetail('d-t2-msg', {
        turnId: 't-0-2',
        fact: { type: 'message', payload: { role: 'assistant', text: 'resumed-msg' } },
      });
      await resumedDriver.options.onEnd('t-0-2', 'completed', 'summary-0-v2', 15);
      await workers.closeIdle();
      expect(hotMap.size).toBe(0);
      expect(ledger.cliWorkers.getWorker(workerIds[0]!)).toMatchObject({
        launchedTurnsCount: 2,
        headSeq: heavyEventCount,
        lastSummary: 'summary-0-v2',
        settledTokens: 25,
      });
    } finally {
      await workers.closeAll();
      ledger.close();
    }

    // Cold restart: new CliMainRuntime without calling session.ensure or constructing slot.workers
    // can still paginate session.work.children, resolve session.work.targets past page 1, and replay session.work.child.
    const runtime = new CliMainRuntime({ agents: [cfg] });
    try {
      const cat1 = (await runtime.request('session.work.children', {
        sessionId: rootSessionId,
      })) as RuntimeWorkCatalog;
      expect(cat1.children).toHaveLength(100);
      expect(cat1.next).toBe(workerIds[99]);
      expect(cat1.children[0]).toMatchObject({ id: workerIds[0], throughSeq: heavyEventCount });

      const cat2 = (await runtime.request('session.work.children', {
        sessionId: rootSessionId,
        afterId: cat1.next,
      })) as RuntimeWorkCatalog;
      expect(cat2.children).toHaveLength(20);
      expect(cat2.next).toBeUndefined();

      const targetLate = (await runtime.request('session.work.targets', {
        sessionId: rootSessionId,
        childId: workerIds[totalWorkers - 1],
      })) as RuntimeWorkCatalog;
      expect(targetLate.children).toHaveLength(1);
      expect(targetLate.children[0]?.id).toBe(workerIds[totalWorkers - 1]);

      const tailPage = (await runtime.request('session.work.child', {
        sessionId: rootSessionId,
        childId: workerIds[0],
        afterSeq: 399,
      })) as RuntimeWorkPage;
      expect(tailPage.more).toBe(false);
      expect(tailPage.events).toHaveLength(51);
      expect(tailPage.throughSeq).toBe(heavyEventCount);
      expect(JSON.stringify(tailPage.events.at(-1))).toContain('resumed-msg');
    } finally {
      await runtime.shutdown();
    }
  });
});
