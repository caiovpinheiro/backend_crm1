# Inventário de SQL cru (E2.2a)

Gerado por `npx tsx scripts/raw-sql-inventory.ts --write`; o CI falha se este arquivo divergir do código (`raw-sql-gate.test.ts`). Fonte: AST do TypeScript sobre `src/` (sem testes, `src/test-setup` e `src/generated`). Fonte de verdade da catraca: `src/lib/raw-sql/raw-sql-exceptions.json`.

**Limite.** A classificação é textual. `org_no_texto` quer dizer que a organização aparece no SQL ou numa interpolação, não que a consulta esteja isolada. O invólucro (`queryRawForOrg`/`executeRawForOrg`) só prova que a organização é PARÂMETRO da consulta; não prova filtro. Isolamento só se prova com o teste cruzado entre duas organizações (E2.2b). A fonte do identificador é heurística.

## Totais

| Recorte | Chamadas | Arquivos |
|---|---|---|
| `src/` inteiro | 563 | 99 |
| Motor de IA (`src/services/ai-v2`, `src/services/ai`) | 275 | 27 |

| Classe | `src/` | Motor |
|---|---|---|
| org_no_texto | 308 | 128 |
| sem_org_no_texto | 133 | 84 |
| catalogo_ou_ddl | 122 | 63 |

| Via | Chamadas |
|---|---|
| cru | 554 |
| involucro | 9 |

| Método | Chamadas |
|---|---|
| $queryRaw | 174 |
| $executeRawUnsafe | 169 |
| $queryRawUnsafe | 168 |
| $executeRaw | 43 |
| queryRawForOrg | 9 |

### Fonte dos identificadores (consultas sem org no texto)

Uma consulta pode ter mais de uma fonte, então a soma passa do total. `outro` = a heurística não decidiu; revisão manual na E2.2b.

| Fonte (heurística) | `src/` | Motor |
|---|---|---|
| parametro | 70 | 51 |
| outro | 69 | 40 |
| constante | 27 | 17 |
| derivado_de_consulta | 20 | 16 |
| contexto | 14 | 11 |
| gerado | 9 | 9 |
| nenhum | 3 | 0 |

## Lista de exceções

487 consultas existentes. Prazo vencido é listado e **não** quebra o CI (`prazoBloqueante: false`, até decisão do dono).

| Grupo | Critério | Prazo provisório | Consultas |
|---|---|---|---|
| G1 | motor, sem org no texto, lê dado pessoal ou conversa | 2027-01-31 | 27 |
| G2 | motor, sem org no texto, outras tabelas | 2027-03-31 | 48 |
| G3 | fora do motor, sem org no texto, lê dado pessoal | 2027-04-30 | 18 |
| G4 | org no texto, catálogo/DDL e demais | 2027-06-30 | 394 |

## Aceitas fora da lista

Toda anotação `raw-sql-revisado:` e todo uso do invólucro aparecem aqui: são o que o revisor do PR precisa ler.

