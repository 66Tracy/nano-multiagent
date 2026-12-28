import { Buffer } from 'node:buffer';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import {
  type DesktopLocalInspectResponse,
  type DesktopWorkerProbeItem,
  type HostDiagnostics,
  localBridgeReply,
  localBridgeRequest,
  localBridgeRequests,
} from '@nano/product-contracts/desktop-local-wire';
import { chmod, rm } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import {
  encodeTrajectoryValue,
  type CustomAcpWorkerProbeInput,
  type CustomAcpWorkerProbeResult,
  type CustomAcpWorkerRuntime,
  type CustomAcpWorkerUpsertInput,
  type SessionBinding,
  type WorkerRuntime,
  type WorkerRuntimeCatalogItem,
} from '@nano/product-contracts';
import {
  handleTrajectoryAttachmentSources,
  handleTrajectoryClose,
  handleTrajectoryPrepare,
  handleTrajectoryRequest,
  handleWorkCheck,
  handleWorkClose,
  handleWorkPrepare,
  handleWorkRequest,
  type LocalBridgeStreamContext,
  type LocalBridgeWorkObserverEntry,
  type LocalBridgeWorkProvider,
} from './local-bridge-streams.js';
import { localNodeBridgeEndpoint } from './platform-io.js';
import type { PartitionRuntime } from './runtime-partitions.js';

export { localNodeBridgeEndpoint };
export type { LocalBridgeWorkProvider };

export const DEFAULT_BRIDGE_MAX_PENDING_FRAMES = 512;
export const DEFAULT_BRIDGE_MAX_PENDING_BYTES = 4 * 1024 * 1024;

export interface LocalBridgeBackpressureOptions {
  /** Hard upper bound on queued + in-flight logical frames per IPC connection before disconnecting a slow consumer. */
  maxPendingFrames?: number;
  /** Hard upper bound on queued + in-flight bytes (including socket write buffer) per IPC connection. */
  maxPendingBytes?: number;
  /** Soft frame watermark at which replaceable transient frames (stream/progress) are skipped. */
  softPendingFrames?: number;
  /** Soft byte watermark at which replaceable transient frames (stream/progress) are skipped. */
  softPendingBytes?: number;
}

interface QueuedFrame {
  parts: string[];
  totalBytes: number;
  resolve: () => void;
}

export interface BridgeFrameWriter {
  sendFrame(frame: unknown): Promise<void>;
  sendChunked(frame: unknown): Promise<void>;
  isBackpressured(): boolean;
  pendingFrames(): number;
  pendingBytes(): number;
  clear(): void;
}

/**
 * Create a bounded FIFO frame writer for a single local IPC connection.
 *
 * Enqueues all fragments of `sendChunked` atomically to prevent `trajectory-fragment`
 * interleaving across concurrent callers, tracks pending frames/bytes (including
 * `socket.writableLength`), and triggers `onOverflow` + `socket.destroy()` when a
 * slow consumer exceeds hard limits.
 *
 * Args:
 *   socket: Connected local IPC `Duplex` stream (`net.Socket` or test double).
 *   options: Optional soft/hard watermark overrides and synchronous overflow callback.
 *
 * Returns:
 *   A `BridgeFrameWriter` controlling writes, backpressure queries, and queue cleanup.
 */
