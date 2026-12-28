import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { z } from 'zod';
import type { ComputerBackend, ComputerContent, PreparedAction } from './backend.js';
import {
  checkDesktopRole,
  checkMacDesktopNameRole,
  checkWindowsDesktopRole,
  desktopStatus,
  ensureDesktopDriverRunning,
  isSupportedDesktopPlatform,
  resolveCuaDriverApp,
  verifyDesktopApp,
} from './desktop-status.js';
import { openMcp } from './mcp.js';

const macAppId = z
  .string()
  .max(255)
  .regex(/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/);
const winAppId = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine((value) => !/[\r\n\0]/.test(value), 'Invalid application identifier.');
const id = z.number().int().positive();
const element = z.string().regex(/^s[0-9a-f]{8}:\d+$/);
const coord = z.number().int().nonnegative();
const point = { x: coord, y: coord };
const deliveryModeSchema = z.enum(['background', 'foreground']);
const noArgs = z.strictObject({});
const modifierSchema = z.enum(['cmd', 'command', 'ctrl', 'control', 'shift', 'alt', 'option', 'win', 'meta', 'super']);

const NAV_KEYS = new Set(['tab', 'pageup', 'pagedown']);
const ALLOWED_PLAIN_KEYS = new Set([
  'tab',
  'pageup',
  'pagedown',
  'enter',
  'return',
  'escape',
  'esc',
  'backspace',
  'delete',
  'space',
  'up',
  'down',
  'left',
  'right',
  'home',
  'end',
]);
const ALLOWED_EDIT_SHORTCUT_KEYS = new Set(['a', 'c', 'v', 'x', 'z', 'y', 's', 'f']);

function descriptionsForPlatform(platform: NodeJS.Platform): Record<string, string> {
  const isWin = platform === 'win32';
  return {
    status: isWin
      ? 'Show local Windows CuaDriver availability and interactive session readiness.'
      : 'Show local macOS CuaDriver permission status (Accessibility & Screen Recording) and setup guidance.',
    list_apps: isWin
      ? '{}: list running non-restricted Windows applications with normalized app identifiers (exe/AUMID), names, and PIDs.'
      : '{}: list running non-restricted macOS applications with bundle identifiers, names, and PIDs.',
    launch_app: isWin
      ? '{app}: silently launch a non-restricted Windows app without stealing focus (pass an exe name, AUMID, or app name from list_apps; no URLs or arguments).'
      : '{app}: silently launch a non-restricted macOS app without stealing focus (pass a bundle_id or app name; no URLs or arguments).',
    list_windows: isWin
      ? '{app, title?}: Windows app identifier (exe or AUMID from list_apps) and optional exact window title. Returns matching window IDs.'
      : '{app, title?}: exact macOS bundle identifier and optional exact window title. Returns matching window IDs.',
    bind: '{app, pid, window_id}: bind this specific window for observation and actions.',
    snapshot: '{query?, since?, max_elements?}: read visible accessibility elements and element_tokens in the bound window. Pass since:"latest" for incremental diffs.',
    screenshot: '{max_image_dimension?}: capture the bound window image and save a workspace-private PNG path.',
    click:
      '{element_token | x+y, button?, count?, delivery_mode?}: click by element_token or screenshot pixel coordinates (button: left|right, count: 1|2). Default delivery_mode is "background"; use "foreground" only after explicit owner confirmation.',
    type:
      '{element_token | x+y, text, replace?, delivery_mode?}: type into a control or screenshot point; replace:true with element_token uses semantic set_value. Default delivery_mode is "background".',
    drag: '{from_x, from_y, to_x, to_y, button?, delivery_mode?}: drag between screenshot pixel coordinates inside the bound window.',
    scroll: '{direction, amount?, x?, y?, delivery_mode?}: scroll the bound window up, down, left, or right.',
    move: '{x, y}: move the synthetic background cursor to screenshot pixel coordinates (hover).',
    key:
      '{key, modifiers?, delivery_mode?}: send a safe key (enter/return/escape/backspace/delete/space/tab/pageup/pagedown/home/end/arrows) or safe editing shortcut (cmd/ctrl + a/c/v/x/z/y/s/f). OS window-switch/quit hotkeys are blocked.',
    run_steps:
      '{steps, observe?, delivery_mode?}: execute up to 16 flat step objects in order on the bound window (e.g. [{action:"click", element_token}, {action:"type", element_token, text}, {action:"key", key, modifiers?}, {action:"scroll", direction}, {action:"move", x, y}] — do not nest fields under input) with optional incremental observation.',
    read_clipboard: '{}: read system clipboard text once on the node owner’s explicit clipboard assignment.',
  };
}

const rawAppSchema = z.object({
  bundle_id: z.string().nullable().optional(),
  aumid: z.string().nullable().optional(),
  kind: z.string().nullable().optional(),
  name: z.string().nullable().optional(),
  launch_path: z.string().nullable().optional(),
  executable_path: z.string().nullable().optional(),
  pid: z.number().int(),
  running: z.boolean().nullable().optional(),
  active: z.boolean().nullable().optional(),
});

const appsResponseSchema = z.object({
  apps: z.array(rawAppSchema),
});

const rawWindowSchema = z.object({
  pid: id,
  window_id: id,
  title: z.string().nullable().optional(),
  layer: z.number().nullable().optional(),
  is_on_screen: z.boolean().nullable().optional(),
  z_index: z.number().nullable().optional(),
  app: z.string().nullable().optional(),
  app_name: z.string().nullable().optional(),
  bundle_id: z.string().nullable().optional(),
  aumid: z.string().nullable().optional(),
  executable_path: z.string().nullable().optional(),
  launch_path: z.string().nullable().optional(),
});

const windowsResponseSchema = z.object({
  windows: z.array(rawWindowSchema),
});

type RawApp = z.infer<typeof rawAppSchema>;
type RawWindow = z.infer<typeof rawWindowSchema>;

type WindowTarget = { app: string; pid: number; window_id: number };
type BoundWindow = WindowTarget & {
  title: string;
  foreground: number | undefined;
  pixels: boolean;
  snapshotId?: string;
  priorIncrementalIds: Set<string>;
  rowLabels: Map<number, string>;
  refs: Map<string, string>;
};

const text = (value: unknown): ComputerContent[] => [{ type: 'text', text: JSON.stringify(value) }];
const navigationTTL = 30_000;

function normalizeModifier(mod: z.infer<typeof modifierSchema>): 'cmd' | 'ctrl' | 'shift' | 'alt' | 'win' {
  switch (mod) {
    case 'command':
    case 'cmd':
      return 'cmd';
    case 'control':
    case 'ctrl':
      return 'ctrl';
    case 'option':
    case 'alt':
      return 'alt';
    case 'meta':
    case 'super':
    case 'win':
      return 'win';
    case 'shift':
      return 'shift';
  }
}

