import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { ACCOUNT_A, ACCOUNT_B, initialSyncCloud } from './helpers/initialSyncCloud.ts';
import { adapt } from './helpers/sqlite.ts';
import { DATABASE_VERSION, initializeDatabase } from '../src/db/migrations.ts';
import { createCustomExercise } from '../src/features/exercises/repository.ts';
import { getHistorySession } from '../src/features/history/repository.ts';
import { finishWorkoutSession, getSession, startWorkoutSession, updateSessionSet } from '../src/features/workout-session/repository.ts';
import { createWorkout, getWorkout, updateWorkout } from '../src/features/workouts/repository.ts';
import { createIncrementalSync } from '../src/services/incremental-sync/service.ts';
import { readLocalSnapshot } from '../src/services/initial-sync/local.ts';
import { emptySnapshot } from '../src/services/initial-sync/model.ts';

import type { WorkoutDatabase } from '../src/features/workouts/repository.ts';
import type { IncrementalSyncRemote } from '../src/services/incremental-sync/model.ts';
import type { UserId } from '../src/types/identity.ts';

const standardId = '00000000-0000-4000-8000-000000000001';

async function atVersion5(database: DatabaseSync, userId = ACCOUNT_A) {
  const local = adapt(database, userId as UserId);
  await assert.rejects(initializeDatabase({
    ...local,
    async execAsync(sql) {
      if (sql.includes('CREATE TABLE sync_changes')) throw new Error('fixture SQLite v5');
      await local.execAsync(sql);
    },
  }), /fixture SQLite v5/);
  assert.equal(database.prepare('PRAGMA user_version').get()?.user_version, 5);
  return local;
}

function input(name: string, ids: string[]) {
  return { name, description: '', exercises: ids.map((exerciseId) => ({
    exerciseId, sets: 1, repsMin: 8, repsMax: 12, restSeconds: 60,
  })) };
}

async function finishHistory(local: WorkoutDatabase, workoutId: string) {
  const sessionId = await startWorkoutSession(local, workoutId);
  const set = (await getSession(local, sessionId))!.exercises[0]!.sets[0]!;
  await updateSessionSet(local, set.id, { weight: 18.75, reps: 9, completed: true });
  await finishWorkoutSession(local, sessionId);
  return sessionId;
}

async function legacyData(local: WorkoutDatabase, name = 'Treino antigo') {
  const exercise = await createCustomExercise(local, { name: 'Remada familiar', muscleGroup: 'Costas', equipment: '' });
  const workoutId = await createWorkout(local, input(name, [exercise.id, standardId]));
  const sessionId = await finishHistory(local, workoutId);
  return { exercise, workoutId, sessionId };
}

function run(local: WorkoutDatabase, remote: IncrementalSyncRemote) {
  return createIncrementalSync(local, remote).run();
}

async function pending(local: WorkoutDatabase): Promise<number> {
  return (await local.getFirstAsync<{ total: number }>(
    'SELECT count(*) AS total FROM sync_changes WHERE user_id = ? AND bootstrap_version = 1', local.userId,
  ))!.total;
}

async function completed(local: WorkoutDatabase): Promise<string | null> {
  return (await local.getFirstAsync<{ stamp: string | null }>(
    'SELECT completed_at AS stamp FROM sync_bootstrap_runs WHERE user_id = ? AND version = 1', local.userId,
  ))?.stamp ?? null;
}

