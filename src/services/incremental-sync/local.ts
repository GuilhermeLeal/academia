import { compareRevisions, epochCheckpoint, orderedGroups, parentOf, pushOrder, scopeOf } from './model.ts';

import type { PendingChange, SyncMutation, SyncRow, SyncTable } from './model.ts';
import type { WorkoutDatabase, WorkoutTransaction } from '../../features/workouts/repository.ts';
import type { SyncSnapshot } from '../initial-sync/model.ts';
import type { SQLiteBindValue } from 'expo-sqlite';

export async function pendingChanges(db: WorkoutTransaction): Promise<PendingChange[]> {
  return db.getAllAsync<PendingChange>(
    `SELECT queue.user_id AS userId, queue.table_name AS "table", queue.entity_id AS entityId, queue.operation,
       queue.generation, queue.parent_id AS parentId,
       coalesce(queue.bootstrap_version, (
         SELECT saved.version FROM sync_bootstrap_preserved AS saved
         WHERE saved.user_id = queue.user_id AND saved.table_name = queue.table_name AND saved.entity_id = queue.entity_id
           AND (saved.projected_at IS NULL OR saved.remote_deleted = 1)
         LIMIT 1
       )) AS bootstrapVersion,
       EXISTS (SELECT 1 FROM sync_entity_state AS known
         WHERE known.user_id = queue.user_id AND known.table_name = queue.table_name AND known.entity_id = queue.entity_id
           AND known.is_deleted = 0) AS confirmed,
       EXISTS (SELECT 1 FROM sync_entity_state AS known
         WHERE known.user_id = queue.user_id AND known.table_name = queue.table_name AND known.entity_id = queue.entity_id
           AND known.is_deleted = 1
         UNION ALL
         SELECT 1 FROM sync_bootstrap_preserved AS saved
         WHERE saved.user_id = queue.user_id AND saved.table_name = queue.table_name AND saved.entity_id = queue.entity_id
           AND saved.remote_deleted = 1) AS knownDeleted
     FROM sync_changes AS queue WHERE queue.user_id = ? ORDER BY queue.changed_at, queue.entity_id`, db.userId,
  );
}

export async function findSessionId(db: WorkoutTransaction, exerciseId: string): Promise<string | null> {
  const row = await db.getFirstAsync<{ id: string | null }>(`
    SELECT session_id AS id FROM session_exercises WHERE id = ? AND user_id = ?
    UNION ALL SELECT parent_id FROM sync_changes
      WHERE entity_id = ? AND user_id = ? AND table_name = 'session_exercises'
    LIMIT 1`, exerciseId, db.userId, exerciseId, db.userId);
  return row?.id ?? null;
}

export async function readLocalRow<T extends SyncTable>(
  db: WorkoutTransaction, table: T, id: string,
): Promise<SyncRow<T> | null> {
  let row: Record<string, unknown> | null;
  switch (table) {
    case 'exercises':
      row = await db.getFirstAsync(`SELECT id, user_id, name, normalized_name, muscle_group, equipment,
        image_uri, is_custom, created_at, updated_at, NULL AS deleted_at
        FROM exercises WHERE id = ? AND user_id = ? AND is_custom = 1`, id, db.userId);
      break;
    case 'workouts':
      row = await db.getFirstAsync(`SELECT id, user_id, name, description, created_at, updated_at,
        NULL AS deleted_at FROM workouts WHERE id = ? AND user_id = ?`, id, db.userId);
      break;
    case 'workout_exercises':
      row = await db.getFirstAsync(`SELECT id, user_id, workout_id, exercise_id, position, sets,
        reps_min, reps_max, rest_seconds, created_at, updated_at, NULL AS deleted_at
        FROM workout_exercises WHERE id = ? AND user_id = ?`, id, db.userId);
      break;
    case 'workout_sessions':
      row = await db.getFirstAsync(`SELECT id, user_id, workout_id, workout_name, started_at, finished_at,
        status, started_at AS created_at, coalesce(finished_at, started_at) AS updated_at, NULL AS deleted_at
        FROM workout_sessions WHERE id = ? AND user_id = ?`, id, db.userId);
      break;
    case 'session_exercises':
      row = await db.getFirstAsync(`SELECT se.id, se.user_id, se.session_id, se.exercise_id, se.exercise_name,
        se.position, se.planned_sets, se.planned_reps_min, se.planned_reps_max, se.planned_rest_seconds,
        ws.started_at AS created_at, coalesce(ws.finished_at, ws.started_at) AS updated_at, NULL AS deleted_at
        FROM session_exercises se JOIN workout_sessions ws ON ws.id = se.session_id AND ws.user_id = se.user_id
        WHERE se.id = ? AND se.user_id = ?`, id, db.userId);
      break;
    case 'session_sets':
      row = await db.getFirstAsync(`SELECT ss.id, ss.user_id, ss.session_exercise_id, ss.set_number,
        ss.weight, ss.reps, ss.completed, ws.started_at AS created_at,
        coalesce(ws.finished_at, ws.started_at) AS updated_at, NULL AS deleted_at
        FROM session_sets ss JOIN session_exercises se ON se.id = ss.session_exercise_id AND se.user_id = ss.user_id
        JOIN workout_sessions ws ON ws.id = se.session_id AND ws.user_id = se.user_id
        WHERE ss.id = ? AND ss.user_id = ?`, id, db.userId);
      break;
  }
  if (!row) return null;
  if ('is_custom' in row) row.is_custom = row.is_custom === 1;
  if ('completed' in row) row.completed = row.completed === 1;
  return row as SyncRow<T>;
}