/** Validate a key/modifier combination against the safe allowlist and OS destructive/switch hotkey blocklist. */
export function validateSafeDesktopKey(
  rawKey: string,
  rawModifiers?: readonly z.infer<typeof modifierSchema>[],
): { key: string; modifiers: ('cmd' | 'ctrl' | 'shift' | 'alt')[]; isNavigation: boolean } {
  const key = rawKey.trim().toLowerCase();
  if (!key || /[+\s]/.test(key)) {
    throw new Error('Pass a single key name in `key` and separate modifier keys in `modifiers`.');
  }
  const canonicalKey = key === 'esc' ? 'escape' : key === 'return' ? 'enter' : key;
  const modifiers = [...new Set((rawModifiers ?? []).map(normalizeModifier))];

  if (modifiers.includes('win')) {
    throw new Error('OS-level Windows/Meta shortcuts are forbidden in desktop control.');
  }
  const hasCmd = modifiers.includes('cmd');
  const hasCtrl = modifiers.includes('ctrl');
  const hasAlt = modifiers.includes('alt');
  const hasShift = modifiers.includes('shift');

  // Hard block destructive, window-switching, launcher, and OS shell hotkeys.
  if (
    (hasAlt && ['tab', 'f4', 'escape', 'space'].includes(canonicalKey)) ||
    (hasCmd && ['q', 'tab', 'space', 'h', 'm'].includes(canonicalKey)) ||
    (hasCtrl && hasAlt && ['delete', 'del'].includes(canonicalKey)) ||
    (hasCtrl && hasShift && canonicalKey === 'escape') ||
    (hasCtrl && canonicalKey === 'escape') ||
    canonicalKey === 'printscreen' ||
    /^f\d{1,2}$/.test(canonicalKey)
  ) {
    throw new Error('System-level quit, window-switching, or shell hotkeys are forbidden in desktop control.');
  }

  const safeMods = modifiers as ('cmd' | 'ctrl' | 'shift' | 'alt')[];

  // Plain or shift-modified navigation & editing keys.
  if (ALLOWED_PLAIN_KEYS.has(canonicalKey)) {
    if (hasAlt) {
      throw new Error('Alt-modified key combinations are not permitted in desktop control.');
    }
    if (hasCmd || hasCtrl) {
      // Allow cmd/ctrl + enter/arrows/home/end/backspace/delete only without alt.
      if (!['enter', 'up', 'down', 'left', 'right', 'home', 'end', 'backspace', 'delete'].includes(canonicalKey)) {
        throw new Error(`Key combination with "${canonicalKey}" is not permitted in desktop control.`);
      }
      return { key: canonicalKey === 'enter' ? 'return' : canonicalKey, modifiers: safeMods, isNavigation: false };
    }
    const isNavigation =
      (canonicalKey === 'tab' && (!hasShift || safeMods.length === 1)) ||
      (NAV_KEYS.has(canonicalKey) && safeMods.length === 0);
    return {
      key: canonicalKey === 'enter' ? 'return' : canonicalKey,
      modifiers: safeMods,
      isNavigation,
    };
  }

  // Standard in-app editing shortcuts (cmd/ctrl + a/c/v/x/z/y/s/f, optionally with shift for redo/save-as).
  if (ALLOWED_EDIT_SHORTCUT_KEYS.has(canonicalKey) && (hasCmd || hasCtrl) && !hasAlt) {
    return { key: canonicalKey, modifiers: safeMods, isNavigation: false };
  }

  throw new Error(`Unsupported or restricted key "${rawKey}". Use describe for permitted desktop keys.`);
}

function extractShellAppsFolderAumid(pathValue: string | null | undefined): string | null {
  if (!pathValue) return null;
  const trimmed = pathValue.trim();
  const match = /^shell:appsfolder\\([^\\\r\n]+![^\\\r\n]+)$/i.exec(trimmed);
  return match ? match[1]! : null;
}

function normalizeComparableTitle(title: string, platform: NodeJS.Platform): string {
  // Windows editors (e.g. Notepad) prepend `*` when an untitled or open file becomes dirty after the first edit.
  return platform === 'win32' ? title.replace(/^\*\s*/, '') : title;
}

function normalizeWindowsAppId(entry: RawApp): { app: string; kind: 'aumid' | 'exe' | 'name' } | null {
  if (entry.aumid?.trim()) {
    return { app: entry.aumid.trim(), kind: 'aumid' };
  }
  const folderAumid = extractShellAppsFolderAumid(entry.launch_path);
  if (folderAumid) {
    return { app: folderAumid, kind: 'aumid' };
  }
  if (entry.bundle_id?.trim() && entry.bundle_id.includes('!')) {
    return { app: entry.bundle_id.trim(), kind: 'aumid' };
  }
  const pathCandidate = entry.executable_path?.trim() || entry.launch_path?.trim();
  if (pathCandidate) {
    const base = basename(pathCandidate.replaceAll('\\', '/')).toLowerCase();
    if (base) return { app: base, kind: 'exe' };
  }
  if (entry.name?.trim()) {
    return { app: entry.name.trim(), kind: 'name' };
  }
  return null;
}

function windowsExeOrNameMatches(candidate: string | null | undefined, target: string): boolean {
  if (!candidate) return false;
  const normCandidate = candidate.trim().toLowerCase();
  const normTarget = target.trim().toLowerCase();
  if (!normCandidate || !normTarget) return false;
  if (normCandidate === normTarget) return true;
  const baseCandidate = basename(normCandidate.replaceAll('\\', '/'));
  const baseTarget = basename(normTarget.replaceAll('\\', '/'));
  if (baseCandidate === baseTarget) return true;
  if (baseCandidate.replace(/\.exe$/i, '') === baseTarget.replace(/\.exe$/i, '')) return true;
  return false;
}

function formatDriverActionError(error: unknown, mode: 'background' | 'foreground'): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (/background_uipi_blocked|ui\s*privilege\s*isolation|elevated.*integrity|higher-integrity/i.test(message)) {
    return new Error(
      'This window belongs to an elevated (Administrator) process protected by Windows UIPI. Stop and inform the owner; do not attempt to bypass UAC or privilege isolation.',
    );
  }
  if (/background_unavailable|pixel (?:click|input|drag|type) unavailable|retry this action with delivery_mode:"foreground"/i.test(message)) {
    return new Error(
      'Background input was refused by this window (background_unavailable). Try an accessibility element action (snapshot + click/type with element_token) first, or ask the owner for explicit confirmation before retrying this single step with delivery_mode="foreground".',
    );
  }
  if (mode === 'foreground' && /foreground swap.*rejected|foreground lock/i.test(message)) {
    return new Error(
      'Windows rejected bringing this window to the foreground (foreground lock). Inform the owner so they can focus or complete the step manually.',
    );
  }
  return error instanceof Error ? error : new Error(message);
}

const rawElementSchema = z.object({
  element_token: element.nullable().optional(),
  row: z.number().int().nonnegative().nullable().optional(),
  index: z.number().int().nonnegative().nullable().optional(),
  element_index: z.number().int().nonnegative().nullable().optional(),
  role: z.string().nullable().optional(),
  label: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  value: z.unknown().optional(),
});

function parseTokenRow(token: string): { snapshotId: string; rowIndex: number } | null {
  const match = /^(s[0-9a-f]{8}):(\d+)$/.exec(token);
  if (!match) return null;
  return { snapshotId: match[1]!, rowIndex: Number(match[2]) };
}