test('v5 upgrade inventories untouched data once and a clean device receives the same UUIDs and history', async () => {
  const cloud = await initialSyncCloud();
  const source = new DatabaseSync(':memory:');
  const destination = new DatabaseSync(':memory:');
  try {
    const local = await atVersion5(source);
    const { workoutId, sessionId } = await legacyData(local);
    const oldSnapshot = await readLocalSnapshot(local);
    const oldHistory = await getHistorySession(local, sessionId);
    await initializeDatabase(local);
    assert.equal(source.prepare('PRAGMA user_version').get()?.user_version, DATABASE_VERSION);
    assert.equal(await pending(local), 9);
    assert.equal(await completed(local), null);
    const remote = await cloud.connectIncremental();
    assert.equal((await run(local, remote)).pushed, 9);
    assert.equal(await pending(local), 0);
    const stamp = await completed(local);
    assert(stamp);
    const noRepeat = {
      ...remote,
      async writeBootstrapGroup(): Promise<never> { throw new Error('completed bootstrap must not repeat'); },
    };
    await initializeDatabase(local);
    assert.equal((await run(local, noRepeat)).pushed, 0);
    assert.equal(await completed(local), stamp);

    const fresh = adapt(destination, ACCOUNT_A as UserId);
    await initializeDatabase(fresh);
    assert.equal((await run(fresh, noRepeat)).pushed, 0);
    assert(await completed(fresh));
    const restored = await readLocalSnapshot(fresh);
    for (const table of Object.keys(oldSnapshot) as (keyof typeof oldSnapshot)[]) {
      assert.deepEqual(restored[table].map(({ id }) => id).sort(), oldSnapshot[table].map(({ id }) => id).sort());
    }
    const restoredHistory = await getHistorySession(fresh, sessionId);
    assert.deepEqual(restoredHistory?.exercises, oldHistory?.exercises);
    assert.equal((await getWorkout(fresh, workoutId))?.exerciseCount, 2);
    assert.equal((await cloud.db.query('SELECT id FROM exercises WHERE user_id IS NULL')).rows.length, 150);
  } finally { source.close(); destination.close(); await cloud.db.close(); }
});

test('partial history is filled, divergent local data is preserved and the newer cloud row wins without an update', async () => {
  const cloud = await initialSyncCloud();
  const database = new DatabaseSync(':memory:');
  try {
    const local = await atVersion5(database);
    const { workoutId, sessionId } = await legacyData(local);
    const snapshot = await readLocalSnapshot(local);
    const remoteInitial = await cloud.connect();
    await remoteInitial.insertMissing({ ...emptySnapshot(), exercises: snapshot.exercises, workouts: snapshot.workouts });
    await cloud.db.query("UPDATE workouts SET name = 'Mais recente na nuvem' WHERE id = $1", [workoutId]);
    const versionInCloud = () => cloud.db.query('SELECT name, updated_at::text FROM workouts WHERE id = $1', [workoutId]);
    const before = (await versionInCloud()).rows;
    await initializeDatabase(local);
    await local.runAsync(`INSERT INTO sync_checkpoints(user_id, table_name, cursor_updated_at)
      VALUES (?, 'workouts', '2099-01-01T00:00:00.000Z')`, ACCOUNT_A);
    const remote = await cloud.connectIncremental();
    await run(local, remote);
    assert.deepEqual((await versionInCloud()).rows, before);
    assert.equal((await getWorkout(local, workoutId))?.name, 'Mais recente na nuvem');
    const archived = await local.getFirstAsync<{ localRow: string }>(
      "SELECT local_row AS localRow FROM sync_bootstrap_preserved WHERE user_id = ? AND table_name = 'workouts'", ACCOUNT_A,
    );
    assert.equal(JSON.parse(archived!.localRow).name, 'Treino antigo');
    assert.equal((await cloud.db.query('SELECT id FROM workout_sessions WHERE id = $1', [sessionId])).rows.length, 1);
    assert.equal(await pending(local), 0);
    assert(await completed(local));
  } finally { database.close(); await cloud.db.close(); }
});

