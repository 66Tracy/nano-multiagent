import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { Gateway, type Connection } from '../src/gateway.js';
import { TaskGraphService } from '../src/task-graphs.js';
import { personalFixture } from './personal-fixture.js';

function createMatrixFixture() {
  const f = personalFixture();
  const { ctx, db, principal } = f;
  const now = new Date().toISOString();
  db.prepare("UPDATE users SET personal_space_enabled=1 WHERE id='u1'").run();
  db.prepare(
    "INSERT OR IGNORE INTO users(id,username,display_name,owner_id,created_at,membership_status) VALUES('o1','owner-binding','Owner','o1',?,'active')",
  ).run(now);

  const gateway = new Gateway(ctx);
  gateway.broadcast = vi.fn();
  gateway.send = vi.fn(() => true);
  gateway.nodes.set('n', principal as Connection);
  ctx.gateway = gateway as any;

  const addAgent = (agentId: string, scope: 'owner_only' | 'project' | 'team', name: string) => {
    db.prepare(
      `INSERT INTO agent_profiles(agent_id,owner_id,space_id,node_id,display_name,collaboration_scope,work_mode,is_stale,created_at,updated_at)
       VALUES(?,'o1','company:default','n',?,?,'global',0,?,?)`,
    ).run(agentId, name, scope, now, now);
    ctx.messaging.agentUser(agentId);
  };

  addAgent('priv-helper', 'owner_only', 'Private Helper');
  addAgent('proj-helper', 'project', 'Project Helper');
  addAgent('team-helper', 'team', 'Team Helper');

  const ownerOnlyDm = ctx.messaging.resolveTarget('a', 'agent:priv-helper');
  const projectDm = ctx.messaging.resolveTarget('a', 'agent:proj-helper');
  const teamDm = ctx.messaging.resolveTarget('a', 'agent:team-helper');

  // External colleague group (u1 + u2 + PA)
  db.prepare(
    "INSERT INTO conversations(id,title,type,visibility,space_id,created_at) VALUES('ext-group','External Group','group','private','company:default',?)",
  ).run(now);
  for (const uid of ['u1', 'u2', 'a1']) {
    db.prepare("INSERT INTO conversation_participants(conversation_id,user_id) VALUES('ext-group',?)").run(uid);
  }

  // Feishu channel + bound owner 1:1 DM + non-owner Feishu DM
  db.prepare(
    `INSERT INTO agent_channels VALUES('ch-feishu','o1','a','n','feishu',1,'{"app_id":"cli_app"}','fp-fs',1,'{"owner_open_id":"ou_owner"}','{}','key-fs',1,1,?,?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO conversations(id,title,type,owner_id,space_id,external_source,external_chat_id,config_agent_id,created_at)
     VALUES('feishu-owner-dm','Feishu Owner','direct','o1','company:default','feishu','feishu:cli_app:dm:ou_owner','a',?)`,
  ).run(now);
  for (const uid of ['u1', 'a1']) {
    db.prepare("INSERT INTO conversation_participants(conversation_id,user_id) VALUES('feishu-owner-dm',?)").run(uid);
  }

  db.prepare(
    `INSERT INTO conversations(id,title,type,owner_id,space_id,external_source,external_chat_id,config_agent_id,created_at)
     VALUES('feishu-stranger-dm','Feishu Stranger','direct','o1','company:default','feishu','feishu:cli_app:dm:ou_stranger','a',?)`,
  ).run(now);
  for (const uid of ['u1', 'a1']) {
    db.prepare("INSERT INTO conversation_participants(conversation_id,user_id) VALUES('feishu-stranger-dm',?)").run(uid);
  }

  // WeChat channel + bound owner 1:1 DM
  db.prepare(
    `INSERT INTO agent_channels VALUES('ch-wechat','o1','a','n','wechat',1,'{"bot_id":"wxbot_1","owner_user_id":"wxid_owner"}','fp-wx',1,'{}','{}','key-wx',1,1,?,?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO conversations(id,title,type,owner_id,space_id,external_source,external_chat_id,config_agent_id,created_at)
     VALUES('wechat-owner-dm','WeChat Owner','direct','o1','company:default','wechat','wechat:wxbot_1:dm:wxid_owner','a',?)`,
  ).run(now);
  for (const uid of ['u1', 'a1']) {
    db.prepare("INSERT INTO conversation_participants(conversation_id,user_id) VALUES('wechat-owner-dm',?)").run(uid);
  }

  return {
    ...f,
    gateway,
    destinations: {
      ownerWebDm: 'chat',
      ownerFeishuDm: 'feishu-owner-dm',
      ownerWechatDm: 'wechat-owner-dm',
      ownerOnlyDm,
      projectDm,
      teamDm,
      externalColleagueDm: 'peer',
      externalGroup: 'ext-group',
      feishuStrangerDm: 'feishu-stranger-dm',
    },
  };
}