function updateBoundRefsFromState(
  bound: BoundWindow,
  result: Record<string, unknown>,
  requestedSince: string | undefined,
): z.infer<typeof rawElementSchema>[] {
  const parsedElements = z.array(rawElementSchema).safeParse(result.elements);
  const elements = parsedElements.success ? parsedElements.data : [];

  const sinceStatus = typeof result.since_status === 'string' ? result.since_status : undefined;
  const reindexed = result.reindexed === true;
  const isIncremental =
    Boolean(requestedSince) &&
    !reindexed &&
    (!sinceStatus || sinceStatus === 'diff' || sinceStatus === 'unchanged' || sinceStatus === 'no_change');

  let snapshotId = typeof result.snapshot_id === 'string' ? result.snapshot_id : undefined;
  if (!snapshotId) {
    for (const item of elements) {
      if (item.element_token) {
        const parsed = parseTokenRow(item.element_token);
        if (parsed) {
          snapshotId = parsed.snapshotId;
          break;
        }
      }
    }
  }

  if (!isIncremental) {
    bound.rowLabels.clear();
    bound.priorIncrementalIds.clear();
  } else if (bound.snapshotId && snapshotId && bound.snapshotId !== snapshotId) {
    // Preserve prior snapshot IDs from the same non-reindexed incremental chain so callers holding
    // a token from before a `since: "latest"` `no_change`/`diff` call can continue without a wasted re-snapshot.
    bound.priorIncrementalIds.add(bound.snapshotId);
  }

  const removedList = Array.isArray(result.removed_rows)
    ? result.removed_rows
    : Array.isArray(result.removed)
      ? result.removed
      : [];
  for (const item of removedList) {
    if (typeof item === 'number' && Number.isInteger(item)) {
      bound.rowLabels.delete(item);
    } else if (typeof item === 'string') {
      const parsed = parseTokenRow(item);
      if (parsed) bound.rowLabels.delete(parsed.rowIndex);
    }
  }

  for (const item of elements) {
    const label = [item.role, item.label ?? item.title].filter(Boolean).join(' ') || 'control';
    if (item.element_token) {
      const parsed = parseTokenRow(item.element_token);
      if (parsed) {
        bound.rowLabels.set(parsed.rowIndex, label);
      }
    } else if (typeof item.row === 'number') {
      bound.rowLabels.set(item.row, label);
    } else if (typeof item.index === 'number') {
      bound.rowLabels.set(item.index, label);
    } else if (typeof item.element_index === 'number') {
      bound.rowLabels.set(item.element_index, label);
    }
  }

  if (snapshotId) {
    bound.snapshotId = snapshotId;
  }

  bound.refs.clear();
  if (bound.snapshotId) {
    for (const [rowIndex, label] of bound.rowLabels.entries()) {
      bound.refs.set(`${bound.snapshotId}:${rowIndex}`, label);
    }
  }
  for (const item of elements) {
    if (item.element_token) {
      const label = [item.role, item.label ?? item.title].filter(Boolean).join(' ') || 'control';
      bound.refs.set(item.element_token, label);
    }
  }
  return elements;
}

function resolveElementToken(bound: BoundWindow, rawToken: string): { token: string; control: string } {
  const direct = bound.refs.get(rawToken);
  if (direct) return { token: rawToken, control: direct };
  if (bound.snapshotId) {
    const parsed = parseTokenRow(rawToken);
    if (parsed && bound.priorIncrementalIds.has(parsed.snapshotId)) {
      const upgraded = `${bound.snapshotId}:${parsed.rowIndex}`;
      const control = bound.refs.get(upgraded);
      if (control) return { token: upgraded, control };
    }
  }
  throw new Error('Observe the target window again for a fresh element token.');
}

const clickInputSchema = z
  .strictObject({
    element_token: element.optional(),
    x: coord.optional(),
    y: coord.optional(),
    button: z.enum(['left', 'right']).optional(),
    count: z.number().int().min(1).max(2).optional(),
    delivery_mode: deliveryModeSchema.optional(),
  })
  .refine(
    (v) => Boolean(v.element_token) !== (v.x !== undefined && v.y !== undefined),
    'Specify either element_token or both x and y.',
  )
  .refine(
    (v) => (v.x === undefined) === (v.y === undefined),
    'Provide both x and y together.',
  );

const typeInputSchema = z
  .strictObject({
    element_token: element.optional(),
    x: coord.optional(),
    y: coord.optional(),
    text: z.string().min(1).max(32_768),
    replace: z.boolean().optional(),
    delivery_mode: deliveryModeSchema.optional(),
  })
  .refine(
    (v) => Boolean(v.element_token) !== (v.x !== undefined && v.y !== undefined),
    'Specify either element_token or both x and y.',
  )
  .refine(
    (v) => (v.x === undefined) === (v.y === undefined),
    'Provide both x and y together.',
  );

const dragInputSchema = z.strictObject({
  from_x: coord,
  from_y: coord,
  to_x: coord,
  to_y: coord,
  button: z.enum(['left', 'right']).optional(),
  delivery_mode: deliveryModeSchema.optional(),
});

const scrollInputSchema = z
  .strictObject({
    direction: z.enum(['up', 'down', 'left', 'right']),
    amount: z.number().int().min(1).max(50).optional(),
    x: coord.optional(),
    y: coord.optional(),
    delivery_mode: deliveryModeSchema.optional(),
  })
  .refine((v) => (v.x === undefined) === (v.y === undefined), 'Provide both x and y together.');

const keyInputSchema = z.strictObject({
  key: z.string().min(1).max(40),
  modifiers: z.array(modifierSchema).max(4).optional(),
  delivery_mode: deliveryModeSchema.optional(),
});

const moveInputSchema = z.strictObject(point);

const runStepItemSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('click'),
    element_token: element.optional(),
    x: coord.optional(),
    y: coord.optional(),
    button: z.enum(['left', 'right']).optional(),
    count: z.number().int().min(1).max(2).optional(),
    delivery_mode: deliveryModeSchema.optional(),
  }),
  z.strictObject({
    action: z.literal('type'),
    element_token: element.optional(),
    x: coord.optional(),
    y: coord.optional(),
    text: z.string().min(1).max(32_768),
    replace: z.boolean().optional(),
    delivery_mode: deliveryModeSchema.optional(),
  }),
  z.strictObject({
    action: z.literal('scroll'),
    direction: z.enum(['up', 'down', 'left', 'right']),
    amount: z.number().int().min(1).max(50).optional(),
    x: coord.optional(),
    y: coord.optional(),
    delivery_mode: deliveryModeSchema.optional(),
  }),
  z.strictObject({
    action: z.literal('key'),
    key: z.string().min(1).max(40),
    modifiers: z.array(modifierSchema).max(4).optional(),
    delivery_mode: deliveryModeSchema.optional(),
  }),
  z.strictObject({
    action: z.literal('move'),
    x: coord,
    y: coord,
  }),
]);

const runStepsInputSchema = z.strictObject({
  steps: z.array(runStepItemSchema).min(1).max(16),
  observe: z
    .union([
      z.boolean(),
      z.strictObject({
        query: z.string().min(1).max(250).optional(),
        since: z.string().min(1).max(64).optional(),
        max_elements: z.number().int().min(1).max(500).optional(),
      }),
    ])
    .optional(),
  delivery_mode: deliveryModeSchema.optional(),
});

export interface DesktopBackendOptions {
  platform?: NodeJS.Platform;
}

/** The host owns the MCP connection and all target identities for one task. */
export class DesktopBackend implements ComputerBackend {
  private connection?: ReturnType<typeof openMcp>;
  private stopped = false;
  private bound?: BoundWindow;
  private navigation?: { window: BoundWindow; key: string; until: number };
  private readonly launchedWinHints = new Map<
    string,
    { app: string; pid?: number; windowIds: Set<number>; titles: Set<string> }
  >();
  private readonly platformOverride?: NodeJS.Platform;

  constructor(private readonly cwd?: string, options?: DesktopBackendOptions) {
    this.platformOverride = options?.platform;
  }

  private get platform(): NodeJS.Platform {
    return this.platformOverride ?? process.platform;
  }

