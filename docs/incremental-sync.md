# Sync Engine incremental

O SQLite continua sendo a fonte imediata da interface. O Supabase recebe e fornece mudanças em segundo plano, sob o RLS e os UUIDs da Cloud Foundation.

## Rastreamento local

A migration SQLite 6 cria quatro tabelas técnicas, todas particionadas por `user_id`:

- `sync_changes`: outbox coalescida por `(user_id, table_name, entity_id)`, com operação `upsert/delete` e `generation` monotônica;
- `sync_checkpoints`: cursor de pull por usuário e tabela;
- `sync_entity_state`: último `updated_at` confirmado/observado e estado de tombstone por entidade;
- `sync_suppression`: marcador transacional usado somente enquanto mudanças remotas são aplicadas localmente.

Triggers `AFTER INSERT/UPDATE/DELETE` nas seis tabelas privadas alimentam a outbox dentro da mesma transação da escrita de negócio. A migration SQLite 8 acrescenta `parent_id` às pendências de associações, exercícios da sessão e séries, inclusive em exclusões por cascata. Para exclusões que já estavam na fila sem essa informação, o cliente procura a linha remota sob RLS. A migration preserva dados, UUIDs, gerações e checkpoints.

## Bootstrap de dados antigos

A migration SQLite 6 passou a rastrear alterações futuras. Registros privados já existentes podiam ficar fora da outbox se nunca fossem editados. A migration SQLite 9 inventaria essas seis tabelas uma vez, inclusive offline, e registra o bootstrap v1 por conta em `sync_bootstrap_runs`. Linhas sem confirmação remota de existência entram na outbox com `bootstrap_version`. Upserts antigos ainda sem confirmação recebem a mesma proteção, preservando sua geração. Dados sem dono, o catálogo padrão, exclusões locais pendentes e linhas já confirmadas seguem suas regras originais.

- O worker usa os mesmos grupos transacionais de treino, sessão e exercício. A RPC `apply_sync_bootstrap_group` roda como `SECURITY INVOKER` e exige a identidade de `auth.uid()`. Ela só insere UUIDs ausentes. O PostgreSQL não atualiza uma linha existente nem reabre seu tombstone, mesmo em retry ou se outro cliente a inserir durante a operação.
- Um UUID existente com conteúdo igual confirma cobertura. Se divergir, o SQLite mantém a versão local em `sync_bootstrap_preserved` e aplica a versão da nuvem pelo pull normal. A comparação ignora a revisão remota e as datas de criação sintéticas de sessões e filhos. Uma edição feita antes da projeção continua protegida e, se divergir, recebe sua própria cópia local.
- Um tombstone confirmado exclui a linha candidata e os descendentes que dependem dela da importação. A cópia local é preservada antes de projetar a exclusão. Referências opcionais a origens excluídas tornam-se `NULL`, preservando o nome, as séries e o histórico. Se um tombstone conhecido não puder ser confirmado porque o registro remoto foi removido fisicamente, o grupo continua pendente.
- A confirmação, a cópia local e o recuo do checkpoint para revisões antigas são gravados na mesma transação SQLite. Perder a resposta ou fechar o app preserva a pendência. O bootstrap só conclui após confirmação de todas as candidatas e projeção das divergências e exclusões. Conflitos estruturais retêm o grupo. As demais pendências continuam.

Uma instalação limpa baixa as linhas já sincronizadas pelo pull normal. Um bootstrap concluído não reinventa a outbox. As cópias divergentes ficam somente no SQLite do aparelho de origem, particionadas por conta e versão. Sua consulta e recuperação são técnicas, sem interface no app. Mantenha a instalação de origem até conferir a restauração.

## Push e retry

O push lê as pendências e seus valores em uma transação SQLite, libera a conexão e forma grupos: um exercício personalizado, um treino com suas associações, ou uma sessão com seus exercícios e séries. Só envia as linhas pendentes. Alterações de outros dispositivos em linhas que o grupo não menciona são preservadas. Dentro de cada grupo, exclusões precedem os upserts e pais precedem filhos nas inserções. Antes de excluir um template, o push envia as sessões que já tiveram sua referência opcional removida pelo SQLite.

