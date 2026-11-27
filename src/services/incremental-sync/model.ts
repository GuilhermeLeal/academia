import { syncTables } from '../initial-sync/model.ts';

import type { SyncRow, SyncTable } from '../initial-sync/model.ts';

export { syncTables };
export type { SyncRow, SyncTable };

export const pushOrder: readonly SyncTable[] = [
  'exercises', 'workouts', 'workout_exercises',
  'workout_sessions', 'session_exercises', 'session_sets',
];
const tableRank = new Map(pushOrder.map((table, index) => [table, index]));

export type PendingChange = {
  userId: string;
  table: SyncTable;
  entityId: string;
  operation: 'upsert' | 'delete';
  generation: number;
  parentId: string | null;
  bootstrapVersion: number | null;
  confirmed: 0 | 1;
  knownDeleted: 0 | 1;
};

export type SyncMutation = { table: SyncTable; id: string; row: SyncRow<SyncTable> | null };
export type BootstrapMutation = SyncMutation & { known_deleted: boolean };
export type BootstrapReceipt = { table: SyncTable; row: SyncRow<SyncTable> };

export interface IncrementalSyncRemote {
  assertIdentity(): Promise<void>;
  writeGroup(mutations: readonly SyncMutation[]): Promise<(SyncRow<SyncTable> | null)[]>;
  writeBootstrapGroup(
    bootstrap: readonly BootstrapMutation[], changes: readonly SyncMutation[],
  ): Promise<{ bootstrap: BootstrapReceipt[]; changes: (SyncRow<SyncTable> | null)[] }>;
  getRow(table: SyncTable, id: string): Promise<SyncRow<SyncTable> | null>;
  changes<T extends SyncTable>(table: T, since: string): Promise<SyncRow<T>[]>;
  dispose?(): void;
}

export type SyncRunResult = {
  pushed: number;
  pulled: number;
  conflicts: number;
};

export function parentOf(table: SyncTable, row: SyncRow<SyncTable> | null): string | null {
  if (!row) return null;
  if (table === 'workout_exercises') return (row as SyncRow<'workout_exercises'>).workout_id;
  if (table === 'session_exercises') return (row as SyncRow<'session_exercises'>).session_id;
  if (table === 'session_sets') return (row as SyncRow<'session_sets'>).session_exercise_id;
  return null;
}

export function scopeOf(table: SyncTable, id: string, parent: string | null, session: string | null): string {
  if (table === 'workout_exercises' && parent) return `workouts:${parent}`;
  if (table === 'session_exercises' && parent) return `workout_sessions:${parent}`;
  if (table === 'session_sets' && session) return `workout_sessions:${session}`;
  return `${table}:${id}`;
}

export function orderedGroups<T extends SyncMutation & { scope: string }>(
  entries: T[], direction: 'push' | 'pull',
): [string, T[]][] {
  const groups = new Map<string, T[]>();
  for (const entry of entries) {
    const group = groups.get(entry.scope);
    if (group) group.push(entry);
    else groups.set(entry.scope, [entry]);
  }
  for (const group of groups.values()) {
    group.sort((a, b) => {
      const rank = tableRank.get(a.table)! - tableRank.get(b.table)!;
      if (a.row && b.row) return rank;
      if (!a.row && !b.row) return -rank;
      return a.row ? 1 : -1;
    });
  }
  function priority([scope, group]: [string, T[]]): number {
    const root = group.find((entry) => `${entry.table}:${entry.id}` === scope);
    if (scope.startsWith('exercises:')) return direction === 'pull' || root?.row ? 0 : 5;
    if (scope.startsWith('workouts:')) return direction === 'push' && root && !root.row ? 4 : 1;
    if (root?.table === 'workout_sessions' && (root.row as SyncRow<'workout_sessions'> | null)?.status === 'active') return 3;
    return 2;
  }
  return [...groups].sort((a, b) => priority(a) - priority(b));
}

export function isRemoteConflict(cause: unknown): boolean {
  const code = (cause as { code?: string } | null)?.code;
  return code === '23503' || code === '23505' || code === '23514' || code === '42501';
}

// PostgreSQL can emit six fractional digits. Date.parse alone would collapse
// distinct revisions of the same row into one millisecond.
export function compareRevisions(a: string, b: string): number {
  const millis = Date.parse(a) - Date.parse(b);
  const micros = (value: string) => Number((/\.(\d+)/.exec(value)?.[1] ?? '').padEnd(6, '0').slice(3, 6));
  return millis || micros(a) - micros(b);
}

export const epochCheckpoint = '1970-01-01T00:00:00.000Z';
export const checkpointOverlapMs = 5 * 60 * 1000;

export function overlappedCheckpoint(latest: string): string {
  return new Date(Math.max(0, new Date(latest).getTime() - checkpointOverlapMs)).toISOString();
}
