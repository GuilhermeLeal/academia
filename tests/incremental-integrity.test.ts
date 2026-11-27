import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { ACCOUNT_A, ACCOUNT_B, initialSyncCloud } from './helpers/initialSyncCloud.ts';
import { adapt } from './helpers/sqlite.ts';
import { initializeDatabase } from '../src/db/migrations.ts';
import { createCustomExercise } from '../src/features/exercises/repository.ts';
import { addExtraSet, finishWorkoutSession, getSession, startWorkoutSession, updateSessionSet } from '../src/features/workout-session/repository.ts';
import { createWorkout, getWorkout, updateWorkout } from '../src/features/workouts/repository.ts';
import { applyPulledChanges, checkpoints } from '../src/services/incremental-sync/local.ts';
import { createIncrementalSync } from '../src/services/incremental-sync/service.ts';
import { emptySnapshot } from '../src/services/initial-sync/model.ts';

import type { WorkoutDatabase } from '../src/features/workouts/repository.ts';
import type { UserId } from '../src/types/identity.ts';

async function fixture() {
  const cloud = await initialSyncCloud();
  const left = new DatabaseSync(':memory:');
  const right = new DatabaseSync(':memory:');
  const a = adapt(left, ACCOUNT_A as UserId);
  const b = adapt(right, ACCOUNT_A as UserId);
  await initializeDatabase(a);
  await initializeDatabase(b);
  const remote = await cloud.connectIncremental();
  return {
    a, b, cloud, remote, left,
    sync: (db: WorkoutDatabase) => createIncrementalSync(db, remote).run(),
    async close() { remote.dispose?.(); left.close(); right.close(); await cloud.db.close(); },
  };
}

async function exercises(local: WorkoutDatabase) {
  return Promise.all(['Remada', 'Supino', 'Agachamento'].map(async (name) => (
    await createCustomExercise(local, { name, muscleGroup: 'Teste', equipment: '' })
  ).id));
}

function workout(ids: string[], name = 'Rotina') {
  return { name, description: '', exercises: ids.map((exerciseId) => ({ exerciseId, sets: 1, repsMin: 8, repsMax: 12, restSeconds: 0 })) };
}

test('SQLite v7 upgrade preserves pending generations and records the parent of later tombstones', async () => {
  const database = new DatabaseSync(':memory:');
  const local = adapt(database, ACCOUNT_A as UserId);
  try {
    await assert.rejects(initializeDatabase({
      ...local,
      async execAsync(sql) {
        if (sql.startsWith('ALTER TABLE sync_changes ADD COLUMN parent_id')) throw new Error('fixture SQLite v7');
        await local.execAsync(sql);
      },
    }), /fixture SQLite v7/);
    assert.equal(database.prepare('PRAGMA user_version').get()?.user_version, 7);
    const ids = await exercises(local);
    const id = await createWorkout(local, workout(ids.slice(0, 2)));
    await updateWorkout(local, id, workout(ids.slice(0, 2), 'Versão pendente'));
    const readGenerations = () => local.getAllAsync('SELECT table_name, entity_id, generation FROM sync_changes ORDER BY entity_id');
    const generations = await readGenerations();
    await initializeDatabase(local);
    assert.equal(database.prepare('PRAGMA user_version').get()?.user_version, 9);
    assert.deepEqual(await readGenerations(), generations);
    await updateWorkout(local, id, workout(ids.slice(1, 2)));
    const deleted = await local.getAllAsync<{ parent_id: string }>("SELECT parent_id FROM sync_changes WHERE operation = 'delete'");
    assert.deepEqual(deleted.map((row) => row.parent_id), [id]);
  } finally { database.close(); }
});

for (const [name, initial, final] of [
  ['reorder', [0, 1], [1, 0]],
  ['replace at the same position', [0, 1], [2, 1]],
  ['delete and reorder', [0, 1, 2], [2, 1]],
] as const) {
  test(`PostgreSQL and SQLite: ${name} preserves retained UUIDs and propagates to the second device`, async () => {
    const f = await fixture();
    try {
      const ids = await exercises(f.a);
      const id = await createWorkout(f.a, workout(initial.map((index) => ids[index]!)));
      await f.sync(f.a);
      await f.sync(f.b);
      const original = await getWorkout(f.b, id);
      assert(original);
      const finalIds = final.map((index) => ids[index]!);
      await updateWorkout(f.a, id, workout(finalIds));
      await f.sync(f.a);
      await f.sync(f.b);
      const received = await getWorkout(f.b, id);
      assert.deepEqual(received?.exercises.map((item) => item.exerciseId), finalIds);
      const previousIds = new Map(original.exercises.map((entry) => [entry.exerciseId, entry.id]));
      for (const item of received?.exercises ?? []) {
        const previousId = previousIds.get(item.exerciseId);
        if (previousId) assert.equal(item.id, previousId);
      }
    } finally { await f.close(); }
  });
}

