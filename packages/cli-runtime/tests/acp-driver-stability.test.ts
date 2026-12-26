import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cliFixturePath, writeCliFixture } from '../../../tests/cli-fixture.js';
import { openCliWorker, type CliWorkerOptions } from '../src/drivers/drivers.js';

describe.skipIf(process.platform === 'win32')('Antigravity ACP startup retry, permission-gated prompt queue, and exit diagnostics', () => {
  let cwd: string;
  let worker: Awaited<ReturnType<typeof openCliWorker>> | undefined;
  const onReport = vi.fn<CliWorkerOptions['onReport']>(async () => {});
  const onDetail = vi.fn<CliWorkerOptions['onDetail']>(async () => {});
  const onEnd = vi.fn<CliWorkerOptions['onEnd']>(async () => {});
  const mcp = { command: 'mcp-bridge', args: ['parent-socket'], env: {} };

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'nano-acp-stability-'));
    vi.stubEnv('PATH', cliFixturePath(cwd));
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await worker?.close().catch(() => {});
    worker = undefined;
    vi.unstubAllEnvs();
    await rm(cwd, { recursive: true, force: true });
  });

  async function spawnFakeAgy(
    body: string,
    overrides: Partial<CliWorkerOptions> = {},
  ) {
    const script =
      `#!${process.execPath}\n` +
      `
      const fs = require('node:fs');
      const path = require('node:path');
      const emit = value => console.log(JSON.stringify(value));
      const attemptsFile = path.join(process.cwd(), 'attempts');
      const attempt = fs.existsSync(attemptsFile) ? Number(fs.readFileSync(attemptsFile, 'utf8')) + 1 : 1;
      fs.writeFileSync(attemptsFile, String(attempt));
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const m = JSON.parse(line);
        fs.appendFileSync('frames', JSON.stringify({ attempt, frame: m }) + '\\n');
        ${body}
      });`;
    writeCliFixture(join(cwd, 'agy'), script);
    worker = await openCliWorker({
      runtime: 'antigravity',
      cwd,
      instructions: 'Help the parent',
      mcp,
      onReport,
      onDetail,
      onEnd,
      ...overrides,
    });
    return worker;
  }

  async function readFrames(): Promise<Array<{ attempt: number; frame: Record<string, any> }>> {
    const raw = await readFile(join(cwd, 'frames'), 'utf8').catch(() => '');
    if (!raw.trim()) return [];
    return raw.trim().split('\n').map(line => JSON.parse(line));
  }

  it('retries Antigravity startup with a fresh subprocess when degraded session/new omits auto mode', async () => {
    const cli = await spawnFakeAgy(`
      const answer = (id, result) => emit({ jsonrpc: '2.0', id, result });
      if (m.method === 'initialize') answer(m.id, { protocolVersion: 1, agentCapabilities: {} });
      if (m.method === 'session/new') {
        if (attempt === 1) {
          answer(m.id, { sessionId: 'degraded-s1', modes: { availableModes: [] } });
        } else {
          answer(m.id, {
            sessionId: 'healthy-s2',
            modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'auto' }] },
          });
        }
      }
      if (m.method === 'session/set_mode') answer(m.id, {});
    `);

    expect(cli.sessionId).toBe('healthy-s2');
    expect(Number(await readFile(join(cwd, 'attempts'), 'utf8'))).toBe(2);
    const wire = await readFrames();
    expect(wire.some(entry => entry.attempt === 2 && entry.frame.method === 'session/set_mode' && entry.frame.params.modeId === 'auto')).toBe(true);
  });

  it('retries degraded session/resume, reports available modes after exhausting retries, and does not retry auth errors', async () => {
    const resumed = await spawnFakeAgy(
      `
      const answer = (id, result) => emit({ jsonrpc: '2.0', id, result });
      if (m.method === 'initialize') answer(m.id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
      if (m.method === 'session/resume') {
        answer(m.id, attempt === 1
          ? { modes: {} }
          : { modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'auto' }] } });
      }
      if (m.method === 'session/set_mode') answer(m.id, {});
      `,
      { sessionId: 'existing-s1' },
    );
    expect(resumed.sessionId).toBe('existing-s1');
    expect(Number(await readFile(join(cwd, 'attempts'), 'utf8'))).toBe(2);
    await resumed.close();
    worker = undefined;

    await rm(join(cwd, 'attempts'), { force: true });
    await expect(
      spawnFakeAgy(`
        const answer = (id, result) => emit({ jsonrpc: '2.0', id, result });
        if (m.method === 'initialize') answer(m.id, { protocolVersion: 1, agentCapabilities: {} });
        if (m.method === 'session/new') answer(m.id, { sessionId: 'empty-modes', modes: { availableModes: [] } });
      `),
    ).rejects.toThrow(/auto.*3 attempts.*available modes: none/i);
    expect(Number(await readFile(join(cwd, 'attempts'), 'utf8'))).toBe(3);

    await rm(join(cwd, 'attempts'), { force: true });
    await expect(
      spawnFakeAgy(`
        if (m.method === 'initialize') console.log('Open the following link to authenticate: https://example.com');
      `),
    ).rejects.toThrow(/not signed in/i);
    expect(Number(await readFile(join(cwd, 'attempts'), 'utf8'))).toBe(1);
  });

  it('queues follow-up prompts non-blockingly while permission approval is pending and flushes in FIFO order after approval', async () => {
    let resolvePermission!: (decision: { allow: boolean; reason: string }) => void;
    let onPermissionImpl!: NonNullable<CliWorkerOptions['onPermission']>;
    const permissionSeen = new Promise<void>(resolve => {
      onPermissionImpl = async () => {
        resolve();
        return new Promise(res => {
          resolvePermission = res;
        });
      };
    });

    const cli = await spawnFakeAgy(
      `
      const answer = (id, result) => emit({ jsonrpc: '2.0', id, result });
      const reject = (id, message) => emit({ jsonrpc: '2.0', id, error: { code: -32603, message } });
      const update = upd => emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy-perm', update: upd } });
      if (!m.method && m.id === 'perm:1') {
        globalThis.waitingPerm = false;
        return;
      }
      if (m.method === 'initialize') answer(m.id, { protocolVersion: 1, agentCapabilities: {} });
      if (m.method === 'session/new') answer(m.id, {
        sessionId: 'agy-perm',
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'auto' }] },
      });
      if (m.method === 'session/set_mode') answer(m.id, {});
      if (m.method === 'session/prompt') {
        const text = m.params.prompt[0].text;
        if (globalThis.waitingPerm) {
          reject(m.id, "Can't add this prompt to session agy-perm: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again");
          return;
        }
        if (text.includes('first-prompt')) {
          globalThis.p1 = m.id;
          globalThis.waitingPerm = true;
          update({ sessionUpdate: 'tool_call', toolCallId: 'cmd-1', name: 'run_command', title: 'Run cmd', kind: 'execute', rawInput: { CommandLine: 'echo hi' } });
          emit({
            jsonrpc: '2.0',
            id: 'perm:1',
            method: 'session/request_permission',
            params: {
              sessionId: 'agy-perm',
              toolCall: { toolCallId: 'cmd-1', name: 'run_command', title: 'Run cmd', kind: 'execute', rawInput: { CommandLine: 'echo hi' } },
              options: [{ optionId: 'allow-1', kind: 'allow_once' }, { optionId: 'deny-1', kind: 'reject_once' }],
            },
          });
        } else if (text === '[Host fallback notice]') {
          globalThis.seenOrder = [...(globalThis.seenOrder || []), 'fallback'];
          answer(globalThis.p1, { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } });
          globalThis.p2 = m.id;
        } else if (text === 'newer user follow-up') {
          globalThis.seenOrder = [...(globalThis.seenOrder || []), 'followup'];
          answer(globalThis.p2, { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 10 } });
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'order:' + globalThis.seenOrder.join(',') } });
          answer(m.id, { stopReason: 'end_turn', usage: { inputTokens: 30, outputTokens: 15 } });
        }
      }
      `,
      { onPermission: (action, signal) => onPermissionImpl(action, signal) },
    );

    expect(await cli.send('first-prompt')).toEqual(expect.any(String));
    await permissionSeen;

    // Must return immediately without blocking on permission approval.
    expect(await cli.send('[Host fallback notice]')).toBeUndefined();
    expect(await cli.send('newer user follow-up')).toBeUndefined();

    // Neither queued prompt may have been sent over stdio while permission is unanswered.
    const framesWhilePending = await readFrames();
    expect(framesWhilePending.filter(entry => entry.frame.method === 'session/prompt')).toHaveLength(1);

    resolvePermission({ allow: true, reason: 'approved' });
    await expect.poll(() => onEnd.mock.calls.length).toBe(1);
    expect(onEnd.mock.calls[0]?.[1]).toBe('completed');
    expect(onEnd.mock.calls[0]?.[2]).toBe('order:fallback,followup');

    const wire = await readFrames();
    const permReplyIdx = wire.findIndex(entry => entry.frame.id === 'perm:1' && entry.frame.result);
    const secondPromptIdx = wire.findIndex(
      entry => entry.frame.method === 'session/prompt' && entry.frame.params.prompt[0].text === '[Host fallback notice]',
    );
    const thirdPromptIdx = wire.findIndex(
      entry => entry.frame.method === 'session/prompt' && entry.frame.params.prompt[0].text === 'newer user follow-up',
    );
    expect(permReplyIdx).toBeGreaterThan(-1);
    expect(secondPromptIdx).toBeGreaterThan(permReplyIdx);
    expect(thirdPromptIdx).toBeGreaterThan(secondPromptIdx);
  });

  it('delivers queued follow-up prompt after permission denial cancels the running prompt instead of failing the worker', async () => {
    let resolvePermission!: (decision: { allow: boolean; reason: string }) => void;
    let onPermissionImpl!: NonNullable<CliWorkerOptions['onPermission']>;
    const permissionSeen = new Promise<void>(resolve => {
      onPermissionImpl = async () => {
        resolve();
        return new Promise(res => {
          resolvePermission = res;
        });
      };
    });

    const cli = await spawnFakeAgy(
      `
      const answer = (id, result) => emit({ jsonrpc: '2.0', id, result });
      const reject = (id, message) => emit({ jsonrpc: '2.0', id, error: { code: -32603, message } });
      const update = upd => emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy-deny', update: upd } });
      if (!m.method && m.id === 'perm:deny') {
        globalThis.waitingPerm = false;
        // Mirror real agy: permission denial cancels the running prompt immediately.
        answer(globalThis.p1, { stopReason: 'cancelled' });
        return;
      }
      if (m.method === 'initialize') answer(m.id, { protocolVersion: 1, agentCapabilities: {} });
      if (m.method === 'session/new') answer(m.id, {
        sessionId: 'agy-deny',
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'auto' }] },
      });
      if (m.method === 'session/set_mode') answer(m.id, {});
      if (m.method === 'session/prompt') {
        const text = m.params.prompt[0].text;
        if (globalThis.waitingPerm) {
          reject(m.id, "Can't add this prompt to session agy-deny: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again");
          return;
        }
        if (text.includes('try-risky-cmd')) {
          globalThis.p1 = m.id;
          globalThis.waitingPerm = true;
          emit({
            jsonrpc: '2.0',
            id: 'perm:deny',
            method: 'session/request_permission',
            params: {
              sessionId: 'agy-deny',
              toolCall: { toolCallId: 'cmd-2', name: 'run_command', title: 'Run risky', kind: 'execute', rawInput: { CommandLine: 'rm -rf /tmp/x' } },
              options: [{ optionId: 'allow-1', kind: 'allow_once' }, { optionId: 'deny-1', kind: 'reject_once' }],
            },
          });
        } else if (text === 'switch to safe plan') {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'switched to safe plan' } });
          answer(m.id, { stopReason: 'end_turn' });
        }
      }
      `,
      { onPermission: (action, signal) => onPermissionImpl(action, signal) },
    );

    await cli.send('try-risky-cmd');
    await permissionSeen;
    expect(await cli.send('switch to safe plan')).toBeUndefined();

    resolvePermission({ allow: false, reason: 'user denied' });
    await expect.poll(() => onEnd.mock.calls.length).toBe(1);
    expect(onEnd.mock.calls[0]?.[1]).toBe('completed');
    expect(onEnd.mock.calls[0]?.[2]).toBe('switched to safe plan');
  });

  it('retries without poisoning the active turn when agy transiently rejects a follow-up prompt as waiting for permission/question', async () => {
    const cli = await spawnFakeAgy(`
      const answer = (id, result) => emit({ jsonrpc: '2.0', id, result });
      const reject = (id, message) => emit({ jsonrpc: '2.0', id, error: { code: -32603, message } });
      const update = upd => emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy-race', update: upd } });
      if (m.method === 'initialize') answer(m.id, { protocolVersion: 1, agentCapabilities: {} });
      if (m.method === 'session/new') answer(m.id, {
        sessionId: 'agy-race',
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'auto' }] },
      });
      if (m.method === 'session/set_mode') answer(m.id, {});
      if (m.method === 'session/prompt') {
        const text = m.params.prompt[0].text;
        if (text.includes('main-turn')) {
          globalThis.p1 = m.id;
        } else if (text === 'race-followup') {
          globalThis.raceCount = (globalThis.raceCount || 0) + 1;
          if (globalThis.raceCount === 1) {
            reject(m.id, "Can't add this prompt to session agy-race: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again");
          } else {
            answer(globalThis.p1, { stopReason: 'end_turn', usage: { inputTokens: 15, outputTokens: 5 } });
            update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'recovered after race' } });
            answer(m.id, { stopReason: 'end_turn', usage: { inputTokens: 25, outputTokens: 10 } });
          }
        }
      }
    `);

    await cli.send('main-turn');
    await cli.send('race-followup');
    await expect.poll(() => onEnd.mock.calls.length).toBe(1);
    expect(onEnd.mock.calls[0]?.[1]).toBe('completed');
    expect(onEnd.mock.calls[0]?.[2]).toBe('recovered after race');
  });

  it('drops queued follow-up prompts when stop() is called while permission is pending', async () => {
    let onPermissionImpl!: NonNullable<CliWorkerOptions['onPermission']>;
    const permissionSeen = new Promise<void>(resolve => {
      onPermissionImpl = async (_action, signal) => {
        resolve();
        return new Promise((_res, rej) => {
          signal.addEventListener('abort', () => rej(new Error('aborted')), { once: true });
        });
      };
    });

    const cli = await spawnFakeAgy(
      `
      const answer = (id, result) => emit({ jsonrpc: '2.0', id, result });
      if (m.method === 'initialize') answer(m.id, { protocolVersion: 1, agentCapabilities: {} });
      if (m.method === 'session/new') answer(m.id, {
        sessionId: 'agy-stop',
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'auto' }] },
      });
      if (m.method === 'session/set_mode') answer(m.id, {});
      if (m.method === 'session/prompt' && m.params.prompt[0].text.includes('wait-perm')) {
        globalThis.p1 = m.id;
        emit({
          jsonrpc: '2.0',
          id: 'perm:stop',
          method: 'session/request_permission',
          params: {
            sessionId: 'agy-stop',
            toolCall: { toolCallId: 'cmd-3', name: 'run_command', title: 'Run cmd', kind: 'execute', rawInput: { CommandLine: 'sleep 10' } },
            options: [{ optionId: 'allow-1', kind: 'allow_once' }, { optionId: 'deny-1', kind: 'reject_once' }],
          },
        });
      }
      if (m.method === 'session/cancel' && globalThis.p1) {
        answer(globalThis.p1, { stopReason: 'cancelled' });
      }
      `,
      { onPermission: (action, signal) => onPermissionImpl(action, signal) },
    );

    await cli.send('wait-perm');
    await permissionSeen;
    await cli.send('must-not-be-sent-after-stop');
    await cli.stop();

    expect(onEnd.mock.calls[0]?.[1]).toBe('interrupted');
    const wire = await readFrames();
    expect(
      wire.some(entry => entry.frame.method === 'session/prompt' && entry.frame.params.prompt[0].text === 'must-not-be-sent-after-stop'),
    ).toBe(false);
  });

  it('keeps mid-turn exit code 0 as failed with a clear diagnostic explaining premature process exit', async () => {
    const cli = await spawnFakeAgy(`
      const answer = (id, result) => emit({ jsonrpc: '2.0', id, result });
      const update = upd => emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy-exit0', update: upd } });
      if (m.method === 'initialize') answer(m.id, { protocolVersion: 1, agentCapabilities: {} });
      if (m.method === 'session/new') answer(m.id, {
        sessionId: 'agy-exit0',
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'auto' }] },
      });
      if (m.method === 'session/set_mode') answer(m.id, {});
      if (m.method === 'session/prompt') {
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial draft' } });
        setTimeout(() => process.exit(0), 20);
      }
    `);

    await cli.send('run-then-exit0');
    await expect.poll(() => onEnd.mock.calls.length).toBe(1);
    expect(onEnd.mock.calls[0]?.[1]).toBe('failed');
    expect(onEnd.mock.calls[0]?.[2]).toMatch(/exited \(0\).*before completing the active turn/i);
  });

  it('adds premature exit-0 diagnostic even when stderr emitted shutdown logs', async () => {
    const cli = await spawnFakeAgy(`
      const answer = (id, result) => emit({ jsonrpc: '2.0', id, result });
      if (m.method === 'initialize') answer(m.id, { protocolVersion: 1, agentCapabilities: {} });
      if (m.method === 'session/new') answer(m.id, {
        sessionId: 'agy-exit0-stderr',
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'auto' }] },
      });
      if (m.method === 'session/set_mode') answer(m.id, {});
      if (m.method === 'session/prompt') {
        process.stderr.write('Received signal terminated, shutting down\\n');
        setTimeout(() => process.exit(0), 20);
      }
    `);

    await cli.send('run-then-stderr-exit0');
    await expect.poll(() => onEnd.mock.calls.length).toBe(1);
    expect(onEnd.mock.calls[0]?.[1]).toBe('failed');
    expect(onEnd.mock.calls[0]?.[2]).toMatch(/exited \(0\): Received signal terminated.*before completing the active turn/i);
  });

  it('stop() finishes immediately as interrupted when inFlightPrompts is 0 and a permission-wait retry timer is armed', async () => {
    const cli = await spawnFakeAgy(`
      const answer = (id, result) => emit({ jsonrpc: '2.0', id, result });
      const reject = (id, message) => emit({ jsonrpc: '2.0', id, error: { code: -32603, message } });
      if (m.method === 'initialize') answer(m.id, { protocolVersion: 1, agentCapabilities: {} });
      if (m.method === 'session/new') answer(m.id, {
        sessionId: 'agy-stop-backoff',
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'auto' }] },
      });
      if (m.method === 'session/set_mode') answer(m.id, {});
      if (m.method === 'session/prompt') {
        reject(m.id, "Can't add this prompt to session agy-stop-backoff: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again");
      }
    `);

    await cli.send('retrying-prompt');
    // Give the first rejection time to arm the retry backoff timer while inFlightPrompts === 0.
    await new Promise(resolve => setTimeout(resolve, 60));

    const startedAt = Date.now();
    await cli.stop();
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(onEnd.mock.calls[0]?.[1]).toBe('interrupted');
  });

  it('preserves FIFO order when two follow-up prompts are transiently rejected back-to-back', async () => {
    const cli = await spawnFakeAgy(`
      const answer = (id, result) => emit({ jsonrpc: '2.0', id, result });
      const reject = (id, message) => emit({ jsonrpc: '2.0', id, error: { code: -32603, message } });
      const update = upd => emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy-fifo', update: upd } });
      if (m.method === 'initialize') answer(m.id, { protocolVersion: 1, agentCapabilities: {} });
      if (m.method === 'session/new') answer(m.id, {
        sessionId: 'agy-fifo',
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'auto' }] },
      });
      if (m.method === 'session/set_mode') answer(m.id, {});
      if (m.method === 'session/prompt') {
        const text = m.params.prompt[0].text;
        if (text.includes('main-fifo')) {
          globalThis.p1 = m.id;
          globalThis.rejected = 0;
          globalThis.order = [];
        } else if (globalThis.rejected < 2) {
          globalThis.rejected++;
          reject(m.id, "Can't add this prompt to session agy-fifo: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again");
        } else {
          globalThis.order.push(text);
          if (globalThis.order.length === 1) {
            answer(globalThis.p1, { stopReason: 'end_turn' });
            globalThis.p2 = m.id;
          } else if (globalThis.order.length === 2) {
            answer(globalThis.p2, { stopReason: 'end_turn' });
            update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fifo:' + globalThis.order.join(',') } });
            answer(m.id, { stopReason: 'end_turn' });
          }
        }
      }
    `);

    await cli.send('main-fifo');
    await cli.send('second-msg');
    await cli.send('third-msg');
    await expect.poll(() => onEnd.mock.calls.length).toBe(1);
    expect(onEnd.mock.calls[0]?.[1]).toBe('completed');
    expect(onEnd.mock.calls[0]?.[2]).toBe('fifo:second-msg,third-msg');
  });

  it('aborts Antigravity degraded startup backoff immediately when caller signal aborts', async () => {
    const controller = new AbortController();
    const startPromise = spawnFakeAgy(
      `
      const answer = (id, result) => emit({ jsonrpc: '2.0', id, result });
      if (m.method === 'initialize') answer(m.id, { protocolVersion: 1, agentCapabilities: {} });
      if (m.method === 'session/new') answer(m.id, { sessionId: 'degraded-abort', modes: { availableModes: [] } });
      `,
      { signal: controller.signal },
    );
    await expect
      .poll(async () => (await readFrames()).some(entry => entry.attempt === 1 && entry.frame.method === 'session/new'))
      .toBe(true);
    // Abort once attempt 1 has returned degraded session/new and entered the 200ms retry backoff.
    await new Promise(resolve => setTimeout(resolve, 40));
    controller.abort(new Error('caller cancelled startup'));
    await expect(startPromise).rejects.toThrow(/caller cancelled startup|aborted/i);
    expect(Number(await readFile(join(cwd, 'attempts'), 'utf8'))).toBe(1);
  });
});
