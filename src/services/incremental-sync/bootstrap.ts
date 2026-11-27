import { acknowledgeChanges, rememberRevision, removePendingGeneration } from './local.ts';
import { overlappedCheckpoint } from './model.ts';
import { syncBootstrapVersion } from '../../db/migrations/009-sync-bootstrap.ts';

import type { BootstrapReceipt, PendingChange, SyncRow, SyncTable } from './model.ts';
import type { WorkoutDatabase, WorkoutTransaction } from '../../features/workouts/repository.ts';

type Candidate = { change: PendingChange; row: SyncRow<SyncTable> };

function sameDomainRow(candidate: Candidate, receipt: BootstrapReceipt): boolean {
  if (candidate.change.table !== receipt.table || receipt.row.deleted_at !== null) return false;
  const remote: Record<string, unknown> = receipt.row;
  return Object.entries(candidate.row).every(([key, value]) => {
    if (key === 'updated_at' || (key === 'created_at' &&
      ['workout_sessions', 'session_exercises', 'session_sets'].includes(receipt.table))) return true;
    const other = remote[key];
    if (key.endsWith('_at') && typeof value === 'string' && typeof other === 'string') {
      return Date.parse(value) === Date.parse(other);
    }
    return value === other;
  });
}

async function requireProjection(tx: WorkoutTransaction, receipt: BootstrapReceipt): Promise<void> {
  // A previous cursor (or a recorded tombstone) may predate this import. Feed
  // the authoritative revision back through the normal pull and cascade guards.
  await tx.runAsync('DELETE FROM sync_entity_state WHERE user_id = ? AND table_name = ? AND entity_id = ?',
    tx.userId, receipt.table, receipt.row.id);
  const since = overlappedCheckpoint(receipt.row.updated_at);
  await tx.runAsync(`UPDATE sync_checkpoints SET cursor_updated_at = ?
    WHERE user_id = ? AND table_name = ? AND cursor_updated_at > ?`,
  since, tx.userId, receipt.table, since);
}

export async function retainBootstrapGuard(db: WorkoutDatabase, candidates: Candidate[]): Promise<void> {
  const promoted = candidates.filter(({ change }) => change.bootstrapVersion === null);
  if (!promoted.length) return;
  await db.transaction(async (tx) => {
    for (const { change } of promoted) {
      await tx.runAsync(`UPDATE sync_changes SET bootstrap_version = ?
        WHERE user_id = ? AND table_name = ? AND entity_id = ? AND operation = 'upsert'`,
      syncBootstrapVersion, tx.userId, change.table, change.entityId);
    }
  });
}

export async function acknowledgeBootstrapGroup(
  db: WorkoutDatabase, candidates: Candidate[], changes: PendingChange[],
  receipts: { bootstrap: BootstrapReceipt[]; changes: (SyncRow<SyncTable> | null)[] },
): Promise<void> {
  await db.transaction(async (tx) => {
    await acknowledgeChanges(tx, changes, receipts.changes);
    for (const [index, candidate] of candidates.entries()) {
      const { change, row } = candidate;
      const receipt = receipts.bootstrap[index]!;
      // A newer edit survives with insert-only protection on the next run.
      if (!await removePendingGeneration(tx, change)) continue;
      if (sameDomainRow(candidate, receipt)) {
        await rememberRevision(tx, change.table, receipt.row);
        continue;
      }
      await tx.runAsync(`INSERT INTO sync_bootstrap_preserved
        (user_id, version, table_name, entity_id, local_row, remote_table, remote_entity_id,
         remote_row, remote_deleted, preserved_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
      tx.userId, syncBootstrapVersion, change.table, change.entityId,
      JSON.stringify(row), receipt.table, receipt.row.id, JSON.stringify(receipt.row), receipt.row.deleted_at ? 1 : 0);
      await requireProjection(tx, receipt);
    }
  });
}

export async function completeBootstrap(db: WorkoutDatabase): Promise<void> {
  const phase = await db.getFirstAsync<{ completedAt: string | null }>(
    'SELECT completed_at AS completedAt FROM sync_bootstrap_runs WHERE user_id = ? AND version = ?',
    db.userId, syncBootstrapVersion,
  );
  if (phase?.completedAt) return;
  // Empty installations have no legacy inventory and receive their marker
  // only after a successful pull. Upgrades must have no unconfirmed candidates.
  await db.runAsync(`INSERT INTO sync_bootstrap_runs(user_id, version, completed_at)
    SELECT ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE NOT EXISTS (
      SELECT 1 FROM sync_changes WHERE user_id = ? AND bootstrap_version = ?
    ) AND NOT EXISTS (
      SELECT 1 FROM sync_bootstrap_preserved WHERE user_id = ? AND version = ? AND projected_at IS NULL
    ) ON CONFLICT(user_id, version) DO UPDATE SET completed_at = excluded.completed_at
      WHERE sync_bootstrap_runs.completed_at IS NULL`,
  db.userId, syncBootstrapVersion, db.userId, syncBootstrapVersion, db.userId, syncBootstrapVersion);
}