| Arquivo | Função | Via | Tabelas | Motivo |
|---|---|---|---|---|
| `src/app/api/webhooks/stripe/__tests__/stripe-db-kit.ts` | `configure` | cru | — | DDL/DML de teste em Postgres descartável com tabelas e06_* próprias; nunca roda em produção. |
| `src/app/api/webhooks/stripe/__tests__/stripe-db-kit.ts` | `configure` | cru | — | DDL/DML de teste em Postgres descartável com tabelas e06_* próprias; nunca roda em produção. |
| `src/app/api/webhooks/stripe/__tests__/stripe-db-kit.ts` | `effects` | cru | — | DDL/DML de teste em Postgres descartável com tabelas e06_* próprias; nunca roda em produção. |
| `src/app/api/webhooks/stripe/__tests__/stripe-db-kit.ts` | `install` | cru | — | DDL/DML de teste em Postgres descartável com tabelas e06_* próprias; nunca roda em produção. |
| `src/app/api/webhooks/stripe/__tests__/stripe-db-kit.ts` | `install` | cru | `IF` | DDL/DML de teste em Postgres descartável com tabelas e06_* próprias; nunca roda em produção. |
| `src/app/api/webhooks/stripe/__tests__/stripe-db-kit.ts` | `install` | cru | `IF` | DDL/DML de teste em Postgres descartável com tabelas e06_* próprias; nunca roda em produção. |
| `src/app/api/webhooks/stripe/__tests__/stripe-db-kit.ts` | `install` | cru | `c` | DDL/DML de teste em Postgres descartável com tabelas e06_* próprias; nunca roda em produção. |
| `src/app/api/webhooks/stripe/__tests__/stripe-db-kit.ts` | `install` | cru | — | DDL/DML de teste em Postgres descartável com tabelas e06_* próprias; nunca roda em produção. |
| `src/app/api/webhooks/stripe/__tests__/stripe-db-kit.ts` | `install` | cru | `ON` | DDL/DML de teste em Postgres descartável com tabelas e06_* próprias; nunca roda em produção. |
| `src/app/api/webhooks/stripe/__tests__/stripe-db-kit.ts` | `uninstall` | cru | — | DDL/DML de teste em Postgres descartável com tabelas e06_* próprias; nunca roda em produção. |
| `src/app/api/webhooks/stripe/__tests__/stripe-db-kit.ts` | `uninstall` | cru | — | DDL/DML de teste em Postgres descartável com tabelas e06_* próprias; nunca roda em produção. |
| `src/app/api/webhooks/stripe/__tests__/stripe-db-kit.ts` | `uninstall` | cru | `IF` | DDL/DML de teste em Postgres descartável com tabelas e06_* próprias; nunca roda em produção. |
| `src/app/api/webhooks/stripe/__tests__/stripe-db-kit.ts` | `uninstall` | cru | — | DDL/DML de teste em Postgres descartável com tabelas e06_* próprias; nunca roda em produção. |
| `src/app/api/webhooks/stripe/__tests__/stripe-db-kit.ts` | `waitEffectInFlight` | cru | `pg_stat_activity` | DDL/DML de teste em Postgres descartável com tabelas e06_* próprias; nunca roda em produção. |
| `src/app/api/webhooks/stripe/route.ts` | `lockOrg` | cru | — | só pg_advisory_xact_lock por org; não lê nem grava tabela. |
| `src/lib/board-invalidation.ts` | `primeMessageBoardScopes` | involucro | `deals`, `stages` | só ids de negócio e pipeline, filtro `organizationId` da org do lote e contatos dessa org (mesma consulta de `findMessageBoardScope`, agrupada por contato). |
| `src/services/ai-v2/agenda-worker.ts` | `anchoredOnAutomation` | cru | `messages` | worker de sistema; mensagem por id, pela conversa E organizationId da própria linha; devolve só se é de automação, sem dado pessoal |
| `src/services/ai-v2/agenda-worker.ts` | `automationTimes` | cru | `automation_contexts`, `messages` | worker de sistema; mensagens pela conversa da própria linha e automações por contactId E organizationId; devolve só horários, sem dado pessoal |
| `src/services/ai-v2/agenda-worker.ts` | `cancelRepliedFollowUps` | cru | `ai_v2_scheduled_sends`, `conversations` | worker de sistema cross-tenant; só muda o estado de linhas PENDING da própria agenda, casando conversa e org, sem dado pessoal |
| `src/services/ai-v2/agenda-worker.ts` | `cancelStaleStageRows` | cru | `ai_agent_configs`, `ai_v2_scheduled_sends`, `dealStageIdAtCreate`, `deals`, `pipelines`, `stages` | worker de sistema cross-tenant; restrito aos agentes com resume e às orgs deles |
| `src/services/ai-v2/agenda-worker.ts` | `cancelStaleStageRows` | cru | `ai_v2_scheduled_sends` | worker de sistema; cancela por id linha PENDING já lida acima com agente, negócio e org casados, sem dado pessoal |
| `src/services/ai-v2/agenda-worker.ts` | `createQuestionEvents` | cru | `activities`, `activity_comments`, `ai_agent_configs`, `ai_simple_conversation_states`, `ai_v2_scheduled_sends`, `conversations`, `users` | worker de sistema cross-tenant; restrito aos agentes com resume e às orgs deles; lê motivo/pergunta/resposta (pode ter dado pessoal) para a tarefa ou o evento da mesma org |
| `src/services/ai-v2/agenda-worker.ts` | `dispatchAgendaRow` | cru | `messages` | worker de sistema; conversationId da própria linha, já conferida com organizationId em loadSnapshotData; devolve só contagem, sem dado pessoal |
| `src/services/ai-v2/agenda-worker.ts` | `failStaleEvents` | cru | `ai_v2_scheduled_sends` | worker de sistema cross-tenant; muda só linhas da própria agenda paradas em SENDING e devolve cada uma com a sua organização, usada na tarefa; lê motivo/resposta (pode ter dado pessoal) para a tarefa da mesma org |
| `src/services/ai-v2/agenda-worker.ts` | `holdAgendaRow` | cru | `ai_v2_scheduled_sends` | worker de sistema sem contexto de org; atualiza por id a própria linha já lida em listDue (mesmo padrão de reschedule), sem dado pessoal |
| `src/services/ai-v2/agenda-worker.ts` | `listPlanAgents` | cru | `ai_agent_configs` | worker de sistema cross-tenant (como a consulta de candidatos logo abaixo); lê só id do usuário, org e o hash da régua dos agentes, sem dado pessoal |
| `src/services/ai-v2/agenda-worker.ts` | `listRecentlyChangedConversations` | cru | `ai_v2_scheduled_sends`, `conversations`, `deals`, `messages` | worker de sistema cross-tenant; restrito às orgs dos agentes com régua e devolve só ids de conversa, sem dado pessoal |
| `src/services/ai-v2/agenda-worker.ts` | `listResumeAgents` | cru | `ai_agent_configs` | worker de sistema cross-tenant; lê só id do usuário e org dos agentes, sem dado pessoal |
| `src/services/ai-v2/agenda-worker.ts` | `loadFacts` | cru | `ai_v2_scheduled_sends` | worker de sistema; grava por id, na própria linha em SENDING, só o código do ponto de parada (e o id do sinal configurado), sem dado pessoal |
| `src/services/ai-v2/agenda-worker.ts` | `moveTeamRows` | cru | `ai_agent_configs`, `ai_v2_scheduled_sends`, `conversations`, `users` | worker de sistema cross-tenant; restrito aos agentes com resume e às orgs deles; lê motivo/pergunta/resposta (pode ter dado pessoal) para a tarefa ou o evento da mesma org |
| `src/services/ai-v2/agenda-worker.ts` | `onlyNoiseInbound` | cru | `messages` | worker de sistema; conversationId vem da candidata já filtrada por org em listPlanCandidates; lê texto da pessoa só para classificar ruído em memória, sem gravar nem registrar |
| `src/services/ai-v2/agenda-worker.ts` | `readResumeState` | cru | `activities`, `ai_simple_conversation_states`, `ai_v2_scheduled_sends`, `conversations`, `distribution_pending`, `users` | worker de sistema sem contexto de org; conversa por id E organizationId da linha; lê collectedVariables (pode ter dado pessoal) só para as marcas do gateway, sem gravar nem registrar |
| `src/services/ai-v2/agenda-worker.ts` | `rescheduleClearingStopReadMark` | cru | `ai_v2_scheduled_sends` | worker de sistema sem contexto de org; atualiza por id a própria linha já lida em listDue (mesmo padrão de reschedule), sem dado pessoal |
| `src/services/ai-v2/agenda-worker.ts` | `sequenceCoversDeal` | cru | `deals`, `pipelines`, `stages` | worker de sistema; negócio por id E organizationId da linha; devolve só etapa e funil, sem dado pessoal |
| `src/services/ai-v2/agenda-worker.ts` | `taskForUnsentEvent` | cru | `ai_agent_configs` | worker de sistema; agente por id E organizationId da linha; lê só a configuração, sem dado pessoal |
| `src/services/ai-v2/agenda-worker.ts` | `turnInProgress` | cru | `conversation_turns` | worker de sistema; filtra conversationId E organizationId da linha e devolve só contagem, sem dado pessoal |
| `src/services/ai-v2/agent-task.ts` | `withAgentTaskLock` | cru | — | só pg_advisory_xact_lock(hashtext($1)); não lê nem grava tabela de nenhuma organização. |
| `src/services/ai-v2/agents.ts` | `loadV2AgentPublishSnapshot` | cru | `ai_agent_configs` | filtra a linha do agente por id e "organizationId" (parâmetros $1 e $2). |
| `src/services/ai-v2/agents.ts` | `publishV2AgentVersion` | cru | `ai_agent_configs` | trava a linha do agente filtrando por id e "organizationId" (parâmetros $1 e $2). |
| `src/services/ai-v2/decision-report.ts` | `getDecisionReport` | cru | `ai_simple_turn_logs` | chaves de decisão e de versão do log de turno de um agente, organização como parâmetro ligado ($1), sem texto |
| `src/services/ai-v2/inactivity.ts` | `markTextSent` | cru | `ai_simple_conversation_states` | marca textSent em counters.idleFollowUp por conversationId (id único da conversa), só se a reserva ainda for esta; params ligados. |
| `src/services/ai-v2/inactivity.ts` | `releaseIdleReservation` | cru | `ai_simple_conversation_states` | devolve counters.idleFollowUp por conversationId (id único da conversa), só se a reserva ainda for esta; params ligados. |
| `src/services/ai-v2/inactivity.ts` | `reserveIdleSend` | cru | `ai_simple_conversation_states` | UPDATE por conversationId (id único da conversa, vem do retrato da própria passada) só em counters.idleFollowUp; params ligados. |
| `src/services/ai-v2/lineage-report.ts` | `getLineageReport` | cru | `agentId`, `ai_simple_turn_logs` | agregado por dia sobre chaves de linhagem do log de turno, organização como parâmetro ligado ($1), sem texto |
| `src/services/ai-v2/publish-guard.ts` | `crossOrgReferenceFindings` | cru | — | a consulta é feita justamente para achar linha de OUTRA organização ("organizationId" IS DISTINCT FROM $2); só devolve id e tabela. |
| `src/services/ai/silence-safety-net.ts` | `listCandidates` | cru | `conversations`, `distribution_pending`, `messages` | filtra por organizationId e assignedToId do agente (par vindo do próprio agente); compara colunas entre tabelas, o que o ORM não faz. |
| `src/services/automation-drafts.ts` | `run` | involucro | `automations` | invólucro, sem dado pessoal |
| `src/services/board-card-extras.ts` | `loadAutomationRunsByContact` | involucro | — | só ids, nome da automação, status e contagem de passos; org no WHERE/JOIN de todas as tabelas. |
| `src/services/board-card-extras.ts` | `loadStageEnteredAtByDeal` | involucro | — | só ids e datas de deals/deal_events; org no WHERE das duas tabelas. |
| `src/services/coverage/shadow/shadow-sql.ts` | `bumpEndedEpisodeSeen` | cru | `?` | UPDATE só da tabela de episódios, por conversa+âncora do próprio lote da org do laço. |
| `src/services/coverage/shadow/shadow-sql.ts` | `countEpisodesTodayByConversation` | cru | `?` | conta episódios por conversa do lote já filtrado por org; só leitura da tabela de episódios. |
| `src/services/coverage/shadow/shadow-sql.ts` | `countEpisodesTodayForOrg` | cru | `?` | conta episódios da org do laço ($1 = organizationId); só leitura da tabela de episódios. |
| `src/services/coverage/shadow/shadow-sql.ts` | `deferEpisodeReview` | cru | `?` | UPDATE só da tabela de episódios, por id do episódio já lido da org do laço. |
| `src/services/coverage/shadow/shadow-sql.ts` | `episodesTableReady` | cru | — | catálogo do Postgres (to_regclass), sem dado de tenant. |
| `src/services/coverage/shadow/shadow-sql.ts` | `insertEpisode` | cru | `?` | INSERT só na tabela de episódios; organizationId vem do laço da org habilitada. |
| `src/services/coverage/shadow/shadow-sql.ts` | `listDiscoveryCandidates` | cru | `?`, `ai_simple_conversation_states`, `conversations`, `messages`, `users` | varredura do worker, uma org por vez ($1 = organizationId do laço); só leitura, devolve ids. |
| `src/services/coverage/shadow/shadow-sql.ts` | `listEpisodesDueForReview` | cru | `?` | episódios abertos da org do laço ($1 = organizationId); só leitura da tabela de episódios. |
| `src/services/coverage/shadow/shadow-sql.ts` | `loadConversationStates` | cru | `ai_simple_conversation_states`, `automation_contexts`, `channels`, `conversations`, `messages`, `users` | estado das conversas já escolhidas por consulta com org; só leitura, sem texto de mensagem. |
| `src/services/coverage/shadow/shadow-sql.ts` | `loadPendingInbound` | cru | `messages` | mensagens do cliente das conversas já escolhidas (org do laço); texto só em memória, nunca gravado nem logado. |
| `src/services/coverage/shadow/shadow-sql.ts` | `updateOpenEpisode` | cru | `?` | UPDATE só da tabela de episódios, por id do próprio episódio já lido da org do laço. |
| `src/services/deal-outcome/record.ts` | `loadMessageAuthors` | involucro | `activity_events` | filtro `organizationId` no WHERE; o limite de horário por conversa poda as partições de activity_events. |
| `src/services/deal-outcome/record.ts` | `loadOutboundByDeal` | involucro | `messages` | filtro `organizationId` no WHERE; o limite de horário muda por negócio e o Prisma faria três leituras por conversa. |
| `src/services/deals.ts` | `loadLastNoteAtByDeal` | involucro | `notes` | só MAX(createdAt) de notes por deal/contato, org como filtro em cada ramo; não lê o conteúdo. |
| `src/services/deals.ts` | `markDealsTerminalBatch` | involucro | `deals` | filtro `organizationId` no WHERE e ids lidos pelo client com escopo de org; a posição muda por linha e o Prisma faria um UPDATE por negócio. |
| `src/services/deals.ts` | `terminalEffectNeeds` | cru | — | controle de transação, sem tabela nem parâmetro. |
| `src/services/deals.ts` | `terminalEffectNeeds` | cru | — | controle de transação, sem tabela nem parâmetro. |
| `src/services/deals.ts` | `terminalEffectNeeds` | cru | — | controle de transação, sem tabela nem parâmetro. |
| `src/services/kanban-filters.ts` | `lastNoteInRangeWhere` | involucro | `contacts`, `deals`, `notes` | organizationId filtra notes, deals e contacts em todos os ramos; devolve só ids de negócio |
| `src/services/privacy/post-deletion-check.ts` | `verifyPostDeletion` | cru | — | SET TRANSACTION READ ONLY, sem dado de cliente |
| `src/services/privacy/post-deletion-check.ts` | `verifyPostDeletion` | cru | — | catálogo (to_regclass), nome de tabela constante do registro |
| `src/services/privacy/post-deletion-check.ts` | `verifyPostDeletion` | cru | — | só count(*) por id do titular, sem devolver linha; uso real só com autorização do dono (E0.5c) |
| `src/services/privacy/retention-backlog.ts` | `result` | cru | — | SET TRANSACTION READ ONLY, sem dado de cliente |
| `src/services/privacy/retention-backlog.ts` | `result` | cru | `pg_class`, `pg_stat_user_tables` | catálogo, sem dado de cliente; nome da tabela é constante do registro |
| `src/services/privacy/retention-backlog.ts` | `result` | cru | — | SET LOCAL do teto de tempo, só nesta transação |
| `src/services/privacy/retention-backlog.ts` | `result` | cru | — | contagem agregada entre organizações, sem dado de cliente; identificadores constantes do registro |
| `src/workers/campaigns-worker.ts` | `expireHeldCampaignRecipients` | cru | `campaign_recipients`, `campaigns` | worker de sistema; organizationId explícito no WHERE, só muda status/errorMessage e devolve campaignId |

