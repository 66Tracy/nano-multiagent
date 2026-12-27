import { execFile } from 'node:child_process';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { resolveWindowsSystemRoot } from './process-tree.js';

const execFileAsync = promisify(execFile);
const WINDOWS_SID_LINE_RE = /(S-\d-(?:\d+-){1,14}\d+)"?\s*$/;
const WINDOWS_ACL_TIMEOUT_MS = 10_000;

export type WindowsAclExecFile = (
  file: string,
  args: readonly string[],
  options: { windowsHide: boolean; encoding: 'utf8'; timeout: number },
) => Promise<{ stdout: string; stderr?: string }>;

export interface WindowsPrivateAclOptions {
  /** Platform override for deterministic cross-platform unit tests. */
  platform?: NodeJS.Platform;
  /** Environment override used to resolve `%SystemRoot%`. */
  env?: NodeJS.ProcessEnv;
  /** Optional `execFile` override for unit tests. */
  execFileFn?: WindowsAclExecFile;
}

let cachedUserSidPromise: Promise<string> | undefined;

/** Clear the cached current-user Windows SID (for deterministic tests). */
export function resetWindowsUserSidCacheForTests(): void {
  cachedUserSidPromise = undefined;
}

/**
 * Resolve the current Windows user's Security Identifier (`S-1-5-...`) via inbox `whoami.exe`.
 *
 * Results are cached per process when called with default options; transient errors clear the cache.
 *
 * Args:
 *   options: Optional environment and `execFile` overrides for tests.
 * Returns:
 *   Canonical Windows SID string for the current process identity.
 */
export async function resolveCurrentWindowsUserSid(
  options?: Pick<WindowsPrivateAclOptions, 'env' | 'execFileFn'>,
): Promise<string> {
  const useCache = !options?.env && !options?.execFileFn;
  if (useCache && cachedUserSidPromise) {
    return cachedUserSidPromise;
  }
  const run = async (): Promise<string> => {
    const systemRoot = resolveWindowsSystemRoot(options?.env ?? process.env);
    const whoami = join(systemRoot, 'System32', 'whoami.exe');
    const runner: WindowsAclExecFile = options?.execFileFn ?? execFileAsync;
    const { stdout } = await runner(whoami, ['/user', '/fo', 'csv', '/nh'], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: WINDOWS_ACL_TIMEOUT_MS,
    });
    const lastLine = stdout.trim().split(/\r?\n/).pop() ?? '';
    const match = WINDOWS_SID_LINE_RE.exec(lastLine);
    if (!match?.[1]) {
      throw new Error('Failed to resolve current Windows user SID');
    }
    return match[1];
  };
  const promise = run();
  if (useCache) {
    cachedUserSidPromise = promise.catch((error) => {
      if (cachedUserSidPromise === promise) cachedUserSidPromise = undefined;
      throw error;
    });
    return cachedUserSidPromise;
  }
  return promise;
}

async function applyIcaclsPrivateGrant(
  targetPath: string,
  grantSuffix: '(F)' | '(OI)(CI)(F)',
  options?: WindowsPrivateAclOptions,
): Promise<void> {
  if ((options?.platform ?? process.platform) !== 'win32') return;
  const sid = await resolveCurrentWindowsUserSid(options);
  const systemRoot = resolveWindowsSystemRoot(options?.env ?? process.env);
  const icacls = join(systemRoot, 'System32', 'icacls.exe');
  const runner: WindowsAclExecFile = options?.execFileFn ?? execFileAsync;
  await runner(
    icacls,
    [resolve(targetPath), '/inheritance:r', '/grant:r', `*${sid}:${grantSuffix}`],
    { windowsHide: true, encoding: 'utf8', timeout: WINDOWS_ACL_TIMEOUT_MS },
  );
}

/**
 * Lock a newly created private file on Windows to a protected current-user-only NTFS DACL.
 *
 * Strips all inherited ACEs (including multi-user SIDs on shared `%TEMP%` roots) and grants
 * `FullControl` exclusively to the current user SID. No-op on POSIX platforms where `0o600` applies.
 *
 * Args:
 *   filePath: Path to a newly created temporary or private file.
 *   options: Optional platform, environment, or `execFile` overrides.
 */
export async function protectWindowsPrivateFile(
  filePath: string,
  options?: WindowsPrivateAclOptions,
): Promise<void> {
  await applyIcaclsPrivateGrant(filePath, '(F)', options);
}

/**
 * Lock a newly created private directory on Windows to a protected current-user-only NTFS DACL.
 *
 * Installs `(OI)(CI)(F)` exclusively for the current user SID so files created inside inherit
 * zero extra user SIDs from byte zero. No-op on POSIX platforms where `0o700` applies.
 *
 * Args:
 *   dirPath: Path to a newly created private directory.
 *   options: Optional platform, environment, or `execFile` overrides.
 */
export async function protectWindowsPrivateDirectory(
  dirPath: string,
  options?: WindowsPrivateAclOptions,
): Promise<void> {
  await applyIcaclsPrivateGrant(dirPath, '(OI)(CI)(F)', options);
}
