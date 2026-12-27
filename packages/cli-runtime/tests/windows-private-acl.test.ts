import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  protectWindowsPrivateDirectory,
  protectWindowsPrivateFile,
  resetWindowsUserSidCacheForTests,
  resolveCurrentWindowsUserSid,
  type WindowsAclExecFile,
} from '../src/drivers/windows-private-acl.js';

describe('windows-private-acl', () => {
  const temps: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'nano-win-acl-'));
    temps.push(dir);
    return dir;
  }

  afterEach(() => {
    resetWindowsUserSidCacheForTests();
    for (const dir of temps.splice(0, temps.length)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is a no-op on non-Windows platforms', async () => {
    const execFileFn = vi.fn<WindowsAclExecFile>();
    await protectWindowsPrivateFile('/tmp/secret.yaml', { platform: 'darwin', execFileFn });
    await protectWindowsPrivateDirectory('/tmp/secret-dir', { platform: 'linux', execFileFn });
    expect(execFileFn).not.toHaveBeenCalled();
  });

  it('parses SID from whoami CSV (including commas in usernames) and applies icacls grants via System32', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const execFileFn: WindowsAclExecFile = async (file, args) => {
      calls.push({ file, args });
      if (file.toLowerCase().endsWith('whoami.exe')) {
        return { stdout: '"CORP\\Doe, Jane","S-1-5-21-111-222-333-1005"\r\n' };
      }
      return { stdout: 'Successfully processed 1 files; Failed processing 0 files\r\n' };
    };
    const env = { SystemRoot: 'C:\\Windows' };

    const sid = await resolveCurrentWindowsUserSid({ env, execFileFn });
    expect(sid).toBe('S-1-5-21-111-222-333-1005');

    await protectWindowsPrivateFile('C:\\Temp\\cred.tmp', { platform: 'win32', env, execFileFn });
    await protectWindowsPrivateDirectory('C:\\Temp\\mcp-dir', { platform: 'win32', env, execFileFn });

    const icaclsCalls = calls.filter(c => c.file.toLowerCase().endsWith('icacls.exe'));
    expect(icaclsCalls).toEqual([
      {
        file: join('C:\\Windows', 'System32', 'icacls.exe'),
        args: [resolve('C:\\Temp\\cred.tmp'), '/inheritance:r', '/grant:r', '*S-1-5-21-111-222-333-1005:(F)'],
      },
      {
        file: join('C:\\Windows', 'System32', 'icacls.exe'),
        args: [resolve('C:\\Temp\\mcp-dir'), '/inheritance:r', '/grant:r', '*S-1-5-21-111-222-333-1005:(OI)(CI)(F)'],
      },
    ]);
  });

  it('throws when whoami output does not contain a valid Windows SID', async () => {
    const execFileFn: WindowsAclExecFile = async () => ({ stdout: 'unexpected output' });
    await expect(resolveCurrentWindowsUserSid({ env: { SystemRoot: 'C:\\Windows' }, execFileFn })).rejects.toThrow(
      /Failed to resolve current Windows user SID/,
    );
  });

  it('clears the in-process SID cache on transient whoami failures and caches subsequent successes', async () => {
    let attempts = 0;
    const customExecFile = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error('transient whoami timeout');
      }
      return { stdout: '"DESKTOP\\alice","S-1-5-21-10-20-30-1001"\r\n', stderr: '' };
    });
    const execFileStub = Object.assign(() => {
      throw new Error('unexpected callback call');
    }, { [promisify.custom]: customExecFile });

    vi.resetModules();
    vi.doMock('node:child_process', () => ({ execFile: execFileStub }));
    try {
      const mod = await import('../src/drivers/windows-private-acl.js');
      mod.resetWindowsUserSidCacheForTests();
      await expect(mod.resolveCurrentWindowsUserSid()).rejects.toThrow(/transient whoami timeout/);
      await expect(mod.resolveCurrentWindowsUserSid()).resolves.toBe('S-1-5-21-10-20-30-1001');
      await expect(mod.resolveCurrentWindowsUserSid()).resolves.toBe('S-1-5-21-10-20-30-1001');
      expect(customExecFile).toHaveBeenCalledTimes(2);
    } finally {
      vi.doUnmock('node:child_process');
      vi.resetModules();
    }
  });

  it.runIf(process.platform === 'win32')(
    'enforces protected current-user-only NTFS DACLs on real Windows files and directories',
    async () => {
      const dir = makeTempDir();
      const file = join(dir, 'secret.tmp');
      writeFileSync(file, 'secret', { mode: 0o600 });

      await protectWindowsPrivateFile(file);
      await protectWindowsPrivateDirectory(dir);
      const child = join(dir, 'inherited-child.json');
      writeFileSync(child, '{}', { mode: 0o600 });

      const ps = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const inspect = (target: string, kind: 'file' | 'dir') =>
        execFileSync(
          ps,
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `
            $ErrorActionPreference = 'Stop'
            $user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
            $acl = if ($env:T_KIND -eq 'dir') { [IO.Directory]::GetAccessControl($env:T_PATH) } else { [IO.File]::GetAccessControl($env:T_PATH) }
            $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
            "$user|$($acl.AreAccessRulesProtected)|$($rules.Count)|" + (($rules | ForEach-Object { "$($_.AccessControlType):$($_.IdentityReference.Value)" }) -join ',')
            `,
          ],
          { encoding: 'utf8', env: { ...process.env, T_PATH: target, T_KIND: kind } },
        ).trim();

      for (const [target, kind] of [
        [file, 'file'],
        [dir, 'dir'],
        [child, 'file'],
      ] as const) {
        const [user, isProtected, count, rules] = inspect(target, kind).split('|');
        expect(count).toBe('1');
        expect(rules).toBe(`Allow:${user}`);
        if (target !== child) {
          expect(isProtected).toBe('True');
        }
      }
    },
  );
});