test('PostgreSQL: concurrent active sessions keep the losing session and allow independent writes', async () => {
  const f = await fixture();
  try {
    const ids = await exercises(f.a);
    const id = await createWorkout(f.a, workout(ids.slice(0, 1)));
    await f.sync(f.a);
    await f.sync(f.b);
    const remoteSession = await startWorkoutSession(f.a, id);
    const localSession = await startWorkoutSession(f.b, id);
    await f.sync(f.a);
    const unrelated = await createWorkout(f.b, workout([], 'Independente'));
    const result = await f.sync(f.b);
    assert(result.conflicts > 0);
    assert.equal((await getSession(f.b, localSession))?.status, 'active');
    assert.equal(await getSession(f.b, remoteSession), null);
    assert.equal((await f.cloud.db.query('SELECT id FROM workouts WHERE id = $1', [unrelated])).rows.length, 1);
    assert.equal((await f.cloud.db.query('SELECT id FROM workout_sessions WHERE id = $1', [localSession])).rows.length, 0);
    await finishWorkoutSession(f.b, localSession, true);
    await f.sync(f.b);
    assert.equal((await getSession(f.b, remoteSession))?.status, 'active');
  } finally { await f.close(); }
});

test('PostgreSQL: a lost commit response preserves the whole outbox group and retry keeps revisions and UUIDs', async () => {
  const f = await fixture();
  try {
    const ids = await exercises(f.a);
    const id = await createWorkout(f.a, workout(ids.slice(0, 2)));
    await f.sync(f.a);
    await f.sync(f.b);
    await updateWorkout(f.a, id, workout([ids[2]!, ids[1]!], 'Primeira substituição'));
    // A v7 delete has no cached parent. The adapter must recover it before grouping.
    await f.a.runAsync("UPDATE sync_changes SET parent_id = NULL WHERE operation = 'delete'");
    const pendingBefore = await f.a.getAllAsync('SELECT * FROM sync_changes ORDER BY entity_id');
    const interrupted = {
      ...f.remote,
      async writeGroup(mutations: Parameters<typeof f.remote.writeGroup>[0]) {
        await f.remote.writeGroup(mutations);
        throw new Error('commit response lost');
      },
    };
    await assert.rejects(createIncrementalSync(f.a, interrupted).run(), /commit response lost/);
    assert.deepEqual(await f.a.getAllAsync('SELECT * FROM sync_changes ORDER BY entity_id'), pendingBefore);
    const revisions = async () => (await f.cloud.db.query(
      'SELECT id, position, deleted_at::text, updated_at::text FROM workout_exercises WHERE workout_id = $1 ORDER BY id', [id],
    )).rows;
    const committed = await revisions();
    assert.equal(committed.length, 3);
    await f.sync(f.a);
    assert.deepEqual(await revisions(), committed);
    assert.deepEqual(await f.a.getAllAsync('SELECT * FROM sync_changes'), []);
    await f.sync(f.b);
    assert.deepEqual((await getWorkout(f.b, id))?.exercises.map((item) => item.exerciseId), [ids[2], ids[1]]);
  } finally { await f.close(); }
});

test('SQLite: edits during a structural upload keep their newer generations', async () => {
  const f = await fixture();
  try {
    const ids = await exercises(f.a);
    const id = await createWorkout(f.a, workout(ids.slice(0, 2)));
    await f.sync(f.a);
    const intermediate = [ids[1]!, ids[0]!];
    const latest = [ids[2]!, ids[0]!, ids[1]!];
    await updateWorkout(f.a, id, workout(intermediate));
    const remote = {
      ...f.remote,
      async writeGroup(mutations: Parameters<typeof f.remote.writeGroup>[0]) {
        const receipt = await f.remote.writeGroup(mutations);
        if (mutations.some((item) => item.table === 'workouts')) {
          await updateWorkout(f.a, id, workout(latest, 'Edição durante o push'));
        }
        return receipt;
      },
    };
    await createIncrementalSync(f.a, remote).run();
    assert.deepEqual((await getWorkout(f.a, id))?.exercises.map((item) => item.exerciseId), latest);
    assert.equal((await f.a.getAllAsync('SELECT * FROM sync_changes')).length, 4);
    await f.sync(f.a);
    await f.sync(f.b);
    assert.deepEqual((await getWorkout(f.b, id))?.exercises.map((item) => item.exerciseId), latest);
    assert.deepEqual(await f.a.getAllAsync('SELECT * FROM sync_changes'), []);
  } finally { await f.close(); }
});