test('remote tombstones exclude absent descendants, while historical snapshots survive deleted templates and exercises', async () => {
  const cloud = await initialSyncCloud();
  const database = new DatabaseSync(':memory:');
  try {
    const local = await atVersion5(database);
    const { exercise, workoutId, sessionId } = await legacyData(local);
    const deletedSession = await finishHistory(local, workoutId);
    const snapshot = await readLocalSnapshot(local);
    const remoteInitial = await cloud.connect();
    await remoteInitial.insertMissing({
      ...emptySnapshot(), exercises: snapshot.exercises, workouts: snapshot.workouts,
      workout_sessions: snapshot.workout_sessions.filter(({ id }) => id === deletedSession),
    });
    await cloud.db.query('UPDATE workout_sessions SET deleted_at = clock_timestamp() WHERE id = $1', [deletedSession]);
    await cloud.db.query('UPDATE workouts SET deleted_at = clock_timestamp() WHERE id = $1', [workoutId]);
    await cloud.db.query('UPDATE exercises SET deleted_at = clock_timestamp() WHERE id = $1', [exercise.id]);
    const remote = await cloud.connectIncremental();
    await initializeDatabase(local);
    assert.equal((await run(local, remote)).conflicts, 0);
    assert.equal(await getWorkout(local, workoutId), null);
    assert.equal(await getHistorySession(local, deletedSession), null);
    const history = await getHistorySession(local, sessionId);
    assert.equal(history?.workoutName, 'Treino antigo');
    assert.equal(history?.exercises[0]?.exerciseName, 'Remada familiar');
    assert.equal(history?.exercises[0]?.sets[0]?.weight, 18.75);
    assert.equal((await cloud.db.query('SELECT id FROM workout_exercises WHERE workout_id = $1', [workoutId])).rows.length, 0);
    assert.equal((await cloud.db.query('SELECT id FROM session_exercises WHERE session_id = $1', [deletedSession])).rows.length, 0);
    assert((await remote.getRow('workouts', workoutId))?.deleted_at);
    assert((await remote.getRow('workout_sessions', deletedSession))?.deleted_at);
    const preserved = await local.getAllAsync<{ localRow: string }>(
      "SELECT local_row AS localRow FROM sync_bootstrap_preserved WHERE remote_table = 'workout_sessions' AND table_name = 'session_sets'",
    );
    assert.equal(preserved.length, 2);
    assert.equal(await pending(local), 0);
    assert(await completed(local));
  } finally { database.close(); await cloud.db.close(); }
});

