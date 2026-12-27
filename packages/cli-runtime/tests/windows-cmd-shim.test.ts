import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildWindowsSafeSpawnSpec } from '../src/drivers/cli-process.js';
import {
  parseWindowsCmdShim,
  resetWindowsCmdShimCacheForTests,
  resolveWindowsCmdShim,
} from '../src/drivers/windows-cmd-shim.js';

const MODERN_NPM_SHIM = [
  '@ECHO off',
  'GOTO start',
  ':find_dp0',
  'SET dp0=%~dp0',
  'EXIT /b',
  ':start',
  'SETLOCAL',
  'CALL :find_dp0',
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ') ELSE (',
  '  SET "_prog=node"',
  '  SET PATHEXT=%PATHEXT:;.JS;=;%',
  ')',
  '',
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@acme\\cli\\bin\\cli.js" %*',
].join('\r\n');

const PNPM_NODE_PATH_SHIM = [
  '@SETLOCAL',
  '@IF NOT DEFINED NODE_PATH (',
  '  @SET "NODE_PATH=C:\\Users\\alice\\AppData\\Local\\pnpm\\global\\5\\node_modules"',
  ') ELSE (',
  '  @SET "NODE_PATH=C:\\Users\\alice\\AppData\\Local\\pnpm\\global\\5\\node_modules;%NODE_PATH%"',
  ')',
  '@IF EXIST "%~dp0\\node.exe" (',
  '  "%~dp0\\node.exe"  "%~dp0\\..\\pkg\\cli.js" %*',
  ') ELSE (',
  '  @SETLOCAL',
  '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
  '  node  "%~dp0\\..\\pkg\\cli.js" %*',
  ')',
].join('\r\n');

const PNPM_DIRECT_EXE_SHIM = '@"%~dp0\\..\\vendor\\tool.exe" %*\r\n';

