import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fixture, connectFixtureGateway } from './control-fixture.js';
import { registerControlRoutes } from '../src/control-routes.js';
import { Gateway } from '../src/gateway.js';
import { Messaging, registerMessagingRoutes } from '../src/messaging.js';
import { PersonalAgents, registerPersonalAgentRoutes } from '../src/personal-agent.js';
import { registerConversationActions } from '../src/conversation-actions.js';

const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

function setup(options?: { paDeletion?: boolean; lifecycle?: boolean; deletion?: boolean; agents?: string[] }) {
  const f = fixture();
  f.ctx.messaging = new Messaging(f.ctx);
  f.ctx.personal = new PersonalAgents(f.ctx);
  const connection = connectFixtureGateway(f);
  const frames: any[] = [];
  connection.socket = {
    readyState: 1,
    bufferedAmount: 0,
    send: (frame: string) => frames.push(JSON.parse(frame)),
    close: vi.fn(),
  } as any;
  f.ctx.gateway = new Gateway(f.ctx);
  vi.spyOn(f.ctx.gateway, 'request').mockResolvedValue({} as any);
  const caps = {
    agent_lifecycle_v1: options?.lifecycle ?? true,
    agent_deletion_v1: options?.deletion ?? true,
    pa_deletion_v1: options?.paDeletion ?? true,
  };
  f.ctx.gateway.register(connection, { node_id: 'n', agents: options?.agents ?? ['a'], capabilities: caps });
  const app = Fastify();
  apps.push(app);
  registerControlRoutes(app, f.ctx);
  registerMessagingRoutes(app, f.ctx);
  registerConversationActions(app, f.ctx);
  registerPersonalAgentRoutes(app, f.ctx);
  const reportLifecycle = (agentId: string, revision: number, observed: string, errorDetail?: string) =>
    f.ctx.gateway.handle(connection, 'agent.lifecycle.report', {
      node_id: 'n',
      agent_id: agentId,
      revision,
      observed,
      process_instance_id: 'proc-1',
      ...(errorDetail ? { error_detail: errorDetail } : {}),
    });
  return { ...f, app, frames, connection, reportLifecycle };
}

function seedActivePa(f: ReturnType<typeof setup>, status: 'active' | 'pending' = 'active') {
  f.db
    .prepare(
      "INSERT INTO agent_profiles(agent_id,owner_id,node_id,display_name,work_mode,created_at,updated_at) VALUES('pa','o1','n','My PA','global',datetime('now'),datetime('now'))",
    )
    .run();
  f.db
    .prepare("INSERT INTO users(id,username,display_name,owner_id,created_at,membership_status) VALUES('u-pa','agent:pa','My PA','o1',datetime('now'),'active')")
    .run();
  f.db
    .prepare("INSERT INTO conversations(id,title,type,owner_id,config_agent_id,created_at) VALUES('pa-chat','My PA','direct','o1','pa',datetime('now'))")
    .run();
  f.db
    .prepare("INSERT INTO conversation_participants(conversation_id,user_id,is_pinned) VALUES('pa-chat','u1',1),('pa-chat','u-pa',0)")
    .run();
  f.db
    .prepare(
      "INSERT INTO personal_agent_bindings(binding_id,owner_id,owner_user_id,agent_id,node_id,node_epoch,conversation_id,display_name,request_key,status,created_at) VALUES('b-pa','o1','u1','pa','n',1,'pa-chat','My PA','rk-pa',?,datetime('now'))",
    )
    .run(status);
  f.db.prepare("INSERT INTO pa_binding_scopes(binding_id,collaboration_scope) VALUES('b-pa','team')").run();
  f.db.prepare("INSERT INTO pa_policies(binding_id,revision,excluded_json) VALUES('b-pa',1,'[\"chat\"]')").run();
  f.db.prepare("INSERT OR IGNORE INTO pa_node_residencies(node_id,owner_id) VALUES('n','o1')").run();
  f.db.prepare("INSERT INTO pa_runtime_status(binding_id,node_epoch,available) VALUES('b-pa',1,1)").run();
  f.ctx.gateway.register(f.connection, {
    node_id: 'n',
    agents: ['a', 'pa'],
    capabilities: {
      agent_lifecycle_v1: f.connection.agent_lifecycle_v1,
      agent_deletion_v1: f.connection.agent_deletion_v1,
      pa_deletion_v1: f.connection.pa_deletion_v1,
    },
  });
}