test('offline upgrade and lost response resume after reopening the database without resending confirmed versions', async () => {
  const cloud = await initialSyncCloud();
  const directory = mkdtempSync(join(tmpdir(), 'academia-bootstrap-'));
  const path = join(directory, 'test.db');
  let database = new DatabaseSync(path);
  try {
    let local = await atVersion5(database);
    const { workoutId } = await legacyData(local);
    await initializeDatabase(local);
    const remote = await cloud.connectIncremental();
    const offline = { ...remote, async assertIdentity() { throw new Error('offline'); } };
    await assert.rejects(run(local, offline), /offline/);
    assert.equal(await pending(local), 9);
    assert.equal(await completed(local), null);
    const interrupted = {
      ...remote,
      async writeBootstrapGroup(...args: Parameters<typeof remote.writeBootstrapGroup>) {
        const receipt = await remote.writeBootstrapGroup(...args);
        if (args[0].some(({ table }) => table === 'workouts')) throw new Error('response lost');
        return receipt;
      },
    };
    await assert.rejects(run(local, interrupted), /response lost/);
    assert.equal(await pending(local), 8);
    assert.equal(await completed(local), null);
    const revision = (await remote.getRow('workouts', workoutId))?.updated_at;
    assert(revision);
    database.close();
    database = new DatabaseSync(path);
    local = adapt(database, ACCOUNT_A as UserId);
    await initializeDatabase(local);
    await run(local, remote);
    assert.equal((await remote.getRow('workouts', workoutId))?.updated_at, revision);
    assert.equal(await pending(local), 0);
    assert(await completed(local));
  } finally { database.close(); await cloud.db.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('account switch does not acknowledge the old account, and each account keeps its own bootstrap coverage', async () => {
  const cloud = await initialSyncCloud();
  const database = new DatabaseSync(':memory:');
  try {
    const a = await atVersion5(database);
    const b = adapt(database, ACCOUNT_B as UserId);
    await b.execAsync('SELECT 1');
    const { workoutId: aId } = await legacyData(a, 'Conta A');
    const { workoutId: bId } = await legacyData(b, 'Conta B');
    await initializeDatabase(a);
    const remoteA = await cloud.connectIncremental();
    const switching = {
      ...remoteA,
      async writeBootstrapGroup(...args: Parameters<typeof remoteA.writeBootstrapGroup>) {
        const receipt = await remoteA.writeBootstrapGroup(...args);
        cloud.setAccount(ACCOUNT_B);
        return receipt;
      },
    };
    await assert.rejects(run(a, switching), /sessão mudou/);
    assert.equal(await pending(a), 9);
    assert.equal(await completed(a), null);
    const remoteB = await cloud.connectIncremental(ACCOUNT_B);
    await run(b, remoteB);
    assert.equal(await getWorkout(b, aId), null);
    assert.equal(await remoteB.getRow('workouts', aId), null);
    assert(await remoteB.getRow('workouts', bId));
    assert(await completed(b));
    assert.equal(await pending(a), 9);
    remoteB.dispose?.();
    cloud.setAccount(ACCOUNT_A);
    await run(a, await cloud.connectIncremental());
    assert.equal(await pending(a), 0);
    assert(await completed(a));
  } finally { database.close(); await cloud.db.close(); }
});

test('a structural conflict preserves coverage as pending while an independent legacy workout syncs', async () => {
  const cloud = await initialSyncCloud();
  const database = new DatabaseSync(':memory:');
  try {
    const local = await atVersion5(database);
    const { workoutId } = await legacyData(local);
    const blocked = await startWorkoutSession(local, workoutId);
    const snapshot = await readLocalSnapshot(local);
    const otherActive = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    await (await cloud.connect()).insertMissing({
      ...emptySnapshot(), exercises: snapshot.exercises, workouts: snapshot.workouts,
      workout_sessions: snapshot.workout_sessions.filter(({ id }) => id === blocked)
        .map((row) => ({ ...row, id: otherActive })),
    });
    await initializeDatabase(local);
    const remote = await cloud.connectIncremental();
    assert((await run(local, remote)).conflicts > 0);
    assert(await remote.getRow('workouts', workoutId));
    assert.equal(await remote.getRow('workout_sessions', blocked), null);
    assert.equal(await pending(local), 5);
    assert.equal(await completed(local), null);
    await finishWorkoutSession(local, blocked, true);
    await run(local, remote);
    assert.equal(await pending(local), 0);
    assert(await completed(local));
  } finally { database.close(); await cloud.db.close(); }
});

test('an edit made during bootstrap keeps its generation and never overwrites the cloud on retry', async () => {
  const cloud = await initialSyncCloud();
  const database = new DatabaseSync(':memory:');
  try {
    const local = await atVersion5(database);
    const workoutId = await createWorkout(local, input('Nome antes do envio', []));
    await initializeDatabase(local);
    const remote = await cloud.connectIncremental();
    const concurrent = {
      ...remote,
      async writeBootstrapGroup(...args: Parameters<typeof remote.writeBootstrapGroup>) {
        const receipt = await remote.writeBootstrapGroup(...args);
        await updateWorkout(local, workoutId, input('Nome digitado durante o envio', []));
        return receipt;
      },
    };
    await run(local, concurrent);
    assert.equal(await pending(local), 1);
    assert.equal(await completed(local), null);
    await run(local, remote);
    assert.equal((await getWorkout(local, workoutId))?.name, 'Nome antes do envio');
    const archive = await local.getFirstAsync<{ value: string }>(
      'SELECT local_row AS value FROM sync_bootstrap_preserved WHERE entity_id = ?', workoutId,
    );
    assert.equal(JSON.parse(archive!.value).name, 'Nome digitado durante o envio');
    assert(await completed(local));
  } finally { database.close(); await cloud.db.close(); }
});

test('a divergent receipt pending local projection stays guarded across a failed pull and a newer edit', async () => {
  const cloud = await initialSyncCloud();
  const database = new DatabaseSync(':memory:');
  try {
    const local = await atVersion5(database);
    const workoutId = await createWorkout(local, input('Offline original', []));
    const source = await readLocalSnapshot(local);
    await (await cloud.connect()).insertMissing({
      ...emptySnapshot(), workouts: source.workouts.map((row) => ({ ...row, name: 'Já atualizado na nuvem' })),
    });
    await initializeDatabase(local);
    const remote = await cloud.connectIncremental();
    const noPull = { ...remote, async changes(): Promise<never> { throw new Error('pull interrompido'); } };
    await assert.rejects(run(local, noPull), /pull interrompido/);
    assert.equal(await pending(local), 0);
    assert.equal(await completed(local), null);
    assert.equal((await getWorkout(local, workoutId))?.name, 'Offline original');
    await updateWorkout(local, workoutId, input('Segunda edição offline', []));
    await run(local, remote);
    assert.equal((await getWorkout(local, workoutId))?.name, 'Já atualizado na nuvem');
    const copies = await local.getAllAsync<{ value: string; stamp: string | null }>(
      'SELECT local_row AS value, projected_at AS stamp FROM sync_bootstrap_preserved WHERE entity_id = ? ORDER BY id', workoutId,
    );
    assert.deepEqual(copies.map(({ value }) => JSON.parse(value).name), ['Offline original', 'Segunda edição offline']);
    assert(copies.every(({ stamp }) => stamp));
    assert(await completed(local));
  } finally { database.close(); await cloud.db.close(); }
});

test('a mixed group bootstraps missing snapshots while sending confirmed edits by the regular protocol', async () => {
  const cloud = await initialSyncCloud();
  const database = new DatabaseSync(':memory:');
  try {
    const local = await atVersion5(database);
    const { sessionId } = await legacyData(local);
    const snapshot = await readLocalSnapshot(local);
    await (await cloud.connect()).insertMissing({
      ...snapshot, session_exercises: [], session_sets: [],
    });
    const remote = await cloud.connectIncremental();
    const confirmed = (await remote.getRow('workout_sessions', sessionId))!;
    await assert.rejects(initializeDatabase({
      ...local,
      async execAsync(sql) {
        if (sql.includes('CREATE TABLE sync_bootstrap_runs')) throw new Error('fixture SQLite v8');
        await local.execAsync(sql);
      },
    }), /fixture SQLite v8/);
    await local.runAsync(`INSERT INTO sync_entity_state(user_id, table_name, entity_id, remote_updated_at, is_deleted)
      VALUES (?, 'workout_sessions', ?, ?, 0)`, ACCOUNT_A, sessionId, confirmed.updated_at);
    await local.runAsync("UPDATE workout_sessions SET workout_name = 'Ajuste posterior à sincronização' WHERE id = ?", sessionId);
    await initializeDatabase(local);
    await run(local, remote);
    assert.equal((await remote.getRow('workout_sessions', sessionId) as typeof confirmed & { workout_name: string }).workout_name,
      'Ajuste posterior à sincronização');
    assert.equal((await cloud.db.query('SELECT id FROM session_sets WHERE user_id = $1', [ACCOUNT_A])).rows.length, 2);
    assert.equal(await pending(local), 0);
    assert(await completed(local));
  } finally { database.close(); await cloud.db.close(); }
});

test('a tombstone known locally prevents bootstrap insertion even without a matching server row', async () => {
  const cloud = await initialSyncCloud();
  const database = new DatabaseSync(':memory:');
  try {
    const local = await atVersion5(database);
    const workoutId = await createWorkout(local, input('Exclusão conhecida', []));
    await initializeDatabase(local);
    await local.runAsync(`INSERT INTO sync_entity_state(user_id, table_name, entity_id, remote_updated_at, is_deleted)
      VALUES (?, 'workouts', ?, '2026-01-01T00:00:00.000Z', 1)`, ACCOUNT_A, workoutId);
    const remote = await cloud.connectIncremental();
    assert((await run(local, remote)).conflicts > 0);
    assert.equal(await remote.getRow('workouts', workoutId), null);
    assert.equal(await pending(local), 1);
    assert.equal(await completed(local), null);
  } finally { database.close(); await cloud.db.close(); }
});