export function createBridgeFrameWriter(
  socket: Duplex,
  options: LocalBridgeBackpressureOptions & { onOverflow?: () => void } = {},
): BridgeFrameWriter {
  const maxPendingFrames = Math.max(1, Math.floor(options.maxPendingFrames ?? DEFAULT_BRIDGE_MAX_PENDING_FRAMES));
  const maxPendingBytes = Math.max(1, Math.floor(options.maxPendingBytes ?? DEFAULT_BRIDGE_MAX_PENDING_BYTES));
  const softPendingFrames = Math.max(
    1,
    Math.min(maxPendingFrames, Math.floor(options.softPendingFrames ?? Math.max(1, Math.floor(maxPendingFrames / 2)))),
  );
  const softPendingBytes = Math.max(
    1,
    Math.min(maxPendingBytes, Math.floor(options.softPendingBytes ?? Math.max(1, Math.floor(maxPendingBytes / 2)))),
  );

  const queue: QueuedFrame[] = [];
  let queueHead = 0;
  let queuedBytes = 0;
  let activeFrame: QueuedFrame | null = null;
  let activePartIndex = 0;
  let activeRemainingBytes = 0;
  let inFlightWrite = false;
  let inFlightChunkBytes = 0;
  let draining = false;
  let closed = false;

  const queuedCount = () => queue.length - queueHead;
  const pendingFrames = () => queuedCount() + (activeFrame ? 1 : 0);
  const pendingBytes = () =>
    queuedBytes + activeRemainingBytes + Math.max(inFlightChunkBytes, socket.writableLength);

  const clear = () => {
    closed = true;
    const toResolve: QueuedFrame[] = [];
    if (activeFrame) {
      toResolve.push(activeFrame);
      activeFrame = null;
    }
    for (let i = queueHead; i < queue.length; i++) {
      const entry = queue[i];
      if (entry) toResolve.push(entry);
    }
    queue.length = 0;
    queueHead = 0;
    queuedBytes = 0;
    activePartIndex = 0;
    activeRemainingBytes = 0;
    inFlightWrite = false;
    inFlightChunkBytes = 0;
    for (const entry of toResolve) {
      entry.parts.length = 0;
      entry.resolve();
    }
  };

  const drain = () => {
    if (draining || closed) return;
    draining = true;
    try {
      while (!closed && !inFlightWrite) {
        if (!activeFrame) {
          if (queueHead >= queue.length) {
            queue.length = 0;
            queueHead = 0;
            return;
          }
          const next = queue[queueHead]!;
          queue[queueHead] = undefined as unknown as QueuedFrame;
          queueHead += 1;
          if (queueHead > 64 && queueHead * 2 >= queue.length) {
            queue.splice(0, queueHead);
            queueHead = 0;
          }
          queuedBytes -= next.totalBytes;
          activeFrame = next;
          activePartIndex = 0;
          activeRemainingBytes = next.totalBytes;
        }
        if (socket.destroyed || !socket.writable) {
          clear();
          return;
        }
        const line = activeFrame.parts[activePartIndex]!;
        activeFrame.parts[activePartIndex] = '';
        activePartIndex += 1;
        const chunkBytes = Buffer.byteLength(line, 'utf8');
        activeRemainingBytes -= chunkBytes;
        inFlightWrite = true;
        inFlightChunkBytes = chunkBytes;

        let syncDone = false;
        let asyncCallback = false;
        const onWritten = (error?: Error | null) => {
          inFlightWrite = false;
          inFlightChunkBytes = 0;
          if (closed) return;
          if (error) {
            clear();
            return;
          }
          if (activeFrame && activePartIndex >= activeFrame.parts.length) {
            const done = activeFrame;
            activeFrame = null;
            activePartIndex = 0;
            activeRemainingBytes = 0;
            done.resolve();
          }
          if (asyncCallback) {
            drain();
          } else {
            syncDone = true;
          }
        };

        try {
          socket.write(line, onWritten);
        } catch {
          inFlightWrite = false;
          inFlightChunkBytes = 0;
          clear();
          return;
        }
        if (!syncDone) {
          asyncCallback = true;
          return;
        }
      }
    } finally {
      draining = false;
    }
  };

  const enqueue = (parts: string[], totalBytes: number): Promise<void> => {
    if (closed || socket.destroyed || !socket.writable || parts.length === 0) {
      return Promise.resolve();
    }
    const curFrames = pendingFrames();
    const curBytes = pendingBytes();
    // Allow a single large RPC/trajectory response to start on an idle connection while
    // strictly bounding any backlog once frames or socket buffers accumulate.
    const hasBacklog = curFrames > 0 || socket.writableLength > 0;
    if (hasBacklog && (curFrames + 1 > maxPendingFrames || curBytes + totalBytes > maxPendingBytes)) {
      clear();
      try {
        options.onOverflow?.();
      } finally {
        if (!socket.destroyed) socket.destroy();
      }
      return Promise.resolve();
    }
    return new Promise<void>(resolve => {
      queue.push({ parts, totalBytes, resolve });
      queuedBytes += totalBytes;
      drain();
    });
  };

  return {
    sendFrame(frame: unknown): Promise<void> {
      if (closed || socket.destroyed || !socket.writable) return Promise.resolve();
      const line = JSON.stringify(frame) + '\n';
      return enqueue([line], Buffer.byteLength(line, 'utf8'));
    },
    sendChunked(frame: unknown): Promise<void> {
      if (closed || socket.destroyed || !socket.writable) return Promise.resolve();
      const parts: string[] = [];
      let totalBytes = 0;
      for (const part of encodeTrajectoryValue(frame)) {
        const line = JSON.stringify(part) + '\n';
        parts.push(line);
        totalBytes += Buffer.byteLength(line, 'utf8');
      }
      return enqueue(parts, totalBytes);
    },
    isBackpressured(): boolean {
      return pendingFrames() >= softPendingFrames || pendingBytes() >= softPendingBytes;
    },
    pendingFrames,
    pendingBytes,
    clear,
  };
}

