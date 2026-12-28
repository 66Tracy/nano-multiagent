import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

export type DesktopPermissionState =
  | 'ready'
  | 'needs_permissions'
  | 'starting'
  | 'start_failed'
  | 'not_installed'
  | 'unsupported';

export interface DesktopPermissionsStatus {
  platform: 'darwin' | 'win32' | 'linux' | 'other';
  available: boolean;
  state?: DesktopPermissionState;
  accessibility?: boolean;
  screen_recording?: boolean;
  app_name?: string;
  install_source?: 'system' | 'bundled' | 'missing';
  message?: string;
}

export const CUA_DRIVER_VERSION = '0.87.0';
export const cuaDriver = '/Applications/CuaDriver.app/Contents/MacOS/cua-driver';
export const CUA_DRIVER_APP_DISPLAY_NAME = 'Cua Driver';
const CUA_DRIVER_MACOS_DESCRIPTOR_NAME = 'desktop-cua-driver-darwin-arm64.json';
const CUA_DRIVER_WIN32_DESCRIPTOR_NAME = 'desktop-cua-driver-win32-x64.json';
const CUA_DRIVER_READY_MARKER = '.cua-driver-ready.json';
const CUA_DRIVER_LOCK_DIR = '.cua-driver-extract.lock';
const WINDOWS_TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY']);
const exec = promisify(execFile);

export type DesktopInstallSource = 'system' | 'bundled' | 'missing';

export interface ResolvedCuaDriver {
  appPath: string | null;
  binaryPath: string | null;
  installSource: DesktopInstallSource;
}

export interface DesktopDriverRuntimeHooks {
  platform?: NodeJS.Platform;
  execFile: (
    file: string,
    args: readonly string[],
    options: { signal?: AbortSignal; timeout?: number; windowsHide?: boolean },
  ) => Promise<{ stdout: string; stderr: string }>;
  launchSilent: (resolved: ResolvedCuaDriver, signal: AbortSignal) => Promise<void>;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
}

const defaultSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolvePromise, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolvePromise();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

const defaultHooks: DesktopDriverRuntimeHooks = {
  execFile: (file, args, options) =>
    exec(file, [...args], { ...options, windowsHide: options.windowsHide ?? true }),
  launchSilent: async (resolved, signal) => {
    if (activePlatform() === 'win32') {
      // Windows interactive sessions own the runtime directly inside `cua-driver.exe mcp`;
      // never spawn a detached unowned `serve` daemon that can hang or block installer upgrades.
      return;
    }
    if (!resolved.appPath) throw new Error('Desktop control component path is missing.');
    if (resolved.appPath.endsWith('.app')) {
      await exec('/usr/bin/open', ['-g', '-j', '-a', resolved.appPath, '--args', 'serve', '--no-permissions-gate'], {
        signal,
        timeout: 5000,
      });
    } else if (resolved.binaryPath) {
      await exec(resolved.binaryPath, ['serve', '--no-permissions-gate'], { signal, timeout: 5000, windowsHide: true });
    }
  },
  sleep: defaultSleep,
};

let runtimeHooks: DesktopDriverRuntimeHooks = defaultHooks;

/** Override command execution, platform, and launch hooks in unit tests. */
export function setDesktopDriverHooksForTest(overrides?: Partial<DesktopDriverRuntimeHooks>): void {
  runtimeHooks = overrides ? { ...defaultHooks, ...overrides } : defaultHooks;
}

function activePlatform(): NodeJS.Platform {
  return runtimeHooks.platform ?? process.platform;
}

/** Return true when the given platform supports native desktop window control. */
export function isSupportedDesktopPlatform(platform: string = activePlatform()): platform is 'darwin' | 'win32' {
  return platform === 'darwin' || platform === 'win32';
}

function currentPlatform(): DesktopPermissionsStatus['platform'] {
  const platform = activePlatform();
  return platform === 'darwin' || platform === 'win32' || platform === 'linux' ? platform : 'other';
}

function binaryForCandidate(candidate: string): { appPath: string; binaryPath: string } {
  const trimmed = candidate.trim();
  if (trimmed.endsWith('.app')) {
    return { appPath: trimmed, binaryPath: join(trimmed, 'Contents/MacOS/cua-driver') };
  }
  const suffix = '/Contents/MacOS/cua-driver';
  if (trimmed.endsWith(suffix)) {
    return { appPath: trimmed.slice(0, -suffix.length), binaryPath: trimmed };
  }
  return { appPath: trimmed, binaryPath: trimmed };
}

function systemAppPath(): string {
  return process.env.CREWDEN_SYSTEM_CUA_DRIVER_APP?.trim() || '/Applications/CuaDriver.app';
}

