import type { SQLiteDatabase } from 'expo-sqlite';

const parents = {
  workout_exercises: 'workout_id',
  session_exercises: 'session_id',
  session_sets: 'session_exercise_id',
} as const;

export async function migrateSyncGroups(db: Pick<SQLiteDatabase, 'execAsync'>): Promise<void> {
  await db.execAsync('ALTER TABLE sync_changes ADD COLUMN parent_id TEXT;');
  for (const [table, parent] of Object.entries(parents)) {
    for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
      const row = event === 'DELETE' ? 'OLD' : 'NEW';
      // Record OLD's parent even when SQLite deletes the row by cascade.
      const name = `sync_track_${table}_${event.toLowerCase()}`;
      await db.execAsync(`
        DROP TRIGGER ${name};
        CREATE TRIGGER ${name} AFTER ${event} ON ${table}
        WHEN ${row}.user_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM sync_suppression WHERE user_id = ${row}.user_id
        )
        BEGIN
          INSERT INTO sync_changes(user_id, table_name, entity_id, operation, generation, changed_at, parent_id)
          VALUES (${row}.user_id, '${table}', ${row}.id, '${event === 'DELETE' ? 'delete' : 'upsert'}',
            1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ${row}.${parent})
          ON CONFLICT(user_id, table_name, entity_id) DO UPDATE SET
            operation = excluded.operation, generation = sync_changes.generation + 1,
            changed_at = excluded.changed_at, parent_id = excluded.parent_id;
        END;
      `);
    }
  }
}