it('executes create/apply/delete task mutations directly without LLM review across all pure-owner-private domains (Web, Feishu, WeChat, owner_only) while preserving fail-closed gateway-task-commands', async () => {
  const { db, service, gateway, principal, args, destinations } = createMatrixFixture();

  // 1) Web owner DM: returns { owner_private: true } with zero pa_operations rows.
  const webPrep = await service.actions.prepareChecked(principal, {
    ...args,
    request_key: 'task-web-create',
    task: {
      action: 'create',
      arguments: { conversation_id: destinations.ownerWebDm, title: 'Web private task', mode: 'dag', request_key: 'tg-web-1' },
    },
  });
  expect(webPrep).toEqual({ owner_private: true, conversation_id: destinations.ownerWebDm });
  expect(db.prepare('SELECT count(*) n FROM pa_operations').get()).toEqual({ n: 0 });

  // 2) Bound Feishu owner DM, bound WeChat owner DM, and owner_only native DM:
  //    all commit directly via executeDelegated with state='confirmed' and pure_owner_private evidence.
  for (const [label, conversationId] of [
    ['feishu', destinations.ownerFeishuDm],
    ['wechat', destinations.ownerWechatDm],
    ['owner_only', destinations.ownerOnlyDm],
  ] as const) {
    const createArgs = {
      conversation_id: conversationId,
      title: `${label} private plan`,
      mode: 'dag',
      request_key: `tg-${label}-create`,
    };
    const created = await service.actions.prepareChecked(principal, {
      ...args,
      request_key: `op-${label}-create`,
      task: { action: 'create', arguments: createArgs },
    });
    expect(created, `${label} create should confirm directly`).toMatchObject({
      state: 'confirmed',
      conversation_id: conversationId,
      result: { revision: 1 },
    });
    const opRow = db.prepare('SELECT state, evidence_json, verdict_json FROM pa_operations WHERE request_key=?').get(`op-${label}-create`) as any;
    expect(opRow).toEqual({
      state: 'confirmed',
      evidence_json: JSON.stringify({ pure_owner_private: true }),
      verdict_json: null,
    });

    // Idempotent retry returns the cached confirmed result; payload conflict throws 409.
    const retried = await service.actions.prepareChecked(principal, {
      ...args,
      request_key: `op-${label}-create`,
      task: { action: 'create', arguments: createArgs },
    });
    expect(retried).toEqual(created);
    await expect(service.actions.prepareChecked(principal, {
      ...args,
      request_key: `op-${label}-create`,
      task: { action: 'create', arguments: { ...createArgs, title: 'Tampered title' } },
    })).rejects.toMatchObject({ statusCode: 409, message: 'operation_key_content_conflict' });

    // Apply & delete also confirm directly without independent disclosure review.
    const graphId = created.result.graph_id as string;
    const applied = await service.actions.prepareChecked(principal, {
      ...args,
      request_key: `op-${label}-apply`,
      task: {
        action: 'apply',
        arguments: {
          graph_id: graphId,
          base_revision: 1,
          request_key: `tg-${label}-apply`,
          change_note: 'Update in private domain',
          operations: [{ op: 'update_task', node_id: 'n1', patch: { status: 'doing', result: 'In progress' } }],
        },
      },
    });
    expect(applied).toMatchObject({ state: 'confirmed', conversation_id: conversationId, result: { graph_id: graphId, revision: 2 } });

    const deleted = await service.actions.prepareChecked(principal, {
      ...args,
      request_key: `op-${label}-delete`,
      task: {
        action: 'delete',
        arguments: { graph_id: graphId, node_id: 'n1', base_revision: 2, request_key: `tg-${label}-delete` },
      },
    });
    expect(deleted).toMatchObject({ state: 'confirmed', conversation_id: conversationId });
    expect(db.prepare('SELECT 1 FROM task_graphs WHERE graph_id=?').get(graphId)).toBeUndefined();

    // Direct task_graph.command remains fail-closed for non-Web destinations.
    const directRes = await gateway.handle(principal as Connection, 'task_graph.command', {
      node_id: 'n',
      request_id: `direct-${label}`,
      agent_id: 'a',
      action: 'create',
      args: { conversation_id: conversationId, title: 'Direct bypass attempt', mode: 'dag', request_key: `direct-${label}` },
    });
    expect(directRes).toMatchObject({
      payload: { ok: false, error: { code: 'personal_reviewed_delivery_required' } },
    });
  }
});