export async function acknowledgeGroup(
  db: WorkoutDatabase, changes: PendingChange[], receipts: (SyncRow<SyncTable> | null)[],
): Promise<void> {
  await db.transaction((tx) => acknowledgeChanges(tx, changes, receipts));
}

export async function removePendingGeneration(tx: WorkoutTransaction, change: PendingChange): Promise<boolean> {
  const result = await tx.runAsync(`DELETE FROM sync_changes
    WHERE user_id = ? AND table_name = ? AND entity_id = ? AND generation = ?`,
  tx.userId, change.table, change.entityId, change.generation);
  return result.changes > 0;
}

export async function acknowledgeChanges(
  tx: WorkoutTransaction, changes: PendingChange[], receipts: (SyncRow<SyncTable> | null)[],
): Promise<void> {
  for (const [index, change] of changes.entries()) {
    const receipt = receipts[index];
    if (receipt) await rememberRevision(tx, change.table, receipt);
    await removePendingGeneration(tx, change);
  }
}

export async function rememberRevision(tx: WorkoutTransaction, table: SyncTable, row: SyncRow<SyncTable>): Promise<void> {
  await tx.runAsync(`INSERT INTO sync_entity_state
    (user_id, table_name, entity_id, remote_updated_at, is_deleted) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(user_id, table_name, entity_id) DO UPDATE SET
      remote_updated_at = excluded.remote_updated_at, is_deleted = excluded.is_deleted`,
  tx.userId, table, row.id, row.updated_at, row.deleted_at ? 1 : 0);
}

export async function checkpoints(db: WorkoutTransaction): Promise<Record<SyncTable, string>> {
  const rows = await db.getAllAsync<{ tableName: SyncTable; cursor: string }>(
    'SELECT table_name AS tableName, cursor_updated_at AS cursor FROM sync_checkpoints WHERE user_id = ?', db.userId,
  );
  return Object.fromEntries(pushOrder.map((table) => [table,
    rows.find((row) => row.tableName === table)?.cursor ?? epochCheckpoint,
  ])) as Record<SyncTable, string>;
}

function values(row: Record<string, unknown>, columns: readonly string[]): SQLiteBindValue[] {
  return columns.map((column) => {
    const value = row[column];
    if (typeof value === 'boolean') return Number(value);
    return value as SQLiteBindValue;
  });
}

const localColumns = {
  exercises: ['id', 'user_id', 'name', 'normalized_name', 'muscle_group', 'equipment', 'image_uri', 'is_custom', 'created_at', 'updated_at'],
  workouts: ['id', 'user_id', 'name', 'description', 'created_at', 'updated_at'],
  workout_exercises: ['id', 'user_id', 'workout_id', 'exercise_id', 'position', 'sets', 'reps_min', 'reps_max', 'rest_seconds', 'created_at', 'updated_at'],
  workout_sessions: ['id', 'user_id', 'workout_id', 'workout_name', 'started_at', 'finished_at', 'status'],
  session_exercises: ['id', 'user_id', 'session_id', 'exercise_id', 'exercise_name', 'position', 'planned_sets', 'planned_reps_min', 'planned_reps_max', 'planned_rest_seconds'],
  session_sets: ['id', 'user_id', 'session_exercise_id', 'set_number', 'weight', 'reps', 'completed'],
} as const satisfies Record<SyncTable, readonly string[]>;

class PullConflict extends Error {}

type PullEntry = SyncMutation & { scope: string; remote: SyncRow<SyncTable> };