export interface LocalNodeBridgeOptions {
  configPath: string;
  nodeId: string;
  ownerId: () => string;
  nodeEpoch: () => number | undefined;
  ready: () => boolean;
  connected: () => boolean;
  bindings: () => readonly SessionBinding[];
  runtime: Pick<PartitionRuntime, 'request'>;
  activeTasks?: () => number;
  holdLanMove?: () => Promise<(() => void) | undefined>;
  diagnostics?: () => HostDiagnostics;
  inspect?: (input: { logQuery?: string }) => Promise<DesktopLocalInspectResponse>;
  workerSnapshot?: () => Promise<WorkerRuntimeCatalogItem[]>;
  refreshWorkers?: () => Promise<
    WorkerRuntimeCatalogItem[] | { worker_runtimes: WorkerRuntimeCatalogItem[]; workers?: DesktopWorkerProbeItem[] }
  >;
  updateHolding?: () => boolean;
  updateRuntimeSettings?: (patch: {
    worker_runtimes?: WorkerRuntime[];
    tool_approval_model?: string | null;
    environment?: { key: string; value: string }[];
  }) => Promise<{ worker_runtimes: WorkerRuntimeCatalogItem[]; tool_approval_model: string | null; guardrail?: import('@nano/product-contracts').GuardrailStatus | null }>;
  importModels?: (input: {
    providers: unknown[];
    credentials: unknown;
  }) => Promise<{
    imported_providers: string[];
    imported_models: string[];
    provider_name_map: Record<string, string>;
    model_name_map: Record<string, string>;
    default_model: string;
  }>;
  syncAgentKnowledge?: (input: {
    target_agent_id: string;
    custom_knowledge: unknown;
  }) => Promise<{ synced: boolean }>;
  probeAcpWorker?: (
    input: CustomAcpWorkerProbeInput,
  ) => Promise<CustomAcpWorkerProbeResult>;
  upsertAcpWorker?: (
    runtimeId: CustomAcpWorkerRuntime,
    input: CustomAcpWorkerUpsertInput,
  ) => Promise<{
    worker_runtimes: WorkerRuntimeCatalogItem[];
    catalog_item: WorkerRuntimeCatalogItem;
    workers?: DesktopWorkerProbeItem[];
  }>;
  deleteAcpWorker?: (
    runtimeId: CustomAcpWorkerRuntime,
  ) => Promise<{ worker_runtimes: WorkerRuntimeCatalogItem[]; workers?: DesktopWorkerProbeItem[] }>;
  work?: LocalBridgeWorkProvider;
  backpressure?: LocalBridgeBackpressureOptions;
}

/** Same-user local IPC server for Crewden Desktop trajectory streaming and live status reads. */
export class LocalNodeBridge {
  private server?: net.Server;
  private readonly endpoint: string;
  private readonly connections = new Set<Duplex>();

