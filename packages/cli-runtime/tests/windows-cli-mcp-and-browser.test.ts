import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildDynamicMcpStdioEnv,
  buildSafeWindowsBatchSpawn,
  findWindowsWorker,
  isDirectEntrypoint,
} from '../src/index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('Unit 3: Windows CLI shims, batch escaping, entrypoint matching, and dynamic MCP env', () => {
  it('prefers Windows .cmd/.exe over extensionless POSIX npm wrappers for explicit paths', async () => {
    const dir = await makeTempDir('nano-win-shim-');
    const posixShim = join(dir, 'opencode');
    const cmdShim = join(dir, 'opencode.cmd');
    await writeFile(posixShim, '#!/bin/sh\necho posix\n', 'utf8');
    await writeFile(cmdShim, '@echo off\r\necho cmd\r\n', 'utf8');

    const resolved = await findWindowsWorker(posixShim, '');
    expect(resolved).toBe(cmdShim);
  });

  it('escapes trailing backslashes in buildSafeWindowsBatchSpawn so CommandLineToArgvW does not swallow next args', () => {
    const built = buildSafeWindowsBatchSpawn(
      'C:\\Tools\\claude.cmd',
      ['--add-dir', 'D:\\', '--model', 'sonnet', 'C:\\end\\\\'],
      { Path: 'C:\\Windows\\System32' },
      'C:\\Windows',
    );
    expect(built.env.NANO_CLI_COMMAND).toBe(
      '"C:\\Tools\\claude.cmd" "--add-dir" "D:\\\\" "--model" "sonnet" "C:\\end\\\\\\\\"',
    );
  });

  it('matches isDirectEntrypoint across symlinks and Windows drive/folder casing', async () => {
    const dir = await makeTempDir('nano-entry-');
    const realFile = join(dir, 'Server.js');
    const linkFile = join(dir, 'alias.js');
    await writeFile(realFile, 'export {};\n', 'utf8');
    await symlink(realFile, linkFile);

    const metaUrl = pathToFileURL(realFile).href;
    expect(isDirectEntrypoint(linkFile, metaUrl)).toBe(true);
    expect(isDirectEntrypoint(realFile.toUpperCase(), metaUrl, 'win32')).toBe(true);
    expect(isDirectEntrypoint(join(dir, 'other.js'), metaUrl)).toBe(false);
  });

  it('canonicalizes StdioClientTransport default Windows env keys to UPPERCASE so env_template overrides take precedence', () => {
    const built = buildDynamicMcpStdioEnv(
      { Path: 'C:\\Old\\bin', Temp: 'C:\\OldTmp', CustomMixed: 'keep' },
      { path: 'C:\\Custom\\bin;C:\\Old\\bin', TEMP: 'D:\\FastTmp', API_TOKEN: '${credential:token}' },
      { token: 'sec-123' },
      'win32',
    );
    expect(built.PATH).toBe('C:\\Custom\\bin;C:\\Old\\bin');
    expect(built.Path).toBeUndefined();
    expect(built.TEMP).toBe('D:\\FastTmp');
    expect(built.Temp).toBeUndefined();
    expect(built.API_TOKEN).toBe('sec-123');
    expect(built.CustomMixed).toBe('keep');
  });
});