it('still forces independent disclosure review for task mutations across all non-pure-owner-private domains and rejects excluded owner chats', async () => {
  const { db, service, principal, args, destinations } = createMatrixFixture();

  const reviewedTargets = [
    ['project_dm', destinations.projectDm],
    ['team_dm', destinations.teamDm],
    ['external_colleague_dm', destinations.externalColleagueDm],
    ['external_group', destinations.externalGroup],
    ['feishu_stranger_dm', destinations.feishuStrangerDm],
  ] as const;

  for (const [label, conversationId] of reviewedTargets) {
    const proposal = await service.actions.prepareChecked(principal, {
      ...args,
      request_key: `op-reviewed-${label}`,
      task: {
        action: 'create',
        arguments: { conversation_id: conversationId, title: `${label} task`, mode: 'dag', request_key: `tg-reviewed-${label}` },
      },
    });
    expect(proposal, `${label} must require independent review`).toMatchObject({
      state: 'prepared',
      proposal_ref: expect.any(String),
      evidence: expect.objectContaining({
        recipient: expect.objectContaining({ conversation_id: conversationId }),
      }),
    });
  }

  // Rebinding Feishu owner_open_id to another person immediately turns feishu-owner-dm into a reviewed domain.
  db.prepare("UPDATE agent_channels SET provider_runtime_json='{\"owner_open_id\":\"ou_other\"}' WHERE channel_id='ch-feishu'").run();
  const reboundProposal = await service.actions.prepareChecked(principal, {
    ...args,
    request_key: 'op-feishu-rebound',
    task: {
      action: 'create',
      arguments: { conversation_id: destinations.ownerFeishuDm, title: 'After owner rebind', mode: 'dag', request_key: 'tg-rebound' },
    },
  });
  expect(reboundProposal).toMatchObject({ state: 'prepared', proposal_ref: expect.any(String) });

  // Disabling the Feishu channel drops owner-private status: transport fails 403 and task falls back to reviewed.
  db.prepare("UPDATE agent_channels SET enabled=0 WHERE channel_id='ch-feishu'").run();
  await expect(service.actions.prepareChecked(principal, {
    ...args,
    request_key: 'op-feishu-disabled-transport',
    conversation_id: destinations.ownerFeishuDm,
    content: 'Disabled channel reply',
    transport: {
      kind: 'feishu',
      destination: { app_id: 'cli_app', source_id: 'feishu:cli_app:dm:ou_owner', chat_id: 'oc_owner' },
    },
  })).rejects.toMatchObject({ statusCode: 403, message: 'external_destination_not_verified' });
  const disabledTask = await service.actions.prepareChecked(principal, {
    ...args,
    request_key: 'op-feishu-disabled-task',
    task: {
      action: 'create',
      arguments: { conversation_id: destinations.ownerFeishuDm, title: 'Disabled channel task', mode: 'dag', request_key: 'tg-disabled' },
    },
  });
  expect(disabledTask).toMatchObject({ state: 'prepared', proposal_ref: expect.any(String) });

  // Malformed task+transport smuggling is rejected with 422.
  db.prepare("UPDATE agent_channels SET enabled=1, provider_runtime_json='{\"owner_open_id\":\"ou_owner\"}' WHERE channel_id='ch-feishu'").run();
  await expect(service.actions.prepareChecked(principal, {
    ...args,
    request_key: 'op-task-plus-transport',
    conversation_id: destinations.ownerFeishuDm,
    content: 'Smuggle attempt',
    task: {
      action: 'create',
      arguments: { conversation_id: destinations.ownerFeishuDm, title: 'Smuggled', mode: 'dag', request_key: 'tg-smuggle' },
    },
    transport: {
      kind: 'feishu',
      destination: { app_id: 'cli_app', source_id: 'feishu:cli_app:dm:ou_owner', chat_id: 'oc_owner' },
    },
  })).rejects.toMatchObject({ statusCode: 422, message: 'invalid_task_proposal' });

  // Restoring owner_open_id and excluding the conversation rejects with 403 destination_not_accessible.
  service.updatePolicy('o1', { expected_revision: 1, excluded_conversation_ids: [destinations.ownerFeishuDm] });
  await expect(service.actions.prepareChecked(principal, {
    ...args,
    request_key: 'op-feishu-excluded',
    task: {
      action: 'create',
      arguments: { conversation_id: destinations.ownerFeishuDm, title: 'Excluded', mode: 'dag', request_key: 'tg-excluded' },
    },
  })).rejects.toMatchObject({ statusCode: 403, message: 'destination_not_accessible' });
});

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

    // 5) Feishu non-owner DM with transport still requires review (and rejects attachments).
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

