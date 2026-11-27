import { parentOf, syncTables } from './model.ts';

import type { IncrementalSyncRemote, SyncMutation, SyncRow, SyncTable } from './model.ts';
import type { Database, Json } from '../supabase/database.types.ts';
import type { SupabaseClient } from '@supabase/supabase-js';

const pageSize = 250;

function matchesBootstrapReceipt(mutation: SyncMutation, table: SyncTable, row: SyncRow<SyncTable>): boolean {
  if (mutation.table === table) return mutation.id === row.id;
  if (!row.deleted_at) return false;
  const parent = parentOf(mutation.table, mutation.row);
  if (mutation.table === 'workout_exercises') {
    const association = mutation.row as SyncRow<'workout_exercises'>;
    return (table === 'workouts' && row.id === parent) ||
      (table === 'exercises' && row.id === association.exercise_id);
  }
  if (mutation.table === 'session_exercises') return table === 'workout_sessions' && row.id === parent;
  return mutation.table === 'session_sets' &&
    // The server can return the session's tombstone when its exercise was never uploaded.
    (table === 'workout_sessions' || (table === 'session_exercises' && row.id === parent));
}

export async function createSupabaseIncrementalSyncRemote(
  client: SupabaseClient<Database>, userId: string,
): Promise<IncrementalSyncRemote> {
  const verified = await client.auth.getUser();
  if (verified.error) throw verified.error;
  if (verified.data.user?.id !== userId) throw new Error('A conta autenticada mudou.');
  let invalidated = false;
  const { data: listener } = client.auth.onAuthStateChange((event, session) => {
    if (event === 'SIGNED_OUT' || (session && session.user.id !== userId)) invalidated = true;
  });

  async function assertIdentity() {
    const { data, error } = await client.auth.getSession();
    if (error) throw error;
    if (invalidated || data.session?.user.id !== userId) throw new Error('A sessão mudou durante a sincronização.');
  }

  function readReceipt(entry: Json | undefined): SyncRow<SyncTable> {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
      typeof entry.id !== 'string' || entry.user_id !== userId ||
      typeof entry.updated_at !== 'string' || !Number.isFinite(Date.parse(entry.updated_at)) ||
      (entry.deleted_at !== null && (typeof entry.deleted_at !== 'string' || !Number.isFinite(Date.parse(entry.deleted_at))))) {
      throw new Error('Confirmação remota inválida.');
    }
    return entry as SyncRow<SyncTable>;
  }

  function readChangeReceipts(data: Json | undefined, mutations: readonly SyncMutation[]) {
    if (!Array.isArray(data) || data.length !== mutations.length) {
      throw new Error('O servidor não confirmou o grupo de sincronização.');
    }
    return data.map((entry, index) => {
      const mutation = mutations[index]!;
      if (entry === null && mutation.row === null) return null;
      const row = readReceipt(entry);
      if (row.id !== mutation.id || (row.deleted_at === null) !== Boolean(mutation.row)) {
        throw new Error('Confirmação remota incompatível com a operação enviada.');
      }
      return row;
    });
  }

  return {
    assertIdentity,
    dispose: () => { invalidated = true; listener.subscription.unsubscribe(); },
    async writeGroup(mutations) {
      await assertIdentity();
      const { data, error } = await client.rpc('apply_sync_group', {
        p_user_id: userId, p_mutations: [...mutations] as Json,
      }).retry(false);
      await assertIdentity();
      if (error) throw error;
      return readChangeReceipts(data, mutations);
    },
    async writeBootstrapGroup(bootstrap, changes) {
      await assertIdentity();
      const { data, error } = await client.rpc('apply_sync_bootstrap_group', {
        p_user_id: userId, p_bootstrap: [...bootstrap] as Json, p_changes: [...changes] as Json,
      }).retry(false);
      await assertIdentity();
      if (error) throw error;
      if (!data || typeof data !== 'object' || Array.isArray(data) ||
        !Array.isArray(data.bootstrap) || data.bootstrap.length !== bootstrap.length) {
        throw new Error('O servidor não confirmou a cobertura do bootstrap.');
      }
      const receipts = data.bootstrap.map((entry, index) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
          typeof entry.table !== 'string' || !syncTables.includes(entry.table as SyncTable)) {
          throw new Error('Confirmação do bootstrap inválida.');
        }
        const table = entry.table as SyncTable;
        const row = readReceipt(entry.row);
        const mutation = bootstrap[index]!;
        if (!matchesBootstrapReceipt(mutation, table, row)) {
          throw new Error('Confirmação do bootstrap incompatível com a operação enviada.');
        }
        return { table, row };
      });
      return { bootstrap: receipts, changes: readChangeReceipts(data.changes, changes) };
    },
    async getRow(table, id) {
      await assertIdentity();
      const { data, error } = await client.from(table).select('*').eq('id', id).eq('user_id', userId)
        .maybeSingle().overrideTypes<SyncRow<SyncTable>, { merge: false }>().retry(false);
      await assertIdentity();
      if (error) throw error;
      if (data && (data.user_id !== userId || data.id !== id)) {
        throw new Error('Referência remota inválida.');
      }
      return data;
    },
    async changes<T extends SyncTable>(table: T, since: string): Promise<SyncRow<T>[]> {
      const result: SyncRow<T>[] = [];
      for (let start = 0;; start += pageSize) {
        await assertIdentity();
        const { data, error } = await client.from(table as SyncTable).select('*')
          .eq('user_id', userId).gte('updated_at', since)
          .order('updated_at').order('id').range(start, start + pageSize - 1)
          .overrideTypes<SyncRow<T>[], { merge: false }>().retry(false);
        if (error) throw error;
        await assertIdentity();
        if (data.some((row) => row.user_id !== userId || Date.parse(row.updated_at) < Date.parse(since))) {
          throw new Error('Página incremental inválida ou de outra conta.');
        }
        result.push(...data);
        if (data.length < pageSize) break;
      }
      return result;
    },
  };
}
