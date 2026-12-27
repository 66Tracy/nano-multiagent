import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createServer } from '../src/server.js';
import { renameWithRetry, resolveWindowsSystemRoot, unlinkWithRetry } from '../src/windows-private.js';

describe('Unit 1: Windows media/private-file retries and LF /install.sh', () => {
  it('retries transient Windows lock codes on renameWithRetry and unlinkWithRetry', async () => {
    let renameAttempts = 0;
    await renameWithRetry('src.tmp', 'dst.bin', {
      platform: 'win32',
      baseDelayMs: 1,
      renameFn: async () => {
        renameAttempts += 1;
        if (renameAttempts < 3) {
          throw Object.assign(new Error('busy'), { code: renameAttempts === 1 ? 'EBUSY' : 'EPERM' });
        }
      },
    });
    expect(renameAttempts).toBe(3);

    let posixAttempts = 0;
    await expect(
      renameWithRetry('src.tmp', 'dst.bin', {
        platform: 'darwin',
        baseDelayMs: 1,
        renameFn: async () => {
          posixAttempts += 1;
          throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        },
      }),
    ).rejects.toThrow('busy');
    expect(posixAttempts).toBe(1);

    let unlinkAttempts = 0;
    await unlinkWithRetry('temp.tmp', {
      platform: 'win32',
      baseDelayMs: 1,
      unlinkFn: async () => {
        unlinkAttempts += 1;
        if (unlinkAttempts === 1) throw Object.assign(new Error('locked'), { code: 'EACCES' });
        throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      },
    });
    expect(unlinkAttempts).toBe(2);
  });

  it('resolves Windows SystemRoot with safe fallbacks when stripped from env', () => {
    expect(resolveWindowsSystemRoot({ SystemRoot: 'D:\\Windows', WINDIR: 'C:\\Windows' })).toBe('D:\\Windows');
    expect(resolveWindowsSystemRoot({ WINDIR: 'E:\\Windows' })).toBe('E:\\Windows');
    expect(resolveWindowsSystemRoot({})).toBe('C:\\Windows');
  });

  it('serves /install.sh with LF-only line endings', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'nano-install-lf-'));
    const app = await createServer({
      dbPath: join(directory, 'im.db'),
      publicUrl: 'http://127.0.0.1',
      nodeReleaseDir: directory,
      jwtSecret: 'test',
    });
    try {
      const manifest = {
        version: '1.2.3',
        source_commit: 'a'.repeat(40),
        sha256: 'b'.repeat(64),
        package: 'nano-node.tgz',
        node_major: 24,
        pnpm_version: '11.7.0',
        updater_protocol: 1,
        data_epoch: 1,
        download_url: 'https://github.com/Mrchen116/nano-multiagent/releases/download/v1.2.3/nano-node.tgz',
      };
      await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest));
      const response = await app.inject({ method: 'GET', url: '/install.sh' });
      expect(response.statusCode).toBe(200);
      expect(response.body).not.toContain('\r');
      expect(response.body).toContain('\n');
    } finally {
      await app.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
