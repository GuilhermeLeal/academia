# Sync Engine incremental

O SQLite continua sendo a fonte imediata da interface. O Supabase recebe e fornece mudanças em segundo plano, sob o RLS e os UUIDs da Cloud Foundation.

## Rastreamento local

A migration SQLite 6 cria quatro tabelas técnicas, todas particionadas por `user_id`:

- `sync_changes`: outbox coalescida por `(user_id, table_name, entity_id)`, com operação `upsert/delete` e `generation` monotônica;
- `sync_checkpoints`: cursor de pull por usuário e tabela;
- `sync_entity_state`: último `updated_at` confirmado/observado e estado de tombstone por entidade;
- `sync_suppression`: marcador transacional usado somente enquanto mudanças remotas são aplicadas localmente.

Triggers `AFTER INSERT/UPDATE/DELETE` nas seis tabelas privadas alimentam a outbox dentro da mesma transação da escrita de negócio. A migration SQLite 8 acrescenta `parent_id` às pendências de associações, exercícios da sessão e séries, inclusive em exclusões por cascata. Para exclusões que já estavam na fila sem essa informação, o cliente procura a linha remota sob RLS. A migration preserva dados, UUIDs, gerações e checkpoints. O bootstrap de dados que nunca entraram na outbox continua pendente.

## Push e retry

O push lê as pendências e seus valores em uma transação SQLite, libera a conexão e forma grupos: um exercício personalizado, um treino com suas associações, ou uma sessão com seus exercícios e séries. Só envia as linhas pendentes. Alterações de outros dispositivos em linhas que o grupo não menciona são preservadas. Dentro de cada grupo, exclusões precedem os upserts e pais precedem filhos nas inserções. Antes de excluir um template, o push envia as sessões que já tiveram sua referência opcional removida pelo SQLite.

A RPC `apply_sync_group` é `SECURITY INVOKER`, verifica `auth.uid()`, preserva RLS e serializa os grupos da mesma conta. Na mesma transação PostgreSQL, libera temporariamente as posições das associações que precisam se mover, grava tombstones, grava as novas posições e retorna as confirmações. As transições intermediárias ficam dentro da transação. A migration remota revoga `DELETE` e `TRUNCATE` dos papéis públicos nas seis tabelas. O cliente exclui via tombstones.

O cliente confirma o grupo em uma transação SQLite depois da resposta e de uma nova conferência de identidade. Só retira cada pendência se a sua `generation` corresponder à do snapshot enviado. Uma resposta perdida permite repetir o grupo sem duplicar UUIDs nem atualizar timestamps de linhas iguais. Uma exclusão de linha que nunca chegou ao servidor é confirmada pela ausência de uma linha própria. Falhas de transporte ou de sessão encerram a rodada e preservam o restante da fila.

## Pull e checkpoint

Cada tabela é consultada por `user_id` e `updated_at >= checkpoint`, incluindo tombstones, paginada e ordenada por `updated_at, id`. Todas as páginas são obtidas antes da escrita SQLite. A aplicação usa uma transação local com um savepoint por grupo. Ao reordenar, as posições locais afetadas são movidas temporariamente para fora da faixa final. A aplicação verifica o dono local de cada UUID e o upsert também exige que o proprietário coincida. Referências opcionais a um template ou exercício excluído tornam-se `NULL`, preservando nomes e séries dos snapshots.

Um grupo adiado mantém o checkpoint das suas tabelas, mesmo que outros grupos dessas tabelas tenham sido aplicados. O servidor conserva as linhas para a próxima rodada e `sync_entity_state` elimina reaplicações, com comparação de revisões até microssegundos. As demais tabelas avançam dentro da transação. Uma falha no download ou um erro inesperado na transação conserva todos os checkpoints. A paginação remota continua por tabela, com sobreposição de cinco minutos. As consultas entre tabelas não compartilham um snapshot remoto.

## Conflitos

- Conflito de conteúdo do mesmo UUID mantém a política existente quando as constraints permitem. A pendência local tem prioridade. Sem pendência, aplica-se somente a revisão remota mais recente.
- Conflito estrutural, como duas sessões ativas ou duas séries extras com o mesmo número, reverte o grupo e mantém suas pendências. A rodada prossegue com os demais grupos e com o pull. Finalizar a sessão local pode resolver a unicidade da sessão ativa. Séries extras conflitantes podem continuar adiadas até uma resolução explícita. O sync não renumera nem descarta séries.
- O pull adia um grupo com edição local pendente. Também adia uma exclusão que, por cascata ou remoção de referência, atingiria outro grupo com alterações locais. UUID pertencente a outra conta local faz o grupo ser rejeitado e mantém o checkpoint para nova tentativa.

## Execução

`IncrementalSyncProvider` monta depois da preparação local da conta e dispara em background:

- após login ou restauração de sessão;
- quando o app volta a `active`;
- 1,5 s depois de alterações relevantes, coalescendo novos sinais;
- novamente quando um sinal chega durante uma execução.

O worker executa em segundo plano, sem alteração na interface. Iniciar, registrar séries e finalizar treino nunca aguarda rede. Logout cancela novos ciclos e invalida o adapter. Os dados, a fila e os checkpoints continuam particionados por conta.

## Implantação

1. Aplique `supabase/migrations/20261126000000_transactional_sync.sql` em homologação após as migrations existentes. Confira o acesso à RPC como conta autenticada, a revogação de exclusão física e o RLS entre duas contas.
2. Valide a build nova em homologação com um banco SQLite v7 contendo pendências. A atualização local executa a migration 8 automaticamente na primeira abertura.
3. Depois da validação, aplique a migration do Supabase no ambiente de destino **antes** de liberar a build nova. Sem a RPC, a build nova conserva a fila e não consegue enviar grupos. Builds antigas ainda usam o caminho legado de escrita por linha, então atualize os aparelhos que editam o mesmo acervo.

## Teste manual com dois aparelhos

1. Instale a mesma build nos aparelhos A e B, configure a mesma URL/chave pública e entre na mesma conta.
2. No A, crie um exercício personalizado e um treino. Ative modo avião, inicie o treino, registre séries e finalize. Feche e reabra o app ainda offline; confirme que treino e histórico continuam presentes.
3. Reative a rede no A, abra o app e aguarde alguns segundos. Coloque o app em background e foreground uma vez para forçar outro retry.
4. Abra o B com rede. Após login/foreground, confirme exercício, treino e histórico, inclusive pesos/repetições e snapshots de nomes.
5. Em um treino já sincronizado, inverta dois exercícios, substitua um na mesma posição e combine remoção com reordenação. Em cada caso, confira a ordem no outro aparelho e os UUIDs das associações mantidas.
6. Inicie sessões offline nos dois aparelhos. Sincronize A e depois B. Em B, finalize a sessão local e sincronize novamente. Confira que ela foi enviada e que a sessão ativa de A pode ser recebida.
7. Com uma sessão ativa compartilhada, adicione uma série extra offline em cada aparelho. Sincronize A e depois B. Confirme que a série de B continua local e que um treino independente criado em B sincroniza. Use uma conta de homologação separada para esse cenário.
8. Exclua um treino em A e confira em B que o template some e seu histórico é preservado. Verifique também a alternância entre contas e que suas filas continuam isoladas.

Para observar o ciclo no Supabase, filtre cada tabela por `user_id`, confira UUIDs e `updated_at/deleted_at`. Não use `service_role` no app ou neste roteiro.