function configuredHelpersDir(): string | null {
  const explicit = process.env.CREWDEN_DESKTOP_HELPERS_DIR?.trim();
  if (explicit) return explicit;
  const desktopHome = process.env.CREWDEN_DESKTOP_HOME?.trim();
  if (desktopHome) return join(desktopHome, 'helpers');
  return null;
}

function normalizeWinPath(value: string): string {
  return value.replaceAll('/', '\\').toLowerCase();
}

function windowsSystemCandidates(): string[] {
  const candidates: string[] = [];
  const push = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (trimmed) candidates.push(trimmed);
  };
  const explicitSystem = process.env.CREWDEN_SYSTEM_CUA_DRIVER_EXE?.trim();
  if (explicitSystem) {
    // Allow tests or operators to pin a single system location without scanning host PATH/AppData.
    return [explicitSystem];
  }
  const localAppData = process.env.LOCALAPPDATA?.trim();
  if (localAppData) {
    // Official cua-driver 0.87.0 install.ps1 default + legacy install.ps1 path + standalone local folder.
    push(join(localAppData, 'Programs', 'Cua', 'cua-driver', 'bin', 'cua-driver.exe'));
    push(join(localAppData, 'Programs', 'trycua', 'cua-driver-rs', 'bin', 'cua-driver.exe'));
    push(join(localAppData, 'cua-driver', 'cua-driver.exe'));
  }
  const userProfile = process.env.USERPROFILE?.trim() || homedir();
  if (userProfile) {
    push(join(userProfile, '.local', 'bin', 'cua-driver.exe'));
  }
  const pathEnv = process.env.PATH || process.env.Path || '';
  for (const segment of pathEnv.split(activePlatform() === 'win32' ? ';' : ':')) {
    const trimmed = segment.trim().replace(/^"|"$/g, '');
    if (!trimmed) continue;
    push(join(trimmed, 'cua-driver.exe'));
  }
  return candidates;
}

function windowsBundledHelpersDir(): string {
  const configured = configuredHelpersDir();
  if (configured) return configured;
  const localAppData = process.env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local');
  return join(localAppData, 'CrewdenDesktop', 'helpers');
}

function hasWindowsBundledFiles(dirPath: string): boolean {
  return existsSync(join(dirPath, 'cua-driver.exe')) && existsSync(join(dirPath, 'cua-driver-uia.exe'));
}

/** Resolve the installed macOS `CuaDriver.app` or Windows `cua-driver.exe`, preferring existing system installs. */
export function resolveCuaDriverApp(): ResolvedCuaDriver {
  const platform = activePlatform();
  if (platform === 'darwin') {
    const sysPath = systemAppPath();
    const explicit = process.env.CREWDEN_CUA_DRIVER_APP?.trim() || process.env.NANO_CUA_DRIVER_APP?.trim();
    if (explicit) {
      const candidate = binaryForCandidate(explicit);
      if (existsSync(candidate.binaryPath)) {
        return {
          ...candidate,
          installSource: resolve(candidate.appPath) === resolve(sysPath) ? 'system' : 'bundled',
        };
      }
    }
    const sysCandidate = binaryForCandidate(sysPath);
    if (existsSync(sysCandidate.binaryPath)) {
      return { ...sysCandidate, installSource: 'system' };
    }
    const helpersDir = configuredHelpersDir();
    const bundledCandidates = helpersDir
      ? [join(helpersDir, 'CuaDriver.app')]
      : [join(homedir(), 'Library/Application Support/CrewdenDesktop/helpers/CuaDriver.app')];
    for (const appDir of bundledCandidates) {
      const candidate = binaryForCandidate(appDir);
      if (existsSync(candidate.binaryPath)) {
        return { ...candidate, installSource: 'bundled' };
      }
    }
    return { appPath: null, binaryPath: null, installSource: 'missing' };
  }

  if (platform === 'win32') {
    const helpersDir = windowsBundledHelpersDir();
    const bundledDir = join(helpersDir, 'cua-driver');
    const bundledExe = join(bundledDir, 'cua-driver.exe');
    const explicit = process.env.CREWDEN_CUA_DRIVER_APP?.trim() || process.env.NANO_CUA_DRIVER_APP?.trim();
    if (explicit) {
      const exePath = explicit.toLowerCase().endsWith('.exe') ? explicit : join(explicit, 'cua-driver.exe');
      if (existsSync(exePath)) {
        const isBundled = normalizeWinPath(resolve(exePath)) === normalizeWinPath(resolve(bundledExe));
        return {
          appPath: dirname(exePath),
          binaryPath: exePath,
          installSource: isBundled ? 'bundled' : 'system',
        };
      }
    }
    for (const candidate of windowsSystemCandidates()) {
      if (normalizeWinPath(resolve(candidate)) === normalizeWinPath(resolve(bundledExe))) continue;
      if (existsSync(candidate)) {
        return {
          appPath: dirname(candidate),
          binaryPath: candidate,
          installSource: 'system',
        };
      }
    }
    if (hasWindowsBundledFiles(bundledDir)) {
      return {
        appPath: bundledDir,
        binaryPath: bundledExe,
        installSource: 'bundled',
      };
    }
    return { appPath: null, binaryPath: null, installSource: 'missing' };
  }

  return { appPath: null, binaryPath: null, installSource: 'missing' };
}