  constructor(private readonly options: LocalNodeBridgeOptions) {
    this.endpoint = localNodeBridgeEndpoint(options.configPath);
  }

  get address(): string {
    return this.endpoint;
  }

  async start(): Promise<void> {
    if (process.platform !== 'win32') {
      await rm(this.endpoint, { force: true });
    }
    const server = net.createServer(socket => this.attachSocket(socket));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.endpoint, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    if (process.platform !== 'win32') {
      await chmod(this.endpoint, 0o600).catch(() => {});
    }
    server.unref();
    this.server = server;
  }

  async close(): Promise<void> {
    for (const socket of this.connections) {
      socket.destroy();
    }
    this.connections.clear();
    if (this.server) {
      const server = this.server;
      this.server = undefined;
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    if (process.platform !== 'win32') {
      await rm(this.endpoint, { force: true }).catch(() => {});
    }
  }

  /** Attach a local IPC stream (accepted `net.Socket` or test `Duplex`) to this bridge with bounded write backpressure. */
  attachSocket(socket: Duplex): void {
    this.connections.add(socket);
    const activeObservers = new Set<string>();
    const activeWorkObservers = new Map<string, LocalBridgeWorkObserverEntry>();
    let cleanedUp = false;

    const rl = createInterface({ input: socket, crlfDelay: Infinity });
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      writer.clear();
      this.connections.delete(socket);
      rl.close();
      for (const observerId of activeObservers) {
        void this.options.runtime.request('trajectory.close', { observerId }).catch(() => {});
      }
      activeObservers.clear();
      for (const entry of activeWorkObservers.values()) {
        try { entry.unsubscribe(); } catch { /* ignore */ }
      }
      activeWorkObservers.clear();
    };

    const writer = createBridgeFrameWriter(socket, {
      ...this.options.backpressure,
      onOverflow: cleanup,
    });
    const sendFrame = (frame: unknown) => writer.sendFrame(frame);
    const sendChunked = (frame: unknown) => writer.sendChunked(frame);
    const isBackpressured = () => writer.isBackpressured();

    // readline forwards socket errors to its own emitter, including a peer closing during a write.
    rl.on('error', () => socket.destroy());
    rl.on('line', line => {
      if (!line.trim()) return;
      void this.dispatchLine(line, socket, activeObservers, activeWorkObservers, sendFrame, sendChunked, isBackpressured).catch(error => {
        void sendFrame(localBridgeReply('transportError', {
          type: 'bridge_error',
          message: error instanceof Error ? error.message : String(error),
        }));
      });
    });

    socket.once('close', cleanup);
    socket.on('error', () => {});
  }