async function localPendingScopes(tx: WorkoutTransaction): Promise<Set<string>> {
  const scopes = new Set<string>();
  for (const change of await pendingChanges(tx)) {
    // A pre-v8 tombstone might have no parent available in SQLite.
    scopes.add(`${change.table}:${change.entityId}`);
    const parent = change.parentId ?? (change.operation === 'upsert'
      ? parentOf(change.table, await readLocalRow(tx, change.table, change.entityId)) : null);
    const session = change.table === 'session_sets' && parent ? await findSessionId(tx, parent) : null;
    scopes.add(scopeOf(change.table, change.entityId, parent, session));
  }
  return scopes;
}

async function affectedScopes(tx: WorkoutTransaction, table: SyncTable, id: string): Promise<string[]> {
  if (table === 'workouts') {
    const rows = await tx.getAllAsync<{ id: string }>(
      'SELECT id FROM workout_sessions WHERE workout_id = ? AND user_id = ?', id, tx.userId,
    );
    return rows.map((row) => `workout_sessions:${row.id}`);
  }
  if (table !== 'exercises') return [];
  const rows = await tx.getAllAsync<{ table: string; id: string }>(`
    SELECT 'workouts' AS "table", workout_id AS id FROM workout_exercises WHERE exercise_id = ? AND user_id = ?
    UNION SELECT 'workout_sessions', session_id FROM session_exercises WHERE exercise_id = ? AND user_id = ?
  `, id, tx.userId, id, tx.userId);
  return rows.map((row) => `${row.table}:${row.id}`);
}

async function refIsDeleted(tx: WorkoutTransaction, table: 'exercises' | 'workouts', id: string | null): Promise<boolean> {
  return id !== null && Boolean(await tx.getFirstAsync(`
    SELECT 1 AS found FROM sync_entity_state WHERE user_id = ? AND table_name = ? AND entity_id = ? AND is_deleted = 1
    AND NOT EXISTS (SELECT 1 FROM ${table} WHERE id = ?)`, tx.userId, table, id, id));
}