describe('windows-cmd-shim strict whitelist unwrapping', () => {
  const temps: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'nano-win-shim-'));
    temps.push(dir);
    return dir;
  }

  afterEach(() => {
    resetWindowsCmdShimCacheForTests();
    for (const dir of temps.splice(0, temps.length)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses standard npm, pnpm NODE_PATH, and direct native .exe shims', () => {
    expect(parseWindowsCmdShim(`\uFEFF${MODERN_NPM_SHIM}`)).toEqual({
      kind: 'node',
      script: 'node_modules\\@acme\\cli\\bin\\cli.js',
    });
    expect(parseWindowsCmdShim(PNPM_NODE_PATH_SHIM)).toEqual({
      kind: 'node',
      script: '..\\pkg\\cli.js',
      nodePathPrefix: 'C:\\Users\\alice\\AppData\\Local\\pnpm\\global\\5\\node_modules',
    });
    expect(parseWindowsCmdShim(PNPM_DIRECT_EXE_SHIM)).toEqual({
      kind: 'direct',
      target: '..\\vendor\\tool.exe',
    });
  });

  it('rejects arbitrary batch files, divergent branches, env expansion, ADS, and absolute targets', () => {
    expect(parseWindowsCmdShim('@echo off\r\necho hello\r\nnode "%~dp0\\cli.js" %*')).toBeNull();
    expect(parseWindowsCmdShim('@echo off\r\n"%~dp0\\evil.js:stream" %*')).toBeNull();
    expect(parseWindowsCmdShim('@echo off\r\n"%~dp0\\%USERPROFILE%\\cli.js" %*')).toBeNull();
    expect(parseWindowsCmdShim('@echo off\r\n"%~dp0\\C:\\Windows\\cmd.exe" %*')).toBeNull();

    const divergent = PNPM_NODE_PATH_SHIM.replace('node  "%~dp0\\..\\pkg\\cli.js" %*', 'node  "%~dp0\\..\\pkg\\other.js" %*');
    expect(parseWindowsCmdShim(divergent)).toBeNull();

    const expandedNodePath = PNPM_NODE_PATH_SHIM.replace(
      'C:\\Users\\alice\\AppData\\Local\\pnpm\\global\\5\\node_modules',
      '%APPDATA%\\pnpm',
    );
    expect(parseWindowsCmdShim(expandedNodePath)).toBeNull();
  });

  it('unwraps a verified npm .cmd shim via buildWindowsSafeSpawnSpec and passes JSON/quoted/multiline args verbatim', () => {
    const dir = makeTempDir();
    const binDir = join(dir, 'npm');
    const scriptDir = join(binDir, 'node_modules', '@acme', 'cli', 'bin');
    mkdirSync(scriptDir, { recursive: true });
    const shimPath = join(binDir, 'acme.cmd');
    const scriptPath = join(scriptDir, 'cli.js');
    const nodePath = join(binDir, 'node.exe');
    writeFileSync(shimPath, MODERN_NPM_SHIM);
    writeFileSync(scriptPath, 'console.log("ok");\n');
    writeFileSync(nodePath, '');

    const jsonArg = '{"mode":"strict","prompt":"line1\nline2"}';
    const spec = buildWindowsSafeSpawnSpec(
      shimPath,
      ['--config', jsonArg],
      { SystemRoot: 'C:\\Windows', PATH: '' },
      'win32',
    );

    expect(spec.command).toBe(nodePath);
    expect(spec.args).toEqual([scriptPath, '--config', jsonArg]);
    expect(spec.windowsVerbatimArguments).toBe(false);
    expect(spec.env.NANO_CLI_COMMAND).toBeUndefined();
  });

  it('prepends NODE_PATH for pnpm shims and falls back to cmd.exe when disabled or unknown', () => {
    const dir = makeTempDir();
    const binDir = join(dir, 'bin');
    const pkgDir = join(dir, 'pkg');
    const nodeBinDir = join(dir, 'nodejs');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(pkgDir, { recursive: true });
    mkdirSync(nodeBinDir, { recursive: true });
    const shimPath = join(binDir, 'tool.cmd');
    const scriptPath = join(pkgDir, 'cli.js');
    const nodeExe = join(nodeBinDir, 'node.exe');
    writeFileSync(shimPath, PNPM_NODE_PATH_SHIM);
    writeFileSync(scriptPath, '');
    writeFileSync(nodeExe, '');

    const unwrapped = buildWindowsSafeSpawnSpec(
      shimPath,
      ['--json', '{"ok":true}'],
      { PATH: nodeBinDir, NODE_PATH: 'D:\\existing' },
      'win32',
    );
    expect(unwrapped.command).toBe(nodeExe);
    expect(unwrapped.args).toEqual([scriptPath, '--json', '{"ok":true}']);
    expect(unwrapped.env.NODE_PATH).toBe(
      'C:\\Users\\alice\\AppData\\Local\\pnpm\\global\\5\\node_modules;D:\\existing',
    );

    // Explicit opt-out restores cmd.exe wrapper and quote guard.
    expect(() =>
      buildWindowsSafeSpawnSpec(
        shimPath,
        ['--json', '{"ok":true}'],
        { PATH: nodeBinDir, NANO_DISABLE_CMD_SHIM_RESOLUTION: '1', SystemRoot: 'C:\\Windows' },
        'win32',
      ),
    ).toThrow(/Invalid Windows batch worker argument/);

    // Custom/unrecognized .cmd still uses cmd.exe and rejects quoted args.
    const customCmd = join(binDir, 'custom.cmd');
    writeFileSync(customCmd, '@echo off\r\nmy-custom-tool %*\r\n');
    expect(() =>
      buildWindowsSafeSpawnSpec(customCmd, ['bad"arg'], { SystemRoot: 'C:\\Windows' }, 'win32'),
    ).toThrow(/Invalid Windows batch worker argument/);
  });

  it('honors PATHEXT precedence (does not skip node.com) and resolves direct .exe shims while rejecting .cmd direct targets', () => {
    const dir = makeTempDir();
    const binDir = join(dir, 'bin');
    const vendorDir = join(dir, 'vendor');
    const firstPathDir = join(dir, 'p1');
    const secondPathDir = join(dir, 'p2');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(vendorDir, { recursive: true });
    mkdirSync(firstPathDir, { recursive: true });
    mkdirSync(secondPathDir, { recursive: true });

    const directShim = join(binDir, 'tool.cmd');
    const targetExe = join(vendorDir, 'tool.exe');
    writeFileSync(directShim, PNPM_DIRECT_EXE_SHIM);
    writeFileSync(targetExe, '');
    expect(resolveWindowsCmdShim(directShim, {})).toEqual({
      program: targetExe,
      prefixArgs: [],
    });

    // Direct shim pointing to another .cmd must NOT bypass cmd.exe.
    const nestedCmdShim = join(binDir, 'nested.cmd');
    const targetCmd = join(vendorDir, 'other.cmd');
    writeFileSync(nestedCmdShim, '@"%~dp0\\..\\vendor\\other.cmd" %*\r\n');
    writeFileSync(targetCmd, '@echo off\r\n');
    expect(resolveWindowsCmdShim(nestedCmdShim, {})).toBeNull();

    // If node.com exists ahead of node.exe in PATHEXT order, stop and fall back to cmd.exe.
    const npmShim = join(binDir, 'acme.cmd');
    const scriptDir = join(binDir, 'node_modules', '@acme', 'cli', 'bin');
    mkdirSync(scriptDir, { recursive: true });
    writeFileSync(npmShim, MODERN_NPM_SHIM);
    writeFileSync(join(scriptDir, 'cli.js'), '');
    writeFileSync(join(firstPathDir, 'node.com'), '');
    writeFileSync(join(secondPathDir, 'node.exe'), '');
    chmodSync(join(secondPathDir, 'node.exe'), 0o755);

    expect(
      resolveWindowsCmdShim(npmShim, {
        PATH: `${firstPathDir};${secondPathDir}`,
        PATHEXT: '.COM;.EXE;.CMD',
      }),
    ).toBeNull();
  });
});