async function sha256File(filePath: string): Promise<string> {
  const bytes = await readFile(filePath);
  return createHash('sha256').update(bytes).digest('hex');
}

async function renameWithWindowsRetry(src: string, dst: string, signal: AbortSignal): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      await rename(src, dst);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (activePlatform() !== 'win32' || attempt >= 6 || !WINDOWS_TRANSIENT_FS_CODES.has(code)) {
        throw error;
      }
      await runtimeHooks.sleep(50 * (attempt + 1), signal);
    }
  }
}

async function acquireExtractLock(helpersDir: string, signal: AbortSignal): Promise<() => Promise<void>> {
  const lockDir = join(helpersDir, CUA_DRIVER_LOCK_DIR);
  const deadline = Date.now() + 10_000;
  while (true) {
    signal.throwIfAborted();
    try {
      await mkdir(lockDir);
      return async () => {
        await rmdir(lockDir).catch(() => {});
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const info = await stat(lockDir).catch(() => undefined);
      if (info && Date.now() - info.mtimeMs > 60_000) {
        await rmdir(lockDir).catch(() => {});
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error('Timed out waiting for CuaDriver extraction lock.');
      }
      await runtimeHooks.sleep(80, signal);
    }
  }
}

async function findExtractedApp(stageRoot: string): Promise<string | null> {
  const direct = join(stageRoot, 'CuaDriver.app');
  if (existsSync(join(direct, 'Contents/MacOS/cua-driver'))) return direct;
  const entries = await readdir(stageRoot).catch(() => []);
  for (const entry of entries) {
    const nested = join(stageRoot, entry, 'CuaDriver.app');
    if (existsSync(join(nested, 'Contents/MacOS/cua-driver'))) return nested;
  }
  return null;
}

async function findExtractedWindowsDir(stageRoot: string): Promise<string | null> {
  if (hasWindowsBundledFiles(stageRoot)) return stageRoot;
  const entries = await readdir(stageRoot).catch(() => []);
  for (const entry of entries) {
    const nested = join(stageRoot, entry);
    if (hasWindowsBundledFiles(nested)) return nested;
  }
  return null;
}

function windowsTarExecutable(): string {
  const sysRoot = process.env.SystemRoot?.trim() || process.env.WINDIR?.trim() || 'C:\\Windows';
  const candidate = join(sysRoot, 'System32', 'tar.exe');
  return existsSync(candidate) ? candidate : 'tar.exe';
}

/** Extract the SHA-256-verified seed archive into `<helpers>/` when no system/bundled copy exists. */
export async function extractBundledCuaDriverIfSeedPresent(signal: AbortSignal): Promise<ResolvedCuaDriver | null> {
  const platform = activePlatform();
  if (!isSupportedDesktopPlatform(platform)) return null;
  const seedDir = process.env.CREWDEN_DESKTOP_SEED_ARCHIVES_DIR?.trim();
  const helpersDir = configuredHelpersDir();
  if (!seedDir || !helpersDir) return null;
  const descriptorName =
    platform === 'darwin' ? CUA_DRIVER_MACOS_DESCRIPTOR_NAME : CUA_DRIVER_WIN32_DESCRIPTOR_NAME;
  const descriptorPath = join(seedDir, descriptorName);
  if (!existsSync(descriptorPath)) return null;
  const rawDesc = JSON.parse(await readFile(descriptorPath, 'utf8')) as {
    version?: string;
    archive?: string;
    sha256?: string;
  };
  if (
    !rawDesc.archive ||
    rawDesc.archive === '.' ||
    rawDesc.archive === '..' ||
    rawDesc.archive.includes('/') ||
    rawDesc.archive.includes('\\') ||
    !rawDesc.sha256 ||
    !/^[a-f0-9]{64}$/i.test(rawDesc.sha256)
  ) {
    return null;
  }
  const expectedSha = rawDesc.sha256.toLowerCase();
  const archivePath = join(seedDir, rawDesc.archive);
  if (!existsSync(archivePath)) return null;

  await mkdir(helpersDir, { recursive: true });
  const release = await acquireExtractLock(helpersDir, signal);
  try {
    const existing = resolveCuaDriverApp();
    if (existing.binaryPath) {
      if (existing.installSource === 'system') return existing;
      const markerPath = join(helpersDir, CUA_DRIVER_READY_MARKER);
      const marker = await readFile(markerPath, 'utf8')
        .then((text) => JSON.parse(text) as { sha256?: string })
        .catch(() => null);
      if (marker?.sha256?.toLowerCase() === expectedSha) return existing;
    }

    const actualSha = (await sha256File(archivePath)).toLowerCase();
    if (actualSha !== expectedSha) {
      throw new Error('Bundled CuaDriver archive SHA-256 mismatch.');
    }

    const stage = await mkdtemp(join(helpersDir, '.cua-driver-stage-'));
    try {
      if (platform === 'darwin') {
        await runtimeHooks.execFile('/usr/bin/tar', ['-xzf', archivePath, '-C', stage], { signal, timeout: 30_000 });
        const stagedApp = await findExtractedApp(stage);
        if (!stagedApp) throw new Error('Extracted CuaDriver archive is missing CuaDriver.app.');

        // Preserve macOS Gatekeeper / quarantine attributes; never strip com.apple.quarantine.
        const targetApp = join(helpersDir, 'CuaDriver.app');
        const backupApp = join(stage, 'previous.app');
        const hadPrev = existsSync(targetApp);
        if (hadPrev) await rename(targetApp, backupApp);
        try {
          await rename(stagedApp, targetApp);
        } catch (err) {
          if (hadPrev) await rename(backupApp, targetApp).catch(() => {});
          throw err;
        }
        await writeFile(
          join(helpersDir, CUA_DRIVER_READY_MARKER),
          JSON.stringify({ version: rawDesc.version ?? CUA_DRIVER_VERSION, sha256: expectedSha, app_path: targetApp }) +
            '\n',
          { mode: 0o600 },
        );
        return {
          appPath: targetApp,
          binaryPath: join(targetApp, 'Contents/MacOS/cua-driver'),
          installSource: 'bundled',
        };
      }

      // Windows: extract zip using inbox bsdtar (`tar.exe -xf`, without `-z`), verifying both executables.
      const extractDir = join(stage, 'unpacked');
      await mkdir(extractDir, { recursive: true });
      await runtimeHooks.execFile(windowsTarExecutable(), ['-xf', archivePath, '-C', extractDir], {
        signal,
        timeout: 30_000,
        windowsHide: true,
      });
      const stagedDir = await findExtractedWindowsDir(extractDir);
      if (!stagedDir) {
        throw new Error('Extracted CuaDriver archive is missing cua-driver.exe or cua-driver-uia.exe.');
      }
      const targetDir = join(helpersDir, 'cua-driver');
      const backupDir = join(stage, 'previous');
      const hadPrev = existsSync(targetDir);
      if (hadPrev) await renameWithWindowsRetry(targetDir, backupDir, signal);
      try {
        await renameWithWindowsRetry(stagedDir, targetDir, signal);
      } catch (err) {
        if (hadPrev) await renameWithWindowsRetry(backupDir, targetDir, signal).catch(() => {});
        throw err;
      }
      const binaryPath = join(targetDir, 'cua-driver.exe');
      await writeFile(
        join(helpersDir, CUA_DRIVER_READY_MARKER),
        JSON.stringify({
          version: rawDesc.version ?? CUA_DRIVER_VERSION,
          sha256: expectedSha,
          app_path: targetDir,
          binary_path: binaryPath,
        }) + '\n',
        { mode: 0o600 },
      );
      return {
        appPath: targetDir,
        binaryPath,
        installSource: 'bundled',
      };
    } finally {
      await rm(stage, { recursive: true, force: true }).catch(() => {});
    }
  } finally {
    await release();
  }
}

interface DoctorProbeEntry {
  label?: string;
  name?: string;
  id?: string;
  status?: string;
  message?: string;
  detail?: string;
}

function evaluateWindowsDoctorOutput(
  stdout: string,
  installSource: DesktopInstallSource,
): DesktopPermissionsStatus {
  const trimmed = stdout.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        session_id?: number;
        sessionId?: number;
        probes?: DoctorProbeEntry[];
      };
      const sessionId = parsed.session_id ?? parsed.sessionId;
      if (sessionId === 0) {
        return {
          platform: 'win32',
          available: false,
          state: 'start_failed',
          app_name: CUA_DRIVER_APP_DISPLAY_NAME,
          install_source: installSource,
          message: 'Desktop control requires an interactive Windows user session (Session 0 is unsupported).',
        };
      }
      if (Array.isArray(parsed.probes)) {
        // Real Windows cua-driver 0.87.0 reports Session 0 as `{ label: "interactive session", status: "warn", message: "running in Session 0 ..." }`.
        const sessionZeroProbe = parsed.probes.find((probe) => {
          const status = String(probe.status ?? '').toLowerCase();
          if (status === 'ok' || status === 'pass' || status === 'passed') return false;
          const label = String(probe.label ?? probe.name ?? probe.id ?? '').toLowerCase();
          const text = `${probe.message ?? ''} ${probe.detail ?? ''}`;
          return (
            /\bsession\s*[:=]?\s*0\b/i.test(text) ||
            (label.includes('interactive session') && status !== 'ok')
          );
        });
        if (sessionZeroProbe) {
          return {
            platform: 'win32',
            available: false,
            state: 'start_failed',
            app_name: CUA_DRIVER_APP_DISPLAY_NAME,
            install_source: installSource,
            message:
              sessionZeroProbe.message ||
              'Desktop control requires an interactive Windows user session (Session 0 is unsupported).',
          };
        }
        // Direct-MCP bundled mode legitimately emits `warn` probes for daemon/PATH/autostart.
        // Only fatal `status === "error"` probes (e.g., COM/UIA failure) block readiness.
        const fatal = parsed.probes.find((probe) => {
          const status = String(probe.status ?? '').toLowerCase();
          return status === 'error' || status === 'fail' || status === 'failed';
        });
        if (fatal) {
          const detail = fatal.message || fatal.detail || fatal.label || fatal.name || fatal.id || 'Desktop probe failed.';
          return {
            platform: 'win32',
            available: false,
            state: 'start_failed',
            app_name: CUA_DRIVER_APP_DISPLAY_NAME,
            install_source: installSource,
            message: detail,
          };
        }
      }
      return {
        platform: 'win32',
        available: true,
        state: 'ready',
        app_name: CUA_DRIVER_APP_DISPLAY_NAME,
        install_source: installSource,
      };
    } catch {
      // Fall through to text-mode inspection.
    }
  }
  if (/\bsession\s*[:=]?\s*0\b/i.test(trimmed)) {
    return {
      platform: 'win32',
      available: false,
      state: 'start_failed',
      app_name: CUA_DRIVER_APP_DISPLAY_NAME,
      install_source: installSource,
      message: 'Desktop control requires an interactive Windows user session (Session 0 is unsupported).',
    };
  }
  return {
    platform: 'win32',
    available: true,
    state: 'ready',
    app_name: CUA_DRIVER_APP_DISPLAY_NAME,
    install_source: installSource,
  };
}

