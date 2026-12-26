import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { TaskGraphService } from '../src/task-graphs.js';
import { createMatrixFixture } from './pa-pure-owner-private-fixture.js';

it('enforces the message and attachment matrix across external owner DMs, owner_only internal chats, and reviewed domains', async () => {
  const { ctx, db, service, principal, args, destinations } = createMatrixFixture();
  const root = mkdtempSync(join(tmpdir(), 'pa-matrix-att-'));
  ctx.dbPath = join(root, 'im.db');
  mkdirSync(join(root, 'message-images'));
  try {
    const install = (id: string, mime: string, name: string, bytes: Buffer) => {
      writeFileSync(join(root, 'message-images', id), bytes);
      db.prepare('INSERT INTO message_images VALUES(?,?,?,?,?,?,?,?)')
        .run(id, 'chat', `upload-${id}`, createHash('sha256').update(bytes).digest('hex'), mime, name, bytes.length, id);
      return `/im/v1/conversations/chat/attachments/${id}`;
    };

    const gifUrl = install('sample-gif', 'image/gif', 'anim.gif', Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;'));
    const pdfUrl = install('sample-pdf', 'application/pdf', 'private.pdf', Buffer.from('%PDF-1.4\nfake'));
    const corruptPngUrl = install('corrupt-png', 'image/png', 'broken.png', Buffer.from('not-a-png'));

    // 1) Bound Feishu / WeChat owner DMs WITH transport: exempt (including attachment-only) and skip decodePersonalImages.
    const feishuTransport = await service.actions.prepareChecked(principal, {
      ...args,
      request_key: 'msg-feishu-owner-att',
      conversation_id: destinations.ownerFeishuDm,
      content: '',
      attachments: [{ url: 'external:out:feishu:0', content_type: 'image/gif', file_name: 'anim.gif' }],
      transport: {
        kind: 'feishu',
        destination: { app_id: 'cli_app', source_id: 'feishu:cli_app:dm:ou_owner', chat_id: 'oc_owner' },
      },
    });
    expect(feishuTransport).toEqual({ owner_private: true, conversation_id: destinations.ownerFeishuDm });

    const wechatTransport = await service.actions.prepareChecked(principal, {
      ...args,
      request_key: 'msg-wechat-owner-att',
      conversation_id: destinations.ownerWechatDm,
      content: '',
      attachments: [{ url: 'external:out:wechat:0', content_type: 'application/pdf', file_name: 'private.pdf' }],
      transport: {
        kind: 'wechat',
        destination: { bot_id: 'wxbot_1', source_id: 'wechat:wxbot_1:dm:wxid_owner', chat_id: 'wxid_owner' },
      },
    });
    expect(wechatTransport).toEqual({ owner_private: true, conversation_id: destinations.ownerWechatDm });

    // 2) Bound Feishu owner DM WITHOUT transport MUST NOT silently local-commit into the shadow DB.
    const noTransportShadow = await service.actions.prepareChecked(principal, {
      ...args,
      request_key: 'msg-feishu-no-transport',
      conversation_id: destinations.ownerFeishuDm,
      content: 'Should not silently shadow-commit',
    });
    expect(noTransportShadow.state).not.toBe('confirmed');
    expect(db.prepare("SELECT count(*) n FROM messages WHERE conversation_id=?").get(destinations.ownerFeishuDm)).toEqual({ n: 0 });

    // 3) owner_only internal DM with GIF + PDF commits directly without decodePersonalImages or LLM review.
    const privMsg = await service.actions.prepareChecked(principal, {
      ...args,
      request_key: 'msg-owner-only-gif-pdf',
      conversation_id: destinations.ownerOnlyDm,
      content: 'Private GIF and PDF',
      attachments: [{ url: gifUrl }, { url: pdfUrl }],
    });
    expect(privMsg).toMatchObject({ state: 'confirmed', conversation_id: destinations.ownerOnlyDm, message_id: expect.any(String) });
    expect(ctx.messaging.message(privMsg.message_id).attachments.map(a => a.file_name)).toEqual(['anim.gif', 'private.pdf']);

    // 4) Non-pure-owner-private domains (project_dm / team_dm / external_colleague_dm) still run decodePersonalImages and require review.
    for (const [label, conversationId] of [
      ['project_dm', destinations.projectDm],
      ['team_dm', destinations.teamDm],
      ['external_colleague_dm', destinations.externalColleagueDm],
    ] as const) {
      const reviewedPdf = await service.actions.prepareChecked(principal, {
        ...args,
        request_key: `msg-pdf-${label}`,
        conversation_id: conversationId,
        ...(conversationId === destinations.externalColleagueDm ? { representation: 'owner' } : {}),
        content: 'Sharing PDF',
        attachments: [{ url: pdfUrl }],
      });
      expect(reviewedPdf).toMatchObject({ state: 'prepared' });
      expect(reviewedPdf.evidence.payload.attachment_snapshots[0]).toMatchObject({
        file: true,
        content_review: 'unreadable',
      });

      await expect(service.actions.prepareChecked(principal, {
        ...args,
        request_key: `msg-corrupt-png-${label}`,
        conversation_id: conversationId,
        ...(conversationId === destinations.externalColleagueDm ? { representation: 'owner' } : {}),
        content: 'Broken image',
        attachments: [{ url: corruptPngUrl }],
      })).rejects.toMatchObject({ statusCode: 422 });
    }

    // 5) Feishu non-owner DM with transport still requires review.
    const strangerProposal = await service.actions.prepareChecked(principal, {
      ...args,
      request_key: 'msg-feishu-stranger',
      conversation_id: destinations.feishuStrangerDm,
      content: 'Hello external contact',
      transport: {
        kind: 'feishu',
        destination: { app_id: 'cli_app', source_id: 'feishu:cli_app:dm:ou_stranger', chat_id: 'oc_stranger' },
      },
    });
    expect(strangerProposal).toMatchObject({ state: 'prepared' });

    // 6) attachments() classifies pure-owner-private destinations uniformly via pureOwnerPrivateDestination.
    const binding = service.authority(principal, args);
    const feishuAtt = service.actions.attachments(binding, destinations.ownerFeishuDm, [{ url: pdfUrl }], 'Check');
    expect(feishuAtt.snapshots[0]).toMatchObject({ file: true });
    expect(feishuAtt.snapshots[0]).not.toHaveProperty('content_review');

    const ownerOnlyAtt = service.actions.attachments(binding, destinations.ownerOnlyDm, [{ url: pdfUrl }], 'Check');
    expect(ownerOnlyAtt.snapshots[0]).toMatchObject({ file: true });
    expect(ownerOnlyAtt.snapshots[0]).not.toHaveProperty('content_review');

    const projectAtt = service.actions.attachments(binding, destinations.projectDm, [{ url: pdfUrl }], 'Check');
    expect(projectAtt.snapshots[0]).toMatchObject({ file: true, content_review: 'unreadable' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('falls back to independent disclosure review on TOCTOU downgrade during async wait inspection for both Feishu owner DM and owner_only DM', async () => {
  const { ctx, db, service, principal, args, destinations } = createMatrixFixture();
  let inspectCalls = 0;
  let onInspect: (() => void) | undefined;
  ctx.gateway.tasks = new TaskGraphService(db, ctx.messaging, undefined, {
    inspect: async () => {
      inspectCalls += 1;
      onInspect?.();
      return {
        valid: true,
        owner_agent_id: 'a',
        session_id: 'main',
        next_check_at: new Date(Date.now() + 60_000).toISOString(),
        checked_at: new Date().toISOString(),
      } as any;
    },
    changed: () => {},
  });

  // Case A: Feishu owner DM has owner_open_id changed during prepareWaits -> must NOT direct-commit!
  const fsGraph = ctx.gateway.tasks.execute({ kind: 'user', id: 'u1' }, 'create', {
    conversation_id: destinations.ownerFeishuDm,
    title: 'Feishu TOCTOU',
    mode: 'dag',
    status: 'doing',
    assignee: { type: 'agent', id: 'a' },
    request_key: 'tg-toctou-fs',
  });
  onInspect = () => {
    db.prepare("UPDATE agent_channels SET provider_runtime_json='{\"owner_open_id\":\"ou_other\"}' WHERE channel_id='ch-feishu'").run();
  };
  const fsResult = await service.actions.prepareChecked(principal, {
    ...args,
    request_key: 'op-toctou-fs',
    task: {
      action: 'apply',
      arguments: {
        graph_id: fsGraph.graph_id,
        base_revision: 1,
        request_key: 'tg-toctou-fs-wait',
        change_note: 'Wait for confirmation',
        operations: [{ op: 'update_task', node_id: 'n1', patch: { status: 'waiting', wait: { reason: 'Await reply', schedule_id: 'sched-1' } } }],
      },
    },
  });
  expect(inspectCalls).toBe(1);
  expect(fsResult).toMatchObject({ state: 'prepared', proposal_ref: expect.any(String) });
  expect(ctx.gateway.tasks.execute({ kind: 'user', id: 'u1' }, 'get', { graph_id: fsGraph.graph_id, view: 'all' }).revision).toBe(1);

  // Case B: owner_only DM has helper widened to 'project' during prepareWaits -> must NOT direct-commit!
  const privGraph = ctx.gateway.tasks.execute({ kind: 'agent', id: 'a', node_id: 'n' }, 'create', {
    conversation_id: destinations.ownerOnlyDm,
    title: 'OwnerOnly TOCTOU',
    mode: 'dag',
    status: 'doing',
    assignee: { type: 'agent', id: 'a' },
    request_key: 'tg-toctou-priv',
  });
  onInspect = () => {
    db.prepare("UPDATE agent_profiles SET collaboration_scope='project' WHERE agent_id='priv-helper'").run();
  };
  const privResult = await service.actions.prepareChecked(principal, {
    ...args,
    request_key: 'op-toctou-priv',
    task: {
      action: 'apply',
      arguments: {
        graph_id: privGraph.graph_id,
        base_revision: 1,
        request_key: 'tg-toctou-priv-wait',
        change_note: 'Wait for confirmation',
        operations: [{ op: 'update_task', node_id: 'n1', patch: { status: 'waiting', wait: { reason: 'Await reply', schedule_id: 'sched-2' } } }],
      },
    },
  });
  expect(inspectCalls).toBe(2);
  expect(privResult).toMatchObject({ state: 'prepared', proposal_ref: expect.any(String) });
  expect(ctx.gateway.tasks.execute({ kind: 'agent', id: 'a', node_id: 'n' }, 'get', { graph_id: privGraph.graph_id, view: 'all' }).revision).toBe(1);
});