async function applyLive(tx: WorkoutTransaction, table: SyncTable, row: SyncRow<SyncTable>): Promise<void> {
  if (table === 'workout_exercises') {
    const exerciseId = (row as SyncRow<'workout_exercises'>).exercise_id;
    if (await refIsDeleted(tx, 'exercises', exerciseId)) throw new PullConflict('Exercício do treino foi excluído.');
  }
  if (table === 'workout_sessions') {
    const session = row as SyncRow<'workout_sessions'>;
    if (await refIsDeleted(tx, 'workouts', session.workout_id)) row = { ...session, workout_id: null };
  }
  if (table === 'session_exercises') {
    const exercise = row as SyncRow<'session_exercises'>;
    if (await refIsDeleted(tx, 'exercises', exercise.exercise_id)) row = { ...exercise, exercise_id: null };
  }
  const columns: readonly string[] = localColumns[table];
  const updates = columns.filter((column) => column !== 'id' && column !== 'user_id')
    .map((column) => `${column} = excluded.${column}`).join(', ');
  const result = await tx.runAsync(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})
    ON CONFLICT(id) DO UPDATE SET ${updates} WHERE ${table}.user_id = excluded.user_id`,
  values(row as unknown as Record<string, unknown>, columns));
  if (result.changes !== 1) throw new PullConflict('UUID local pertence a outro proprietário.');
}

async function applyDeleted(tx: WorkoutTransaction, table: SyncTable, row: SyncRow<SyncTable>): Promise<void> {
  if (table === 'exercises') {
    await tx.runAsync('DELETE FROM workout_exercises WHERE user_id = ? AND exercise_id = ?', tx.userId, row.id);
  }
  await tx.runAsync(`DELETE FROM ${table} WHERE id = ? AND user_id = ?`, row.id, tx.userId);
}

async function applyGroup(tx: WorkoutTransaction, entries: PullEntry[]): Promise<void> {
  for (const { table, remote, row } of entries) {
    const owner = await tx.getFirstAsync<{ userId: string | null }>(
      `SELECT user_id AS userId FROM ${table} WHERE id = ?`, remote.id,
    );
    if (owner && owner.userId !== tx.userId) throw new PullConflict('UUID local pertence a outro proprietário.');
    if (!row) await applyDeleted(tx, table, remote);
  }
  const workoutEntries = entries.filter((entry) => entry.row && entry.table === 'workout_exercises');
  if (workoutEntries.length) {
    const workoutId = (workoutEntries[0]!.row as SyncRow<'workout_exercises'>).workout_id;
    const largest = await tx.getFirstAsync<{ position: number }>(
      'SELECT coalesce(max(position), 0) AS position FROM workout_exercises WHERE workout_id = ? AND user_id = ?',
      workoutId, tx.userId,
    );
    const offset = Math.max(largest?.position ?? 0, ...workoutEntries.map(
      ({ row }) => (row as SyncRow<'workout_exercises'>).position,
    )) + 1;
    for (const entry of workoutEntries) {
      await tx.runAsync('UPDATE workout_exercises SET position = position + ? WHERE id = ? AND user_id = ?',
        offset, entry.id, tx.userId);
    }
  }
  for (const { table, row, remote } of entries) {
    if (row) await applyLive(tx, table, row);
    await rememberRevision(tx, table, remote);
  }
}

function isPullConflict(error: unknown): boolean {
  return error instanceof PullConflict || (error instanceof Error &&
    /(?:UNIQUE|FOREIGN KEY|CHECK) constraint failed|SQLITE_CONSTRAINT_(?:UNIQUE|FOREIGNKEY|CHECK)/i.test(error.message));
}

export async function applyPulledChanges(
  db: WorkoutDatabase,
  batches: SyncSnapshot,
  nextCheckpoints: Record<SyncTable, string>,
): Promise<{ applied: number; conflicts: number }> {
  let applied = 0;
  let conflicts = 0;
  await db.transaction(async (tx) => {
    await tx.runAsync('INSERT OR IGNORE INTO sync_suppression(user_id) VALUES (?)', tx.userId);
    try {
      const pending = await localPendingScopes(tx);
      const deferred = new Set<SyncTable>();
      const entries: PullEntry[] = [];
      const reconciliation = new Set((await tx.getAllAsync<{ key: string }>(`
        SELECT DISTINCT remote_table || ':' || remote_entity_id AS key FROM sync_bootstrap_preserved
        WHERE user_id = ? AND projected_at IS NULL`, tx.userId)).map(({ key }) => key));
      const sessionIds = new Map(batches.session_exercises.map((row) => [row.id, row.session_id]));
      for (const table of pushOrder) {
        for (const remote of batches[table]) {
          if (remote.user_id !== tx.userId) throw new Error('Pull retornou dados de outra conta.');
          const known = await tx.getFirstAsync<{ updatedAt: string }>(`SELECT remote_updated_at AS updatedAt
            FROM sync_entity_state WHERE user_id = ? AND table_name = ? AND entity_id = ?`, tx.userId, table, remote.id);
          const order = known ? compareRevisions(known.updatedAt, remote.updated_at) : -1;
          if (order > 0 || (order === 0 && !reconciliation.has(`${table}:${remote.id}`))) continue;
          const parent = parentOf(table, remote);
          const session = table === 'session_sets' && parent ? sessionIds.get(parent) ?? await findSessionId(tx, parent) : null;
          entries.push({ table, id: remote.id, row: remote.deleted_at ? null : remote, remote,
            scope: scopeOf(table, remote.id, parent, session) });
        }
      }
      for (const [scope, group] of orderedGroups(entries, 'pull')) {
        await tx.runAsync('SAVEPOINT sync_group');
        try {
          if (pending.has(scope) || group.some(({ table, id }) => pending.has(`${table}:${id}`))) {
            throw new PullConflict('Grupo tem mudanças locais pendentes.');
          }
          for (const { table, id, row } of group) {
            if (!row && (await affectedScopes(tx, table, id)).some((key) => pending.has(key))) {
              throw new PullConflict('A exclusão afeta mudanças locais pendentes.');
            }
          }
          await applyGroup(tx, group);
          for (const { table, id } of group) {
            if (!reconciliation.has(`${table}:${id}`)) continue;
            await tx.runAsync(`UPDATE sync_bootstrap_preserved SET projected_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
              WHERE user_id = ? AND remote_table = ? AND remote_entity_id = ? AND projected_at IS NULL`,
            tx.userId, table, id);
          }
          applied += group.length;
        } catch (error) {
          await tx.runAsync('ROLLBACK TO sync_group');
          if (!isPullConflict(error)) throw error;
          for (const entry of group) deferred.add(entry.table);
          conflicts += 1;
        } finally {
          await tx.runAsync('RELEASE sync_group');
        }
      }
      for (const table of pushOrder) {
        if (deferred.has(table)) continue;
        await tx.runAsync(`INSERT INTO sync_checkpoints(user_id, table_name, cursor_updated_at)
          VALUES (?, ?, ?) ON CONFLICT(user_id, table_name) DO UPDATE SET cursor_updated_at = excluded.cursor_updated_at`,
        tx.userId, table, nextCheckpoints[table]);
      }
    } finally {
      await tx.runAsync('DELETE FROM sync_suppression WHERE user_id = ?', tx.userId);
    }
  });
  return { applied, conflicts };
}