/** Query the platform desktop control component without requesting macOS grants or spawning background daemons on Windows. */
export async function desktopStatus(signal: AbortSignal): Promise<DesktopPermissionsStatus> {
  const platform = currentPlatform();
  if (!isSupportedDesktopPlatform(platform)) {
    return {
      platform,
      available: false,
      state: 'unsupported',
      message: 'Native window control requires a macOS or Windows node.',
    };
  }

  const resolved = resolveCuaDriverApp();
  if (!resolved.binaryPath) {
    return {
      platform,
      available: false,
      state: 'not_installed',
      app_name: CUA_DRIVER_APP_DISPLAY_NAME,
      install_source: 'missing',
      message:
        platform === 'darwin'
          ? 'Desktop control component is not installed on this Mac.'
          : 'Desktop control component is not installed on this Windows PC.',
    };
  }

  if (platform === 'win32') {
    try {
      const { stdout } = await runtimeHooks.execFile(resolved.binaryPath, ['doctor', '--json'], {
        signal,
        timeout: 5000,
        windowsHide: true,
      });
      return evaluateWindowsDoctorOutput(stdout, resolved.installSource);
    } catch (error) {
      signal.throwIfAborted();
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return {
          platform: 'win32',
          available: false,
          state: 'not_installed',
          app_name: CUA_DRIVER_APP_DISPLAY_NAME,
          install_source: 'missing',
          message: 'Desktop control component is not installed on this Windows PC.',
        };
      }
      const errText = error instanceof Error ? error.message : String(error);
      const errStdout =
        typeof (error as { stdout?: unknown }).stdout === 'string'
          ? (error as { stdout: string }).stdout
          : '';
      if (errStdout.trim().startsWith('{')) {
        return evaluateWindowsDoctorOutput(errStdout, resolved.installSource);
      }
      if (/unexpected argument|unrecognized|unknown option/i.test(errText)) {
        try {
          await runtimeHooks.execFile(resolved.binaryPath, ['--version'], {
            signal,
            timeout: 3000,
            windowsHide: true,
          });
          return {
            platform: 'win32',
            available: true,
            state: 'ready',
            app_name: CUA_DRIVER_APP_DISPLAY_NAME,
            install_source: resolved.installSource,
          };
        } catch (fallbackError) {
          signal.throwIfAborted();
          return {
            platform: 'win32',
            available: false,
            state: 'start_failed',
            app_name: CUA_DRIVER_APP_DISPLAY_NAME,
            install_source: resolved.installSource,
            message:
              fallbackError instanceof Error
                ? fallbackError.message
                : 'Unable to reach desktop control component.',
          };
        }
      }
      return {
        platform: 'win32',
        available: false,
        state: 'start_failed',
        app_name: CUA_DRIVER_APP_DISPLAY_NAME,
        install_source: resolved.installSource,
        message: errText || 'Unable to reach desktop control component.',
      };
    }
  }

  // macOS path: query `CuaDriver.app` daemon & TCC permission grants.
  let stdout: string;
  try {
    ({ stdout } = await runtimeHooks.execFile(resolved.binaryPath, ['permissions', 'status', '--json'], {
      signal,
      timeout: 5000,
    }));
  } catch (error) {
    signal.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        platform: 'darwin',
        available: false,
        state: 'not_installed',
        app_name: CUA_DRIVER_APP_DISPLAY_NAME,
        install_source: 'missing',
        message: 'Desktop control component is not installed on this Mac.',
      };
    }
    return {
      platform: 'darwin',
      available: false,
      state: 'start_failed',
      app_name: CUA_DRIVER_APP_DISPLAY_NAME,
      install_source: resolved.installSource,
      message: error instanceof Error ? error.message : 'Unable to reach desktop control component.',
    };
  }
  let status: {
    daemon_running?: boolean;
    status?: string;
    accessibility?: boolean;
    screen_recording?: boolean;
  };
  try {
    status = JSON.parse(stdout) as typeof status;
  } catch {
    return {
      platform: 'darwin',
      available: false,
      state: 'start_failed',
      app_name: CUA_DRIVER_APP_DISPLAY_NAME,
      install_source: resolved.installSource,
      message: 'Desktop control component returned invalid status output.',
    };
  }
  if (status.daemon_running === false || status.status === 'unknown') {
    return {
      platform: 'darwin',
      available: false,
      state: 'start_failed',
      app_name: CUA_DRIVER_APP_DISPLAY_NAME,
      install_source: resolved.installSource,
      message: 'Desktop control component is not running on this Mac.',
    };
  }
  const accessibility = status.accessibility === true;
  const screenRecording = status.screen_recording === true;
  return {
    platform: 'darwin',
    available: true,
    state: accessibility && screenRecording ? 'ready' : 'needs_permissions',
    accessibility,
    screen_recording: screenRecording,
    app_name: CUA_DRIVER_APP_DISPLAY_NAME,
    install_source: resolved.installSource,
  };
}