A RPC `apply_sync_group` é `SECURITY INVOKER`, verifica `auth.uid()`, preserva RLS e serializa os grupos da mesma conta. Na mesma transação PostgreSQL, libera temporariamente as posições das associações que precisam se mover, grava tombstones, grava as novas posições e retorna as confirmações. As transições intermediárias ficam dentro da transação. A migration remota revoga `DELETE` e `TRUNCATE` dos papéis públicos nas seis tabelas. O cliente exclui via tombstones.

O cliente confirma o grupo em uma transação SQLite depois da resposta e de uma nova conferência de identidade. Só retira cada pendência se a sua `generation` corresponder à do snapshot enviado. Uma resposta perdida permite repetir o grupo sem duplicar UUIDs nem atualizar timestamps de linhas iguais. Uma exclusão de linha que nunca chegou ao servidor é confirmada pela ausência de uma linha própria. Falhas de transporte ou de sessão encerram a rodada e preservam o restante da fila.

## Pull e checkpoint

Cada tabela é consultada por `user_id` e `updated_at >= checkpoint`, incluindo tombstones, paginada e ordenada por `updated_at, id`. Todas as páginas são obtidas antes da escrita SQLite. A aplicação usa uma transação local com um savepoint por grupo. Ao reordenar, as posições locais afetadas são movidas temporariamente para fora da faixa final. A aplicação verifica o dono local de cada UUID e o upsert também exige que o proprietário coincida. Referências opcionais a um template ou exercício excluído tornam-se `NULL`, preservando nomes e séries dos snapshots.

Um grupo adiado mantém o checkpoint das suas tabelas, mesmo que outros grupos dessas tabelas tenham sido aplicados. O servidor conserva as linhas para a próxima rodada e `sync_entity_state` elimina reaplicações, com comparação de revisões até microssegundos. As demais tabelas avançam dentro da transação. Uma falha no download ou um erro inesperado na transação conserva todos os checkpoints. A paginação remota continua por tabela, com sobreposição de cinco minutos. As consultas entre tabelas não compartilham um snapshot remoto.

## Conflitos

- Conflito de conteúdo do mesmo UUID mantém a política existente quando as constraints permitem. A pendência local tem prioridade. Sem pendência, aplica-se somente a revisão remota mais recente.
- O bootstrap é a exceção para dados antigos sem base confirmada. A versão remota existente prevalece, e a versão local divergente é preservada antes da projeção.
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

1. Aplique `supabase/migrations/20261126000001_sync_bootstrap.sql` em homologação após `20261126000000_transactional_sync.sql`. Confira a RPC e o RLS entre duas contas.
2. Valide o APK novo com um banco SQLite v5 e com um banco v8 parcialmente sincronizado. A atualização executa a migration 9 automaticamente na primeira abertura.
3. Aplique a migration Supabase no ambiente de destino **antes** de distribuir o APK novo. Sem a RPC do bootstrap, as pendências de importação são preservadas e aguardam nova tentativa.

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

### Validação física do bootstrap

1. Em homologação, use um aparelho A com dados privados antigos e outro aparelho B com instalação limpa. Anote os treinos, a ordem dos exercícios e os resultados do histórico de A. Inclua uma conta que já tenha parte dos dados na nuvem.
2. Atualize A por cima do APK anterior, sem limpar os dados. Abra offline, confira o histórico, feche e reabra. Reconecte e traga o app ao primeiro plano para disparar o retry. Confira no Supabase a existência dos UUIDs privados e a preservação do catálogo padrão.
3. Entre com a mesma conta em B. Compare treinos, exercícios e séries concluídas. Use uma conta de teste com uma versão mais recente e um tombstone remoto para verificar que a versão remota continua valendo. Inspecione as cópias locais de divergência e o estado do bootstrap no SQLite de A.
4. Repita a abertura de A, alternando entre duas contas. Confira que o bootstrap não reinicia e que os dados de uma conta continuam invisíveis à outra. Preserve A até confirmar a cobertura e o histórico em B.
