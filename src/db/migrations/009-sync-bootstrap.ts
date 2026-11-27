import type { SQLiteDatabase } from 'expo-sqlite';

export const syncBootstrapVersion = 1;

const parents = {
  exercises: 'NULL',
  workouts: 'NULL',
  workout_exercises: 'row.workout_id',
  workout_sessions: 'NULL',
  session_exercises: 'row.session_id',
  session_sets: 'row.session_exercise_id',
} as const;

export async function migrateSyncBootstrap(db: Pick<SQLiteDatabase, 'execAsync'>): Promise<void> {
  await db.execAsync(`
    ALTER TABLE sync_changes ADD COLUMN bootstrap_version INTEGER;

    CREATE TABLE sync_bootstrap_runs (
      user_id TEXT NOT NULL REFERENCES local_users(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      completed_at TEXT,
      PRIMARY KEY(user_id, version)
    );

    CREATE TABLE sync_bootstrap_preserved (
      id INTEGER PRIMARY KEY,
      user_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      table_name TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      local_row TEXT NOT NULL,
      remote_table TEXT NOT NULL,
      remote_entity_id TEXT NOT NULL,
      remote_row TEXT NOT NULL,
      remote_deleted INTEGER NOT NULL CHECK(remote_deleted IN (0, 1)),
      preserved_at TEXT NOT NULL,
      projected_at TEXT,
      FOREIGN KEY(user_id, version) REFERENCES sync_bootstrap_runs(user_id, version) ON DELETE CASCADE
    );

    CREATE INDEX sync_bootstrap_preserved_entity
      ON sync_bootstrap_preserved(user_id, table_name, entity_id);
    CREATE INDEX sync_bootstrap_open_projection
      ON sync_bootstrap_preserved(user_id, remote_table, remote_entity_id, version) WHERE projected_at IS NULL;

    INSERT INTO sync_bootstrap_runs(user_id, version)
      SELECT id, ${syncBootstrapVersion} FROM local_users;
  `);
  for (const [table, parent] of Object.entries(parents)) {
    await db.execAsync(`
      INSERT INTO sync_changes(user_id, table_name, entity_id, operation, generation, changed_at, parent_id, bootstrap_version)
      SELECT row.user_id, '${table}', row.id, 'upsert', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ${parent}, ${syncBootstrapVersion}
      FROM ${table} AS row
      WHERE row.user_id IS NOT NULL ${table === 'exercises' ? 'AND row.is_custom = 1' : ''}
        AND NOT EXISTS (
          SELECT 1 FROM sync_entity_state AS known
          WHERE known.user_id = row.user_id AND known.table_name = '${table}' AND known.entity_id = row.id
            AND known.is_deleted = 0
        )
      ON CONFLICT(user_id, table_name, entity_id) DO UPDATE SET bootstrap_version = excluded.bootstrap_version
        WHERE sync_changes.operation = 'upsert';
    `);
  }
}
