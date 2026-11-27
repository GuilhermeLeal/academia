import { acknowledgeBootstrapGroup, completeBootstrap, retainBootstrapGuard } from './bootstrap.ts';
import { acknowledgeGroup, applyPulledChanges, checkpoints, findSessionId, pendingChanges, readLocalRow } from './local.ts';
import { compareRevisions, isRemoteConflict, orderedGroups, overlappedCheckpoint, parentOf, pushOrder, scopeOf } from './model.ts';

import type { IncrementalSyncRemote, PendingChange, SyncMutation, SyncRow, SyncRunResult, SyncTable } from './model.ts';
import type { WorkoutDatabase } from '../../features/workouts/repository.ts';
import type { SyncSnapshot } from '../initial-sync/model.ts';

async function collectPushGroups(local: WorkoutDatabase, remote: IncrementalSyncRemote) {
  type Draft = SyncMutation & { change: PendingChange; parent: string | null; session: string | null };
  const drafts: Draft[] = [];
  await local.transaction(async (tx) => {
    for (const change of await pendingChanges(tx)) {
      const { table, entityId: id, operation } = change;
      const row = operation === 'upsert' ? await readLocalRow(tx, table, id) : null;
      if (operation === 'upsert' && !row) throw new Error('Registro pendente não encontrado no snapshot local.');
      const parent = change.parentId ?? parentOf(table, row);
      const session = table === 'session_sets' && parent ? await findSessionId(tx, parent) : null;
      drafts.push({ table, id, row, change, parent, session });
    }
  });

  const entries = [];
  const sessions = new Map(drafts.flatMap(({ table, id, parent }) =>
    table === 'session_exercises' && parent ? [[id, parent] as const] : []));
  for (const { table, id, row, change, parent, session } of drafts) {
    const isChild = table === 'workout_exercises' || table === 'session_exercises' || table === 'session_sets';
    // An already-queued v7 deletion has no local parent metadata to read.
    const resolvedParent = parent ?? (isChild ? parentOf(table, await remote.getRow(table, id)) : null);
    let resolvedSession = session;
    if (table === 'session_sets' && resolvedParent && !resolvedSession) {
      resolvedSession = sessions.get(resolvedParent) ??
        parentOf('session_exercises', await remote.getRow('session_exercises', resolvedParent));
      if (resolvedSession) sessions.set(resolvedParent, resolvedSession);
    }
    entries.push({ table, id, row, change, scope: scopeOf(table, id, resolvedParent, resolvedSession) });
  }
  return orderedGroups(entries, 'push');
}

export function createIncrementalSync(local: WorkoutDatabase, remote: IncrementalSyncRemote) {
  let running: Promise<SyncRunResult> | null = null;

  async function execute(): Promise<SyncRunResult> {
    await remote.assertIdentity();
    let pushed = 0;
    let pushConflicts = 0;
    for (const [, group] of await collectPushGroups(local, remote)) {
      await remote.assertIdentity();
      const hasBootstrap = group.some(({ change }) => change.bootstrapVersion !== null);
      const isCandidate = (entry: typeof group[number]): entry is typeof entry & { row: SyncRow<SyncTable> } =>
        hasBootstrap && entry.row !== null && (entry.change.bootstrapVersion !== null || !entry.change.confirmed);
      const candidates = group.filter(isCandidate);
      const regular = group.filter((entry) => !isCandidate(entry));
      const mutation = ({ table, id, row }: SyncMutation) => ({ table, id, row });
      try {
        if (candidates.length) {
          await retainBootstrapGuard(local, candidates);
          const receipts = await remote.writeBootstrapGroup(
            candidates.map((entry) => ({ ...mutation(entry), known_deleted: Boolean(entry.change.knownDeleted) })),
            regular.map(mutation),
          );
          await remote.assertIdentity();
          await acknowledgeBootstrapGroup(local, candidates, regular.map(({ change }) => change), receipts);
        } else {
          const receipts = await remote.writeGroup(regular.map(mutation));
          await acknowledgeGroup(local, regular.map(({ change }) => change), receipts);
        }
      } catch (error) {
        if (!isRemoteConflict(error)) throw error;
        await remote.assertIdentity();
        pushConflicts += 1;
        continue;
      }
      pushed += group.length;
    }

    const current = await checkpoints(local);
    const batches = {} as SyncSnapshot;
    const next = { ...current };
    for (const table of pushOrder) {
      const rows = await remote.changes(table, current[table]);
      Object.assign(batches, { [table]: rows });
      const latest = rows.reduce((value, row) => (
        compareRevisions(row.updated_at, value) > 0 ? row.updated_at : value
      ), current[table]);
      next[table] = overlappedCheckpoint(latest);
    }
    await remote.assertIdentity();
    const result = await applyPulledChanges(local, batches, next);
    await remote.assertIdentity();
    await completeBootstrap(local);
    return { pushed, pulled: result.applied, conflicts: pushConflicts + result.conflicts };
  }

  return {
    run(): Promise<SyncRunResult> {
      if (!running) running = execute().finally(() => { running = null; });
      return running;
    },
  };
}