describe('PA permanent deletion, capability gates, and fresh recreation', () => {
  it('enforces pa_deletion_v1 capability, pending PA guard, and filters reconnect/heartbeat replays for legacy nodes', async () => {
    const f = setup({ paDeletion: false });
    seedActivePa(f, 'active');

    const legacyView = await f.app.inject({ method: 'GET', url: '/im/v1/agents/pa/deletion', headers: { 'x-user': 'u1' } });
    expect(legacyView.json()).toMatchObject({ eligible: false, reason: 'node_upgrade_required' });
    const legacyPost = await f.app.inject({
      method: 'POST',
      url: '/im/v1/agents/pa/deletion',
      headers: { 'x-user': 'u1' },
      payload: { request_id: 'del-pa-legacy', expected_revision: 1, expected_profile_version: 1 },
    });
    expect(legacyPost.statusCode).toBe(409);

    f.db
      .prepare(
        "INSERT INTO agent_deletions(agent_id,operation_id,request_id,owner_id,node_id,node_epoch,revision,profile_version,workspace_json,state) VALUES('pa','op-pa','rk','o1','n',1,2,1,NULL,'waiting_node')",
      )
      .run();
    const ack = f.ctx.gateway.register(f.connection, {
      node_id: 'n',
      agents: ['a', 'pa'],
      capabilities: { agent_lifecycle_v1: true, agent_deletion_v1: true, pa_deletion_v1: false },
    });
    expect(ack.agent_deletions).toEqual([]);
    f.frames.length = 0;
    await f.ctx.gateway.handle(f.connection, 'node.heartbeat', { node_id: 'n' });
    expect(f.frames.some((frame) => frame.type === 'agent.deletion.apply')).toBe(false);

    const f2 = setup({ paDeletion: true });
    seedActivePa(f2, 'pending');
    const pendingView = await f2.app.inject({ method: 'GET', url: '/im/v1/agents/pa/deletion', headers: { 'x-user': 'u1' } });
    expect(pendingView.json()).toMatchObject({ eligible: false, reason: 'agent_deletion_unavailable' });
  });

  it('permanently deletes an active PA cleanly across all PA tables, unpins its chat, preserves delegated history, and allows fresh PA creation', async () => {
    const f = setup({ paDeletion: true });
    seedActivePa(f, 'active');
    await f.reportLifecycle('pa', 1, 'enabling');
    await f.reportLifecycle('pa', 1, 'enabled');

    f.db
      .prepare(
        "INSERT INTO messages(id,conversation_id,sender_user_id,sender_type,content,delivery_status,created_at) VALUES('m-pa-1','pa-chat','u-pa','agent','PA kept reply','completed',datetime('now')),('m-src-1','chat','u2','user','Source msg','completed',datetime('now')),('m-del-1','chat','u1','user','Delegated msg','completed',datetime('now'))",
      )
      .run();
    f.db
      .prepare("INSERT INTO pa_reply_drafts(message_id,target_conversation_id,source_message_id,field_name) VALUES('m-pa-1','chat','m-src-1','draft')")
      .run();
    f.db
      .prepare(
        "INSERT INTO pa_agent_creations(binding_id,request_key,node_id,agent_id,operation_id,source_message_id,configuration_json,created_at) VALUES('b-pa','rk-child','n','a','op-c','m-src-1','{}',datetime('now'))",
      )
      .run();
    f.db
      .prepare(
        "INSERT INTO pa_source_events(binding_id,kind,conversation_id,message_id,payload_json,policy_revision,state,created_at) VALUES('b-pa','message.created','chat','m-src-1','{}',1,'pending',datetime('now'))",
      )
      .run();
    f.db
      .prepare("INSERT INTO pa_source_reads(binding_id,message_id,conversation_id,policy_revision) VALUES('b-pa','m-src-1','chat',1)")
      .run();
    f.db
      .prepare(
        "INSERT INTO pa_incidents(id,binding_id,actor_id,conversation_id,source_message_id,category,reason,status) VALUES('inc-1','b-pa','u2','chat','m-src-1','privacy','test','open')",
      )
      .run();
    f.db
      .prepare("INSERT INTO pa_incident_evidence(binding_id,message_id,category,incident_id) VALUES('b-pa','m-src-1','privacy','inc-1')")
      .run();
    f.db.prepare("INSERT INTO pa_contact_blocks(binding_id,actor_id) VALUES('b-pa','u2')").run();
    f.db
      .prepare("INSERT INTO pa_contact_violations(binding_id,actor_id,message_id,incident_id) VALUES('b-pa','u2','m-src-1','inc-1')")
      .run();
    f.db
      .prepare(
        "INSERT INTO pa_operations(operation_id,binding_id,request_key,policy_revision,disclosure_revision,conversation_id,audience_json,payload_json,payload_digest,evidence_json,state,created_at) VALUES('op-kept','b-pa','rk-kept',1,0,'chat','[]','{}','d1','[]','committed',datetime('now')),('op-drop','b-pa','rk-drop',1,0,'chat','[]','{}','d2','[]','prepared',datetime('now'))",
      )
      .run();
    f.db
      .prepare(
        "INSERT INTO pa_delegated_messages(message_id,binding_id,agent_id,authorized_by,display_name,representation_operation_id) VALUES('m-del-1','b-pa','pa','u1','My PA','op-kept')",
      )
      .run();

    expect(
      (await f.app.inject({ method: 'GET', url: '/im/v1/agents/pa/deletion', headers: { 'x-user': 'u2' } })).statusCode,
    ).toBe(403);

    const post = await f.app.inject({
      method: 'POST',
      url: '/im/v1/agents/pa/deletion',
      headers: { 'x-user': 'u1' },
      payload: { request_id: 'del-pa-1', expected_revision: 1, expected_profile_version: 1 },
    });
    expect(post.statusCode, post.body).toBe(202);
    const opId = post.json().operation.operation_id;
    await f.reportLifecycle('pa', 2, 'disabled');
    await f.ctx.gateway.handle(f.connection, 'agent.deletion.report', {
      node_id: 'n',
      agent_id: 'pa',
      operation_id: opId,
      state: 'deleted',
    });

    const paState = await f.app.inject({ method: 'GET', url: '/im/v1/personal-agent', headers: { 'x-user': 'u1' } });
    expect(paState.json()).toEqual({ binding: null, policy: null, creation: null });
    expect(f.db.prepare('SELECT is_pinned FROM conversation_participants WHERE conversation_id=? AND user_id=?').get('pa-chat', 'u1')).toEqual({
      is_pinned: 0,
    });
    expect(f.db.prepare('SELECT content FROM messages WHERE id=?').get('m-pa-1')).toEqual({ content: 'PA kept reply' });

    for (const table of [
      'personal_agent_bindings',
      'pa_binding_scopes',
      'pa_policies',
      'pa_agent_creations',
      'pa_source_events',
      'pa_source_reads',
      'pa_incidents',
      'pa_contact_blocks',
      'pa_contact_violations',
      'pa_incident_evidence',
      'pa_runtime_status',
      'pa_node_residencies',
      'pa_reply_drafts',
    ]) {
      expect(f.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get(), table).toEqual({ n: 0 });
    }
    expect(f.db.prepare('SELECT operation_id FROM pa_operations').all()).toEqual([{ operation_id: 'op-kept' }]);
    expect(f.db.prepare('SELECT message_id, display_name FROM pa_delegated_messages').all()).toEqual([
      { message_id: 'm-del-1', display_name: 'My PA' },
    ]);

    expect(() =>
      f.db
        .prepare(
          "INSERT INTO personal_agent_bindings(binding_id,owner_id,owner_user_id,agent_id,node_id,node_epoch,conversation_id,display_name,request_key,status,created_at) VALUES('b-pa-2','o1','u1','pa_new','n',1,'pa-chat-2','Fresh PA','rk-pa-2','active',datetime('now'))",
        )
        .run(),
    ).not.toThrow();
  });
});