## Por arquivo

| Arquivo | Total | Org no texto | Sem org | Catálogo/DDL | Motor |
|---|---|---|---|---|---|
| `src/app/api/admin/db-stats/route.ts` | 5 | 0 | 0 | 5 |  |
| `src/app/api/analytics/losses/route.ts` | 1 | 1 | 0 | 0 |  |
| `src/app/api/automations/diagnose/route.ts` | 1 | 0 | 0 | 1 |  |
| `src/app/api/conversations/[id]/call-permission/route.ts` | 1 | 1 | 0 | 0 |  |
| `src/app/api/conversations/[id]/calling-context/route.ts` | 3 | 3 | 0 | 0 |  |
| `src/app/api/monitor/agents/route.ts` | 2 | 1 | 1 | 0 |  |
| `src/app/api/products/route.ts` | 2 | 0 | 2 | 0 |  |
| `src/app/api/settings/departments/[id]/route.ts` | 1 | 1 | 0 | 0 |  |
| `src/app/api/tags/route.ts` | 1 | 1 | 0 | 0 |  |
| `src/app/api/users/[id]/route.ts` | 1 | 0 | 1 | 0 |  |
| `src/app/api/webhooks/stripe/__tests__/stripe-db-kit.ts` | 14 | 2 | 0 | 12 |  |
| `src/app/api/webhooks/stripe/route.ts` | 1 | 0 | 0 | 1 |  |
| `src/lib/auth/session-activity.ts` | 1 | 1 | 0 | 0 |  |
| `src/lib/board-invalidation.ts` | 2 | 2 | 0 | 0 |  |
| `src/lib/conversation-inbound.ts` | 1 | 0 | 1 | 0 |  |
| `src/lib/conversation-last-message.ts` | 3 | 0 | 3 | 0 |  |
| `src/lib/deal-import-core.ts` | 2 | 1 | 1 | 0 |  |
| `src/lib/health-check.ts` | 1 | 0 | 0 | 1 |  |
| `src/lib/import-helpers.ts` | 2 | 1 | 1 | 0 |  |
| `src/lib/mcp/tools-tracking.ts` | 1 | 0 | 1 | 0 |  |
| `src/lib/meta-whatsapp/ensure-hidden-at.ts` | 4 | 0 | 0 | 4 |  |
| `src/lib/perf/report.ts` | 1 | 0 | 0 | 1 |  |
| `src/lib/prisma.ts` | 1 | 1 | 0 | 0 |  |
| `src/lib/rls.ts` | 4 | 0 | 0 | 4 |  |
| `src/lib/status-write-buffer.ts` | 2 | 0 | 2 | 0 |  |
| `src/lib/storage-object-access.ts` | 1 | 1 | 0 | 0 |  |
| `src/scripts/activity-events-partitions.ts` | 3 | 0 | 0 | 3 |  |
| `src/scripts/backfill-conversation-first-inbound-at.ts` | 8 | 2 | 4 | 2 |  |
| `src/scripts/merge-duplicate-conversations.ts` | 1 | 1 | 0 | 0 |  |
| `src/services/activity-alert-push-sweeper.ts` | 1 | 1 | 0 | 0 |  |
| `src/services/activity-feed-stats.ts` | 1 | 1 | 0 | 0 |  |
| `src/services/activity-outbox-metrics.ts` | 1 | 1 | 0 | 0 |  |
| `src/services/activity-outbox.ts` | 7 | 4 | 3 | 0 |  |
| `src/services/ai-v2/actions-report.ts` | 3 | 3 | 0 | 0 | sim |
| `src/services/ai-v2/agenda-worker.ts` | 41 | 23 | 17 | 1 | sim |
| `src/services/ai-v2/agent-task.ts` | 1 | 0 | 0 | 1 | sim |
| `src/services/ai-v2/agents.ts` | 4 | 3 | 1 | 0 | sim |
| `src/services/ai-v2/audit.ts` | 5 | 2 | 3 | 0 | sim |
| `src/services/ai-v2/config-review.ts` | 14 | 8 | 4 | 2 | sim |
| `src/services/ai-v2/decision-report.ts` | 1 | 1 | 0 | 0 | sim |
| `src/services/ai-v2/ensure-schema.ts` | 18 | 0 | 0 | 18 | sim |
| `src/services/ai-v2/feedback.ts` | 23 | 11 | 6 | 6 | sim |
| `src/services/ai-v2/inactivity.ts` | 8 | 1 | 7 | 0 | sim |
| `src/services/ai-v2/learn.ts` | 15 | 7 | 6 | 2 | sim |
| `src/services/ai-v2/lineage-report.ts` | 1 | 1 | 0 | 0 | sim |
| `src/services/ai-v2/listen.ts` | 46 | 18 | 18 | 10 | sim |
| `src/services/ai-v2/material-attachments.ts` | 13 | 6 | 3 | 4 | sim |
| `src/services/ai-v2/media-understanding.ts` | 3 | 2 | 0 | 1 | sim |
| `src/services/ai-v2/model-catalog.ts` | 20 | 13 | 1 | 6 | sim |
| `src/services/ai-v2/publish-guard.ts` | 1 | 1 | 0 | 0 | sim |
| `src/services/ai-v2/replay.ts` | 23 | 10 | 6 | 7 | sim |
| `src/services/ai-v2/reply-quality.ts` | 18 | 8 | 7 | 3 | sim |
| `src/services/ai-v2/rules-export-names.ts` | 1 | 1 | 0 | 0 | sim |
| `src/services/ai-v2/sent-materials.ts` | 3 | 0 | 3 | 0 | sim |
| `src/services/ai-v2/tools.ts` | 1 | 1 | 0 | 0 | sim |
| `src/services/ai-v2/voice.ts` | 7 | 3 | 2 | 2 | sim |
| `src/services/ai/embeddings.ts` | 1 | 1 | 0 | 0 | sim |
| `src/services/ai/retrieval.ts` | 2 | 2 | 0 | 0 | sim |
| `src/services/ai/silence-safety-net.ts` | 1 | 1 | 0 | 0 | sim |
| `src/services/ai/stuck-inbound-distribution.ts` | 1 | 1 | 0 | 0 | sim |
| `src/services/analytics.ts` | 14 | 13 | 1 | 0 |  |
| `src/services/automation-drafts.ts` | 1 | 1 | 0 | 0 |  |
| `src/services/automation-executor.ts` | 3 | 1 | 1 | 1 |  |
| `src/services/board-card-extras.ts` | 2 | 2 | 0 | 0 |  |
| `src/services/contact-source-options.ts` | 2 | 2 | 0 | 0 |  |
| `src/services/contacts.ts` | 6 | 5 | 1 | 0 |  |
| `src/services/conversations.ts` | 7 | 3 | 4 | 0 |  |
| `src/services/coverage/shadow/shadow-sql.ts` | 11 | 4 | 6 | 1 |  |
| `src/services/custom-fields.ts` | 21 | 18 | 2 | 1 |  |
| `src/services/dashboard-me.ts` | 3 | 3 | 0 | 0 |  |
| `src/services/dashboard-v2.ts` | 11 | 11 | 0 | 0 |  |
| `src/services/dashboard.ts` | 3 | 2 | 1 | 0 |  |
| `src/services/db-retention.ts` | 3 | 0 | 2 | 1 |  |
| `src/services/deal-duplicates.ts` | 6 | 2 | 1 | 3 |  |
| `src/services/deal-outcome/record.ts` | 2 | 2 | 0 | 0 |  |
| `src/services/deal-product-price-sync.ts` | 1 | 0 | 1 | 0 |  |
| `src/services/deals.ts` | 17 | 12 | 1 | 4 |  |
| `src/services/demands.ts` | 4 | 0 | 1 | 3 |  |
| `src/services/distribution/leads/engine.ts` | 4 | 3 | 0 | 1 |  |
| `src/services/email-schema-ensure.ts` | 4 | 0 | 0 | 4 |  |
| `src/services/inventory.ts` | 1 | 1 | 0 | 0 |  |
| `src/services/kanban-filters.ts` | 22 | 22 | 0 | 0 |  |
| `src/services/mcp/retention.ts` | 1 | 0 | 1 | 0 |  |
| `src/services/painel-deals.ts` | 5 | 5 | 0 | 0 |  |
| `src/services/painel-insights.ts` | 2 | 2 | 0 | 0 |  |
| `src/services/painel-primary-fallback.ts` | 1 | 0 | 0 | 1 |  |
| `src/services/painel-service.ts` | 15 | 15 | 0 | 0 |  |
| `src/services/painel-snapshots.ts` | 3 | 3 | 0 | 0 |  |
| `src/services/painel-team.ts` | 6 | 6 | 0 | 0 |  |
| `src/services/privacy/post-deletion-check.ts` | 3 | 0 | 1 | 2 |  |
| `src/services/privacy/retention-backlog.ts` | 4 | 0 | 1 | 3 |  |
| `src/services/quota.ts` | 3 | 3 | 0 | 0 |  |
| `src/services/system-activity.ts` | 2 | 1 | 1 | 0 |  |
| `src/services/system-presence.ts` | 3 | 3 | 0 | 0 |  |
| `src/services/tabulation-analytics.ts` | 3 | 0 | 3 | 0 |  |
| `src/services/whatsapp-call-consent-webhook.ts` | 3 | 3 | 0 | 0 |  |
| `src/services/whatsapp-session-expiry-sweeper.ts` | 1 | 1 | 0 | 0 |  |
| `src/workers/campaigns-worker.ts` | 3 | 3 | 0 | 0 |  |
| `src/workers/distribution-worker.ts` | 1 | 1 | 0 | 0 |  |