test('PostgreSQL: competing extra sets roll back the session group and allow another session to sync', async () => {
  const f = await fixture();
  try {
    const ids = await exercises(f.a);
    const id = await createWorkout(f.a, workout(ids.slice(0, 1)));
    const sessionId = await startWorkoutSession(f.a, id);
    const exercise = (await getSession(f.a, sessionId))!.exercises[0]!;
    await f.sync(f.a);
    await f.sync(f.b);
    const remoteExtra = await addExtraSet(f.a, exercise.id);
    const localExtra = await addExtraSet(f.b, exercise.id);
    await f.sync(f.a);
    await updateSessionSet(f.b, exercise.sets[0]!.id, { weight: 44, reps: 10, completed: true });
    await finishWorkoutSession(f.b, sessionId);
    const independent = await startWorkoutSession(f.b, id);
    await finishWorkoutSession(f.b, independent, true);
    assert((await f.sync(f.b)).conflicts > 0);
    assert((await getSession(f.b, sessionId))!.exercises[0]!.sets.some((set) => set.id === localExtra));
    const { rows } = await f.cloud.db.query<{ id: string; weight: number | null }>(
      'SELECT id, weight FROM session_sets WHERE session_exercise_id = $1 ORDER BY set_number', [exercise.id],
    );
    assert.deepEqual(rows.map((row) => [row.id, row.weight]), [[exercise.sets[0]!.id, null], [remoteExtra, null]]);
    assert.equal((await f.cloud.db.query('SELECT id FROM workout_sessions WHERE id = $1', [independent])).rows.length, 1);
  } finally { await f.close(); }
});

test('SQLite: remote parent deletion preserves pending descendants and unrelated pulls', async () => {
  const f = await fixture();
  try {
    const id = await createWorkout(f.a, workout((await exercises(f.a)).slice(0, 1)));
    const sessionId = await startWorkoutSession(f.a, id);
    await f.sync(f.a);
    await f.sync(f.b);
    const setId = (await getSession(f.b, sessionId))!.exercises[0]!.sets[0]!.id;
    await updateSessionSet(f.b, setId, { weight: 42, reps: 9, completed: true });
    const other = await createWorkout(f.a, workout([], 'Download independente'));
    await f.sync(f.a);
    await f.cloud.db.query('UPDATE workout_sessions SET deleted_at = clock_timestamp() WHERE id = $1', [sessionId]);
    const batches = emptySnapshot();
    const current = await checkpoints(f.b);
    for (const table of Object.keys(batches) as (keyof typeof batches)[]) {
      batches[table] = await f.remote.changes(table, current[table]) as never;
    }
    const next = { ...current, workout_sessions: new Date().toISOString() };
    const result = await applyPulledChanges(f.b, batches, next);
    assert(result.conflicts > 0);
    assert.equal((await getSession(f.b, sessionId))?.exercises[0]?.sets[0]?.weight, 42);
    assert.equal((await checkpoints(f.b)).workout_sessions, current.workout_sessions);
    assert.equal((await getWorkout(f.b, other))?.name, 'Download independente');
  } finally { await f.close(); }
});

test('SQLite: a fresh pull preserves history pointing to a tombstoned template or exercise', async () => {
  const f = await fixture();
  try {
    const [exerciseId] = await exercises(f.a);
    const id = await createWorkout(f.a, workout([exerciseId!]));
    const sessionId = await startWorkoutSession(f.a, id);
    await finishWorkoutSession(f.a, sessionId, true);
    await f.sync(f.a);
    await f.cloud.db.query('UPDATE workouts SET deleted_at = clock_timestamp() WHERE id = $1', [id]);
    await f.cloud.db.query('UPDATE exercises SET deleted_at = clock_timestamp() WHERE id = $1', [exerciseId]);
    assert.equal((await f.sync(f.b)).conflicts, 0);
    const restored = await getSession(f.b, sessionId);
    assert.equal(restored?.workoutId, null);
    assert.equal(restored?.workoutName, 'Rotina');
    assert.equal(restored?.exercises[0]?.exerciseId, null);
    assert.equal(restored?.exercises[0]?.exerciseName, 'Remada');
    assert.equal(restored?.exercises[0]?.sets.length, 1);
  } finally { await f.close(); }
});

