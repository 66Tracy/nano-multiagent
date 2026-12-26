import { describe, expect, it, vi } from 'vitest';
import type { AgentConfiguration } from '@nano/product-contracts';
import { ThreadTitleHandler } from '../src/thread-titles.js';

function makeAgent(overrides: Partial<AgentConfiguration> = {}): AgentConfiguration {
  return {
    agentId: 'agent-1',
    revision: 'rev-1',
    workspace: '/tmp/ws',
    mode: 'global',
    provider: 'openai',
    model: 'gpt-5',
    ...overrides,
  };
}

describe('ThreadTitleHandler', () => {
  it('supports global, personal, and single_thread agents via isolated runtime.oneshot_text', async () => {
    const agents = [
      makeAgent({ agentId: 'global-a', mode: 'global' }),
      makeAgent({ agentId: 'pa-a', mode: 'global', personal: { bindingId: 'b1', ownerUserId: 'u1', ownerId: 'o1', epoch: 1 } }),
      makeAgent({ agentId: 'single-a', mode: 'single_thread' }),
    ];
    const complete = vi.fn(async () => ({ text: '「排查登录 502 超时」。' }));
    const handler = new ThreadTitleHandler(agents, () => true, complete);

    for (const agentId of ['global-a', 'pa-a', 'single-a']) {
      const reply = await handler.generate({
        agent_id: agentId,
        root_sender: 'Alice',
        root_text: '登录接口一直 502',
        reply_sender: 'Bot',
        reply_text: '已定位到上游超时问题',
      });
      expect(reply).toEqual({ title: '排查登录 502 超时' });
    }
    expect(complete).toHaveBeenCalledTimes(3);
    expect(complete.mock.calls[0]?.[0]).toMatchObject({ agentId: 'global-a', revision: 'rev-1', timeoutMs: 45_000 });
  });

  it('returns unavailable when agent is missing, disabled, or runtime partition is unavailable', async () => {
    const agents = [makeAgent({ agentId: 'agent-1' })];
    const complete = vi.fn(async () => ({ text: '标题' }));
    const handler = new ThreadTitleHandler(agents, (id) => id !== 'agent-1', complete);

    expect(
      await handler.generate({
        agent_id: 'agent-1',
        root_sender: 'A',
        root_text: 'root',
        reply_sender: 'B',
        reply_text: 'reply',
      }),
    ).toEqual({ error: 'unavailable' });
    expect(complete).not.toHaveBeenCalled();
  });

  it('returns stale when agent revision changes mid-flight and unsafe for malformed output', async () => {
    const agent = makeAgent({ agentId: 'agent-1', revision: 'rev-1' });
    const agents = [agent];
    const handler = new ThreadTitleHandler(agents, () => true, async () => {
      agent.revision = 'rev-2';
      return { text: '合法标题' };
    });
    expect(
      await handler.generate({
        agent_id: 'agent-1',
        root_sender: 'A',
        root_text: 'root',
        reply_sender: 'B',
        reply_text: 'reply',
      }),
    ).toEqual({ error: 'stale' });

    const unsafeHandler = new ThreadTitleHandler([makeAgent()], () => true, async () => ({ text: '。。。' }));
    expect(
      await unsafeHandler.generate({
        agent_id: 'agent-1',
        root_sender: 'A',
        root_text: 'root',
        reply_sender: 'B',
        reply_text: 'reply',
      }),
    ).toEqual({ error: 'unsafe' });
  });
});
