import { createHmac, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type WebSocket from 'ws';
import { describe, expect, it } from 'vitest';
import type { UserStreamNotificationHint } from '@nano/product-contracts';
import type { Connection } from '../src/gateway.js';
import { createServer } from '../src/server.js';

interface RecordedFrame {
  op?: string;
  event_type?: string;
  conversation_id?: string;
  data?: Record<string, unknown>;
  notification_hint?: UserStreamNotificationHint;
}

function attachBrowser(
  app: Awaited<ReturnType<typeof createServer>>,
  userId: string,
  sessionId: string,
): { frames: RecordedFrame[] } {
  const frames: RecordedFrame[] = [];
  const socket = {
    readyState: 1,
    bufferedAmount: 0,
    send(raw: string) {
      frames.push(JSON.parse(raw) as RecordedFrame);
    },
    close() {},
  } as unknown as WebSocket;
  app.im.gateway.browsers.add({ socket, userId, sessionId, ready: true, cursor: 0 });
  return { frames };
}

function signTestAccessToken(secret: string, sub: string, sid: string): string {
  const b64 = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const nowSec = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({
    sub,
    sid,
    epoch: 1,
    iat: nowSec,
    exp: nowSec + 900,
    type: 'access',
    jti: randomBytes(8).toString('hex'),
  })}`;
  const sig = createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

async function flushAsync() {
  for (let i = 0; i < 6; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('im-server thread titles: 4-type election, PA privacy, manual lock, watchdog, and notification_hint', () => {
  it('covers 0ms fallback, Human-Agent DM, Agent-Agent DM fallback retry, mixed-group PA vs Agent, Human-Human PA privacy, manual CAS lock, and notification_hint', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nano-im-thread-titles-'));
    let clockMs = Date.now();
    const app = await createServer({
      dbPath: join(dir, 'im.sqlite3'),
      uploadDir: join(dir, 'uploads'),
      publicUrl: 'http://127.0.0.1',
      jwtSecret: 'thread-titles-secret',
    });
    app.im.now = () => clockMs;

    try {
      const { db } = app.im;
      const ts = new Date(clockMs).toISOString();
      const expiresAt = Math.floor(clockMs / 1000) + 3600;

      for (const [id, name, locale] of [
        ['alice', 'Alice', 'zh'],
        ['bob', 'Bob', 'en'],
        ['carol', 'Carol', 'zh'],
      ] as const) {
        db.prepare(
          `INSERT INTO users(id,username,display_name,owner_id,password_hash,locale,created_at,membership_status,personal_space_enabled,auth_epoch)
           VALUES(?,?,?,?, 'hash', ?, ?, 'active', 1, 1)`,
        ).run(id, id, name, id, locale, ts);
        db.prepare(
          "INSERT INTO auth_sessions(session_id,user_id,epoch,refresh_hash,expires_at,revoked) VALUES(?,?,1,'rhash',?,0)",
        ).run(`sess-${id}`, id, expiresAt);
      }

      const aliceToken = signTestAccessToken('thread-titles-secret', 'alice', 'sess-alice');
      const bobToken = signTestAccessToken('thread-titles-secret', 'bob', 'sess-bob');

      const nodeConns = new Map<string, Connection>();
      for (const [nodeId, ownerId] of [
        ['node-alice', 'alice'],
        ['node-bob', 'bob'],
      ] as const) {
        db.prepare("INSERT INTO nodes(node_id,owner_id,node_name,status) VALUES(?,?,?,'online')").run(
          nodeId,
          ownerId,
          nodeId,
        );
        db.prepare('INSERT INTO node_binding_state(node_id,owner_id,node_epoch) VALUES(?,?,1)').run(nodeId, ownerId);
        const conn: Connection = {
          node_id: nodeId,
          owner_id: ownerId,
          node_epoch: 1,
          token: `tok-${nodeId}`,
          lastSeen: clockMs,
          socket: { readyState: 1, bufferedAmount: 0, send() {}, close() {} } as unknown as WebSocket,
        };
        app.im.gateway.nodes.set(nodeId, conn);
        nodeConns.set(nodeId, conn);
      }

      const registerAgent = (agentId: string, ownerId: string, nodeId: string, displayName: string) => {
        db.prepare(
          `INSERT INTO agent_profiles(agent_id,owner_id,node_id,display_name,workspace_root,work_mode,collaboration_scope,space_id,created_at,updated_at)
           VALUES(?,?,?,?,'/ws','global','team','company:default',?,?)`,
        ).run(agentId, ownerId, nodeId, displayName, ts, ts);
        db.prepare(
          `INSERT INTO users(id,username,display_name,owner_id,password_hash,created_at,membership_status,personal_space_enabled,auth_epoch)
           VALUES(?,?,?,?,'hash',?,'active',0,1)`,
        ).run(`u_${agentId}`, `agent:${agentId}`, displayName, ownerId, ts);
      };

      registerAgent('coder', 'alice', 'node-alice', 'Coder');
      registerAgent('reviewer', 'bob', 'node-bob', 'Reviewer');
      registerAgent('pa_alice', 'alice', 'node-alice', 'Alice PA');

      // Bind Alice's active PA with its owner conversation.
      db.prepare("INSERT INTO conversations(id,type,title,owner_id,created_at) VALUES('c_pa_alice','direct','Alice PA','alice',?)").run(ts);
      db.prepare("INSERT INTO conversation_participants(conversation_id,user_id) VALUES('c_pa_alice','alice'),('c_pa_alice','u_pa_alice')").run();
      db.prepare(
        `INSERT INTO personal_agent_bindings(binding_id,owner_id,owner_user_id,agent_id,node_id,node_epoch,conversation_id,display_name,request_key,status,created_at)
         VALUES('b_alice','alice','alice','pa_alice','node-alice',1,'c_pa_alice','Alice PA','rk-1','active',?)`,
      ).run(ts);
      db.prepare("INSERT INTO pa_policies(binding_id,revision,excluded_json) VALUES('b_alice',1,'[]')").run();
      db.prepare("INSERT INTO pa_runtime_status(binding_id,node_epoch,available) VALUES('b_alice',1,1)").run();

      // Intercept node.thread.title.request calls.
      const rpcCalls: Array<{ nodeId: string; payload: Record<string, unknown> }> = [];
      let rpcBehavior: (nodeId: string, payload: Record<string, unknown>) => Promise<Record<string, unknown>> = async () => ({
        title: '自动提炼短标题',
      });
      const origRequest = app.im.gateway.request.bind(app.im.gateway);
      app.im.gateway.request = (async (nodeId: string, type: string, payload: Record<string, unknown>) => {
        if (type === 'node.thread.title.request') {
          rpcCalls.push({ nodeId, payload });
          return rpcBehavior(nodeId, payload);
        }
        return origRequest(nodeId, type as never, payload as never);
      }) as typeof app.im.gateway.request;

      const aliceBrowser = attachBrowser(app, 'alice', 'sess-alice');
      const bobBrowser = attachBrowser(app, 'bob', 'sess-bob');

      // --- 1. Human <-> Agent DM: 0ms fallback + defer on user reply + auto-distill on Agent reply ---
      db.prepare("INSERT INTO conversations(id,type,title,owner_id,created_at) VALUES('c_ha','direct','Coder','alice',?)").run(ts);
      db.prepare("INSERT INTO conversation_participants(conversation_id,user_id) VALUES('c_ha','alice'),('c_ha','u_coder')").run();

      const rootHa = await app.inject({
        method: 'POST',
        url: '/im/v1/conversations/c_ha/messages',
        headers: { authorization: `Bearer ${aliceToken}` },
        payload: { sender: { type: 'user', id: 'alice' }, content: '## **排查** 登录 502 超时问题\n详细日志省略' },
      });
      expect(rootHa.statusCode).toBe(201);
      const rootHaId = rootHa.json().id as string;

      // Before any reply, GET thread returns 0ms fallback title.
      const beforeReply = await app.inject({
        method: 'GET',
        url: `/im/v1/conversations/c_ha/threads/${rootHaId}`,
        headers: { authorization: `Bearer ${aliceToken}` },
      });
      expect(beforeReply.statusCode).toBe(200);
      expect(beforeReply.json().title).toBe('排查 登录 502 超时问题');
      expect(beforeReply.json().title_source).toBe('fallback');

      // Human thread reply in Human-Agent DM relays to Coder -> must DEFER (0 RPC calls).
      const userReplyHa = await app.inject({
        method: 'POST',
        url: '/im/v1/conversations/c_ha/messages',
        headers: { authorization: `Bearer ${aliceToken}` },
        payload: {
          sender: { type: 'user', id: 'alice' },
          content: '帮我看下是不是上游超时',
          thread_root_message_id: rootHaId,
        },
      });
      expect(userReplyHa.statusCode).toBe(201);
      await flushAsync();
      expect(rpcCalls.length).toBe(0);

      // Agent substantive streamed reply completes -> Coder summarizes with its own node/harness!
      rpcBehavior = async () => ({ title: '「排查登录 502 超时」。' });
      const turnStart = app.im.gateway.chat.receive(nodeConns.get('node-alice')!, {
        kind: 'turn_start',
        agent_id: 'coder',
        conversation_id: 'c_ha',
        thread_root_message_id: rootHaId,
        run_id: 'run-1',
        lifecycle_revision: 1,
      });
      app.im.gateway.chat.receive(nodeConns.get('node-alice')!, {
        kind: 'message_completed',
        message_id: turnStart.message_id!,
        run_id: 'run-1',
        lifecycle_revision: 1,
        final_content: '已经定位到 nginx upstream timeout 过短导致的 502。',
        delivery_status: 'completed',
      });
      await flushAsync();

      expect(rpcCalls.length).toBe(1);
      expect(rpcCalls[0]).toMatchObject({ nodeId: 'node-alice', payload: { agent_id: 'coder' } });

      const afterAuto = await app.inject({
        method: 'GET',
        url: `/im/v1/conversations/c_ha/threads/${rootHaId}`,
        headers: { authorization: `Bearer ${aliceToken}` },
      });
      expect(afterAuto.json().title).toBe('排查登录 502 超时');
      expect(afterAuto.json().title_source).toBe('auto');

      // thread.title_updated broadcast received by Alice.
      expect(
        aliceBrowser.frames.some(
          (f) =>
            f.event_type === 'thread.title_updated' &&
            f.data?.root_message_id === rootHaId &&
            f.data?.title === '排查登录 502 超时' &&
            f.data?.title_source === 'auto',
        ),
      ).toBe(true);

      // Unread threads and message thread summary include the auto title.
      const unreadRes = await app.inject({
        method: 'GET',
        url: '/im/v1/conversations/c_ha/unread-threads',
        headers: { authorization: `Bearer ${aliceToken}` },
      });
      expect(unreadRes.json().unread_threads[0]?.thread_title).toBe('排查登录 502 超时');

      // Follow-up short reply does NOT overwrite ready auto title.
      await app.inject({
        method: 'POST',
        url: '/im/v1/conversations/c_ha/messages',
        headers: { authorization: `Bearer ${aliceToken}` },
        payload: { sender: { type: 'user', id: 'alice' }, content: '好的', thread_root_message_id: rootHaId },
      });
      await flushAsync();
      expect(rpcCalls.length).toBe(1);

      // --- 2. Manual rename lock & CAS protection + invalid input rejection ---
      const badRename = await app.inject({
        method: 'PATCH',
        url: `/im/v1/conversations/c_ha/threads/${rootHaId}/title`,
        headers: { authorization: `Bearer ${aliceToken}` },
        payload: { title: '   ' },
      });
      expect(badRename.statusCode).toBe(400);

      const goodRename = await app.inject({
        method: 'PATCH',
        url: `/im/v1/conversations/c_ha/threads/${rootHaId}/title`,
        headers: { authorization: `Bearer ${aliceToken}` },
        payload: { title: '  网关 502 根因排查  ' },
      });
      expect(goodRename.statusCode).toBe(200);
      expect(goodRename.json()).toEqual({
        root_message_id: rootHaId,
        title: '网关 502 根因排查',
        title_source: 'manual',
      });

      // Notification hint for a subsequent agent reply carries the manual thread_title!
      aliceBrowser.frames.length = 0;
      const turn2 = app.im.gateway.chat.receive(nodeConns.get('node-alice')!, {
        kind: 'turn_start',
        agent_id: 'coder',
        conversation_id: 'c_ha',
        thread_root_message_id: rootHaId,
        run_id: 'run-2',
        lifecycle_revision: 1,
      });
      app.im.gateway.chat.receive(nodeConns.get('node-alice')!, {
        kind: 'message_completed',
        message_id: turn2.message_id!,
        run_id: 'run-2',
        lifecycle_revision: 1,
        final_content: '补丁已验证完成。',
        delivery_status: 'completed',
      });
      const completedFrame = aliceBrowser.frames.find((f) => f.event_type === 'message.completed');
      expect(completedFrame?.notification_hint?.thread_root_message_id).toBe(rootHaId);
      expect(completedFrame?.notification_hint?.thread_title).toBe('网关 502 根因排查');

      // --- 3. In-flight CAS race: manual rename while auto RPC is pending wins permanently ---
      let resolveInFlight!: (v: Record<string, unknown>) => void;
      rpcBehavior = () => new Promise((resolve) => { resolveInFlight = resolve; });
      const rootCas = await app.inject({
        method: 'POST',
        url: '/im/v1/conversations/c_ha/messages',
        headers: { authorization: `Bearer ${aliceToken}` },
        payload: { sender: { type: 'user', id: 'alice' }, content: 'CAS 竞态测试根消息' },
      });
      const rootCasId = rootCas.json().id as string;
      const turnCas = app.im.gateway.chat.receive(nodeConns.get('node-alice')!, {
        kind: 'turn_start',
        agent_id: 'coder',
        conversation_id: 'c_ha',
        thread_root_message_id: rootCasId,
        run_id: 'run-cas',
        lifecycle_revision: 1,
      });
      app.im.gateway.chat.receive(nodeConns.get('node-alice')!, {
        kind: 'message_completed',
        message_id: turnCas.message_id!,
        run_id: 'run-cas',
        lifecycle_revision: 1,
        final_content: '收到，开始处理。',
        delivery_status: 'completed',
      });
      await flushAsync();
      expect(typeof resolveInFlight).toBe('function');

      // User manually renames while auto RPC is still in-flight.
      const manualCas = await app.inject({
        method: 'PATCH',
        url: `/im/v1/conversations/c_ha/threads/${rootCasId}/title`,
        headers: { authorization: `Bearer ${aliceToken}` },
        payload: { title: '手动锁定标题' },
      });
      expect(manualCas.statusCode).toBe(200);

      // Now stale auto RPC returns -> must be discarded!
      resolveInFlight({ title: '迟到的自动标题' });
      await flushAsync();
      const checkCas = await app.inject({
        method: 'GET',
        url: `/im/v1/conversations/c_ha/threads/${rootCasId}`,
        headers: { authorization: `Bearer ${aliceToken}` },
      });
      expect(checkCas.json().title).toBe('手动锁定标题');
      expect(checkCas.json().title_source).toBe('manual');

      // --- 4. Human <-> Human DM: PA summarizes when allowed, strictly skipped when excluded or contact-blocked ---
      db.prepare("INSERT INTO conversations(id,type,title,owner_id,created_at) VALUES('c_hh_ok','direct','Bob','alice',?)").run(ts);
      db.prepare("INSERT INTO conversation_participants(conversation_id,user_id) VALUES('c_hh_ok','alice'),('c_hh_ok','bob')").run();
      const rootHhOk = await app.inject({
        method: 'POST',
        url: '/im/v1/conversations/c_hh_ok/messages',
        headers: { authorization: `Bearer ${aliceToken}` },
        payload: { sender: { type: 'user', id: 'alice' }, content: '周五上线前核对清单' },
      });
      const rootHhOkId = rootHhOk.json().id as string;
      rpcCalls.length = 0;
      rpcBehavior = async () => ({ title: '周五上线核对清单' });

      // Bob replies (Bob has no PA, Alice has active non-excluded PA -> elects Alice's PA!).
      await app.inject({
        method: 'POST',
        url: '/im/v1/conversations/c_hh_ok/messages',
        headers: { authorization: `Bearer ${bobToken}` },
        payload: {
          sender: { type: 'user', id: 'bob' },
          content: '我把前端发布项补齐了',
          thread_root_message_id: rootHhOkId,
        },
      });
      await flushAsync();
      expect(rpcCalls.length).toBe(1);
      expect(rpcCalls[0]?.payload.agent_id).toBe('pa_alice');
      const hhOkThread = await app.inject({
        method: 'GET',
        url: `/im/v1/conversations/c_hh_ok/threads/${rootHhOkId}`,
        headers: { authorization: `Bearer ${bobToken}` },
      });
      expect(hhOkThread.json().title).toBe('周五上线核对清单');
      expect(hhOkThread.json().title_source).toBe('auto');

      // Excluded Human <-> Human DM: ZERO RPC calls!
      db.prepare("INSERT INTO conversations(id,type,title,owner_id,created_at) VALUES('c_hh_excl','direct','Private','alice',?)").run(ts);
      db.prepare("INSERT INTO conversation_participants(conversation_id,user_id) VALUES('c_hh_excl','alice'),('c_hh_excl','bob')").run();
      db.prepare("UPDATE pa_policies SET excluded_json=? WHERE binding_id='b_alice'").run(JSON.stringify(['c_hh_excl']));
      const rootExcl = await app.inject({
        method: 'POST',
        url: '/im/v1/conversations/c_hh_excl/messages',
        headers: { authorization: `Bearer ${aliceToken}` },
        payload: { sender: { type: 'user', id: 'alice' }, content: '私密薪资讨论' },
      });
      const rootExclId = rootExcl.json().id as string;
      rpcCalls.length = 0;
      await app.inject({
        method: 'POST',
        url: '/im/v1/conversations/c_hh_excl/messages',
        headers: { authorization: `Bearer ${bobToken}` },
        payload: { sender: { type: 'user', id: 'bob' }, content: '好的我们私下对齐', thread_root_message_id: rootExclId },
      });
      await flushAsync();
      expect(rpcCalls.length).toBe(0);
      const exclThread = await app.inject({
        method: 'GET',
        url: `/im/v1/conversations/c_hh_excl/threads/${rootExclId}`,
        headers: { authorization: `Bearer ${aliceToken}` },
      });
      expect(exclThread.json().title).toBe('私密薪资讨论');
      expect(exclThread.json().title_source).toBe('fallback');

      // Contact-blocked Human <-> Human DM (`pa_contact_blocks`): ZERO RPC calls!
      db.prepare("INSERT INTO conversations(id,type,title,owner_id,created_at) VALUES('c_hh_blk','direct','Carol','alice',?)").run(ts);
      db.prepare("INSERT INTO conversation_participants(conversation_id,user_id) VALUES('c_hh_blk','alice'),('c_hh_blk','carol')").run();
      db.prepare("INSERT INTO pa_contact_blocks(binding_id,actor_id) VALUES('b_alice','carol')").run();
      const carolToken = signTestAccessToken('thread-titles-secret', 'carol', 'sess-carol');
      const rootBlk = await app.inject({
        method: 'POST',
        url: '/im/v1/conversations/c_hh_blk/messages',
        headers: { authorization: `Bearer ${carolToken}` },
        payload: { sender: { type: 'user', id: 'carol' }, content: '屏蔽联系人消息' },
      });
      const rootBlkId = rootBlk.json().id as string;
      rpcCalls.length = 0;
      await app.inject({
        method: 'POST',
        url: '/im/v1/conversations/c_hh_blk/messages',
        headers: { authorization: `Bearer ${aliceToken}` },
        payload: { sender: { type: 'user', id: 'alice' }, content: '收到', thread_root_message_id: rootBlkId },
      });
      await flushAsync();
      expect(rpcCalls.length).toBe(0);

      // --- 5. Mixed Group Chat: pure-human thread uses authorized PA (NOT unmentioned group agent!) ---
      db.prepare("INSERT INTO conversations(id,type,title,owner_id,created_at) VALUES('c_grp','group','Project Group','alice',?)").run(ts);
      db.prepare(
        "INSERT INTO conversation_participants(conversation_id,user_id) VALUES('c_grp','alice'),('c_grp','bob'),('c_grp','u_coder')",
      ).run();
      const rootGrpHuman = await app.inject({
        method: 'POST',
        url: '/im/v1/conversations/c_grp/messages',
        headers: { authorization: `Bearer ${aliceToken}` },
        payload: { sender: { type: 'user', id: 'alice' }, content: '明天下午三点评审发布清单' },
      });
      const rootGrpHumanId = rootGrpHuman.json().id as string;
      rpcCalls.length = 0;
      rpcBehavior = async () => ({ title: '明午发布清单评审' });
      await app.inject({
        method: 'POST',
        url: '/im/v1/conversations/c_grp/messages',
        headers: { authorization: `Bearer ${bobToken}` },
        payload: { sender: { type: 'user', id: 'bob' }, content: '我可以参加', thread_root_message_id: rootGrpHumanId },
      });
      await flushAsync();
      expect(rpcCalls.length).toBe(1);
      expect(rpcCalls[0]?.payload.agent_id).toBe('pa_alice');

      // --- 6. Agent <-> Agent DM: transient failure retries via watchdog and falls back to peer online Agent ---
      db.prepare("INSERT INTO conversations(id,type,title,owner_id,created_at) VALUES('c_aa','direct','Coder ↔ Reviewer','alice',?)").run(ts);
      db.prepare("INSERT INTO conversation_participants(conversation_id,user_id) VALUES('c_aa','u_coder'),('c_aa','u_reviewer')").run();
      const rootAa = app.im.messaging.insertMessage('c_aa', 'u_coder', 'agent', '请审查 PR #999 的内存泄漏修复', [], null, 'completed', { publish: false });
      const replyAa = app.im.messaging.insertMessage('c_aa', 'u_reviewer', 'agent', '已核对，引用计数释放正确。', [], null, 'completed', { thread_root_id: rootAa.id, publish: false });

      rpcCalls.length = 0;
      rpcBehavior = async () => ({ error: 'unavailable' });
      app.im.threadTitles!.onThreadReply(replyAa.id);
      await flushAsync();
      expect(rpcCalls.length).toBe(1);
      expect(rpcCalls[0]?.payload.agent_id).toBe('reviewer');

      // Take node-bob offline so retry must fallback to peer agent 'coder' on node-alice!
      app.im.gateway.nodes.delete('node-bob');
      clockMs += 120_000;
      rpcBehavior = async () => ({ title: 'PR 999 内存修复审查' });
      app.im.threadTitles!.sweepDueRetries();
      await flushAsync();
      expect(rpcCalls.length).toBe(2);
      expect(rpcCalls[1]?.payload.agent_id).toBe('coder');

      // Verify observer (Alice owns coder) also received thread.title_updated via conversation-readers!
      expect(
        aliceBrowser.frames.some(
          (f) => f.event_type === 'thread.title_updated' && f.data?.root_message_id === rootAa.id && f.data?.title === 'PR 999 内存修复审查',
        ),
      ).toBe(true);

      // --- 7. Media root fallback respects viewer locale (Alice=zh vs Bob=en) ---
      const rootMedia = app.im.messaging.insertMessage(
        'c_hh_excl',
        'alice',
        'user',
        '',
        [{ url: '/im/v1/conversations/c_hh_excl/images/img1', content_type: 'image/png', file_name: 'a.png' }],
        null,
        'completed',
        { publish: false },
      );
      const zhMedia = await app.inject({
        method: 'GET',
        url: `/im/v1/conversations/c_hh_excl/threads/${rootMedia.id}`,
        headers: { authorization: `Bearer ${aliceToken}` },
      });
      const enMedia = await app.inject({
        method: 'GET',
        url: `/im/v1/conversations/c_hh_excl/threads/${rootMedia.id}`,
        headers: { authorization: `Bearer ${bobToken}` },
      });
      expect(zhMedia.json().title).toBe('[图片]');
      expect(enMedia.json().title).toBe('[Image]');
      expect(bobBrowser.frames.length).toBeGreaterThanOrEqual(0);

      // --- 8. Watchdog retry skips trailing NO_REPLY and uses prior substantive reply ---
      rpcCalls.length = 0;
      rpcBehavior = async () => { throw new Error('temporary_timeout'); };
      const rootNoReply = app.im.messaging.insertMessage('c_ha', 'alice', 'user', '测试重试跳过 NO_REPLY', [], null, 'completed', { publish: false });
      const turnFail = app.im.gateway.chat.receive(nodeConns.get('node-alice')!, {
        kind: 'turn_start',
        agent_id: 'coder',
        conversation_id: 'c_ha',
        thread_root_message_id: rootNoReply.id,
        run_id: 'run-nr-1',
        lifecycle_revision: 1,
      });
      app.im.gateway.chat.receive(nodeConns.get('node-alice')!, {
        kind: 'message_completed',
        message_id: turnFail.message_id!,
        run_id: 'run-nr-1',
        lifecycle_revision: 1,
        final_content: '初步定位是连接池泄漏。',
        delivery_status: 'completed',
      });
      await flushAsync();
      expect(rpcCalls.length).toBe(1);
      // Trailing non-substantive NO_REPLY arrives afterwards.
      const turnSilent = app.im.gateway.chat.receive(nodeConns.get('node-alice')!, {
        kind: 'turn_start',
        agent_id: 'coder',
        conversation_id: 'c_ha',
        thread_root_message_id: rootNoReply.id,
        run_id: 'run-nr-2',
        lifecycle_revision: 1,
      });
      app.im.gateway.chat.receive(nodeConns.get('node-alice')!, {
        kind: 'message_completed',
        message_id: turnSilent.message_id!,
        run_id: 'run-nr-2',
        lifecycle_revision: 1,
        final_content: 'NO_REPLY',
        delivery_status: 'completed',
      });
      await flushAsync();
      clockMs += 120_000;
      rpcBehavior = async () => ({ title: '连接池泄漏排查' });
      app.im.threadTitles!.sweepDueRetries();
      await flushAsync();
      expect(rpcCalls.length).toBe(2);
      const nrDetail = await app.inject({
        method: 'GET',
        url: `/im/v1/conversations/c_ha/threads/${rootNoReply.id}`,
        headers: { authorization: `Bearer ${aliceToken}` },
      });
      expect(nrDetail.json().title).toBe('连接池泄漏排查');
      expect(nrDetail.json().title_source).toBe('auto');

      // --- 9. Human <-> Agent DM with disabled Agent NEVER falls through to PA ---
      rpcCalls.length = 0;
      app.im.db.prepare(
        `INSERT INTO agent_lifecycle(agent_id, desired, revision, requested_at)
         VALUES('coder', 'disabled', 2, ?)
         ON CONFLICT(agent_id) DO UPDATE SET desired='disabled', revision=2, requested_at=excluded.requested_at`,
      ).run(new Date(clockMs).toISOString());
      const rootDisabledDm = app.im.messaging.insertMessage('c_ha', 'alice', 'user', '停用 Agent 单聊根消息', [], null, 'completed', { publish: false });
      await app.inject({
        method: 'POST',
        url: '/im/v1/conversations/c_ha/messages',
        headers: { authorization: `Bearer ${aliceToken}` },
        payload: { sender: { type: 'user', id: 'alice' }, content: '有人吗？看看这个问题', thread_root_message_id: rootDisabledDm.id },
      });
      await flushAsync();
      // Even though PA-Alice is online and allowed, Human <-> Agent DM must NOT invoke PA.
      expect(rpcCalls.length).toBe(0);

      // --- 10. Watchdog sweepDueRetries exhausts cleanly without throwing when no substantive reply exists ---
      const rootEmptyRetry = app.im.messaging.insertMessage('c_ha', 'alice', 'user', '无实质回复重试根消息', [], null, 'completed', { publish: false });
      app.im.db.prepare(
        `INSERT INTO thread_titles(conversation_id, root_message_id, title, source, status, claimed_agent_id, generation, attempts, retry_at, updated_at)
         VALUES('c_ha', ?, '', 'auto', 'failed', 'coder', 'gen-empty', 1, ?, ?)`,
      ).run(rootEmptyRetry.id, clockMs - 1000, new Date(clockMs - 1000).toISOString());
      expect(() => app.im.threadTitles!.sweepDueRetries()).not.toThrow();
      const exhausted = app.im.db.prepare(
        'SELECT attempts, retry_at FROM thread_titles WHERE conversation_id=? AND root_message_id=?',
      ).get('c_ha', rootEmptyRetry.id) as { attempts: number; retry_at: number };
      expect(exhausted).toEqual({ attempts: 3, retry_at: 0 });
    } finally {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