  private parseAppId(raw: unknown): string {
    return this.platform === 'win32' ? winAppId.parse(raw) : macAppId.parse(raw);
  }

  private async client(signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.stopped) throw new Error('Desktop task has ended.');
    if (!this.connection) {
      this.connection = (async () => {
        let status = await desktopStatus(signal);
        if (!status.available && isSupportedDesktopPlatform(status.platform)) {
          ({ status } = await ensureDesktopDriverRunning(signal));
        }
        if (!status.available) {
          throw new Error(status.message ?? 'Desktop control component is unavailable on this computer.');
        }
        const resolved = resolveCuaDriverApp();
        if (!resolved.binaryPath) {
          throw new Error('Desktop control component is unavailable on this computer.');
        }
        const connectMcp = async (binaryPath: string) => {
          try {
            return await openMcp(binaryPath, ['mcp', '--legacy-mcp']);
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            // Older pre-0.87 system-installed cua-driver binaries lack `--legacy-mcp`.
            if (/unexpected argument|unrecognized|unknown option/i.test(msg) && /--legacy-mcp/i.test(msg)) {
              return await openMcp(binaryPath, ['mcp']);
            }
            // Upgrade Mac where an older daemon contract is still running: stop & restart daemon once.
            if (this.platform === 'darwin' && /incompatible daemon|contract version/i.test(msg)) {
              await ensureDesktopDriverRunning(signal, { repair: true });
              return await openMcp(binaryPath, ['mcp', '--legacy-mcp']);
            }
            throw error;
          }
        };
        return connectMcp(resolved.binaryPath);
      })().catch((error) => {
        this.connection = undefined;
        throw error;
      });
    }
    const client = await this.connection;
    signal.throwIfAborted();
    if (this.stopped) throw new Error('Desktop task has ended.');
    return client;
  }

  private async listVisibleApps(signal: AbortSignal) {
    const client = await this.client(signal);
    if (this.platform === 'darwin') {
      const permissions = await client.callStructured('check_permissions', { prompt: false }, signal);
      if (permissions.accessibility !== true)
        throw new Error(
          'Accessibility permission is required. Enable Accessibility for Cua Driver in System Settings on this Mac.',
        );
    }
    const states = appsResponseSchema.parse(await client.callStructured('list_apps', {}, signal)).apps;
    const normalized: Array<{
      app: string;
      name: string;
      pid: number;
      running: boolean;
      active: boolean;
      platform_id_kind: 'bundle_id' | 'aumid' | 'exe' | 'name';
    }> = [];

    for (const entry of states) {
      const isRunning = entry.running !== false && entry.pid > 0;
      if (!isRunning) continue;
      if (this.platform === 'win32') {
        const norm = normalizeWindowsAppId(entry);
        if (!norm) continue;
        try {
          checkWindowsDesktopRole({
            app: norm.app,
            name: entry.name ?? undefined,
            launchPath: entry.executable_path ?? entry.launch_path ?? undefined,
            aumid: entry.aumid ?? (norm.kind === 'aumid' ? norm.app : undefined),
          });
        } catch {
          continue;
        }
        normalized.push({
          app: norm.app,
          name: entry.name?.trim() || norm.app,
          pid: entry.pid,
          running: true,
          active: entry.active === true,
          platform_id_kind: norm.kind,
        });
      } else {
        if (!entry.bundle_id) continue;
        try {
          await verifyDesktopApp(entry.bundle_id, entry.launch_path ?? undefined, signal);
        } catch {
          continue;
        }
        normalized.push({
          app: entry.bundle_id,
          name: entry.name?.trim() || entry.bundle_id,
          pid: entry.pid,
          running: true,
          active: entry.active === true,
          platform_id_kind: 'bundle_id',
        });
      }
    }
    if (this.platform === 'win32') {
      const frameHost = states.find(
        (entry) =>
          entry.running !== false &&
          entry.pid > 0 &&
          (windowsExeOrNameMatches(entry.executable_path ?? entry.launch_path, 'applicationframehost.exe') ||
            windowsExeOrNameMatches(entry.name, 'applicationframehost.exe')),
      );
      if (frameHost) {
        const allWindows = windowsResponseSchema.parse(
          await client.callStructured('list_windows', {}, signal),
        ).windows;
        const uwpEntries = states.filter((entry) => entry.kind === 'uwp');
        const seenLower = new Set(normalized.map((item) => item.app.toLowerCase()));
        for (const row of allWindows) {
          if (row.layer !== undefined && row.layer !== null && row.layer !== 0) continue;
          const hostApp = row.app ?? row.app_name ?? row.bundle_id;
          const hostPath = row.executable_path ?? row.launch_path;
          const isHost =
            row.pid === frameHost.pid ||
            windowsExeOrNameMatches(hostPath, 'applicationframehost.exe') ||
            windowsExeOrNameMatches(hostApp, 'applicationframehost.exe');
          if (!isHost) continue;
          const rowTitle = (row.title ?? '').trim().toLowerCase();
          if (!rowTitle) continue;
          const matchedUwp = uwpEntries.find((entry) => {
            const entryName = entry.name?.trim().toLowerCase();
            return Boolean(
              entryName && (entryName === rowTitle || entryName.includes(rowTitle) || rowTitle.includes(entryName)),
            );
          });
          let uwpAppId: string | undefined;
          let uwpName: string | undefined;
          if (matchedUwp) {
            const norm = normalizeWindowsAppId(matchedUwp);
            if (norm?.kind === 'aumid') {
              uwpAppId = norm.app;
            } else if (matchedUwp.bundle_id?.trim()) {
              uwpAppId = matchedUwp.bundle_id.includes('!')
                ? matchedUwp.bundle_id.trim()
                : `${matchedUwp.bundle_id.trim()}!App`;
            }
            uwpName = matchedUwp.name?.trim() || row.title?.trim() || uwpAppId;
          } else {
            for (const hint of this.launchedWinHints.values()) {
              if (hint.windowIds.has(row.window_id) || hint.titles.has(rowTitle)) {
                uwpAppId = hint.app;
                uwpName = row.title?.trim() || hint.app;
                break;
              }
            }
          }
          if (!uwpAppId || seenLower.has(uwpAppId.toLowerCase())) continue;
          try {
            checkWindowsDesktopRole({
              app: uwpAppId,
              name: uwpName,
              launchPath: matchedUwp?.launch_path ?? undefined,
              aumid: uwpAppId.includes('!') ? uwpAppId : undefined,
            });
          } catch {
            continue;
          }
          seenLower.add(uwpAppId.toLowerCase());
          normalized.push({
            app: uwpAppId,
            name: uwpName ?? uwpAppId,
            pid: row.pid,
            running: true,
            active: frameHost.active === true,
            platform_id_kind: uwpAppId.includes('!') ? 'aumid' : 'name',
          });
        }
      }
    }
    return normalized;
  }

  private recordLaunchedWindowsHint(app: string, structured: Record<string, unknown> | undefined) {
    if (!structured) return;
    const keys = new Set<string>([app.trim().toLowerCase()]);
    const bundleId = typeof structured.bundle_id === 'string' ? structured.bundle_id.trim() : '';
    if (bundleId) keys.add(bundleId.toLowerCase());
    const pid = typeof structured.pid === 'number' && Number.isInteger(structured.pid) && structured.pid > 0
      ? structured.pid
      : undefined;
    const rawWindows = Array.isArray(structured.windows) ? structured.windows : [];
    for (const key of keys) {
      const existing = this.launchedWinHints.get(key) ?? {
        app: bundleId || app.trim(),
        pid,
        windowIds: new Set<number>(),
        titles: new Set<string>(),
      };
      if (pid) existing.pid = pid;
      for (const item of rawWindows) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        if (typeof rec.window_id === 'number' && Number.isInteger(rec.window_id) && rec.window_id > 0) {
          existing.windowIds.add(rec.window_id);
        }
        if (typeof rec.title === 'string' && rec.title.trim()) {
          existing.titles.add(normalizeComparableTitle(rec.title.trim(), 'win32').toLowerCase());
        }
      }
      this.launchedWinHints.set(key, existing);
    }
  }

  private async lookup(app: string, signal: AbortSignal) {
    const client = await this.client(signal);
    if (this.platform === 'win32') {
      checkWindowsDesktopRole({ app, aumid: app.includes('!') ? app : undefined });
      const states = appsResponseSchema.parse(await client.callStructured('list_apps', {}, signal)).apps;
      const matchingApps = states.filter(
        (entry) =>
          (entry.running !== false && entry.pid > 0 || entry.kind === 'uwp') &&
          (windowsExeOrNameMatches(entry.aumid, app) ||
            windowsExeOrNameMatches(entry.bundle_id, app) ||
            windowsExeOrNameMatches(entry.bundle_id, app.split('!')[0]) ||
            windowsExeOrNameMatches(entry.executable_path, app) ||
            windowsExeOrNameMatches(entry.launch_path, app) ||
            (entry.launch_path && entry.launch_path.toLowerCase().includes(app.toLowerCase())) ||
            windowsExeOrNameMatches(entry.name, app)),
      );
      for (const matched of matchingApps) {
        checkWindowsDesktopRole({
          app,
          name: matched.name ?? undefined,
          launchPath: matched.executable_path ?? matched.launch_path ?? undefined,
          aumid: matched.aumid ?? undefined,
        });
      }
      const queryName = app.includes('!') ? app : app.replace(/\.exe$/i, '');
      let rawRows = windowsResponseSchema.parse(
        await client.callStructured('list_windows', { app: queryName }, signal),
      ).windows;
      const launchHint = this.launchedWinHints.get(app.trim().toLowerCase());
      // On Windows 10/11, UWP top-level windows are hosted under `ApplicationFrameHost.exe` and
      // `list_windows({ app: aumid })` returns empty. For validated non-restricted UWP AUMIDs or
      // apps launched by this task, inspect hosted frame windows safely while blocking browsers/terminals/IDEs.
      if (rawRows.length === 0 && (app.includes('!') || matchingApps.some((m) => m.kind === 'uwp') || launchHint)) {
        const allWindows = windowsResponseSchema.parse(
          await client.callStructured('list_windows', {}, signal),
        ).windows;
        const candidateNames = matchingApps
          .map((m) => m.name?.trim().toLowerCase())
          .filter((v): v is string => Boolean(v));
        const pkgHint = app.split('!')[0]!.split('_')[0]!.split('.').pop()?.toLowerCase() ?? '';
        rawRows = allWindows.filter((row) => {
          const hostApp = row.app ?? row.app_name ?? row.bundle_id;
          const hostPath = row.executable_path ?? row.launch_path;
          const isHost =
            windowsExeOrNameMatches(hostPath, 'applicationframehost.exe') ||
            windowsExeOrNameMatches(hostApp, 'applicationframehost.exe');
          const rowTitle = normalizeComparableTitle((row.title ?? '').trim(), 'win32').toLowerCase();
          if (launchHint?.windowIds.has(row.window_id)) {
            return true;
          }
          if (!isHost) return false;
          if (!rowTitle) return false;
          if (launchHint?.titles.has(rowTitle)) {
            return true;
          }
          if (candidateNames.some((n) => n === rowTitle || n.includes(rowTitle) || rowTitle.includes(n))) {
            return true;
          }
          return pkgHint.length >= 4 && rowTitle.includes(pkgHint);
        });
      }
      const rows: RawWindow[] = [];
      for (const row of rawRows) {
        if (row.layer !== undefined && row.layer !== null && row.layer !== 0) continue;
        const winPath = row.executable_path ?? row.launch_path ?? undefined;
        const winApp = row.app ?? row.app_name ?? row.bundle_id ?? undefined;
        // Re-verify each observed window's role so UWP/ApplicationFrameHost cannot smuggle a browser or terminal.
        if (winPath || winApp || row.aumid) {
          const isFrameHost =
            windowsExeOrNameMatches(winPath, 'applicationframehost.exe') ||
            windowsExeOrNameMatches(winApp, 'applicationframehost.exe');
          if (!isFrameHost) {
            checkWindowsDesktopRole({
              app: winApp ?? app,
              name: row.app_name ?? row.title ?? undefined,
              launchPath: winPath,
              aumid: row.aumid ?? undefined,
            });
          } else if (row.title && /\b(?:microsoft edge|windows terminal|powershell|command prompt)\b/i.test(row.title)) {
            throw new Error('Use the browser or approved shell tools for this application.');
          }
        }
        rows.push(row);
      }
      const matchingPids = new Set(matchingApps.map((m) => m.pid));
      return {
        screenRecording: true,
        pids: matchingPids,
        rows,
        foreground: states.find((entry) => entry.running !== false && entry.active === true)?.pid,
      };
    }

    // macOS path
    const permissions = await client.callStructured('check_permissions', { prompt: false }, signal);
    if (permissions.accessibility !== true)
      throw new Error(
        'Accessibility permission is required. Enable Accessibility for Cua Driver in System Settings on this Mac.',
      );
    const states = appsResponseSchema.parse(await client.callStructured('list_apps', {}, signal)).apps;
    const running = states.filter((entry) => entry.bundle_id === app && entry.running !== false && entry.pid > 0);
    if (running.length !== 1)
      throw new Error('Open a single instance of the requested application, then list its windows.');
    await verifyDesktopApp(app, running[0]!.launch_path ?? undefined, signal);
    const pid = running[0]!.pid;
    const rows = windowsResponseSchema
      .parse(await client.callStructured('list_windows', { pid }, signal))
      .windows.filter((row) => row.pid === pid && (row.layer === undefined || row.layer === null || row.layer === 0));
    return {
      screenRecording: permissions.screen_recording === true,
      pids: new Set([pid]),
      rows,
      foreground: states.find((entry) => entry.running !== false && entry.active === true)?.pid,
    };
  }

  private async inspect(target: WindowTarget, signal: AbortSignal) {
    const { pids, rows, foreground, screenRecording } = await this.lookup(target.app, signal);
    const row = rows.find((item) => item.window_id === target.window_id && item.pid === target.pid);
    if (!row) {
      throw new Error('Window identity changed. List windows and bind the intended window again.');
    }
    if (this.platform === 'darwin' && !pids.has(target.pid)) {
      throw new Error('Window identity changed. List windows and bind the intended window again.');
    }
    return { row, foreground, rows, screenRecording };
  }

  private async current(
    bound: BoundWindow,
    input: boolean,
    mode: 'background' | 'foreground',
    signal: AbortSignal,
  ) {
    if (this.bound !== bound) throw new Error('Bind the intended window again.');
    try {
      const { row, foreground, rows, screenRecording } = await this.inspect(bound, signal);
      if (
        this.bound !== bound ||
        normalizeComparableTitle(row.title ?? '', this.platform) !==
          normalizeComparableTitle(bound.title, this.platform)
      ) {
        throw new Error('Window changed. Bind the intended window again.');
      }
      // Unrelated user window switches must never interrupt background operations.
      // On macOS, guard against same-app multi-window z-order occlusion when the bound app is frontmost.
      // On Windows, UIA/HWND background actions target the exact bound HWND (`window_id`), `list_windows({app})`
      // reports `z_index: 0` for all windows, and `ApplicationFrameHost.exe` shares one PID across UWP windows.
      if (
        this.platform !== 'win32' &&
        input &&
        mode === 'background' &&
        foreground === bound.pid &&
        rows.some(
          (other) =>
            other.window_id !== row.window_id &&
            other.is_on_screen !== false &&
            (other.z_index === null ||
              other.z_index === undefined ||
              row.z_index === null ||
              row.z_index === undefined ||
              other.z_index >= row.z_index),
        )
      ) {
        throw new Error('Another window may have focus. Bind the intended window again.');
      }
      bound.foreground = foreground;
      return { screenRecording };
    } catch (error) {
      if (this.bound === bound) this.bound = undefined;
      throw error;
    }
  }

  async prepare(action: string, input: Record<string, unknown>, signal: AbortSignal): Promise<PreparedAction> {
    signal.throwIfAborted();
    if (this.stopped) throw new Error('Desktop task has ended.');
    if (action === 'describe' || action === 'status') {
      noArgs.parse(input);
      return {
        access: 'observe',
        evidence: action,
        run: async (runSignal) => {
          if (action !== 'status') return text(descriptionsForPlatform(this.platform));
          let status = await desktopStatus(runSignal);
          if (!status.available && isSupportedDesktopPlatform(status.platform)) {
            ({ status } = await ensureDesktopDriverRunning(runSignal));
          }
          return text(status);
        },
      };
    }
    if (action === 'read_clipboard') {
      noArgs.parse(input);
      return {
        access: 'system_clipboard',
        evidence: 'Read system clipboard text once',
        run: async (runSignal) => {
          const result = await (
            await this.client(runSignal)
          ).callStructured('clipboard_read', { include_text: true }, runSignal);
          if (typeof result.text !== 'string') throw new Error('The system clipboard has no plain text.');
          return [{ type: 'text', text: result.text }];
        },
      };
    }
    if (action === 'list_apps') {
      noArgs.parse(input);
      return {
        access: 'observe',
        evidence: 'list_apps',
        run: async (runSignal) => text({ platform: this.platform, apps: await this.listVisibleApps(runSignal) }),
      };
    }
    if (action === 'launch_app') {
      // Strictly accept only `{ app }` — forbid `urls`, `additional_arguments`, and `webkit_inspector_port`.
      const { app } = z.strictObject({ app: z.string().trim().min(1).max(255) }).parse(input);
      if (/^(?:https?|file|ms-edge|chrome|mailto|javascript):/i.test(app)) {
        throw new Error('URLs and protocol handlers are forbidden in desktop launch_app; use the browser surface.');
      }
      if (this.platform === 'win32') {
        checkWindowsDesktopRole({ app, aumid: app.includes('!') ? app : undefined });
      } else {
        if (macAppId.safeParse(app).success) {
          checkDesktopRole({ CFBundleIdentifier: app });
        } else {
          checkMacDesktopNameRole(app);
          checkWindowsDesktopRole({ name: app, app });
        }
      }
      return {
        access: 'review',
        evidence: JSON.stringify({ action: 'launch_app', app, platform: this.platform }),
        run: async (runSignal) => {
          const client = await this.client(runSignal);
          if (this.platform === 'darwin') {
            const permissions = await client.callStructured('check_permissions', { prompt: false }, runSignal);
            if (permissions.accessibility !== true)
              throw new Error(
                'Accessibility permission is required. Enable Accessibility for Cua Driver in System Settings on this Mac.',
              );
          }
          const launchArgs: Record<string, unknown> =
            this.platform === 'win32'
              ? app.includes('!')
                ? { aumid: app }
                : app.includes('\\') || app.includes('/')
                  ? { path: app }
                  : { name: app }
              : macAppId.safeParse(app).success
                ? { bundle_id: app }
                : { name: app };
          if (this.platform === 'win32' && typeof client.callWithStructured === 'function') {
            const { content, structured } = await client.callWithStructured('launch_app', launchArgs, runSignal);
            this.recordLaunchedWindowsHint(app, structured);
            return content;
          }
          return await client.call('launch_app', launchArgs, runSignal);
        },
      };
    }
    if (action === 'list_windows') {
      const { app, title } = z
        .strictObject({
          app: z.string(),
          title: z.string().max(500).optional(),
        })
        .parse(input);
      const parsedApp = this.parseAppId(app);
      return {
        access: 'observe',
        evidence: parsedApp,
        run: async (runSignal) => {
          const { rows } = await this.lookup(parsedApp, runSignal);
          return text(
            rows
              .filter((row) => title === undefined || (row.title ?? '') === title)
              .map((row) => ({ app: parsedApp, pid: row.pid, window_id: row.window_id })),
          );
        },
      };
    }
    if (action === 'bind') {
      const raw = z.strictObject({ app: z.string(), pid: id, window_id: id }).parse(input);
      const target: WindowTarget = { app: this.parseAppId(raw.app), pid: raw.pid, window_id: raw.window_id };
      const initial = await this.inspect(target, signal);
      const title = initial.row.title ?? '';
      return {
        access: 'review',
        evidence: JSON.stringify({ ...target, title }),
        window: { title, candidates: initial.rows.length },
        run: async (runSignal) => {
          const { row, foreground } = await this.inspect(target, runSignal);
          if ((row.title ?? '') !== title)
            throw new Error('Window changed during binding. Bind again.');
          this.bound = {
            ...target,
            title,
            foreground,
            pixels: false,
            priorIncrementalIds: new Set(),
            rowLabels: new Map(),
            refs: new Map(),
          };
          this.navigation = undefined;
          return text({ bound: target, title });
        },
      };
    }

    const bound = this.bound;
    if (!bound) throw new Error('List windows for the requested app and bind one window first.');
    const target = { kind: 'window', pid: bound.pid, window_id: bound.window_id };
    const identity = { pid: bound.pid, window_id: bound.window_id };
    const evidence = { ...identity, app: bound.app, title: bound.title, action };

    if (action === 'snapshot') {
      const args = z
        .strictObject({
          query: z.string().min(1).max(250).optional(),
          since: z.string().min(1).max(64).optional(),
          max_elements: z.number().int().min(1).max(500).optional(),
        })
        .parse(input);
      return {
        access: 'observe',
        evidence: JSON.stringify(evidence),
        run: async (runSignal) => {
          await this.current(bound, false, 'background', runSignal);
          const result = await (
            await this.client(runSignal)
          ).callStructured(
            'get_window_state',
            {
              ...identity,
              ...(args.query ? { query: args.query } : {}),
              ...(args.since ? { since: args.since } : {}),
              tree_format: 'elements',
              include_screenshot: false,
              max_elements: args.max_elements ?? 150,
            },
            runSignal,
          );
          const elements = updateBoundRefsFromState(bound, result, args.since);
          return text({
            snapshot_id: bound.snapshotId ?? result.snapshot_id,
            ...(typeof result.since_status === 'string' ? { since_status: result.since_status } : {}),
            elements,
            truncated: result.truncated === true,
          });
        },
      };
    }
    if (action === 'screenshot') {
      const args = z
        .strictObject({
          max_image_dimension: z.number().int().min(0).max(4096).optional(),
        })
        .parse(input);
      return {
        access: 'observe',
        evidence: JSON.stringify(evidence),
        run: async (runSignal) => {
          const { screenRecording } = await this.current(bound, false, 'background', runSignal);
          if (this.platform === 'darwin' && !screenRecording)
            throw new Error('Screen Recording permission is required for a window screenshot.');
          const client = await this.client(runSignal);
          const preserveTree = bound.refs.size > 0;
          const { content: result, structured } = await client.callWithStructured(
            'get_window_state',
            {
              ...identity,
              include_screenshot: true,
              include_accessibility_tree: preserveTree,
              ...(preserveTree ? { tree_format: 'elements', max_elements: 150 } : {}),
              max_image_dimension: args.max_image_dimension ?? 1400,
            },
            runSignal,
          );
          if (preserveTree && structured) {
            // Preserve element_token continuity across screenshots because cua-driver mints a new snapshot_id.
            updateBoundRefsFromState(bound, structured, 'latest');
          }
          const image = result.find((block) => block.type === 'image');
          if (!image)
            throw new Error(
              this.platform === 'darwin'
                ? 'Window capture unavailable. Check Screen Recording permission on the node.'
                : 'Window capture unavailable on this Windows node.',
            );
          bound.pixels = true;
          if (this.cwd) {
            const outDir = join(this.cwd, '.nano-screenshots');
            await mkdir(outDir, { recursive: true, mode: 0o700 });
            const ext = image.mimeType === 'image/jpeg' ? 'jpg' : image.mimeType === 'image/webp' ? 'webp' : 'png';
            const savedPath = join(outDir, `window-${randomUUID()}.${ext}`);
            await writeFile(savedPath, Buffer.from(image.data, 'base64'), { mode: 0o600 });
            return [
              {
                type: 'text',
                text: `Screenshot saved to ${savedPath} (pass in send_message local_images when delivering to chat).`,
              },
              image,
            ];
          }
          return [image];
        },
      };
    }

    if (action === 'run_steps') {
      const parsed = runStepsInputSchema.parse(input);
      const topDelivery = parsed.delivery_mode ?? 'background';
      let usesForeground = topDelivery === 'foreground';
      const compiledSteps: Array<{ tool: string; args: Record<string, unknown>; token?: string; control?: string }> = [];

      for (const step of parsed.steps) {
        // cua-driver 0.87.0 run_steps binds the window via top-level pid/window_id and rejects
        // per-step `target` combined with top-level pid/window_id.
        if (step.action === 'move') {
          if (!bound.pixels) throw new Error('Take a fresh window screenshot before moving the cursor.');
          compiledSteps.push({
            tool: 'hover',
            args: { x: step.x, y: step.y, delivery_mode: 'background' },
          });
          continue;
        }
        const stepMode = step.delivery_mode ?? topDelivery;
        if (stepMode === 'foreground') usesForeground = true;

        if (step.action === 'click') {
          const valid = clickInputSchema.parse({
            element_token: step.element_token,
            x: step.x,
            y: step.y,
            button: step.button,
            count: step.count,
            delivery_mode: stepMode,
          });
          let control: string | undefined;
          let resolvedToken: string | undefined;
          if (valid.element_token) {
            const resolved = resolveElementToken(bound, valid.element_token);
            resolvedToken = resolved.token;
            control = resolved.control;
          } else if (!bound.pixels) {
            throw new Error('Take a fresh window screenshot before clicking pixel coordinates.');
          }
          compiledSteps.push({
            tool: 'click',
            args: {
              ...(resolvedToken ? { element_token: resolvedToken } : { x: valid.x, y: valid.y }),
              ...(valid.button ? { button: valid.button } : {}),
              ...(valid.count ? { count: valid.count } : {}),
              delivery_mode: stepMode,
            },
            token: resolvedToken,
            control,
          });
          continue;
        }
        if (step.action === 'type') {
          const valid = typeInputSchema.parse({
            element_token: step.element_token,
            x: step.x,
            y: step.y,
            text: step.text,
            replace: step.replace,
            delivery_mode: stepMode,
          });
          let control: string | undefined;
          let resolvedToken: string | undefined;
          if (valid.element_token) {
            const resolved = resolveElementToken(bound, valid.element_token);
            resolvedToken = resolved.token;
            control = resolved.control;
          } else if (!bound.pixels) {
            throw new Error('Take a fresh window screenshot before typing at pixel coordinates.');
          }
          if (valid.replace && resolvedToken) {
            compiledSteps.push({
              tool: 'set_value',
              args: { element_token: resolvedToken, value: valid.text },
              token: resolvedToken,
              control,
            });
          } else {
            compiledSteps.push({
              tool: 'type_text',
              args: {
                ...(resolvedToken ? { element_token: resolvedToken } : { x: valid.x, y: valid.y }),
                text: valid.text,
                delivery_mode: stepMode,
              },
              token: resolvedToken,
              control,
            });
          }
          continue;
        }
        if (step.action === 'scroll') {
          const valid = scrollInputSchema.parse({
            direction: step.direction,
            amount: step.amount,
            x: step.x,
            y: step.y,
            delivery_mode: stepMode,
          });
          if (valid.x !== undefined && !bound.pixels) {
            throw new Error('Take a fresh window screenshot before scrolling at pixel coordinates.');
          }
          compiledSteps.push({
            tool: 'scroll',
            args: {
              direction: valid.direction,
              ...(valid.amount !== undefined ? { amount: valid.amount } : {}),
              ...(valid.x !== undefined ? { x: valid.x, y: valid.y } : {}),
              delivery_mode: stepMode,
            },
          });
          continue;
        }
        if (step.action === 'key') {
          const validated = validateSafeDesktopKey(step.key, step.modifiers);
          compiledSteps.push({
            tool: 'press_key',
            args: {
              key: validated.key,
              ...(validated.modifiers.length > 0 ? { modifiers: validated.modifiers } : {}),
              delivery_mode: stepMode,
            },
          });
        }
      }

      const observeConfig =
        parsed.observe === undefined || parsed.observe === false
          ? undefined
          : parsed.observe === true
            ? { since: 'latest', tree_format: 'elements', include_screenshot: false, max_elements: 150 }
            : {
                ...(parsed.observe.query ? { query: parsed.observe.query } : {}),
                since: parsed.observe.since ?? 'latest',
                tree_format: 'elements',
                include_screenshot: false,
                max_elements: parsed.observe.max_elements ?? 150,
              };

      const access: PreparedAction['access'] = usesForeground ? 'foreground' : 'review';
      return {
        access,
        evidence: JSON.stringify({
          ...evidence,
          step_count: compiledSteps.length,
          tools: compiledSteps.map((s) => s.tool),
          delivery_mode: usesForeground ? 'foreground' : 'background',
          ...(usesForeground ? { foreground_takeover: true } : {}),
        }),
        run: async (runSignal) => {
          await this.current(bound, true, usesForeground ? 'foreground' : 'background', runSignal);
          for (const step of compiledSteps) {
            if (step.token && step.control && bound.refs.get(step.token) !== step.control) {
              throw new Error('Control changed. Observe again before acting.');
            }
          }
          try {
            const client = await this.client(runSignal);
            const moveTool = client.tools?.has('hover') === false && client.tools?.has('move_cursor') ? 'move_cursor' : 'hover';
            // Execute run_steps strictly once without cua-driver's internal `observe` option
            // (cua-driver 0.87.0's internal run_steps observer errors with typed output mismatch
            // on `returned_element_count`); instead fetch a clean post-batch get_window_state when requested.
            const payload: Record<string, unknown> = {
              pid: bound.pid,
              window_id: bound.window_id,
              delivery_mode: topDelivery,
              foreground_fallback: false,
              steps: compiledSteps.map((s) => ({
                tool: s.tool === 'hover' ? moveTool : s.tool,
                args: s.args,
              })),
            };
            const { content, structured } = await client.callWithStructured('run_steps', payload, runSignal);
            this.navigation = undefined;
            let observationState: Record<string, unknown> | undefined;
            if (observeConfig) {
              const obsResult = await client.callStructured(
                'get_window_state',
                { ...identity, ...observeConfig },
                runSignal,
              );
              const elements = updateBoundRefsFromState(bound, obsResult, observeConfig.since);
              observationState = {
                snapshot_id: bound.snapshotId ?? obsResult.snapshot_id,
                ...(typeof obsResult.since_status === 'string' ? { since_status: obsResult.since_status } : {}),
                elements,
                truncated: obsResult.truncated === true,
              };
            }
            if (structured) {
              return text({
                ...structured,
                ...(observationState ? { observation: { ok: true, state: observationState } } : {}),
              });
            }
            if (observationState) {
              return [...content, ...text({ observation: { ok: true, state: observationState } })];
            }
            return content;
          } catch (error) {
            throw formatDriverActionError(error, usesForeground ? 'foreground' : 'background');
          }
        },
      };
    }

    let tool: string;
    let args: Record<string, unknown>;
    let control: string | undefined;
    let token: string | undefined;
    let navKey: string | undefined;
    let deliveryMode: 'background' | 'foreground' = 'background';
    let access: PreparedAction['access'] = 'review';

    switch (action) {
      case 'click': {
        const values = clickInputSchema.parse(input);
        deliveryMode = values.delivery_mode ?? 'background';
        if (values.element_token) {
          const resolved = resolveElementToken(bound, values.element_token);
          token = resolved.token;
          control = resolved.control;
          args = {
            element_token: resolved.token,
            ...(values.button ? { button: values.button } : {}),
            ...(values.count ? { count: values.count } : {}),
          };
        } else {
          if (!bound.pixels) throw new Error('Take a fresh window screenshot before clicking pixel coordinates.');
          args = {
            x: values.x,
            y: values.y,
            ...(values.button ? { button: values.button } : {}),
            ...(values.count ? { count: values.count } : {}),
          };
        }
        tool = 'click';
        access = deliveryMode === 'foreground' ? 'foreground' : 'review';
        break;
      }
      case 'type': {
        const values = typeInputSchema.parse(input);
        deliveryMode = values.delivery_mode ?? 'background';
        if (values.element_token) {
          const resolved = resolveElementToken(bound, values.element_token);
          token = resolved.token;
          control = resolved.control;
          if (values.replace) {
            tool = 'set_value';
            args = { pid: bound.pid, element_token: resolved.token, value: values.text };
          } else {
            tool = 'type_text';
            args = { element_token: resolved.token, text: values.text };
          }
        } else {
          if (!bound.pixels) throw new Error('Take a fresh window screenshot before typing at pixel coordinates.');
          tool = 'type_text';
          args = { x: values.x, y: values.y, text: values.text };
        }
        access = deliveryMode === 'foreground' ? 'foreground' : 'review';
        break;
      }
      case 'drag': {
        if (!bound.pixels) throw new Error('Take a fresh window screenshot before dragging.');
        const values = dragInputSchema.parse(input);
        deliveryMode = values.delivery_mode ?? 'background';
        tool = 'drag';
        args = {
          from_x: values.from_x,
          from_y: values.from_y,
          to_x: values.to_x,
          to_y: values.to_y,
          ...(values.button ? { button: values.button } : {}),
        };
        access = deliveryMode === 'foreground' ? 'foreground' : 'review';
        break;
      }
      case 'scroll': {
        const values = scrollInputSchema.parse(input);
        deliveryMode = values.delivery_mode ?? 'background';
        if (values.x !== undefined && !bound.pixels) {
          throw new Error('Take a fresh window screenshot before scrolling at pixel coordinates.');
        }
        tool = 'scroll';
        args = {
          direction: values.direction,
          ...(values.amount !== undefined ? { amount: values.amount } : {}),
          ...(values.x !== undefined ? { x: values.x, y: values.y } : {}),
        };
        access = deliveryMode === 'foreground' ? 'foreground' : 'observe';
        break;
      }
      case 'move': {
        if (!bound.pixels) throw new Error('Take a fresh window screenshot before moving the cursor.');
        args = moveInputSchema.parse(input);
        // cua-driver 0.87.0 renamed move_cursor to hover.
        tool = 'hover';
        access = 'observe';
        break;
      }
      case 'key': {
        const parsed = keyInputSchema.parse(input);
        deliveryMode = parsed.delivery_mode ?? 'background';
        const validated = validateSafeDesktopKey(parsed.key, parsed.modifiers);
        const signature = [...validated.modifiers, validated.key].join('+');
        if (
          deliveryMode === 'background' &&
          validated.isNavigation &&
          this.navigation?.window === bound &&
          this.navigation.key === signature &&
          this.navigation.until > Date.now()
        ) {
          access = 'observe';
        } else {
          access = deliveryMode === 'foreground' ? 'foreground' : 'review';
        }
        if (validated.isNavigation && deliveryMode === 'background') {
          navKey = signature;
        }
        tool = 'press_key';
        args = {
          key: validated.key,
          ...(validated.modifiers.length > 0 ? { modifiers: validated.modifiers } : {}),
        };
        break;
      }
      default:
        throw new Error('Unknown desktop action. Use describe for supported actions.');
    }

    const previousNavigation = this.navigation;
    return {
      access,
      evidence: JSON.stringify({
        ...evidence,
        control,
        key: navKey ?? (action === 'key' ? args.key : undefined),
        delivery_mode: deliveryMode,
        ...(deliveryMode === 'foreground' ? { foreground_takeover: true } : {}),
      }),
      run: async (runSignal) => {
        await this.current(bound, true, deliveryMode, runSignal);
        if (token && control && bound.refs.get(token) !== control)
          throw new Error('Control changed. Observe again before acting.');
        if (
          navKey &&
          access === 'observe' &&
          (this.navigation !== previousNavigation || previousNavigation!.until <= Date.now())
        ) {
          throw new Error('Navigation approval expired. Request the action again.');
        }
        try {
          const client = await this.client(runSignal);
          const resolvedTool =
            tool === 'hover' && client.tools?.has('hover') === false && client.tools?.has('move_cursor')
              ? 'move_cursor'
              : tool;
          const callArgs =
            resolvedTool === 'set_value'
              ? args
              : { ...args, target, delivery_mode: deliveryMode };
          const result = await client.call(resolvedTool, callArgs, runSignal);
          if (navKey && access === 'review') {
            this.navigation = { window: bound, key: navKey, until: Date.now() + navigationTTL };
          } else if (!navKey) {
            this.navigation = undefined;
          }
          return result;
        } catch (error) {
          throw formatDriverActionError(error, deliveryMode);
        }
      },
    };
  }

  async close() {
    this.stopped = true;
    this.bound = undefined;
    this.navigation = undefined;
    await (await this.connection?.catch(() => undefined))?.close();
  }
}
