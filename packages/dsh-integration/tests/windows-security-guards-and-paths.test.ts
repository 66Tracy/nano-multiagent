import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assertCliInvocationMatchesBinding, assertSafeCliBinding } from '@nano/cli-runtime';
import { canonicalizeGuardPath } from '../src/credentials/guard.js';
import { isOrdinaryWorkspaceFile } from '../src/policy/file-approval.js';
import { KnowledgeFiles } from '../src/knowledge/files.js';
import { renameWithRetry } from '../src/fs-retry.js';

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

describe('Unit 4: Windows security guards, interpreter bindings, skill boundaries, and DSH path safety', () => {
  it('anchors Windows drive-relative paths to baseDir drive in canonicalizeGuardPath', () => {
    const resolved = canonicalizeGuardPath('/.nanoassistant/.credentials.yaml', 'D:\\Work\\Project', {
      platform: 'win32',
      homeDir: 'C:\\Users\\Alice',
    });
    expect(resolved).toBe('d:\\.nanoassistant\\.credentials.yaml');

    const driveQualified = canonicalizeGuardPath('C:\\Users\\Alice\\.credentials.yaml', 'D:\\Work\\Project', {
      platform: 'win32',
      homeDir: 'C:\\Users\\Alice',
    });
    expect(driveQualified).toBe('c:\\users\\alice\\.credentials.yaml');
  });

  it('blocks Windows .exe interpreters, glued /C & /K flags, and supports node.exe Ctrip migration', () => {
    for (const cmd of ['bash.exe', 'sh.exe', 'py.exe', 'pythonw.exe', 'wscript.exe', 'cscript.exe', 'mshta.exe']) {
      expect(() => assertSafeCliBinding({ kind: 'cli', command: cmd, args_prefix: [] })).toThrow(
        /Refusing bare shell\/interpreter/,
      );
    }
    for (const badArg of ['/Cecho', '/Kdir', '/c"whoami"', '-cwhoami']) {
      expect(() =>
        assertSafeCliBinding({ kind: 'cli', command: 'C:\\Windows\\System32\\cmd.exe', args_prefix: [badArg] }),
      ).toThrow(/Refusing inline-execution|must lock a concrete non-flag/);
    }

    expect(() =>
      assertCliInvocationMatchesBinding(
        {
          kind: 'cli',
          command: 'C:\\Program Files\\nodejs\\node.exe',
          args_prefix: ['C:\\Users\\Alice\\.nano\\builtin-skills\\personal\\nano-pa-ecosystem\\scripts\\ctrip-query.mjs'],
        },
        'C:\\Program Files\\nodejs\\node.exe',
        ['c:\\users\\alice\\.nano\\builtin-skills\\root\\nano-ecosystem\\scripts\\ctrip-query.mjs', '--date', '2026-12-27'],
      ),
    ).not.toThrow();
  });

  it('enforces case-insensitive protected dotfiles/directories under CC file approval on Windows', () => {
    const root = '/tmp/workspace-root';
    expect(isOrdinaryWorkspaceFile(root, join(root, '.GIT', 'config'), false, 'win32')).toBe(false);
    expect(isOrdinaryWorkspaceFile(root, join(root, 'Agents.md'), false, 'win32')).toBe(false);
    expect(isOrdinaryWorkspaceFile(root, join(root, '.Vscode', 'settings.json'), false, 'win32')).toBe(false);
    expect(isOrdinaryWorkspaceFile(root, join(root, 'src', 'index.ts'), false, 'win32')).toBe(true);
  });

  it('blocks backslash traversal and cross-skill escape in KnowledgeFiles.skill() and preserves CRLF legacy memory entries', async () => {
    const workspace = await makeTempDir('nano-knowledge-win-');
    const files = new KnowledgeFiles(workspace);
    const skillBody = '---\nname: alpha-skill\ndescription: Alpha skill\n---\n\nDo alpha.\n';
    await files.skill({ action: 'create', name: 'alpha-skill', content: skillBody }, 'F1');
    await files.skill(
      {
        action: 'create',
        name: 'beta-skill',
        content: '---\nname: beta-skill\ndescription: Beta skill\n---\n\nDo beta.\n',
      },
      'F1',
    );

    await expect(
      files.skill(
        {
          action: 'write_file',
          name: 'alpha-skill',
          file_path: 'references/..\\..\\beta-skill\\SKILL.md',
          file_content: 'pwned',
        },
        'F1',
      ),
    ).rejects.toThrow(/Invalid Skill support-file path/);

    await expect(
      files.skill(
        {
          action: 'write_file',
          name: 'alpha-skill',
          file_path: 'references/../../beta-skill/SKILL.md',
          file_content: 'pwned',
        },
        'F1',
      ),
    ).rejects.toThrow(/Invalid Skill support-file path|Path leaves the controlled root/);

    // Verify CRLF legacy memory entries split cleanly on replace/remove.
    await mkdir(files.memoryRoot, { recursive: true });
    const memoryPath = join(files.memoryRoot, 'MEMORY.md');
    await writeFile(
      memoryPath,
      'First note\r\n<!-- source: {"session_id":"s1","timestamp":1} -->\r\n§\r\nSecond note\r\n<!-- source: {"session_id":"s2","timestamp":2} -->',
      'utf8',
    );
    await files.memory({ action: 'replace', target: 'memory', old_text: 'Second note', content: 'Updated second note' }, 's3');
    const updated = await readFile(memoryPath, 'utf8');
    expect(updated).toContain('First note');
    expect(updated).toContain('Updated second note');
    expect(updated).not.toContain('Second note');
  });

  it('uses package export specifier for HALO runtime plugin and supports renameWithRetry', async () => {
    const haloSource = await readFile(join(process.cwd(), 'packages/dsh-integration/src/evaluation/halo.ts'), 'utf8');
    expect(haloSource).toContain("'@nano/dsh-integration/evaluation/halo-runtime'");
    expect(haloSource).not.toContain("fileURLToPath(new URL('./halo-runtime.js'");

    const dir = await makeTempDir('nano-rename-retry-');
    const src = join(dir, 'a.tmp');
    const dst = join(dir, 'a.json');
    await writeFile(src, '{"ok":true}', 'utf8');
    await renameWithRetry(src, dst);
    expect(await readFile(dst, 'utf8')).toBe('{"ok":true}');
  });
});
