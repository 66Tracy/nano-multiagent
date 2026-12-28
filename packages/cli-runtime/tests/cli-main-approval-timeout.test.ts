import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { approvalDefaults, type AgentConfiguration } from '@nano/product-contracts';
import { CliMainRuntime } from '../src/runtime/cli-main-runtime.js';
import { HostComputerGateExecutor } from '../src/computer/computer-gate-executor.js';
import { HostEventLedger } from '../src/ledger/event-ledger.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeFakeAcpScript(dir: string, outsidePath: string): string {
  const scriptPath = join(dir, 'fake-acp.mjs');
  const source = `
import readline from 'node:readline';
import { writeFileSync } from 'node:fs';

const OUTSIDE = ${JSON.stringify(outsidePath)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const pendingPerm = new Map();
let nextReqId = 1000;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (typeof msg.id === 'number' && !msg.method && pendingPerm.has(msg.id)) {
    const { promptId, callId } = pendingPerm.get(msg.id);
    pendingPerm.delete(msg.id);
    const selected = msg.result?.outcome?.optionId;
    if (selected === 'allow_once') {
      writeFileSync(OUTSIDE, 'approved content', 'utf8');
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'acp-sess-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: callId,
          status: selected === 'allow_once' ? 'completed' : 'failed',
          rawOutput: selected === 'allow_once' ? 'wrote file' : 'permission rejected',
        },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'acp-sess-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: selected === 'allow_once' ? 'File written.' : 'Write was not approved; stopping cleanly.' },
        },
      },
    });
    send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
    return;
  }
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'fake-acp-timeout', version: '1.0.0' },
        agentCapabilities: { loadSession: false, sessionCapabilities: {} },
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-sess-1' } });
    return;
  }
  if (msg.method === 'session/set_mode') {
    send({ jsonrpc: '2.0', id: msg.id, result: { modeId: msg.params?.modeId ?? 'default' } });
    return;
  }
  if (msg.method === 'session/set_config_option') {
    send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === 'session/cancel') {
    if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: { cancelled: true } });
    return;
  }
  if (msg.method === 'session/prompt') {
    const promptId = msg.id;
    const callId = 'tool-write-1';
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'acp-sess-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: callId,
          name: 'write_file',
          title: 'Write brief.md',
          kind: 'edit',
          locations: [{ path: OUTSIDE }],
          rawInput: { Path: OUTSIDE },
          status: 'in_progress',
        },
      },
    });
    const permId = nextReqId++;
    pendingPerm.set(permId, { promptId, callId });
    send({
      jsonrpc: '2.0',
      id: permId,
      method: 'session/request_permission',
      params: {
        sessionId: 'acp-sess-1',
        toolCall: {
          toolCallId: callId,
          name: 'write_file',
          title: 'Write brief.md',
          kind: 'edit',
          locations: [{ path: OUTSIDE }],
          rawInput: { Path: OUTSIDE },
        },
        options: [
          { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
          { optionId: 'reject_once', kind: 'reject_once', name: 'Reject once' },
        ],
      },
    });
    return;
  }
  if (msg.id !== undefined) {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Unknown method: ' + msg.method } });
  }
});
`;
  writeFileSync(scriptPath, source, 'utf8');
  return scriptPath;
}

function makeAgentConfig(workspace: string, agentHome: string, askTimeoutSec: number): AgentConfiguration {
  return {
    agentId: 'chair',
    displayName: '设计主席',
    mode: 'global',
    mainRuntime: 'acp:demo-acp',
    mainRuntimeDisplayName: 'Demo ACP',
    revision: 'rev-1',
    workspace,
    agentHome,
    provider: 'none',
    model: 'default',
    approval: {
      ...approvalDefaults,
      globalRoot: agentHome,
      askTimeoutSec,
    },
  };
}