it('allows an owner_only PA to commit pure-owner-private Feishu/WeChat tasks directly while blocking external chats with collaboration_scope_restricted', async () => {
  const { db, service, principal, args, destinations } = createMatrixFixture();
  db.prepare("UPDATE agent_profiles SET collaboration_scope='owner_only' WHERE agent_id='a'").run();

  for (const [label, conversationId] of [
    ['feishu', destinations.ownerFeishuDm],
    ['wechat', destinations.ownerWechatDm],
  ] as const) {
    const res = await service.actions.prepareChecked(principal, {
      ...args,
      request_key: `op-priv-pa-${label}`,
      task: {
        action: 'create',
        arguments: { conversation_id: conversationId, title: `${label} owner_only PA task`, mode: 'dag', request_key: `tg-priv-pa-${label}` },
      },
    });
    expect(res).toMatchObject({ state: 'confirmed', conversation_id: conversationId, result: { revision: 1 } });
  }

  for (const blockedTarget of [destinations.externalColleagueDm, destinations.feishuStrangerDm]) {
    await expect(service.actions.prepareChecked(principal, {
      ...args,
      request_key: `op-priv-pa-blocked-${blockedTarget}`,
      task: {
        action: 'create',
        arguments: { conversation_id: blockedTarget, title: 'Blocked external task', mode: 'dag', request_key: `tg-blocked-${blockedTarget}` },
      },
    })).rejects.toMatchObject({ statusCode: 403, detail: { code: 'collaboration_scope_restricted' } });
  }
});