## Consultas sem organização no texto

Motor primeiro (G1 e G2), depois o resto. A linha atual está em `raw-sql-exceptions.json`.

| Arquivo | Função | Tipo | Tabelas | Dado pessoal | Fonte do id |
|---|---|---|---|---|---|
| `src/services/ai-v2/agenda-worker.ts` | `cancelStaleStageRows` | UPDATE | `ai_v2_scheduled_sends` | sim | outro |
| `src/services/ai-v2/agenda-worker.ts` | `claimAgendaRow` | UPDATE | `ai_v2_scheduled_sends` | sim | parametro |
| `src/services/ai-v2/agenda-worker.ts` | `dispatchAgendaRow` | SELECT | `messages` | sim | derivado_de_consulta, outro |
| `src/services/ai-v2/agenda-worker.ts` | `failStaleSending` | UPDATE | `ai_v2_scheduled_sends` | sim | outro |
| `src/services/ai-v2/agenda-worker.ts` | `finish` | UPDATE | `ai_v2_scheduled_sends` | sim | outro, parametro |
| `src/services/ai-v2/agenda-worker.ts` | `followUpRowsSince` | SELECT | `ai_v2_scheduled_sends` | sim | outro, parametro |
| `src/services/ai-v2/agenda-worker.ts` | `holdAgendaRow` | UPDATE | `ai_v2_scheduled_sends` | sim | outro, parametro |
| `src/services/ai-v2/agenda-worker.ts` | `lastAgentMessageId` | SELECT | `messages` | sim | outro, parametro |
| `src/services/ai-v2/agenda-worker.ts` | `loadFacts` | UPDATE | `ai_v2_scheduled_sends` | sim | derivado_de_consulta, outro |
| `src/services/ai-v2/agenda-worker.ts` | `loadSnapshotData` | SELECT | `messages` | sim | derivado_de_consulta |
| `src/services/ai-v2/agenda-worker.ts` | `loadSnapshotData` | SELECT | `messages` | sim | derivado_de_consulta, outro |
| `src/services/ai-v2/agenda-worker.ts` | `loadSnapshotData` | SELECT | `ai_v2_scheduled_sends` | sim | derivado_de_consulta, outro |
| `src/services/ai-v2/agenda-worker.ts` | `loadSnapshotData` | SELECT | `ai_simple_conversation_states` | sim | derivado_de_consulta |
| `src/services/ai-v2/agenda-worker.ts` | `onlyNoiseInbound` | SELECT | `messages` | sim | parametro |
| `src/services/ai-v2/agenda-worker.ts` | `reschedule` | UPDATE | `ai_v2_scheduled_sends` | sim | parametro |
| `src/services/ai-v2/agenda-worker.ts` | `rescheduleClearingStopReadMark` | UPDATE | `ai_v2_scheduled_sends` | sim | parametro |
| `src/services/ai-v2/agenda-worker.ts` | `writeAgendaMessage` | SELECT | `messages` | sim | parametro |
| `src/services/ai-v2/audit.ts` | `getEngineAudit` | SELECT | `messages` | sim | derivado_de_consulta, outro |
| `src/services/ai-v2/audit.ts` | `getEngineAudit` | SELECT | `conversations` | sim | derivado_de_consulta, outro, parametro |
| `src/services/ai-v2/audit.ts` | `getEngineAudit` | SELECT | `contacts`, `conversations` | sim | derivado_de_consulta |
| `src/services/ai-v2/inactivity.ts` | `followUpSequenceCovers` | SELECT | `deals`, `pipelines`, `stages` | sim | parametro |
| `src/services/ai-v2/inactivity.ts` | `markTextSent` | UPDATE | `ai_simple_conversation_states` | sim | constante, derivado_de_consulta |
| `src/services/ai-v2/inactivity.ts` | `releaseIdleReservation` | UPDATE | `ai_simple_conversation_states` | sim | constante, derivado_de_consulta, outro |
| `src/services/ai-v2/inactivity.ts` | `reserveIdleSend` | UPDATE | `ai_simple_conversation_states` | sim | constante, derivado_de_consulta, outro |
| `src/services/ai-v2/inactivity.ts` | `saveProgress` | UPDATE | `ai_simple_conversation_states` | sim | constante, derivado_de_consulta |
| `src/services/ai-v2/inactivity.ts` | `saveProgress` | SELECT | `messages` | sim | derivado_de_consulta |
| `src/services/ai-v2/inactivity.ts` | `writeFollowUp` | SELECT | `messages` | sim | parametro |
| `src/services/ai-v2/listen.ts` | `costToday` | SELECT | `ai_v2_listen_samples` | sim | contexto, outro |
| `src/services/ai-v2/listen.ts` | `executeSweep` | SELECT | `ai_v2_listen_samples` | sim | contexto |
| `src/services/ai-v2/listen.ts` | `executeSweep` | SELECT | `ai_v2_listen_samples` | sim | contexto |
| `src/services/ai-v2/reply-quality.ts` | `cached` | SELECT | `ai_v2_reply_quality` | sim | parametro |
| `src/services/ai-v2/reply-quality.ts` | `handling` | SELECT | `contacts`, `conversations` | sim | parametro |
| `src/services/ai-v2/reply-quality.ts` | `handling` | SELECT | `messages` | sim | parametro |
| `src/services/ai-v2/sent-materials.ts` | `lastV2ResetAt` | SELECT | `ai_simple_turn_logs` | sim | parametro |
| `src/services/ai-v2/sent-materials.ts` | `recentlyAppliedRuleIds` | SELECT | `ai_simple_turn_logs` | sim | outro, parametro |
| `src/services/ai-v2/sent-materials.ts` | `recentlySentMessageModels` | SELECT | `ai_simple_turn_logs` | sim | outro, parametro |
| `src/services/ai-v2/agents.ts` | `currentDraftVersion` | SELECT | `ai_agent_configs` |  | parametro |
| `src/services/ai-v2/config-review.ts` | `applyReviewSuggestions` | UPDATE | `ai_v2_config_reviews` |  | constante, parametro |
| `src/services/ai-v2/config-review.ts` | `executeReview` | UPDATE | `ai_v2_config_reviews` |  | constante, contexto, parametro |
| `src/services/ai-v2/config-review.ts` | `setSuggestionRefused` | UPDATE | `ai_v2_config_reviews` |  | constante, parametro |
| `src/services/ai-v2/config-review.ts` | `startConfigReview` | UPDATE | `ai_v2_config_reviews` |  | gerado, outro |
| `src/services/ai-v2/feedback.ts` | `executeFeedback` | UPDATE | `ai_v2_feedback_reports` |  | outro, parametro |
| `src/services/ai-v2/feedback.ts` | `executeFeedback` | UPDATE | `ai_v2_feedback_reports` |  | outro, parametro |
| `src/services/ai-v2/feedback.ts` | `executeFeedback` | UPDATE | `ai_v2_feedback_reports` |  | constante, outro, parametro |
| `src/services/ai-v2/feedback.ts` | `heartbeat` | UPDATE | `ai_v2_feedback_reports` |  | gerado |
| `src/services/ai-v2/feedback.ts` | `reportStatus` | SELECT | `ai_v2_feedback_reports` |  | parametro |
| `src/services/ai-v2/feedback.ts` | `startFeedbackReport` | UPDATE | `ai_v2_feedback_reports` |  | gerado, outro |
| `src/services/ai-v2/learn.ts` | `executeLearn` | UPDATE | `ai_v2_learn_runs` |  | constante, outro, parametro |
| `src/services/ai-v2/learn.ts` | `heartbeat` | UPDATE | `ai_v2_learn_runs` |  | gerado |
| `src/services/ai-v2/learn.ts` | `isCanceled` | SELECT | `ai_v2_learn_runs` |  | parametro |
| `src/services/ai-v2/learn.ts` | `markLearnDocAdded` | UPDATE | `ai_v2_learn_runs` |  | constante, parametro |
| `src/services/ai-v2/learn.ts` | `progress` | UPDATE | `ai_v2_learn_runs` |  | constante, outro, parametro |
| `src/services/ai-v2/learn.ts` | `startLearnRun` | UPDATE | `ai_v2_learn_runs` |  | gerado, outro |
| `src/services/ai-v2/listen.ts` | `claimSweep` | UPDATE | `ai_v2_listen_runs`, `ai_v2_listen_sessions` |  | contexto, outro |
| `src/services/ai-v2/listen.ts` | `costToday` | SELECT | `ai_v2_listen_runs` |  | contexto, outro |
| `src/services/ai-v2/listen.ts` | `executeSweep` | UPDATE | `ai_v2_listen_runs` |  | constante, outro, parametro |
| `src/services/ai-v2/listen.ts` | `executeSweep` | UPDATE | `ai_v2_listen_sessions` |  | constante, contexto, outro |
| `src/services/ai-v2/listen.ts` | `getListenState` | SELECT | `ai_v2_listen_runs` |  | derivado_de_consulta |
| `src/services/ai-v2/listen.ts` | `heartbeat` | UPDATE | `ai_v2_listen_runs` |  | parametro |
| `src/services/ai-v2/listen.ts` | `mark` | UPDATE | `ai_v2_listen_proposals` |  | contexto, parametro |
| `src/services/ai-v2/listen.ts` | `originNames` | SELECT | `pipelines`, `stages` |  | parametro |
| `src/services/ai-v2/listen.ts` | `progress` | UPDATE | `ai_v2_listen_runs` |  | outro, parametro |
| `src/services/ai-v2/listen.ts` | `refuseListenProposal` | UPDATE | `ai_v2_listen_proposals` |  | contexto, outro, parametro |
| `src/services/ai-v2/listen.ts` | `replace` | UPDATE | `ai_v2_listen_proposals` |  | contexto, parametro |
| `src/services/ai-v2/listen.ts` | `runSweep` | UPDATE | `ai_v2_listen_runs` |  | outro, parametro |
| `src/services/ai-v2/listen.ts` | `set` | UPDATE | `ai_v2_listen_sessions` |  | outro, parametro |
| `src/services/ai-v2/listen.ts` | `startListen` | UPDATE | `ai_v2_listen_sessions` |  | outro |
| `src/services/ai-v2/listen.ts` | `sweepAllListenSessions` | SELECT | `ai_v2_listen_sessions` |  | outro |
| `src/services/ai-v2/material-attachments.ts` | `addMaterialAttachment` | SELECT | `ai_v2_material_attachments` |  | gerado |
| `src/services/ai-v2/material-attachments.ts` | `attachmentsByIds` | SELECT | `ai_v2_material_attachments` |  | parametro |
| `src/services/ai-v2/material-attachments.ts` | `attachmentsForDocs` | SELECT | `ai_agent_knowledge_docs`, `ai_v2_material_attachments` |  | constante, derivado_de_consulta, parametro |
| `src/services/ai-v2/model-catalog.ts` | `refreshOrgModelCatalog` | UPDATE | `ai_v2_model_catalog_refreshes` |  | constante, gerado |
| `src/services/ai-v2/replay.ts` | `executeReplayPoints` | UPDATE | `ai_simple_replay_runs` |  | outro, parametro |
| `src/services/ai-v2/replay.ts` | `executeReplayPoints` | UPDATE | `ai_simple_replay_runs` |  | contexto, parametro |
| `src/services/ai-v2/replay.ts` | `heartbeat` | UPDATE | `ai_simple_replay_runs` |  | parametro |
| `src/services/ai-v2/replay.ts` | `processOne` | UPDATE | `ai_simple_replay_runs` |  | outro, parametro |
| `src/services/ai-v2/replay.ts` | `runStatus` | SELECT | `ai_simple_replay_runs` |  | parametro |
| `src/services/ai-v2/replay.ts` | `startReplay` | UPDATE | `ai_simple_replay_runs` |  | gerado, outro |
| `src/services/ai-v2/reply-quality.ts` | `executeQualityRun` | UPDATE | `ai_v2_quality_runs` |  | constante, outro, parametro |
| `src/services/ai-v2/reply-quality.ts` | `progress` | UPDATE | `ai_v2_quality_runs` |  | constante, parametro |
| `src/services/ai-v2/reply-quality.ts` | `publishedVersions` | SELECT | `ai_agent_config_versions` |  | parametro |
| `src/services/ai-v2/reply-quality.ts` | `startQualityRun` | UPDATE | `ai_v2_quality_runs` |  | gerado, outro |
| `src/services/ai-v2/voice.ts` | `tryGetAgentVoiceKey` | SELECT | `ai_agent_configs` |  | parametro |
| `src/services/ai-v2/voice.ts` | `voiceCharsSince` | SELECT | `ai_simple_voice_usage` |  | parametro |
| `src/lib/conversation-inbound.ts` | `touchInbound` | UPDATE | `conversations` | sim | parametro |
| `src/lib/conversation-last-message.ts` | `carryContactLastMessage` | UPDATE | `contacts` | sim | parametro |
| `src/lib/conversation-last-message.ts` | `run` | UPDATE | `contacts`, `conversations` | sim | parametro |
| `src/lib/conversation-last-message.ts` | `touchConversationLastMessageAt` | UPDATE | `conversations` | sim | parametro |
| `src/lib/mcp/tools-tracking.ts` | `grouped` | SELECT | `contacts`, `deals`, `pipelines`, `stages` | sim | outro, parametro |
| `src/lib/status-write-buffer.ts` | `flushMessages` | UPDATE | `messages` | sim | outro |
| `src/scripts/backfill-conversation-first-inbound-at.ts` | `main` | UPDATE | `conversations`, `messages` | sim | outro |
| `src/scripts/backfill-conversation-first-inbound-at.ts` | `main` | SELECT | `conversations`, `messages` | sim | constante, outro |
| `src/scripts/backfill-conversation-first-inbound-at.ts` | `main` | SELECT | `messages` | sim | outro |
| `src/scripts/backfill-conversation-first-inbound-at.ts` | `main` | SELECT | `conversations`, `messages` | sim | outro |
| `src/services/analytics.ts` | `getLeadSources` | WITH | `contacts`, `deals` | sim | contexto |
| `src/services/contacts.ts` | `getContactById` | SELECT | `contacts` | sim | parametro |
| `src/services/conversations.ts` | `countConversationsLikeList` | SELECT | `conversations` | sim | outro |
| `src/services/conversations.ts` | `tryComputeActiveTabCountsOneSql` | SELECT | `conversations` | sim | outro |
| `src/services/conversations.ts` | `tryComputeHistTabCountsOneSql` | SELECT | `conversations` | sim | outro |
| `src/services/coverage/shadow/shadow-sql.ts` | `loadPendingInbound` | SELECT | `messages` | sim | constante, parametro |
| `src/services/dashboard.ts` | `getDashboard` | SELECT | `deals`, `stages` | sim | outro |
| `src/services/deal-product-price-sync.ts` | `recalcDealValues` | UPDATE | `deal_products`, `deals` | sim | outro |
| `src/services/deals.ts` | `moveDeal` | SELECT | `deals` | sim | parametro |
| `src/app/api/monitor/agents/route.ts` | `GET` | SELECT | `agent_statuses`, `users` |  | — |
| `src/app/api/products/route.ts` | `searchProductIds` | SELECT | `products` |  | outro |
| `src/app/api/products/route.ts` | `searchProductIds` | SELECT | `course_configs`, `products` |  | outro, parametro |
| `src/app/api/users/[id]/route.ts` | `DELETE` | UPDATE | `discount_requests` |  | contexto |
| `src/lib/deal-import-core.ts` | `preloadOwnersByEmail` | SELECT | `users` |  | derivado_de_consulta |
| `src/lib/import-helpers.ts` | `findUserIdByEmailCI` | SELECT | `users` |  | outro |
| `src/lib/status-write-buffer.ts` | `flushRecipients` | UPDATE | `campaign_recipients` |  | outro |
| `src/services/activity-outbox.ts` | `cleanupActivityOutbox` | DELETE | `activity_outbox` |  | parametro |
| `src/services/activity-outbox.ts` | `projectConversationClosedOutboxBatch` | SELECT | `activity_outbox` |  | parametro |
| `src/services/activity-outbox.ts` | `projectTabulationOutboxBatch` | SELECT | `activity_outbox` |  | parametro |
| `src/services/automation-executor.ts` | `chosenIndex` | UPDATE | `automation_round_robin_states` |  | outro, parametro |
| `src/services/conversations.ts` | `findCollapsedConversationPage` | OTHER | (SQL dinâmico) |  | outro |
| `src/services/coverage/shadow/shadow-sql.ts` | `bumpEndedEpisodeSeen` | UPDATE | `?` |  | constante, parametro |
| `src/services/coverage/shadow/shadow-sql.ts` | `countEpisodesTodayByConversation` | SELECT | `?` |  | constante, parametro |
| `src/services/coverage/shadow/shadow-sql.ts` | `deferEpisodeReview` | UPDATE | `?` |  | constante, parametro |
| `src/services/coverage/shadow/shadow-sql.ts` | `insertEpisode` | INSERT | `?` |  | constante, contexto, derivado_de_consulta, outro |
| `src/services/coverage/shadow/shadow-sql.ts` | `updateOpenEpisode` | UPDATE | `?` |  | constante, derivado_de_consulta, outro, parametro |
| `src/services/custom-fields.ts` | `getContactCustomFieldValuesRaw` | SELECT | `custom_fields` |  | — |
| `src/services/custom-fields.ts` | `getDealCustomFieldValuesRaw` | SELECT | `custom_fields` |  | — |
| `src/services/db-retention.ts` | `runDbRetention` | OTHER | — |  | constante, outro |
| `src/services/db-retention.ts` | `runDbRetention` | SELECT | — |  | outro |
| `src/services/deal-duplicates.ts` | `runFrozenPairsSql` | WITH | (SQL dinâmico) |  | derivado_de_consulta, outro, parametro |
| `src/services/demands.ts` | `ensureDemandTables` | OTHER | (SQL dinâmico) |  | outro |
| `src/services/mcp/retention.ts` | `deleteInBatches` | OTHER | (SQL dinâmico) |  | parametro |
| `src/services/privacy/post-deletion-check.ts` | `verifyPostDeletion` | OTHER | (SQL dinâmico) |  | outro |
| `src/services/privacy/retention-backlog.ts` | `result` | OTHER | (SQL dinâmico) |  | outro |
| `src/services/system-activity.ts` | `sweepInactiveActivitySessions` | WITH | `system_activity_sessions` |  | outro |
| `src/services/tabulation-analytics.ts` | `getTabulationAnalytics` | WITH | `activity_events` |  | outro |
| `src/services/tabulation-analytics.ts` | `getTabulationAnalytics` | WITH | `activity_events` |  | constante, outro |
| `src/services/tabulation-analytics.ts` | `getTabulationAnalytics` | WITH | `activity_events` |  | constante, outro |
