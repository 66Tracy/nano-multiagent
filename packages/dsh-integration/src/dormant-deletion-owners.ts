import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

export interface DormantDeletionOwnersReconcileResult {
  removed: string[];
  retainedPurged: string[];
}

interface StoredDeletionOwnerRecord {
  revision?: number;
  sessionIds?: unknown;
  purged?: unknown;
}

/**
 * Reconcile orphan DSH `nano_agent_deletion/owners` records directly on disk without waking a dormant DSH process.
 *
 * Only removes records absent from `knownDeletionAgentIds` when the stored record is explicitly
 * pre-purge (`purged === false`) or when a legacy record lacks `purged` and the caller proves no
 * runtime purge or inbox tombstone occurred (`canForceUnpurged(agentId) === true`).
 *
 * Args:
 *   dshHome: DSH home directory (e.g. `~/.nanoassistant/.dsh-runtime/ordinary`).
 *   knownDeletionAgentIds: Agent IDs that still have a blocking deletion on IM.
 *   canForceUnpurged: Optional predicate proving a legacy record without `purged` never purged data.
 *
 * Returns:
 *   Lists of removed unpurged orphan agent IDs and retained purged agent IDs.
 */
export async function reconcileDormantDeletionOwners(
  dshHome: string,
  knownDeletionAgentIds: ReadonlySet<string>,
  canForceUnpurged?: (agentId: string) => boolean,
): Promise<DormantDeletionOwnersReconcileResult> {
  const ownersDir = join(dshHome, 'storages', 'nano_agent_deletion', 'owners');
  const removed: string[] = [];
  const retainedPurged: string[] = [];
  let dirEntries;
  try {
    dirEntries = await readdir(ownersDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { removed, retainedPurged };
    }
    throw error;
  }

  for (const entry of dirEntries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const agentId = entry.name.slice(0, -'.json'.length);
    if (!agentId || knownDeletionAgentIds.has(agentId)) continue;
    const filePath = join(ownersDir, entry.name);
    let parsed: { version?: unknown; record?: StoredDeletionOwnerRecord } | undefined;
    try {
      parsed = JSON.parse(await readFile(filePath, 'utf8')) as { version?: unknown; record?: StoredDeletionOwnerRecord };
    } catch {
      continue;
    }
    if (!parsed || parsed.version !== 1 || !parsed.record || typeof parsed.record !== 'object') {
      continue;
    }
    const purged = parsed.record.purged;
    const safeToRemove =
      purged === false || (purged === undefined && canForceUnpurged?.(agentId) === true);
    if (!safeToRemove) {
      retainedPurged.push(agentId);
      continue;
    }
    await rm(filePath, { force: true });
    removed.push(agentId);
  }
  return { removed, retainedPurged };
}
