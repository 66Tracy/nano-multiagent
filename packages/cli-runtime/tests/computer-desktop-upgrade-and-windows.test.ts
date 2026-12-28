import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HostComputerGateExecutor } from '../src/computer/computer-gate-executor.js';
import {
  CUA_DRIVER_VERSION,
  checkMacDesktopNameRole,
  checkWindowsDesktopRole,
  desktopStatus,
  ensureDesktopDriverRunning,
  extractBundledCuaDriverIfSeedPresent,
  resolveCuaDriverApp,
  setDesktopDriverHooksForTest,
} from '../src/computer/desktop-status.js';
import { DesktopBackend, validateSafeDesktopKey } from '../src/computer/desktop.js';
import { openMcp } from '../src/computer/mcp.js';
import {
  assistantAskedForegroundConsent,
  isForegroundComputerCall,
  permitsForegroundTakeover,
} from '../src/computer/scope.js';
import { HostToolSecurityGate } from '../src/mcp/security-gate.js';

vi.mock('../src/computer/mcp.js', () => ({ openMcp: vi.fn() }));

const signal = new AbortController().signal;

describe('feat-1218: desktop 0.87.0 protocol, Windows support, and foreground security gates', () => {
  const tempDirs: string[] = [];
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    'CREWDEN_CUA_DRIVER_APP',
    'NANO_CUA_DRIVER_APP',
    'CREWDEN_SYSTEM_CUA_DRIVER_APP',
    'CREWDEN_SYSTEM_CUA_DRIVER_EXE',
    'CREWDEN_DESKTOP_HELPERS_DIR',
    'CREWDEN_DESKTOP_HOME',
    'CREWDEN_DESKTOP_SEED_ARCHIVES_DIR',
    'LOCALAPPDATA',
    'USERPROFILE',
  ];

  function captureEnv() {
    for (const key of envKeys) {
      if (!(key in savedEnv)) savedEnv[key] = process.env[key];
    }
  }

  function makeTmp() {
    const dir = mkdtempSync(join(tmpdir(), 'feat-1218-test-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    setDesktopDriverHooksForTest();
    for (const key of envKeys) {
      if (key in savedEnv) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
        delete savedEnv[key];
      }
    }
    while (tempDirs.length) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  describe('Windows desktop-status resolution, doctor probe, and zip extraction', () => {
    it('resolves official 0.87.0 install.ps1 path and legacy trycua path before bundled helpers', () => {
      captureEnv();
      const dir = makeTmp();
      const localAppData = join(dir, 'LocalAppData');
      const officialExe = join(localAppData, 'Programs', 'Cua', 'cua-driver', 'bin', 'cua-driver.exe');
      mkdirSync(join(localAppData, 'Programs', 'Cua', 'cua-driver', 'bin'), { recursive: true });
      writeFileSync(officialExe, 'MZ');

      delete process.env.CREWDEN_CUA_DRIVER_APP;
      delete process.env.NANO_CUA_DRIVER_APP;
      delete process.env.CREWDEN_SYSTEM_CUA_DRIVER_EXE;
      process.env.LOCALAPPDATA = localAppData;
      process.env.USERPROFILE = join(dir, 'UserProfile');
      process.env.CREWDEN_DESKTOP_HELPERS_DIR = join(dir, 'helpers');

      setDesktopDriverHooksForTest({ platform: 'win32' });
      const resolved = resolveCuaDriverApp();
      expect(resolved.installSource).toBe('system');
      expect(resolved.binaryPath).toBe(officialExe);

      // Remove 0.87.0 path and verify legacy install.ps1 path is still discovered.
      rmSync(officialExe);
      const legacyExe = join(localAppData, 'Programs', 'trycua', 'cua-driver-rs', 'bin', 'cua-driver.exe');
      mkdirSync(join(localAppData, 'Programs', 'trycua', 'cua-driver-rs', 'bin'), { recursive: true });
      writeFileSync(legacyExe, 'MZ');
      const legacyResolved = resolveCuaDriverApp();
      expect(legacyResolved.installSource).toBe('system');
      expect(legacyResolved.binaryPath).toBe(legacyExe);
    });

    it('probes Windows readiness via doctor --json, ignoring non-fatal warn probes and rejecting Session 0 / fatal error probes', async () => {
      captureEnv();
      const dir = makeTmp();
      const sysExe = join(dir, 'sys', 'cua-driver.exe');
      mkdirSync(join(dir, 'sys'), { recursive: true });
      writeFileSync(sysExe, 'MZ');

      delete process.env.CREWDEN_CUA_DRIVER_APP;
      delete process.env.NANO_CUA_DRIVER_APP;
      process.env.CREWDEN_SYSTEM_CUA_DRIVER_EXE = sysExe;

      const execCalls: Array<{ file: string; args: readonly string[] }> = [];
      let doctorOutput = JSON.stringify({
        session_id: 1,
        probes: [
          { name: 'daemon', status: 'warn', message: 'daemon not running' },
          { name: 'path', status: 'warn', message: 'not on PATH' },
          { name: 'uia', status: 'ok' },
        ],
      });
      let launchCalls = 0;

      setDesktopDriverHooksForTest({
        platform: 'win32',
        execFile: async (file, args) => {
          execCalls.push({ file, args });
          return { stdout: doctorOutput, stderr: '' };
        },
        launchSilent: async () => {
          launchCalls += 1;
        },
      });

      const ready = await desktopStatus(signal);
      expect(ready).toMatchObject({
        platform: 'win32',
        available: true,
        state: 'ready',
        install_source: 'system',
      });
      expect(ready.accessibility).toBeUndefined();
      expect(ready.screen_recording).toBeUndefined();
      expect(execCalls[0]?.args).toEqual(['doctor', '--json']);

      // Ensure never spawns blocking `serve` on Windows.
      const ensured = await ensureDesktopDriverRunning(signal, { repair: true });
      expect(ensured.status.state).toBe('ready');
      expect(launchCalls).toBe(0);
      expect(execCalls.some((c) => c.args.includes('serve'))).toBe(false);

      // Session 0 must fail closed as start_failed even when real cua-driver 0.87.0 marks it status:"warn" with ok:true.
      doctorOutput = JSON.stringify({
        ok: true,
        probes: [
          { label: 'binary', status: 'ok', message: 'cua-driver 0.87.0 (x86_64-windows)' },
          {
            label: 'interactive session',
            status: 'warn',
            message: 'running in Session 0 (services); window-driving tools will return empty results',
          },
        ],
      });
      const s0 = await desktopStatus(signal);
      expect(s0.available).toBe(false);
      expect(s0.state).toBe('start_failed');
      expect(s0.message).toMatch(/session 0/i);
    });

    it('extracts bundled Windows zip verifying both cua-driver.exe and cua-driver-uia.exe with 0.87.0 marker', async () => {
      captureEnv();
      const dir = makeTmp();
      const srcDir = join(dir, 'src', 'cua-driver-rs-0.87.0-windows-x86_64-cli');
      mkdirSync(srcDir, { recursive: true });
      writeFileSync(join(srcDir, 'cua-driver.exe'), 'MZ-driver');
      writeFileSync(join(srcDir, 'cua-driver-uia.exe'), 'MZ-uia');

      const seedDir = join(dir, 'seed-archives');
      mkdirSync(seedDir, { recursive: true });
      const zipPath = join(seedDir, 'desktop-cua-driver-win32-x64.zip');
      const pythonBin = process.platform === 'win32' ? 'python' : 'python3';
      execFileSync(pythonBin, [
        '-c',
        "import sys, zipfile, pathlib; root=pathlib.Path(sys.argv[1]); out=sys.argv[2]; z=zipfile.ZipFile(out,'w'); [z.write(p, p.relative_to(root).as_posix()) for p in root.rglob('*') if p.is_file()]; z.close()",
        join(dir, 'src'),
        zipPath,
      ]);
      const sha = createHash('sha256').update(readFileSync(zipPath)).digest('hex');
      writeFileSync(
        join(seedDir, 'desktop-cua-driver-win32-x64.json'),
        JSON.stringify({
          version: CUA_DRIVER_VERSION,
          archive: 'desktop-cua-driver-win32-x64.zip',
          sha256: sha,
          size: 100,
          app_name: 'Cua Driver',
        }),
      );

      const helpersDir = join(dir, 'helpers');
      delete process.env.CREWDEN_CUA_DRIVER_APP;
      delete process.env.NANO_CUA_DRIVER_APP;
      process.env.CREWDEN_SYSTEM_CUA_DRIVER_EXE = join(dir, 'missing', 'cua-driver.exe');
      process.env.CREWDEN_DESKTOP_HELPERS_DIR = helpersDir;
      process.env.CREWDEN_DESKTOP_SEED_ARCHIVES_DIR = seedDir;

      setDesktopDriverHooksForTest({
        platform: 'win32',
        execFile: async (file, args) => {
          // On Windows invoke the real System32 tar.exe passed by desktop-status; on macOS use /usr/bin/tar.
          execFileSync(process.platform === 'win32' ? file : '/usr/bin/tar', [...args]);
          return { stdout: '', stderr: '' };
        },
      });

      const extracted = await extractBundledCuaDriverIfSeedPresent(signal);
      expect(extracted?.installSource).toBe('bundled');
      expect(existsSync(join(helpersDir, 'cua-driver', 'cua-driver.exe'))).toBe(true);
      expect(existsSync(join(helpersDir, 'cua-driver', 'cua-driver-uia.exe'))).toBe(true);
      const marker = JSON.parse(readFileSync(join(helpersDir, '.cua-driver-ready.json'), 'utf8'));
      expect(marker.version).toBe(CUA_DRIVER_VERSION);
      expect(marker.sha256).toBe(sha);
    });
  });

  describe('DesktopBackend 0.87.0 extended actions, safety boundaries, and Windows UWP/Electron handling', () => {
    const call = vi.fn();
    const structured = vi.fn();
    const callWithStructured = vi.fn();
    const close = vi.fn(async () => {});

    beforeEach(() => {
      vi.clearAllMocks();
      callWithStructured.mockImplementation(async (tool: string, args: Record<string, unknown>, sig: AbortSignal) => {
        const res = await structured(tool, args, sig);
        return { content: [{ type: 'text', text: JSON.stringify(res) }], structured: res };
      });
      vi.mocked(openMcp).mockResolvedValue({
        tools: new Set(['hover', 'run_steps', 'list_apps', 'list_windows', 'get_window_state', 'click', 'type_text', 'set_value', 'press_key']),
        call,
        callStructured: structured,
        callWithStructured,
        close,
      } as Awaited<ReturnType<typeof openMcp>>);
    });

    it('enforces safe keys and rejects combined strings and OS hotkeys', () => {
      expect(validateSafeDesktopKey('enter')).toEqual({ key: 'return', modifiers: [], isNavigation: false });
      expect(validateSafeDesktopKey('c', ['ctrl'])).toEqual({ key: 'c', modifiers: ['ctrl'], isNavigation: false });
      expect(validateSafeDesktopKey('tab', ['shift'])).toEqual({ key: 'tab', modifiers: ['shift'], isNavigation: true });
      expect(() => validateSafeDesktopKey('alt+f4')).toThrow();
      expect(() => validateSafeDesktopKey('f4', ['alt'])).toThrow();
      expect(() => validateSafeDesktopKey('q', ['cmd'])).toThrow();
      expect(() => validateSafeDesktopKey('tab', ['alt'])).toThrow();
      expect(() => validateSafeDesktopKey('r', ['win'])).toThrow();
      expect(() => validateSafeDesktopKey('delete', ['ctrl', 'alt'])).toThrow();
    });

    it('blocks Windows browsers, terminals, IDEs, and bare ApplicationFrameHost.exe', () => {
      for (const bad of [
        { app: 'chrome.exe' },
        { app: 'msedge.exe' },
        { app: 'Microsoft.MicrosoftEdge.Stable_8wekyb3d8bbwe!App' },
        { app: 'WindowsTerminal.exe' },
        { app: 'powershell.exe' },
        { app: 'Code.exe' },
        { app: 'ApplicationFrameHost.exe' },
      ]) {
        expect(() => checkWindowsDesktopRole(bad)).toThrow();
      }
      expect(() =>
        checkWindowsDesktopRole({ app: 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App', name: 'Calculator' }),
      ).not.toThrow();
      expect(() => checkWindowsDesktopRole({ app: 'notepad.exe', name: 'Notepad' })).not.toThrow();

      // macOS display-name launch_app must also block browsers, terminals, scripting apps, and IDEs.
      for (const macBad of ['Safari', 'Terminal', 'iTerm', 'iTerm2', 'Xcode', 'Script Editor', 'Google Chrome', 'VS Code']) {
        expect(() => checkMacDesktopNameRole(macBad)).toThrow();
      }
      expect(() => checkMacDesktopNameRole('Calculator')).not.toThrow();
      expect(() => checkMacDesktopNameRole('TextEdit')).not.toThrow();
    });

    it('launches --legacy-mcp, supports Windows multi-process/UWP, hover, pixel click, incremental snapshot, and run_steps', async () => {
      captureEnv();
      const dir = makeTmp();
      const sysExe = join(dir, 'cua-driver.exe');
      writeFileSync(sysExe, 'MZ');
      process.env.CREWDEN_SYSTEM_CUA_DRIVER_EXE = sysExe;

      setDesktopDriverHooksForTest({
        platform: 'win32',
        execFile: async () => ({ stdout: JSON.stringify({ session_id: 1, probes: [{ name: 'uia', status: 'ok' }] }), stderr: '' }),
      });

      call.mockImplementation(async (tool: string) => {
        if (tool === 'get_window_state') {
          return [{ type: 'image', data: Buffer.from('png').toString('base64'), mimeType: 'image/png' }];
        }
        return [{ type: 'text', text: `${tool}:ok` }];
      });

      let snapshotCallCount = 0;
      structured.mockImplementation(async (tool: string, args: Record<string, unknown>) => {
        if (tool === 'list_apps') {
          return {
            apps: [
              { name: 'Notepad', bundle_id: 'C:\\Windows\\Notepad.exe', executable_path: 'C:\\Windows\\Notepad.exe', pid: 101, running: true, active: false },
              { name: 'Notepad Helper', executable_path: 'C:\\Windows\\Notepad.exe', pid: 102, running: true, active: false },
              { name: 'msedge.exe', bundle_id: null, launch_path: null, pid: 199, running: true, active: false },
              { name: 'Google Chrome', executable_path: 'C:\\Chrome\\chrome.exe', pid: 200, running: true, active: true },
              { name: 'ApplicationFrameHost', executable_path: 'C:\\Windows\\System32\\ApplicationFrameHost.exe', pid: 300, running: true, active: false },
            ],
          };
        }
        if (tool === 'list_windows') {
          return {
            windows: [
              { pid: 101, window_id: 5001, title: 'Notes.txt - Notepad', layer: 0, is_on_screen: true, z_index: 2 },
            ],
          };
        }
        if (tool === 'get_window_state') {
          snapshotCallCount += 1;
          if (snapshotCallCount === 1) {
            return {
              snapshot_id: 's00000001',
              elements: [
                { element_token: 's00000001:1', role: 'Edit', label: 'Editor' },
                { element_token: 's00000001:2', role: 'Button', label: 'Save' },
              ],
            };
          }
          if (snapshotCallCount === 2) {
            // Incremental diff: row 2 unchanged, only row 3 added under new snapshot_id s00000002.
            expect(args.since).toBe('latest');
            expect(args.tree_format).toBe('elements');
            return {
              snapshot_id: 's00000002',
              since_status: 'diff',
              elements: [{ element_token: 's00000002:3', role: 'Button', label: 'Confirm' }],
            };
          }
          // Live 0.87.0 returns since_status: 'no_change' with elements: [] when unchanged!
          return {
            snapshot_id: 's00000002',
            since_status: 'no_change',
            elements: [],
          };
        }
        if (tool === 'run_steps') {
          expect(args.foreground_fallback).toBe(false);
          expect((args.observe as Record<string, unknown>).tree_format).toBe('elements');
          // Match real cua-driver 0.87.0 nested `{ observation: { ok: true, state: { ... } } }` shape.
          return {
            executed: 2,
            failed_step: null,
            observation: {
              ok: true,
              state: {
                snapshot_id: 's00000003',
                since_status: 'diff',
                elements: [{ element_token: 's00000003:4', role: 'Button', label: 'Done' }],
              },
            },
          };
        }
        throw new Error(`Unexpected structured call: ${tool}`);
      });

      const backend = new DesktopBackend(dir, { platform: 'win32' });
      const appsRes = await (await backend.prepare('list_apps', {}, signal)).run(signal);
      const appsPayload = JSON.parse(appsRes[0]!.type === 'text' ? appsRes[0]!.text : '{}');
      expect(appsPayload.apps.map((a: { app: string }) => a.app)).toEqual(['notepad.exe', 'notepad.exe']);
      expect(openMcp).toHaveBeenCalledWith(sysExe, ['mcp', '--legacy-mcp']);

      // launch_app rejects urls and browsers.
      await expect(backend.prepare('launch_app', { app: 'notepad.exe', urls: ['https://example.com'] }, signal)).rejects.toThrow();
      await expect(backend.prepare('launch_app', { app: 'msedge.exe' }, signal)).rejects.toThrow(/browser/i);

      // Bind multi-process Windows app window.
      await (await backend.prepare('bind', { app: 'notepad.exe', pid: 101, window_id: 5001 }, signal)).run(signal);

      // Full snapshot followed by incremental since:"latest" (diff + no_change) keeps unchanged row 2 valid under both s00000002:2 and prior s00000001:2 (upgraded transparently on the wire)!
      await (await backend.prepare('snapshot', {}, signal)).run(signal);
      await (await backend.prepare('snapshot', { since: 'latest' }, signal)).run(signal);
      await (await backend.prepare('snapshot', { since: 'latest' }, signal)).run(signal);
      const clickUnchanged = await backend.prepare('click', { element_token: 's00000002:2' }, signal);
      expect(clickUnchanged.access).toBe('review');
      expect(clickUnchanged.evidence).toContain('Save');
      const clickPriorToken = await backend.prepare('click', { element_token: 's00000001:2' }, signal);
      expect(clickPriorToken.evidence).toContain('Save');
      await clickPriorToken.run(signal);
      expect(call).toHaveBeenCalledWith(
        'click',
        expect.objectContaining({ element_token: 's00000002:2', delivery_mode: 'background' }),
        signal,
      );

      // Pixel actions require screenshot first.
      await expect(backend.prepare('click', { x: 10, y: 20 }, signal)).rejects.toThrow(/screenshot/i);
      await (await backend.prepare('screenshot', {}, signal)).run(signal);

      // move calls 0.87.0 `hover`.
      await (await backend.prepare('move', { x: 30, y: 40 }, signal)).run(signal);
      expect(call).toHaveBeenCalledWith(
        'hover',
        expect.objectContaining({ x: 30, y: 40, delivery_mode: 'background' }),
        signal,
      );

      // type with replace:true calls set_value.
      await (
        await backend.prepare('type', { element_token: 's00000002:1', text: 'hello', replace: true }, signal)
      ).run(signal);
      expect(call).toHaveBeenCalledWith(
        'set_value',
        expect.objectContaining({ pid: 101, element_token: 's00000002:1', value: 'hello' }),
        signal,
      );

      // foreground click sets access:'foreground' and permits execution even if unrelated foreground changed.
      const fgClick = await backend.prepare(
        'click',
        { x: 15, y: 25, button: 'right', count: 1, delivery_mode: 'foreground' },
        signal,
      );
      expect(fgClick.access).toBe('foreground');
      await fgClick.run(signal);

      // run_steps rejects target overrides and updates bound refs from observe.
      await expect(
        backend.prepare('run_steps', { steps: [{ action: 'click', x: 1, y: 2, pid: 999 }] }, signal),
      ).rejects.toThrow();
      const batch = await backend.prepare(
        'run_steps',
        {
          steps: [
            { action: 'click', x: 10, y: 20 },
            { action: 'key', key: 'enter' },
          ],
          observe: true,
        },
        signal,
      );
      await batch.run(signal);
      // Newly observed row 4 from run_steps nested observation.state is immediately valid under s00000003.
      const clickAfterBatch = await backend.prepare('click', { element_token: 's00000003:4' }, signal);
      expect(clickAfterBatch.evidence).toContain('Done');

      // run_steps error must throw once without double-executing the batch!
      const callsBeforeErr = callWithStructured.mock.calls.length;
      callWithStructured.mockRejectedValueOnce(new Error('background_unavailable: occluded'));
      const errBatch = await backend.prepare('run_steps', { steps: [{ action: 'click', x: 10, y: 20 }] }, signal);
      await expect(errBatch.run(signal)).rejects.toThrow(/explicit confirmation.*foreground/i);
      expect(callWithStructured.mock.calls.length).toBe(callsBeforeErr + 1);
      expect(call).not.toHaveBeenCalledWith('run_steps', expect.anything(), expect.anything());

      // Switching unrelated foreground application (pid 200 -> pid 199) must NOT unbind background operations.
      let activePid = 199;
      const prevImpl = structured.getMockImplementation()!;
      structured.mockImplementation(async (tool: string, args: Record<string, unknown>, sig: AbortSignal) => {
        if (tool === 'list_apps') {
          return {
            apps: [
              { name: 'Notepad', bundle_id: 'C:\\Windows\\Notepad.exe', executable_path: 'C:\\Windows\\Notepad.exe', pid: 101, running: true, active: false },
              { name: 'msedge.exe', bundle_id: null, launch_path: null, pid: 199, running: true, active: activePid === 199 },
              { name: 'Google Chrome', executable_path: 'C:\\Chrome\\chrome.exe', pid: 200, running: true, active: activePid === 200 },
            ],
          };
        }
        return prevImpl(tool, args, sig);
      });
      const bgWhileUserSwitched = await backend.prepare('click', { x: 10, y: 20 }, signal);
      activePid = 200; // User switches to another unrelated app before input executes
      await expect(bgWhileUserSwitched.run(signal)).resolves.toBeDefined();

      // macOS display-name launch_app rejects Safari / Terminal / Xcode / Script Editor.
      const macBackend = new DesktopBackend(dir, { platform: 'darwin' });
      for (const badMacApp of ['Safari', 'Terminal', 'iTerm', 'Xcode', 'Script Editor']) {
        await expect(macBackend.prepare('launch_app', { app: badMacApp }, signal)).rejects.toThrow();
      }

      // background_unavailable, UWP pixel unavailable, and UIPI errors produce clear self-explanatory guidance.
      call.mockRejectedValueOnce(new Error('background_unavailable: occluded'));
      await expect((await backend.prepare('click', { x: 10, y: 20 }, signal)).run(signal)).rejects.toThrow(
        /explicit confirmation.*foreground/i,
      );
      call.mockRejectedValueOnce(new Error('UIA pixel click unavailable for pid 6932. retry this action with delivery_mode:"foreground".'));
      await expect((await backend.prepare('click', { x: 10, y: 20 }, signal)).run(signal)).rejects.toThrow(
        /explicit confirmation.*foreground/i,
      );
      call.mockRejectedValueOnce(new Error('background_uipi_blocked: higher-integrity'));
      await expect((await backend.prepare('click', { x: 10, y: 20 }, signal)).run(signal)).rejects.toThrow(
        /Administrator.*UIPI/i,
      );
    });
  });

  describe('Foreground takeover gate across zero-LLM-API, LLM Gate, and owner consent matching', () => {
    it('recognizes explicit owner foreground consent, rejects questions/refusals, and supports short replies only after assistant asked', () => {
      expect(permitsForegroundTakeover('帮我整理一下记事本')).toBe(false);
      expect(permitsForegroundTakeover('可以，临时切到前台点一下')).toBe(true);
      expect(permitsForegroundTakeover('Yes, please bring the window to the front for this click.')).toBe(true);
      expect(permitsForegroundTakeover('可以切前台\n算了，不要切前台')).toBe(false);
      expect(permitsForegroundTakeover('allow foreground\nActually, do not bring it to front.')).toBe(false);

      // Must NOT false-positive on refusals, pre-consent warnings, or questions mentioning foreground!
      expect(
        permitsForegroundTakeover('不要私自切换 foreground。如果宿主提示需要切前台，请立即停下来征求我的同意。'),
      ).toBe(false);
      expect(permitsForegroundTakeover('为什么需要切前台？')).toBe(false);
      expect(permitsForegroundTakeover('Why did it ask for foreground delivery?')).toBe(false);
      expect(permitsForegroundTakeover('I prefer background, not foreground')).toBe(false);

      // Short natural confirmations ("可以" / "Yes, go ahead") require prior assistant foreground consent question.
      expect(permitsForegroundTakeover('帮我点一下计算器\n可以')).toBe(false);
      expect(permitsForegroundTakeover('帮我点一下计算器\n可以', { assistantAskedForeground: true })).toBe(true);
      expect(permitsForegroundTakeover('Click calculator\nYes, go ahead', { assistantAskedForeground: true })).toBe(true);
      expect(permitsForegroundTakeover('不要切前台\n可以', { assistantAskedForeground: true })).toBe(true);
      expect(permitsForegroundTakeover('可以\n不要切前台', { assistantAskedForeground: true })).toBe(false);

      expect(assistantAskedForegroundConsent('后台点击被拒绝，是否同意我临时切到前台完成这一步？')).toBe(true);
      expect(assistantAskedForegroundConsent('Background click failed. May I briefly bring the window to the front?')).toBe(true);
      expect(assistantAskedForegroundConsent('已在后台完成记事本输入，未切换前台。')).toBe(false);
    });

    it('detects foreground calls at top level and inside run_steps', () => {
      expect(isForegroundComputerCall('click', { delivery_mode: 'foreground' })).toBe(true);
      expect(isForegroundComputerCall('click', { delivery_mode: 'background' })).toBe(false);
      expect(
        isForegroundComputerCall('run_steps', {
          steps: [{ action: 'click', x: 1, y: 2, delivery_mode: 'foreground' }],
        }),
      ).toBe(true);
    });

    it('blocks foreground takeover on unattended turns even with unattendedFallback=allow and never flattens on zero-LLM-API nodes', async () => {
      const gate = new HostToolSecurityGate({
        isToolAllowed: () => true,
        requestHumanApproval: async () => 'allowed-once',
      });
      const unattendedAllow = {
        turnId: 't1',
        sessionId: 's1',
        conversationId: 'c1',
        inputSource: 'schedule' as const,
        route: 'unattended' as const,
        interactive: false,
        isExternalEvent: false,
        hasDirectOwnerRequest: false,
        unattendedFallback: 'allow' as const,
        ownerRequestRefs: new Set<string>(),
      };
      const decision = gate.evaluate(
        'computer_use',
        { surface: 'desktop', action: 'click', input: { x: 10, y: 20, delivery_mode: 'foreground' } },
        unattendedAllow,
      );
      expect(decision.allow).toBe(false);

      // Zero-LLM-API HostComputerGateExecutor must NOT flatten access:'foreground'.
      let executed = 0;
      const executorNoPrompt = new HostComputerGateExecutor({
        computer: {
          prepare: async () => ({
            access: 'foreground',
            evidence: '{"foreground_takeover":true}',
            run: async () => {
              executed += 1;
              return [{ type: 'text', text: 'ran' }];
            },
          }),
          execute: async () => [],
        },
        isToolAllowed: () => true,
        isGuardrailEnabled: () => false,
      });
      const interactiveTurn = {
        ...unattendedAllow,
        inputSource: 'im' as const,
        route: 'interactive' as const,
        interactive: true,
        hasDirectOwnerRequest: true,
      };
      await expect(
        executorNoPrompt.execute(
          { surface: 'desktop', action: 'click', input: { x: 10, y: 20, delivery_mode: 'foreground' } },
          { agentId: 'a1', sessionId: 's1', mode: 'global', personal: false, turn: interactiveTurn, isWorker: false },
          signal,
        ),
      ).rejects.toThrow(/foreground takeover requires explicit owner confirmation/i);
      expect(executed).toBe(0);

      // With explicit human approval callback, zero-LLM-API runs only when approved.
      const approvalCalls: string[] = [];
      const executorWithPrompt = new HostComputerGateExecutor({
        computer: {
          prepare: async () => ({
            access: 'foreground',
            evidence: '{"foreground_takeover":true}',
            run: async () => {
              executed += 1;
              return [{ type: 'text', text: 'ran' }];
            },
          }),
          execute: async () => [],
        },
        isToolAllowed: () => true,
        isGuardrailEnabled: () => false,
        requestHumanApproval: async (req) => {
          approvalCalls.push(req.summary);
          expect(req.requestReason).toMatch(/foreground/i);
          expect(req.input).toMatchObject({ surface: 'desktop', action: 'click', delivery_mode: 'foreground' });
          return { outcome: 'allowed-once' };
        },
      });
      const result = await executorWithPrompt.execute(
        { surface: 'desktop', action: 'click', input: { x: 10, y: 20, delivery_mode: 'foreground' } },
        { agentId: 'a1', sessionId: 's1', mode: 'single_thread', personal: false, turn: interactiveTurn, isWorker: false },
        signal,
      );
      expect(approvalCalls).toHaveLength(1);
      expect(executed).toBe(1);
      expect(result).toEqual([{ type: 'text', text: 'ran' }]);

      // Structured timeout and rejection with reason from feat-1208 also propagate cleanly on foreground takeover.
      const executorTimeout = new HostComputerGateExecutor({
        computer: {
          prepare: async () => ({
            access: 'foreground',
            evidence: '{"foreground_takeover":true}',
            run: async () => {
              executed += 1;
              return [{ type: 'text', text: 'ran' }];
            },
          }),
          execute: async () => [],
        },
        isToolAllowed: () => true,
        isGuardrailEnabled: () => false,
        requestHumanApproval: async () => ({ outcome: 'timed-out' }),
      });
      await expect(
        executorTimeout.execute(
          { surface: 'desktop', action: 'click', input: { x: 10, y: 20, delivery_mode: 'foreground' } },
          { agentId: 'a1', sessionId: 's1', mode: 'single_thread', personal: false, turn: interactiveTurn, isWorker: false },
          signal,
        ),
      ).rejects.toThrow(/\[host-security-gate:timed_out\]/);
      expect(executed).toBe(1);
    });
  });
});