  private async dispatchLine(
    line: string,
    socket: Duplex,
    activeObservers: Set<string>,
    activeWorkObservers: Map<string, LocalBridgeWorkObserverEntry>,
    sendFrame: (frame: unknown) => Promise<void>,
    sendChunked: (frame: unknown) => Promise<void>,
    isBackpressured: () => boolean,
  ): Promise<void> {
    const raw = JSON.parse(line);
    const rpcId = typeof raw?.id === 'string' ? raw.id : undefined;
    const parsed = localBridgeRequest.safeParse(raw);
    if (!parsed.success) {
      const known = Object.values(localBridgeRequests).some(s => s.shape.method.value === raw?.method);
      await sendFrame(localBridgeReply('failure', {id:rpcId, ok:false, code:known ? 'invalid_params' : 'unknown_method',
        message:known ? 'Invalid local bridge parameters' : 'Unknown local bridge method'}));
      return;
    }
    const msg = parsed.data;
    if (msg.method === localBridgeRequests.holdLanMove.shape.method.value) {
      if (msg.ownerId !== this.options.ownerId()) {
        await sendFrame(localBridgeReply('failure', {id:rpcId, ok:false, code:'foreign_owner', message:'Local node belongs to another owner'}));
        return;
      }
      if (this.options.updateHolding?.()) {
        await sendFrame(localBridgeReply('failure', {id:rpcId, ok:false, code:'node_updating', message:'Node update is currently in progress'}));
        return;
      }
      const activeTasks = this.options.activeTasks?.() ?? 0;
      if (activeTasks > 0) {
        await sendFrame(localBridgeReply('failure', {id:rpcId, ok:false, code:'node_busy', message:`Node has ${activeTasks} active task(s)`}));
        return;
      }
      const release = await this.options.holdLanMove?.();
      if (!release) {
        const code = this.options.updateHolding?.() ? 'node_updating' : 'node_busy';
        await sendFrame(localBridgeReply('failure', {id:rpcId, ok:false, code, message:code === 'node_updating' ? 'Node update is currently in progress' : 'Node is not idle'}));
        return;
      }
      // The host keeps this connection open through stop. Disconnect releases a cancelled move.
      if (socket.destroyed) { release(); return; }
      socket.once('close', release);
      await sendFrame(localBridgeReply('closed',{id:rpcId,ok:true}));
      return;
    }
    if (msg.method === localBridgeRequests.ping.shape.method.value) {
      await sendFrame(localBridgeReply('ping', {
        id: rpcId,
        ok: true,
        result: {
          node_id: this.options.nodeId,
          owner_id: this.options.ownerId(),
          node_epoch: this.options.nodeEpoch() ?? null,
          ready: this.options.ready(),
          connected: this.options.connected(),
          pid: process.pid,
          active_tasks: this.options.activeTasks?.() ?? 0,
        },
      }));
      return;
    }

    if (msg.method === localBridgeRequests.inspect.shape.method.value) {
      if (!msg.ownerId || msg.ownerId !== this.options.ownerId()) {
        await sendFrame(localBridgeReply('failure', { id: rpcId, ok: false, code: 'foreign_owner', message: 'Local node belongs to another owner' }));
        return;
      }
      if (!this.options.inspect) {
        await sendFrame(localBridgeReply('failure', { id: rpcId, ok: false, code: 'unsupported', message: 'Local inspect is unavailable on this node' }));
        return;
      }
      try {
        const result = await this.options.inspect({
          ...(msg.logQuery !== undefined ? { logQuery: msg.logQuery } : {}),
        });
        await sendFrame(localBridgeReply('inspect', { id: rpcId, ok: true, result }));
      } catch (error) {
        const code =
          error && typeof error === 'object' && 'error_code' in error && typeof (error as { error_code?: unknown }).error_code === 'string'
            ? (error as { error_code: string }).error_code
            : 'local_inspect_failed';
        await sendFrame(localBridgeReply('failure', {
          id: rpcId,
          ok: false,
          code,
          message: error instanceof Error ? error.message : String(error),
        }));
      }
      return;
    }

    if (msg.method === localBridgeRequests.diagnostics.shape.method.value) {
      if (msg.ownerId !== this.options.ownerId() || msg.nodeId !== this.options.nodeId ||
          msg.pid !== process.pid || !this.options.diagnostics) {
        await sendFrame(localBridgeReply('failure', {id:rpcId, ok:false, code:'unavailable', message:'Diagnostics unavailable'}));
        return;
      }
      await sendFrame(localBridgeReply('diagnostics', {id:rpcId, ok:true, result:this.options.diagnostics()}));
      return;
    }

    if (msg.method === localBridgeRequests.workerSnapshot.shape.method.value) {
      if (!msg.ownerId || msg.ownerId !== this.options.ownerId()) {
        await sendFrame(localBridgeReply('failure', { id: rpcId, ok: false, code: 'foreign_owner', message: 'Local node belongs to another owner' }));
        return;
      }
      if (!this.options.workerSnapshot) {
        await sendFrame(localBridgeReply('failure', { id: rpcId, ok: false, code: 'unsupported', message: 'Worker snapshot is unavailable on this node' }));
        return;
      }
      try {
        const workerRuntimes = await this.options.workerSnapshot();
        await sendFrame(localBridgeReply('workerSnapshot', { id: rpcId, ok: true, result: { worker_runtimes: workerRuntimes } }));
      } catch (error) {
        await sendFrame(localBridgeReply('failure', {
          id: rpcId,
          ok: false,
          code: 'worker_snapshot_failed',
          message: error instanceof Error ? error.message : String(error),
        }));
      }
      return;
    }

    if (msg.method === localBridgeRequests.refreshWorkers.shape.method.value) {
      if (!msg.ownerId || msg.ownerId !== this.options.ownerId()) {
        await sendFrame(localBridgeReply('failure', { id: rpcId, ok: false, code: 'foreign_owner', message: 'Local node belongs to another owner' }));
        return;
      }
      if (!this.options.refreshWorkers) {
        await sendFrame(localBridgeReply('failure', { id: rpcId, ok: false, code: 'unsupported', message: 'Worker refresh is unavailable on this node' }));
        return;
      }
      try {
        const refreshed = await this.options.refreshWorkers();
        const result = Array.isArray(refreshed) ? { worker_runtimes: refreshed } : refreshed;
        await sendFrame(localBridgeReply('refreshWorkers', { id: rpcId, ok: true, result }));
      } catch (error) {
        await sendFrame(localBridgeReply('failure', {
          id: rpcId,
          ok: false,
          code: 'worker_refresh_failed',
          message: error instanceof Error ? error.message : String(error),
        }));
      }
      return;
    }

    if (msg.method === localBridgeRequests.updateRuntimeSettings.shape.method.value) {
      if (!msg.ownerId || msg.ownerId !== this.options.ownerId()) {
        await sendFrame(localBridgeReply('failure', { id: rpcId, ok: false, code: 'foreign_owner', message: 'Local node belongs to another owner' }));
        return;
      }
      if (this.options.updateHolding?.()) {
        await sendFrame(localBridgeReply('failure', { id: rpcId, ok: false, code: 'node_updating', message: 'Node update is currently in progress' }));
        return;
      }
      if (!this.options.updateRuntimeSettings) {
        await sendFrame(localBridgeReply('failure', { id: rpcId, ok: false, code: 'unsupported', message: 'Hot runtime settings update is unavailable on this node' }));
        return;
      }
      try {
        const patch = {
          ...(msg.worker_runtimes !== undefined ? { worker_runtimes: msg.worker_runtimes } : {}),
          ...(msg.tool_approval_model !== undefined ? { tool_approval_model: msg.tool_approval_model } : {}),
          ...(msg.environment !== undefined ? { environment: msg.environment } : {}),
        };
        const result = await this.options.updateRuntimeSettings(patch);
        await sendFrame(localBridgeReply('updateRuntimeSettings', {id:rpcId, ok:true, result}));
      } catch (error) {
        const code =
          error && typeof error === 'object' && 'error_code' in error && typeof (error as { error_code?: unknown }).error_code === 'string'
            ? (error as { error_code: string }).error_code
            : 'runtime_settings_update_failed';
        await sendFrame(localBridgeReply('failure', {
          id: rpcId,
          ok: false,
          code,
          message: error instanceof Error ? error.message : String(error),
        }));
      }
      return;
    }

    if (msg.method === localBridgeRequests.importModels.shape.method.value) {
      if (!msg.ownerId || msg.ownerId !== this.options.ownerId()) {
        await sendFrame(localBridgeReply('failure', { id: rpcId, ok: false, code: 'foreign_owner', message: 'Local node belongs to another owner' }));
        return;
      }
      if (this.options.updateHolding?.()) {
        await sendFrame(localBridgeReply('failure', { id: rpcId, ok: false, code: 'node_busy', message: 'Node update is currently in progress' }));
        return;
      }
      if (!this.options.importModels) {
        await sendFrame(localBridgeReply('failure', { id: rpcId, ok: false, code: 'unsupported', message: 'Hot model import is unavailable on this node' }));
        return;
      }
      try {
        const result = await this.options.importModels({
          providers: msg.providers,
          credentials: msg.credentials,
        });
        await sendFrame(localBridgeReply('importModels', { id: rpcId, ok: true, result }));
      } catch (error) {
        const rawCode =
          error && typeof error === 'object' && 'error_code' in error && typeof (error as { error_code?: unknown }).error_code === 'string'
            ? (error as { error_code: string }).error_code
            : error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
              ? (error as { code: string }).code
              : 'model_import_failed';
        const code = rawCode === 'busy' ? 'node_busy' : rawCode;
        await sendFrame(localBridgeReply('failure', {
          id: rpcId,
          ok: false,
          code,
          message: error instanceof Error ? error.message : String(error),
        }));
      }
      return;
    }

    if (msg.method === localBridgeRequests.syncAgentKnowledge.shape.method.value) {
      if (!msg.ownerId || msg.ownerId !== this.options.ownerId()) {
        await sendFrame(localBridgeReply('failure', { id: rpcId, ok: false, code: 'foreign_owner', message: 'Local node belongs to another owner' }));
        return;
      }
      if (this.options.updateHolding?.()) {
        await sendFrame(localBridgeReply('failure', { id: rpcId, ok: false, code: 'node_busy', message: 'Node update is currently in progress' }));
        return;
      }
      if (!this.options.syncAgentKnowledge) {
        await sendFrame(localBridgeReply('failure', { id: rpcId, ok: false, code: 'unsupported', message: 'Online knowledge sync is unavailable on this node' }));
        return;
      }
      try {
        const result = await this.options.syncAgentKnowledge({
          target_agent_id: msg.target_agent_id,
          custom_knowledge: msg.custom_knowledge,
        });
        await sendFrame(localBridgeReply('syncAgentKnowledge', { id: rpcId, ok: true, result }));
      } catch (error) {
        await sendFrame(localBridgeReply('failure', {
          id: rpcId,
          ok: false,
          code: 'sync_knowledge_failed',
          message: error instanceof Error ? error.message : String(error),
        }));
      }
      return;
    }

    if (msg.method === localBridgeRequests.probeAcpWorker.shape.method.value) {
      if (!msg.ownerId || msg.ownerId !== this.options.ownerId()) {
        await sendFrame(localBridgeReply('failure', { id: rpcId, ok: false, code: 'foreign_owner', message: 'Local node belongs to another owner' }));
        return;
      }
      if (!this.options.probeAcpWorker) {
        await sendFrame(localBridgeReply('failure', { id: rpcId, ok: false, code: 'unsupported', message: 'Custom ACP worker probe is unavailable on this node' }));
        return;
      }
      try {
        const probe = await this.options.probeAcpWorker({
          runtime_id: msg.runtime_id,
          command: msg.command,
          args: msg.args,
          mode: msg.mode,
          env_updates: msg.env_updates,
        });
        await sendFrame(localBridgeReply('probeAcpWorker', { id: rpcId, ok: true, result: { probe } }));
      } catch (error) {
        const code =
          error && typeof error === 'object' && 'error_code' in error && typeof (error as { error_code?: unknown }).error_code === 'string'
            ? (error as { error_code: string }).error_code
            : 'acp_worker_probe_failed';
        await sendFrame(localBridgeReply('failure', {
          id: rpcId,
          ok: false,
          code,
          message: error instanceof Error ? error.message : String(error),
        }));
      }
      return;
    }

    if (msg.method === localBridgeRequests.upsertAcpWorker.shape.method.value) {
      if (!msg.ownerId || msg.ownerId !== this.options.ownerId()) {
        await sendFrame(localBridgeReply('failure', { id: rpcId, ok: false, code: 'foreign_owner', message: 'Local node belongs to another owner' }));
        return;
      }
      if (this.options.updateHolding?.()) {
        await sendFrame(localBridgeReply('failure', { id: rpcId, ok: false, code: 'node_updating', message: 'Node update is currently in progress' }));
        return;
      }
      if (!this.options.upsertAcpWorker) {
        await sendFrame(localBridgeReply('failure', { id: rpcId, ok: false, code: 'unsupported', message: 'Custom ACP worker management is unavailable on this node' }));
        return;
      }
      try {
        const result = await this.options.upsertAcpWorker(msg.runtime_id, {
          display_name: msg.display_name,
          command: msg.command,
          args: msg.args,
          mode: msg.mode,
          env_updates: msg.env_updates,
          enable: msg.enable,
          skip_probe: msg.skip_probe,
          draft_probe_outcome: msg.draft_probe_outcome,
          draft_probe_detail: msg.draft_probe_detail,
        });
        await sendFrame(localBridgeReply('upsertAcpWorker', { id: rpcId, ok: true, result }));
      } catch (error) {
        const code =
          error && typeof error === 'object' && 'error_code' in error && typeof (error as { error_code?: unknown }).error_code === 'string'
            ? (error as { error_code: string }).error_code
            : 'acp_worker_upsert_failed';
        await sendFrame(localBridgeReply('failure', {
          id: rpcId,
          ok: false,
          code,
          message: error instanceof Error ? error.message : String(error),
        }));
      }
      return;
    }

    if (msg.method === localBridgeRequests.deleteAcpWorker.shape.method.value) {
      if (!msg.ownerId || msg.ownerId !== this.options.ownerId()) {
        await sendFrame(localBridgeReply('failure', { id: rpcId, ok: false, code: 'foreign_owner', message: 'Local node belongs to another owner' }));
        return;
      }
      if (this.options.updateHolding?.()) {
        await sendFrame(localBridgeReply('failure', { id: rpcId, ok: false, code: 'node_updating', message: 'Node update is currently in progress' }));
        return;
      }
      if (!this.options.deleteAcpWorker) {
        await sendFrame(localBridgeReply('failure', { id: rpcId, ok: false, code: 'unsupported', message: 'Custom ACP worker management is unavailable on this node' }));
        return;
      }
      try {
        const result = await this.options.deleteAcpWorker(msg.runtime_id);
        await sendFrame(localBridgeReply('deleteAcpWorker', { id: rpcId, ok: true, result }));
      } catch (error) {
        const code =
          error && typeof error === 'object' && 'error_code' in error && typeof (error as { error_code?: unknown }).error_code === 'string'
            ? (error as { error_code: string }).error_code
            : 'acp_worker_delete_failed';
        await sendFrame(localBridgeReply('failure', {
          id: rpcId,
          ok: false,
          code,
          message: error instanceof Error ? error.message : String(error),
        }));
      }
      return;
    }

    const streamCtx: LocalBridgeStreamContext = {
      nodeId: this.options.nodeId,
      ownerId: this.options.ownerId,
      nodeEpoch: this.options.nodeEpoch,
      bindings: this.options.bindings,
      runtime: this.options.runtime,
      work: this.options.work,
      activeObservers,
      activeWorkObservers,
      sendFrame,
      sendChunked,
      isBackpressured,
      rpcId,
    };

    if (msg.method === localBridgeRequests.prepare.shape.method.value) {
      await handleTrajectoryPrepare(msg, streamCtx);
      return;
    }

    if (msg.method === localBridgeRequests.attachmentSources.shape.method.value) {
      await handleTrajectoryAttachmentSources(msg, streamCtx);
      return;
    }

    if (msg.method === localBridgeRequests.request.shape.method.value) {
      await handleTrajectoryRequest(msg, streamCtx);
      return;
    }

    if (msg.method === localBridgeRequests.close.shape.method.value) {
      await handleTrajectoryClose(msg, streamCtx);
      return;
    }

    if (msg.method === localBridgeRequests.workCheck.shape.method.value) {
      await handleWorkCheck(msg, streamCtx);
      return;
    }

    if (msg.method === localBridgeRequests.workPrepare.shape.method.value) {
      await handleWorkPrepare(msg, streamCtx);
      return;
    }

    if (msg.method === localBridgeRequests.workRequest.shape.method.value) {
      await handleWorkRequest(msg, streamCtx);
      return;
    }

    if (msg.method === localBridgeRequests.workClose.shape.method.value) {
      await handleWorkClose(msg, streamCtx);
      return;
    }

    msg satisfies never;
  }
}
