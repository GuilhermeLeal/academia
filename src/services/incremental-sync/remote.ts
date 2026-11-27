import type { IncrementalSyncRemote, SyncRow, SyncTable } from './model.ts';
import type { Database, Json } from '../supabase/database.types.ts';
import type { SupabaseClient } from '@supabase/supabase-js';

const pageSize = 250;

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
      if (!Array.isArray(data) || data.length !== mutations.length) {
        throw new Error('O servidor não confirmou o grupo de sincronização.');
      }
      return data.map((entry, index) => {
        const mutation = mutations[index]!;
        if (entry === null && mutation.row === null) return null;
        if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
          entry.id !== mutation.id || entry.user_id !== userId ||
          typeof entry.updated_at !== 'string' || !Number.isFinite(Date.parse(entry.updated_at)) ||
          (mutation.row ? entry.deleted_at !== null : typeof entry.deleted_at !== 'string')) {
          throw new Error('Confirmação remota inválida.');
        }
        return entry as SyncRow<SyncTable>;
      });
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
