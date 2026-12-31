import { once } from 'node:events';
import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import {
  FEISHU_RESOURCE_MISSING_CHECK,
  FeishuConnection,
  FeishuFileValidationError,
  FeishuPermissionError,
  RelayDeliveryError,
  parseFeishuMessage,
  resolveFeishuFileType,
  type FeishuStatusReport,
} from '../src/index.js';

describe('Feishu inbound/outbound file handling and im:resource diagnostics', () => {
  it('parses inbound file messages with cross-platform filename sanitization and maps outbound file types', () => {
    const parsed = parseFeishuMessage({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_alice' } },
      message: {
        message_id: 'om_file_1',
        chat_id: 'oc_dm_1',
        chat_type: 'p2p',
        message_type: 'file',
        create_time: '1700000000000',
        content: JSON.stringify({ file_key: 'file_v3_abc', file_name: '..\\CON.xlsx' }),
      },
    }, 'ou_bot');
    expect(parsed).toMatchObject({
      messageId: 'om_file_1',
      chatId: 'oc_dm_1',
      senderId: 'ou_alice',
      isGroup: false,
      parts: [{ type: 'file', key: 'file_v3_abc', fileName: '_CON.xlsx' }],
    });

    expect(resolveFeishuFileType('report.pdf', 'application/pdf')).toBe('pdf');
    expect(resolveFeishuFileType('spec.docx')).toBe('doc');
    expect(resolveFeishuFileType('metrics.xlsx')).toBe('xls');
    expect(resolveFeishuFileType('slides.pptx')).toBe('ppt');
    expect(resolveFeishuFileType('clip.mp4')).toBe('mp4');
    expect(resolveFeishuFileType('voice.opus')).toBe('opus');
    expect(resolveFeishuFileType('data.csv', 'text/csv')).toBe('stream');
    expect(resolveFeishuFileType('archive.zip', 'application/zip')).toBe('stream');
  });

  it('downloads inbound files, surfaces 99991672 im:resource diagnostics across reconnects, and uploads+sends outbound files in two phases', async () => {
    const receivedFiles: Array<{ url: string; body: string }> = [];
    const sentMessages: Array<Record<string, unknown>> = [];
    let resourcePermDenied = false;
    let fileMode: 'ok' | 'empty' | 'oversized' = 'ok';
    const filePayload = Buffer.from('region,total\nAPAC,42\n', 'utf8');

    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const url = req.url ?? '';

      if (url === '/open-apis/auth/v3/tenant_access_token/internal') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ code: 0, tenant_access_token: 'tok_feishu_test', expire: 7200 }));
        return;
      }
      if (url.startsWith('/open-apis/im/v1/messages/om_in_1/resources/file_key_1')) {
        if (resourcePermDenied) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 99991672, msg: 'Access denied. One of the following scopes is required: [im:resource]' }));
          return;
        }
        if (fileMode === 'empty') {
          res.writeHead(200, { 'content-type': 'text/csv', 'content-length': '0' });
          res.end();
          return;
        }
        if (fileMode === 'oversized') {
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(30 * 1024 * 1024) });
          res.end(Buffer.alloc(32));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/csv', 'content-length': String(filePayload.length) });
        res.end(filePayload);
        return;
      }
      if (url === '/open-apis/im/v1/files') {
        if (resourcePermDenied) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 99991672, msg: 'No permission: im:resource' }));
          return;
        }
        receivedFiles.push({ url, body: rawBody });
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ code: 0, data: { file_key: `fk_${receivedFiles.length}` } }));
        return;
      }
      if (url.startsWith('/open-apis/im/v1/messages?receive_id_type=chat_id')) {
        const parsed = JSON.parse(rawBody) as Record<string, unknown>;
        sentMessages.push(parsed);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ code: 0, data: { message_id: `om_sent_${sentMessages.length}` } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected loopback port');
    const domain = `http://127.0.0.1:${addr.port}`;
    const statuses: FeishuStatusReport[] = [];

    const conn = new FeishuConnection(
      { appId: 'cli_test', appSecret: 'sec_secret_never_leak', domain },
      {
        receive: async () => {},
        status: report => statuses.push(report),
        onError: () => {},
      },
    );

    try {
      // 1. Inbound file download succeeds
      const downloaded = await conn.file('om_in_1', 'file_key_1');
      expect(downloaded.data).toEqual(filePayload);
      expect(downloaded.mediaType).toBe('text/csv');

      // 2. Empty & oversized inbound files produce deterministic validation errors
      fileMode = 'empty';
      await expect(conn.file('om_in_1', 'file_key_1')).rejects.toThrow(FeishuFileValidationError);
      fileMode = 'oversized';
      await expect(conn.file('om_in_1', 'file_key_1')).rejects.toThrow(FeishuFileValidationError);
      fileMode = 'ok';

      // 3. Missing im:resource on Phase 1 outbound upload fails deterministically as not-sent with zero messages dispatched
      resourcePermDenied = true;
      await expect(
        conn.send('oc_chat_1', '请查收报表', 'op_perm_fail', undefined, undefined, [
          { data: filePayload, mediaType: 'text/csv', fileName: 'weekly.csv' },
        ]),
      ).rejects.toThrow(FeishuPermissionError);
      expect(sentMessages).toHaveLength(0);
      expect(statuses.at(-1)).toEqual({
        state: 'ready',
        code: 'missing_resource_scope',
        message: 'Feishu connected (missing im:resource)',
        diagnosticsState: 'limited',
        checks: [FEISHU_RESOURCE_MISSING_CHECK],
      });
      // Confirm Web/iOS nested `required` contract
      const lastReport = statuses.at(-1);
      expect(typeof lastReport === 'object' && lastReport.checks?.[0]?.required).toEqual({
        accepted_scope_sets: [['im:resource']],
        recommended_scopes: ['im:resource'],
      });

      // 4. Reconnect preserves the missing resource check without wiping it
      (conn as unknown as { emitStatus(state: string): void }).emitStatus('ready');
      expect(statuses.at(-1)).toMatchObject({ diagnosticsState: 'limited', checks: [FEISHU_RESOURCE_MISSING_CHECK] });

      // 5. Streaming 403 99991672 on inbound download also throws FeishuPermissionError without leaking appSecret
      try {
        await conn.file('om_in_1', 'file_key_1');
        expect.unreachable('Expected FeishuPermissionError');
      } catch (error) {
        expect(error).toBeInstanceOf(FeishuPermissionError);
        expect(error).toBeInstanceOf(RelayDeliveryError);
        expect((error as RelayDeliveryError).delivery).toBe('not-sent');
        expect(String(error)).not.toContain('sec_secret_never_leak');
      }

      // 6. Once permission is granted, Phase 1 upload + Phase 2 send succeed and diagnostics auto-recover to ok
      resourcePermDenied = false;
      const lastId = await conn.send('oc_chat_1', '本周统计已整理好', 'op_ok_1', undefined, undefined, [
        { data: filePayload, mediaType: 'text/csv', fileName: 'weekly.csv' },
      ]);
      expect(lastId).toBe('om_sent_2');
      expect(receivedFiles).toHaveLength(1);
      expect(sentMessages).toHaveLength(2);
      expect(sentMessages[0]).toMatchObject({ receive_id: 'oc_chat_1', msg_type: 'post' });
      expect(sentMessages[1]).toMatchObject({
        receive_id: 'oc_chat_1',
        msg_type: 'file',
        content: JSON.stringify({ file_key: 'fk_1' }),
      });
      expect(statuses.at(-1)).toEqual({
        state: 'ready',
        diagnosticsState: 'ok',
        checks: [],
      });
    } finally {
      conn.stop();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