test('SQLite: pull cannot resurrect an association with a pre-v8 pending tombstone', async () => {
  const f = await fixture();
  try {
    const ids = await exercises(f.a);
    const id = await createWorkout(f.a, workout(ids.slice(0, 2)));
    await f.sync(f.a);
    await f.sync(f.b);
    const removed = (await getWorkout(f.b, id))!.exercises[1]!;
    await updateWorkout(f.b, id, workout(ids.slice(0, 1)));
    // The v7 worker could have acknowledged the live rows before interruption.
    await f.b.runAsync("DELETE FROM sync_changes WHERE operation = 'upsert'");
    await f.b.runAsync("UPDATE sync_changes SET parent_id = NULL WHERE operation = 'delete'");
    await f.cloud.db.query('UPDATE workout_exercises SET sets = 2 WHERE id = $1', [removed.id]);
    const current = await checkpoints(f.b);
    const batches = emptySnapshot();
    batches.workout_exercises = await f.remote.changes('workout_exercises', current.workout_exercises);
    assert((await applyPulledChanges(f.b, batches, current)).conflicts > 0);
    assert.deepEqual((await getWorkout(f.b, id))?.exercises.map((item) => item.exerciseId), ids.slice(0, 1));
    assert.equal((await f.b.getAllAsync("SELECT entity_id FROM sync_changes WHERE operation = 'delete'")).length, 1);
  } finally { await f.close(); }
});

test('SQLite: a pulled UUID owned by another local account cannot overwrite it', async () => {
  const f = await fixture();
  try {
    const id = await createWorkout(f.a, workout([], 'Remoto A'));
    const extra = await createWorkout(f.a, workout([], 'Download independente'));
    await f.sync(f.a);
    const localB = adapt(f.left, ACCOUNT_B as UserId);
    await localB.execAsync('SELECT 1');
    await f.a.runAsync('UPDATE workouts SET user_id = ?, name = ? WHERE id = ?', ACCOUNT_B, 'Privado B', id);
    const current = await checkpoints(f.a);
    const batches = emptySnapshot();
    // Force a fresh remote revision and remove the other local workout to observe independent application.
    await f.cloud.db.query('UPDATE workouts SET name = name WHERE id = $1', [id]);
    batches.workouts = await f.remote.changes('workouts', current.workouts);
    await f.a.runAsync('DELETE FROM sync_entity_state WHERE user_id = ? AND table_name = ?', ACCOUNT_A, 'workouts');
    await f.a.runAsync('INSERT INTO sync_suppression(user_id) VALUES (?)', ACCOUNT_A);
    await f.a.runAsync('DELETE FROM workouts WHERE id = ?', extra);
    await f.a.runAsync('DELETE FROM sync_suppression WHERE user_id = ?', ACCOUNT_A);
    assert((await applyPulledChanges(f.a, batches, current)).conflicts > 0);
    assert.equal((await getWorkout(localB, id))?.name, 'Privado B');
    assert.equal((await getWorkout(f.a, extra))?.name, 'Download independente');
  } finally { await f.close(); }
});

test('PostgreSQL: authenticated can tombstone an owned row but cannot physically delete it', async () => {
  const f = await fixture();
  try {
    const id = await createWorkout(f.a, workout([]));
    await f.sync(f.a);
    const setIdentity = async (tx: Parameters<Parameters<typeof f.cloud.db.transaction>[0]>[0]) => {
      await tx.exec('SET LOCAL ROLE authenticated');
      await tx.query("SELECT set_config('request.jwt.claim.sub', $1, true)", [ACCOUNT_A]);
    };
    await assert.rejects(f.cloud.db.transaction(async (tx) => {
      await setIdentity(tx);
      await tx.query('DELETE FROM workouts WHERE id = $1', [id]);
    }), { code: '42501' });
    await f.cloud.db.transaction(async (tx) => {
      await setIdentity(tx);
      await tx.query('UPDATE workouts SET deleted_at = clock_timestamp() WHERE id = $1', [id]);
    });
    assert.equal((await f.remote.changes('workouts', '1970-01-01T00:00:00.000Z'))[0]?.id, id);
    const sql = 'SELECT public.apply_sync_group($1::uuid, $2::jsonb)';
    const mutation = JSON.stringify([{ table: 'workouts', id, row: null }]);
    await assert.rejects(f.cloud.db.transaction(async (tx) => {
      await setIdentity(tx);
      await tx.query(sql, [ACCOUNT_B, mutation]);
    }), { code: '42501' });
    await assert.rejects(f.cloud.db.transaction(async (tx) => {
      await tx.exec('SET LOCAL ROLE anon');
      await tx.query(sql, [ACCOUNT_A, mutation]);
    }), { code: '42501' });
  } finally { await f.close(); }
});