let inFlightEnsure: Promise<{ status: DesktopPermissionsStatus; recovered: boolean }> | null = null;

async function runEnsureDesktopDriver(
  signal: AbortSignal,
  opts?: { repair?: boolean; timeoutMs?: number },
): Promise<{ status: DesktopPermissionsStatus; recovered: boolean }> {
  const platform = currentPlatform();
  if (!isSupportedDesktopPlatform(platform)) {
    return {
      status: { platform, available: false, state: 'unsupported' },
      recovered: false,
    };
  }
  const initial = await desktopStatus(signal);
  if (initial.available && !opts?.repair) {
    return { status: initial, recovered: false };
  }
  let resolved = resolveCuaDriverApp();
  if (!resolved.binaryPath || (opts?.repair && resolved.installSource !== 'system')) {
    try {
      const extracted = await extractBundledCuaDriverIfSeedPresent(signal);
      if (extracted) resolved = extracted;
      else resolved = resolveCuaDriverApp();
    } catch (error) {
      return {
        status: {
          platform,
          available: false,
          state: 'start_failed',
          app_name: CUA_DRIVER_APP_DISPLAY_NAME,
          install_source: resolved.installSource,
          message: error instanceof Error ? error.message : 'Failed to prepare desktop control component.',
        },
        recovered: false,
      };
    }
  }
  if (!resolved.binaryPath || !resolved.appPath) {
    return {
      status: {
        platform,
        available: false,
        state: 'not_installed',
        app_name: CUA_DRIVER_APP_DISPLAY_NAME,
        install_source: 'missing',
        message:
          platform === 'darwin'
            ? 'Desktop control component is not installed on this Mac.'
            : 'Desktop control component is not installed on this Windows PC.',
      },
      recovered: false,
    };
  }

  if (platform === 'win32') {
    // Windows uses direct in-process MCP runtimes per interactive session; verify readiness directly.
    const verified = await desktopStatus(signal);
    return { status: verified, recovered: verified.available };
  }

  if (opts?.repair) {
    // Clear any wedged/non-serving LaunchServices instance so `open --args serve` takes effect.
    await runtimeHooks
      .execFile(resolved.binaryPath, ['stop'], { signal, timeout: 1500 })
      .catch(() => {});
  }
  try {
    await runtimeHooks.launchSilent(resolved, signal);
  } catch (error) {
    return {
      status: {
        platform: 'darwin',
        available: false,
        state: 'start_failed',
        app_name: CUA_DRIVER_APP_DISPLAY_NAME,
        install_source: resolved.installSource,
        message: error instanceof Error ? error.message : 'Failed to launch desktop control component.',
      },
      recovered: false,
    };
  }

  const deadline = Date.now() + (opts?.timeoutMs ?? 3500);
  let lastStatus: DesktopPermissionsStatus = {
    platform: 'darwin',
    available: false,
    state: 'start_failed',
    app_name: CUA_DRIVER_APP_DISPLAY_NAME,
    install_source: resolved.installSource,
    message: 'Desktop control component did not respond in time.',
  };
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    const polled = await desktopStatus(signal);
    lastStatus = polled;
    if (polled.available) {
      return { status: polled, recovered: true };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await runtimeHooks.sleep(Math.min(250, remaining), signal);
  }
  return {
    status: { ...lastStatus, state: 'start_failed' },
    recovered: false,
  };
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolvePromise, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolvePromise(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/** Ensure the bundled or system macOS/Windows desktop component is ready, with single-flight serialization. */
export async function ensureDesktopDriverRunning(
  signal: AbortSignal,
  opts?: { repair?: boolean; timeoutMs?: number },
): Promise<{ status: DesktopPermissionsStatus; recovered: boolean }> {
  signal.throwIfAborted();
  while (opts?.repair && inFlightEnsure) {
    await raceWithSignal(inFlightEnsure.catch(() => undefined), signal);
  }
  if (!inFlightEnsure) {
    const internalSignal = AbortSignal.timeout(Math.max(8_000, (opts?.timeoutMs ?? 3500) + 4_500));
    const task = runEnsureDesktopDriver(internalSignal, opts).finally(() => {
      if (inFlightEnsure === task) inFlightEnsure = null;
    });
    inFlightEnsure = task;
  }
  return raceWithSignal(inFlightEnsure, signal);
}

/** Reject macOS desktop targets whose normal control surface belongs to the browser or shell tools. */
export function checkDesktopRole(info: {
  CFBundleIdentifier?: string;
  LSApplicationCategoryType?: string;
  CFBundleURLTypes?: { CFBundleURLSchemes?: string[] }[];
}) {
  const identifier = info.CFBundleIdentifier?.toLowerCase();
  if (!identifier) throw new Error('The application bundle identity is unavailable.');
  const schemes = new Set(
    (info.CFBundleURLTypes ?? []).flatMap((type) => type.CFBundleURLSchemes ?? []).map((s) => s.toLowerCase()),
  );
  if (
    schemes.has('http') ||
    schemes.has('https') ||
    /^(com\.apple\.safari|com\.google\.chrome|org\.mozilla\.firefox|com\.microsoft\.edgemac|com\.brave\.browser|org\.chromium\.chromium)(\.|$)/.test(
      identifier,
    )
  ) {
    throw new Error('Use the browser surface for this browser; native control is unavailable.');
  }
  const codeApps = new Set([
    'com.apple.terminal',
    'com.apple.scripteditor2',
    'com.apple.automator',
    'com.apple.shortcuts',
    'com.apple.dt.xcode',
    'com.googlecode.iterm2',
    'com.mitchellh.ghostty',
    'dev.warp.warp-stable',
    'net.kovidgoyal.kitty',
    'org.alacritty',
    'com.github.wez.wezterm',
    'org.hammerspoon.hammerspoon',
    'com.microsoft.vscode',
    'com.microsoft.vscodeinsiders',
    'com.todesktop.230313mzl4w4u92',
    'dev.zed.zed',
  ]);
  if (
    codeApps.has(identifier) ||
    info.LSApplicationCategoryType === 'public.app-category.developer-tools' ||
    ['ssh', 'telnet', 'applescript'].some((scheme) => schemes.has(scheme))
  ) {
    throw new Error(
      'Use the task’s approved shell tools for terminal, scripting and development applications.',
    );
  }
}

const WINDOWS_BROWSER_EXECUTABLES = new Set([
  'chrome.exe',
  'msedge.exe',
  'firefox.exe',
  'brave.exe',
  'opera.exe',
  'arc.exe',
  'vivaldi.exe',
  'chromium.exe',
  'iexplore.exe',
  'browser.exe',
]);

const WINDOWS_CODE_EXECUTABLES = new Set([
  'cmd.exe',
  'powershell.exe',
  'pwsh.exe',
  'windowsterminal.exe',
  'wt.exe',
  'conhost.exe',
  'openconsole.exe',
  'wsl.exe',
  'bash.exe',
  'sh.exe',
  'mintty.exe',
  'git-bash.exe',
  'code.exe',
  'code - insiders.exe',
  'cursor.exe',
  'windsurf.exe',
  'devenv.exe',
  'idea64.exe',
  'pycharm64.exe',
  'webstorm64.exe',
  'goland64.exe',
  'rider64.exe',
  'clion64.exe',
  'zed.exe',
  'wscript.exe',
  'cscript.exe',
  'mshta.exe',
  'autohotkey.exe',
  'autohotkey32.exe',
  'autohotkey64.exe',
  'autohotkeyu64.exe',
  'wezterm-gui.exe',
  'alacritty.exe',
  'kitty.exe',
]);

function extractWindowsBasename(raw?: string): string {
  if (!raw) return '';
  const trimmed = raw.trim().replace(/^"|"$/g, '');
  if (!trimmed) return '';
  const normalized = trimmed.replaceAll('\\', '/');
  return basename(normalized).toLowerCase();
}

/** Reject macOS display names targeting browsers, terminals, scripting hosts, or IDEs in launch_app. */
export function checkMacDesktopNameRole(app: string): void {
  const normalized = app
    .trim()
    .replace(/\.app$/i, '')
    .toLowerCase();
  if (
    /^(?:safari|google chrome|chrome|chromium|firefox|mozilla firefox|microsoft edge|edge|brave|brave browser|arc|opera|vivaldi|orion|duckduckgo|tor browser|waterfox|zen|zen browser)$/.test(
      normalized,
    )
  ) {
    throw new Error('Use the browser surface for this browser; native control is unavailable.');
  }
  if (
    /^(?:terminal|iterm|iterm2|ghostty|warp|kitty|alacritty|wezterm|hyper|tabby|rio|script editor|applescript editor|automator|shortcuts|hammerspoon|xcode|visual studio code|visual studio code - insiders|vs code|code|cursor|windsurf|zed|intellij idea|pycharm|webstorm|goland|clion|rider|android studio|sublime text)$/.test(
      normalized,
    )
  ) {
    throw new Error(
      'Use the task’s approved shell tools for terminal, scripting and development applications.',
    );
  }
}

/** Reject Windows desktop targets belonging to browsers, terminals/IDEs/scripting hosts, or raw UWP frame hosts. */
export function checkWindowsDesktopRole(info: {
  app?: string;
  name?: string;
  launchPath?: string;
  aumid?: string;
}): void {
  const candidates = [
    extractWindowsBasename(info.launchPath),
    extractWindowsBasename(info.app),
    extractWindowsBasename(info.name),
  ].filter(Boolean);
  const rawApp = (info.app ?? '').trim().toLowerCase();
  const rawName = (info.name ?? '').trim().toLowerCase();
  const rawAumid = (info.aumid ?? (rawApp.includes('!') ? rawApp : '')).trim().toLowerCase();
  const withExe = (token: string) => (token.endsWith('.exe') ? token : `${token}.exe`);

  if (
    candidates.includes('applicationframehost.exe') &&
    !rawAumid &&
    (!rawApp || extractWindowsBasename(rawApp) === 'applicationframehost.exe')
  ) {
    throw new Error('Target the specific application or AUMID rather than ApplicationFrameHost.exe.');
  }

  if (
    candidates.some((item) => WINDOWS_BROWSER_EXECUTABLES.has(item) || WINDOWS_BROWSER_EXECUTABLES.has(withExe(item))) ||
    /^(?:microsoft\.microsoftedge|chrome|google\.chrome|mozilla\.firefox|brave\.browser|opera\.|thebrowsercompany\.arc)/i.test(
      rawAumid,
    ) ||
    /^(?:google chrome|microsoft edge|mozilla firefox|brave|chromium|arc|vivaldi|opera)$/i.test(rawName)
  ) {
    throw new Error('Use the browser surface for this browser; native control is unavailable.');
  }

  if (
    candidates.some((item) => WINDOWS_CODE_EXECUTABLES.has(item) || WINDOWS_CODE_EXECUTABLES.has(withExe(item))) ||
    /^(?:microsoft\.windowsterminal|microsoft\.powershell|microsoft\.vscode|canonicalgroup|ubuntu|debian)/i.test(
      rawAumid,
    ) ||
    /^(?:windows terminal|command prompt|windows powershell|powershell|visual studio code|cursor|windsurf|zed)$/i.test(
      rawName,
    )
  ) {
    throw new Error(
      'Use the task’s approved shell tools for terminal, scripting and development applications.',
    );
  }
}

/** Check the running application's installed bundle on macOS, using only a path observed by Cua. */
export async function verifyDesktopApp(bundleId: string, path: string | undefined, signal: AbortSignal) {
  if (activePlatform() === 'win32') {
    checkWindowsDesktopRole({ app: bundleId, launchPath: path, aumid: bundleId.includes('!') ? bundleId : undefined });
    return;
  }
  if (!path?.startsWith('/') || !path.endsWith('.app'))
    throw new Error('Cannot verify the installed desktop bundle.');
  const { stdout } = await runtimeHooks.execFile(
    '/usr/bin/plutil',
    ['-convert', 'json', '-o', '-', path + '/Contents/Info.plist'],
    { signal, timeout: 3000 },
  );
  const info = JSON.parse(stdout);
  if (info.CFBundleIdentifier !== bundleId)
    throw new Error('Desktop bundle identity changed. Select the application again.');
  checkDesktopRole(info);
}