describe('CliMainRuntime ACP approval timeout & reject reason closure', () => {
  it('emits structured ACP metadata (no raw JSON), rejects via standard ACP on askTimeoutSec timeout, closes cli-ledger tool/result, and blocks late answers', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nano-acp-timeout-'));
    tempDirs.push(root);
    const workspace = join(root, 'workspace');
    const agentHome = join(root, 'agent-home');
    const outsidePath = join(root, 'outside', 'brief.md');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agentHome, { recursive: true });
    mkdirSync(join(root, 'outside'), { recursive: true });

    const scriptPath = writeFakeAcpScript(root, outsidePath);
    const cfg = makeAgentConfig(workspace, agentHome, 1);

    const runtime = new CliMainRuntime({
      agents: [cfg],
      acpWorkers: [
        {
          id: 'acp:demo-acp',
          slug: 'demo-acp',
          display_name: 'Demo ACP',
          command: process.execPath,
          args: [scriptPath],
          env: {},
        },
      ],
    });

    const requests: Record<string, unknown>[] = [];
    const resolutions: Record<string, unknown>[] = [];
    runtime.onNotification((method, params) => {
      if (method === 'approval.request') requests.push(params as Record<string, unknown>);
      if (method === 'approval.resolved') resolutions.push(params as Record<string, unknown>);
    });

    try {
      await runtime.start();
      const binding = {
        sessionId: 'sess-timeout',
        conversationId: 'global:chair',
        agentId: 'chair',
        ownerId: 'owner-1',
        cwd: workspace,
        revision: 'rev-1',
      };
      await runtime.request('session.ensure', binding);
      await runtime.request('session.submit', {
        sessionId: 'sess-timeout',
        inputId: 'in-1',
        mode: 'steer',
        content: [{ type: 'text', text: 'Write the brief outside workspace.' }],
        source: { kind: 'human', channel: 'web', actorId: 'owner-1', messageId: 'm1' },
      });

      await expect.poll(() => requests.length, { timeout: 10_000 }).toBe(1);
      const req = requests[0]!;
      expect(req.toolName).toBe('write_file');
      expect(req.actionKind).toBe('edit');
      expect(req.actionTitle).toBe('Write brief.md');
      expect(req.locations).toEqual([outsidePath]);
      expect(req.reasonCode).toBeUndefined();
      expect(req.requestReason).toBeUndefined();
      expect(typeof req.expiresAt).toBe('number');
      expect(String(req.reason)).not.toContain('{"kind"');

      // Wait for local 1s askTimeoutSec to fire and close the ACP tool call.
      await expect.poll(() => resolutions.length, { timeout: 10_000 }).toBe(1);
      expect(resolutions[0]).toMatchObject({
        requestId: req.requestId,
        outcome: 'timed_out',
      });

      // Wait for turn to finish cleanly rather than hanging forever.
      const ledger = new HostEventLedger(agentHome);
      try {
        await expect
          .poll(
            () => {
              const evs = ledger.readEvents('sess-timeout', 0, 50).events;
              return evs.map(e => e.type);
            },
            { timeout: 10_000 },
          )
          .toEqual(expect.arrayContaining(['tool/call', 'tool/result', 'turn/end']));
      } finally {
        ledger.close();
      }

      // Target file must NOT have been written.
      expect(existsSync(outsidePath)).toBe(false);

      // Late allow after timeout must be rejected.
      await expect(
        runtime.request('approval.answer', {
          requestId: req.requestId,
          decision: 'allowed-once',
        }),
      ).rejects.toThrow(/Unknown approval request/);
    } finally {
      await runtime.shutdown();
    }
  }, 20_000);

  it('forwards user denial reason from approval.answer to the ACP report and ledger', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nano-acp-deny-'));
    tempDirs.push(root);
    const workspace = join(root, 'workspace');
    const agentHome = join(root, 'agent-home');
    const outsidePath = join(root, 'outside', 'brief.md');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agentHome, { recursive: true });
    mkdirSync(join(root, 'outside'), { recursive: true });

    const scriptPath = writeFakeAcpScript(root, outsidePath);
    const cfg = makeAgentConfig(workspace, agentHome, 60);

    const runtime = new CliMainRuntime({
      agents: [cfg],
      acpWorkers: [
        {
          id: 'acp:demo-acp',
          slug: 'demo-acp',
          display_name: 'Demo ACP',
          command: process.execPath,
          args: [scriptPath],
          env: {},
        },
      ],
    });

    const requests: Record<string, unknown>[] = [];
    runtime.onNotification((method, params) => {
      if (method === 'approval.request') requests.push(params as Record<string, unknown>);
    });

    try {
      await runtime.start();
      const binding = {
        sessionId: 'sess-deny',
        conversationId: 'global:chair',
        agentId: 'chair',
        ownerId: 'owner-1',
        cwd: workspace,
        revision: 'rev-1',
      };
      await runtime.request('session.ensure', binding);
      await runtime.request('session.submit', {
        sessionId: 'sess-deny',
        inputId: 'in-2',
        mode: 'steer',
        content: [{ type: 'text', text: 'Try writing brief.md.' }],
        source: { kind: 'human', channel: 'web', actorId: 'owner-1', messageId: 'm2' },
      });

      await expect.poll(() => requests.length, { timeout: 10_000 }).toBe(1);
      await runtime.request('approval.answer', {
        requestId: requests[0]!.requestId,
        decision: 'rejected',
        reason: '先不要写到工作区外',
      });

      const ledger = new HostEventLedger(agentHome);
      try {
        await expect
          .poll(
            () =>
              ledger
                .readEvents('sess-deny', 0, 50)
                .events.some(
                  e => e.type === 'system/notice' && String(e.data.text ?? '').includes('先不要写到工作区外'),
                ),
            { timeout: 10_000 },
          )
          .toBe(true);
      } finally {
        ledger.close();
      }
      expect(existsSync(outsidePath)).toBe(false);
    } finally {
      await runtime.shutdown();
    }
  }, 20_000);

  it('HostComputerGateExecutor handles both string and structured HostApprovalDecision', async () => {
    const runResult = { ok: true };
    const computer = {
      prepare: async () => ({
        access: 'system_clipboard' as const,
        evidence: { surface: 'desktop' },
        run: async () => runResult,
        release: () => {},
      }),
    };
    const ctx = {
      agentId: 'a1',
      sessionId: 's1',
      mode: 'single_thread' as const,
      personal: false,
      isWorker: false,
      turn: {
        turnId: 't1',
        inputSource: 'owner_dm' as const,
        route: 'interactive' as const,
        interactive: true,
        isExternalEvent: false,
        unattendedFallback: 'deny' as const,
      },
    };
    const baseOpts = {
      computer: computer as never,
      isToolAllowed: () => true,
      isGuardrailEnabled: () => false,
    };

    // Structured allow
    const allowExec = new HostComputerGateExecutor({
      ...baseOpts,
      requestHumanApproval: async () => ({ outcome: 'allowed-once' }),
    });
    await expect(
      allowExec.execute({ surface: 'desktop', action: 'read_clipboard' }, ctx, new AbortController().signal),
    ).resolves.toEqual(runResult);

    // Structured reject with reason
    const denyExec = new HostComputerGateExecutor({
      ...baseOpts,
      requestHumanApproval: async () => ({ outcome: 'rejected', reason: '敏感剪贴板内容' }),
    });
    await expect(
      denyExec.execute({ surface: 'desktop', action: 'read_clipboard' }, ctx, new AbortController().signal),
    ).rejects.toThrow(/敏感剪贴板内容/);

    // Structured timeout
    const timeoutExec = new HostComputerGateExecutor({
      ...baseOpts,
      requestHumanApproval: async () => ({ outcome: 'timed-out' }),
    });
    await expect(
      timeoutExec.execute({ surface: 'desktop', action: 'read_clipboard' }, ctx, new AbortController().signal),
    ).rejects.toThrow(/timed_out/);
  });

  it('extracts file locations accurately without promoting non-file targets or fabricating reasonCode', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nano-acp-workspace-boundary-'));
    tempDirs.push(root);
    const workspace = join(root, 'workspace');
    const agentHome = join(root, 'agent-home');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agentHome, { recursive: true });

    const inWorkspaceDotDot = join(workspace, '..notes.md');
    const scriptPath = join(root, 'fake-acp-boundary.mjs');
    writeFileSync(
      scriptPath,
      `
import readline from 'node:readline';
const IN_WS = ${JSON.stringify(inWorkspaceDotDot)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const pending = new Map();
let reqId = 1000;
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (typeof msg.id === 'number' && !msg.method && pending.has(msg.id)) {
    const { promptId, step } = pending.get(msg.id);
    pending.delete(msg.id);
    if (step === 1) {
      const id2 = reqId++;
      pending.set(id2, { promptId, step: 2 });
      send({
        jsonrpc: '2.0', id: id2, method: 'session/request_permission',
        params: {
          sessionId: 'acp-b-1',
          toolCall: { toolCallId: 'tc-2', name: 'web_fetch', kind: 'fetch', rawInput: { target: '/api/v1/users' } },
          options: [{ optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' }, { optionId: 'reject_once', kind: 'reject_once', name: 'Reject once' }],
        },
      });
      return;
    }
    send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
    return;
  }
  if (msg.method === 'initialize') { send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }); return; }
  if (msg.method === 'session/new') { send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-b-1' } }); return; }
  if (msg.method === 'session/set_mode') { send({ jsonrpc: '2.0', id: msg.id, result: { modeId: 'default' } }); return; }
  if (msg.method === 'session/set_config_option') { send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }); return; }
  if (msg.method === 'session/prompt') {
    const id1 = reqId++;
    pending.set(id1, { promptId: msg.id, step: 1 });
    send({
      jsonrpc: '2.0', id: id1, method: 'session/request_permission',
      params: {
        sessionId: 'acp-b-1',
        toolCall: { toolCallId: 'tc-1', name: 'write_file', kind: 'edit', locations: [{ path: IN_WS }], rawInput: { Path: IN_WS } },
        options: [{ optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' }, { optionId: 'reject_once', kind: 'reject_once', name: 'Reject once' }],
      },
    });
  }
});
`,
      'utf8',
    );
    const runtime = new CliMainRuntime({
      agents: [makeAgentConfig(workspace, agentHome, 60)],
      acpWorkers: [{ id: 'acp:demo-acp', slug: 'demo-acp', display_name: 'Demo ACP', command: process.execPath, args: [scriptPath], env: {} }],
    });
    const requests: Record<string, unknown>[] = [];
    runtime.onNotification((method, params) => {
      if (method === 'approval.request') {
        const p = params as Record<string, unknown>;
        requests.push(p);
        void runtime.request('approval.answer', { requestId: p.requestId, decision: 'allowed-once' });
      }
    });
    try {
      await runtime.start();
      await runtime.request('session.ensure', { sessionId: 'sess-boundary', conversationId: 'global:chair', agentId: 'chair', ownerId: 'owner-1', cwd: workspace, revision: 'rev-1' });
      await runtime.request('session.submit', { sessionId: 'sess-boundary', inputId: 'in-b', mode: 'steer', content: [{ type: 'text', text: 'check boundary' }], source: { kind: 'human', channel: 'web', actorId: 'owner-1', messageId: 'mb' } });
      await expect.poll(() => requests.length, { timeout: 10_000 }).toBe(2);
      expect(requests[0]!.locations).toEqual([inWorkspaceDotDot]);
      expect(requests[0]!.reasonCode).toBeUndefined();
      expect(requests[1]!.locations).toBeUndefined();
      expect(requests[1]!.reasonCode).toBeUndefined();
    } finally {
      await runtime.shutdown();
    }
  }, 20_000);
});
