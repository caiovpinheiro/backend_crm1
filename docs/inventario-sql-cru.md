# Inventário de SQL cru (E2.2a)

Gerado por `npx tsx scripts/raw-sql-inventory.ts --write` em 2026-11-30. Fonte: AST do TypeScript sobre `src/` (sem testes, `src/test-setup` e `src/generated`). Lista de exceções: `src/lib/raw-sql/raw-sql-exceptions.json`.

**Limite.** A classificação é textual. `org_no_texto` quer dizer que a organização aparece no SQL ou numa interpolação, não que a consulta esteja isolada. O isolamento só se prova com o teste cruzado entre duas organizações (E2.2b). A fonte do identificador é heurística (declaração e parâmetros da função que contém a chamada).

## Totais

| Recorte | Chamadas | Arquivos |
|---|---|---|
| `src/` inteiro | 489 | 87 |
| Motor de IA (`src/services/ai-v2`, `src/services/ai`) | 245 | 22 |

### Por classe

| Classe | `src/` | Motor |
|---|---|---|
| org_no_texto | 272 | 108 |
| sem_org_no_texto | 118 | 75 |
| catalogo_ou_ddl | 99 | 62 |

### Por método

| Método | Chamadas |
|---|---|
| $queryRaw | 173 |
| $executeRawUnsafe | 143 |
| $queryRawUnsafe | 133 |
| $executeRaw | 40 |

### Fonte dos identificadores (consultas sem org no texto)

Uma consulta pode ter mais de uma fonte, então a soma passa do total. `outro` = a heurística não decidiu; revisão manual na E2.2b.

| Fonte (heurística) | `src/` | Motor |
|---|---|---|
| parametro | 64 | 48 |
| outro | 59 | 34 |
| constante | 18 | 14 |
| contexto | 13 | 11 |
| derivado_de_consulta | 13 | 11 |
| gerado | 9 | 9 |
| nenhum | 3 | 0 |

### Grupos de prazo (lista de exceções)

| Grupo | Critério | Prazo provisório | Consultas |
|---|---|---|---|
| G1 | motor, sem org no texto, lê dado pessoal ou conversa | 2027-01-31 | 27 |
| G2 | motor, sem org no texto, outras tabelas | 2027-03-31 | 48 |
| G3 | fora do motor, sem org no texto, lê dado pessoal | 2027-04-30 | 18 |
| G4 | org no texto, catálogo/DDL e demais | 2027-06-30 | 394 |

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
| `src/lib/auth/session-activity.ts` | 1 | 1 | 0 | 0 |  |
| `src/lib/board-invalidation.ts` | 1 | 1 | 0 | 0 |  |
| `src/lib/conversation-inbound.ts` | 1 | 0 | 1 | 0 |  |
| `src/lib/conversation-last-message.ts` | 3 | 0 | 3 | 0 |  |
| `src/lib/deal-import-core.ts` | 2 | 1 | 1 | 0 |  |
| `src/lib/health-check.ts` | 1 | 0 | 0 | 1 |  |
| `src/lib/import-helpers.ts` | 2 | 1 | 1 | 0 |  |
| `src/lib/mcp/tools-tracking.ts` | 1 | 0 | 1 | 0 |  |
| `src/lib/meta-whatsapp/ensure-hidden-at.ts` | 4 | 0 | 0 | 4 |  |
| `src/lib/perf/report.ts` | 1 | 0 | 0 | 1 |  |
| `src/lib/prisma.ts` | 1 | 1 | 0 | 0 |  |
| `src/lib/raw-sql/org-scoped.ts` | 2 | 0 | 2 | 0 |  |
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
| `src/services/ai-v2/agenda-worker.ts` | 21 | 9 | 11 | 1 | sim |
| `src/services/ai-v2/agents.ts` | 2 | 1 | 1 | 0 | sim |
| `src/services/ai-v2/audit.ts` | 5 | 2 | 3 | 0 | sim |
| `src/services/ai-v2/config-review.ts` | 14 | 8 | 4 | 2 | sim |
| `src/services/ai-v2/ensure-schema.ts` | 18 | 0 | 0 | 18 | sim |
| `src/services/ai-v2/feedback.ts` | 23 | 11 | 6 | 6 | sim |
| `src/services/ai-v2/inactivity.ts` | 5 | 1 | 4 | 0 | sim |
| `src/services/ai-v2/learn.ts` | 15 | 7 | 6 | 2 | sim |
| `src/services/ai-v2/listen.ts` | 46 | 18 | 18 | 10 | sim |
| `src/services/ai-v2/material-attachments.ts` | 13 | 6 | 3 | 4 | sim |
| `src/services/ai-v2/media-understanding.ts` | 3 | 2 | 0 | 1 | sim |
| `src/services/ai-v2/model-catalog.ts` | 20 | 13 | 1 | 6 | sim |
| `src/services/ai-v2/replay.ts` | 23 | 10 | 6 | 7 | sim |
| `src/services/ai-v2/reply-quality.ts` | 18 | 8 | 7 | 3 | sim |
| `src/services/ai-v2/rules-export-names.ts` | 1 | 1 | 0 | 0 | sim |
| `src/services/ai-v2/sent-materials.ts` | 3 | 0 | 3 | 0 | sim |
| `src/services/ai-v2/tools.ts` | 1 | 1 | 0 | 0 | sim |
| `src/services/ai-v2/voice.ts` | 7 | 3 | 2 | 2 | sim |
| `src/services/ai/embeddings.ts` | 1 | 1 | 0 | 0 | sim |
| `src/services/ai/retrieval.ts` | 2 | 2 | 0 | 0 | sim |
| `src/services/ai/stuck-inbound-distribution.ts` | 1 | 1 | 0 | 0 | sim |
| `src/services/analytics.ts` | 14 | 13 | 1 | 0 |  |
| `src/services/automation-executor.ts` | 3 | 1 | 1 | 1 |  |
| `src/services/contact-source-options.ts` | 2 | 2 | 0 | 0 |  |
| `src/services/contacts.ts` | 6 | 5 | 1 | 0 |  |
| `src/services/conversations.ts` | 7 | 3 | 4 | 0 |  |
| `src/services/custom-fields.ts` | 21 | 18 | 2 | 1 |  |
| `src/services/dashboard-me.ts` | 3 | 3 | 0 | 0 |  |
| `src/services/dashboard-v2.ts` | 11 | 11 | 0 | 0 |  |
| `src/services/dashboard.ts` | 3 | 2 | 1 | 0 |  |
| `src/services/db-retention.ts` | 3 | 0 | 2 | 1 |  |
| `src/services/deal-duplicates.ts` | 6 | 2 | 1 | 3 |  |
| `src/services/deal-product-price-sync.ts` | 1 | 0 | 1 | 0 |  |
| `src/services/deals.ts` | 12 | 10 | 1 | 1 |  |
| `src/services/demands.ts` | 4 | 0 | 1 | 3 |  |
| `src/services/distribution/leads/engine.ts` | 4 | 3 | 0 | 1 |  |
| `src/services/email-schema-ensure.ts` | 4 | 0 | 0 | 4 |  |
| `src/services/inventory.ts` | 1 | 1 | 0 | 0 |  |
| `src/services/kanban-filters.ts` | 21 | 21 | 0 | 0 |  |
| `src/services/mcp/retention.ts` | 1 | 0 | 1 | 0 |  |
| `src/services/painel-deals.ts` | 5 | 5 | 0 | 0 |  |
| `src/services/painel-insights.ts` | 2 | 2 | 0 | 0 |  |
| `src/services/painel-primary-fallback.ts` | 1 | 0 | 0 | 1 |  |
| `src/services/painel-service.ts` | 15 | 15 | 0 | 0 |  |
| `src/services/painel-snapshots.ts` | 3 | 3 | 0 | 0 |  |
| `src/services/painel-team.ts` | 6 | 6 | 0 | 0 |  |
| `src/services/quota.ts` | 3 | 3 | 0 | 0 |  |
| `src/services/system-activity.ts` | 2 | 1 | 1 | 0 |  |
| `src/services/system-presence.ts` | 3 | 3 | 0 | 0 |  |
| `src/services/tabulation-analytics.ts` | 3 | 0 | 3 | 0 |  |
| `src/services/whatsapp-call-consent-webhook.ts` | 3 | 3 | 0 | 0 |  |
| `src/services/whatsapp-session-expiry-sweeper.ts` | 1 | 1 | 0 | 0 |  |
| `src/workers/campaigns-worker.ts` | 2 | 2 | 0 | 0 |  |
| `src/workers/distribution-worker.ts` | 1 | 1 | 0 | 0 |  |

## Consultas sem organização no texto

Motor primeiro (grupos G1 e G2), depois o resto (G3 e G4). `?` = valor interpolado.

| Local | Função | Tipo | Tabelas | Dado pessoal | Fonte do id |
|---|---|---|---|---|---|
| `src/services/ai-v2/agenda-worker.ts:107` | `finish` | UPDATE | `ai_v2_scheduled_sends` | sim | outro, parametro |
| `src/services/ai-v2/agenda-worker.ts:126` | `reschedule` | UPDATE | `ai_v2_scheduled_sends` | sim | parametro |
| `src/services/ai-v2/agenda-worker.ts:136` | `claimAgendaRow` | UPDATE | `ai_v2_scheduled_sends` | sim | parametro |
| `src/services/ai-v2/agenda-worker.ts:146` | `failStaleSending` | UPDATE | `ai_v2_scheduled_sends` | sim | outro |
| `src/services/ai-v2/agenda-worker.ts:229` | `followUpRowsSince` | SELECT | `ai_v2_scheduled_sends` | sim | outro, parametro |
| `src/services/ai-v2/agenda-worker.ts:358` | `loadSnapshotData` | SELECT | `ai_simple_conversation_states` | sim | derivado_de_consulta |
| `src/services/ai-v2/agenda-worker.ts:376` | `loadSnapshotData` | SELECT | `messages` | sim | derivado_de_consulta |
| `src/services/ai-v2/agenda-worker.ts:389` | `loadSnapshotData` | SELECT | `messages` | sim | derivado_de_consulta, outro |
| `src/services/ai-v2/agenda-worker.ts:403` | `loadSnapshotData` | SELECT | `ai_v2_scheduled_sends` | sim | derivado_de_consulta, outro |
| `src/services/ai-v2/agenda-worker.ts:439` | `writeAgendaMessage` | SELECT | `messages` | sim | parametro |
| `src/services/ai-v2/agenda-worker.ts:504` | `lastAgentMessageId` | SELECT | `messages` | sim | outro, parametro |
| `src/services/ai-v2/audit.ts:270` | `getEngineAudit` | SELECT | `contacts`, `conversations` | sim | derivado_de_consulta |
| `src/services/ai-v2/audit.ts:276` | `getEngineAudit` | SELECT | `messages` | sim | derivado_de_consulta, outro |
| `src/services/ai-v2/audit.ts:286` | `getEngineAudit` | SELECT | `conversations` | sim | derivado_de_consulta, outro, parametro |
| `src/services/ai-v2/inactivity.ts:393` | `writeFollowUp` | SELECT | `messages` | sim | parametro |
| `src/services/ai-v2/inactivity.ts:423` | `followUpSequenceCovers` | SELECT | `deals`, `pipelines`, `stages` | sim | parametro |
| `src/services/ai-v2/inactivity.ts:665` | `saveProgress` | SELECT | `messages` | sim | derivado_de_consulta |
| `src/services/ai-v2/inactivity.ts:670` | `saveProgress` | UPDATE | `ai_simple_conversation_states` | sim | constante, derivado_de_consulta |
| `src/services/ai-v2/listen.ts:256` | `costToday` | SELECT | `ai_v2_listen_samples` | sim | contexto, outro |
| `src/services/ai-v2/listen.ts:869` | `executeSweep` | SELECT | `ai_v2_listen_samples` | sim | contexto |
| `src/services/ai-v2/listen.ts:874` | `executeSweep` | SELECT | `ai_v2_listen_samples` | sim | contexto |
| `src/services/ai-v2/reply-quality.ts:683` | `cached` | SELECT | `ai_v2_reply_quality` | sim | parametro |
| `src/services/ai-v2/reply-quality.ts:802` | `handling` | SELECT | `contacts`, `conversations` | sim | parametro |
| `src/services/ai-v2/reply-quality.ts:806` | `handling` | SELECT | `messages` | sim | parametro |
| `src/services/ai-v2/sent-materials.ts:144` | `lastV2ResetAt` | SELECT | `ai_simple_turn_logs` | sim | parametro |
| `src/services/ai-v2/sent-materials.ts:195` | `recentlyAppliedRuleIds` | SELECT | `ai_simple_turn_logs` | sim | outro, parametro |
| `src/services/ai-v2/sent-materials.ts:206` | `recentlySentMessageModels` | SELECT | `ai_simple_turn_logs` | sim | outro, parametro |
| `src/services/ai-v2/agents.ts:229` | `currentDraftVersion` | SELECT | `ai_agent_configs` |  | parametro |
| `src/services/ai-v2/config-review.ts:471` | `startConfigReview` | UPDATE | `ai_v2_config_reviews` |  | gerado, outro |
| `src/services/ai-v2/config-review.ts:524` | `executeReview` | UPDATE | `ai_v2_config_reviews` |  | constante, contexto, parametro |
| `src/services/ai-v2/config-review.ts:567` | `applyReviewSuggestions` | UPDATE | `ai_v2_config_reviews` |  | constante, parametro |
| `src/services/ai-v2/config-review.ts:588` | `setSuggestionRefused` | UPDATE | `ai_v2_config_reviews` |  | constante, parametro |
| `src/services/ai-v2/feedback.ts:500` | `heartbeat` | UPDATE | `ai_v2_feedback_reports` |  | gerado |
| `src/services/ai-v2/feedback.ts:510` | `startFeedbackReport` | UPDATE | `ai_v2_feedback_reports` |  | gerado, outro |
| `src/services/ai-v2/feedback.ts:519` | `reportStatus` | SELECT | `ai_v2_feedback_reports` |  | parametro |
| `src/services/ai-v2/feedback.ts:548` | `executeFeedback` | UPDATE | `ai_v2_feedback_reports` |  | outro, parametro |
| `src/services/ai-v2/feedback.ts:592` | `executeFeedback` | UPDATE | `ai_v2_feedback_reports` |  | outro, parametro |
| `src/services/ai-v2/feedback.ts:776` | `executeFeedback` | UPDATE | `ai_v2_feedback_reports` |  | constante, outro, parametro |
| `src/services/ai-v2/learn.ts:162` | `markLearnDocAdded` | UPDATE | `ai_v2_learn_runs` |  | constante, parametro |
| `src/services/ai-v2/learn.ts:288` | `heartbeat` | UPDATE | `ai_v2_learn_runs` |  | gerado |
| `src/services/ai-v2/learn.ts:298` | `startLearnRun` | UPDATE | `ai_v2_learn_runs` |  | gerado, outro |
| `src/services/ai-v2/learn.ts:307` | `isCanceled` | SELECT | `ai_v2_learn_runs` |  | parametro |
| `src/services/ai-v2/learn.ts:392` | `progress` | UPDATE | `ai_v2_learn_runs` |  | constante, outro, parametro |
| `src/services/ai-v2/learn.ts:479` | `executeLearn` | UPDATE | `ai_v2_learn_runs` |  | constante, outro, parametro |
| `src/services/ai-v2/listen.ts:252` | `costToday` | SELECT | `ai_v2_listen_runs` |  | contexto, outro |
| `src/services/ai-v2/listen.ts:265` | `originNames` | SELECT | `pipelines`, `stages` |  | parametro |
| `src/services/ai-v2/listen.ts:355` | `getListenState` | SELECT | `ai_v2_listen_runs` |  | derivado_de_consulta |
| `src/services/ai-v2/listen.ts:446` | `startListen` | UPDATE | `ai_v2_listen_sessions` |  | outro |
| `src/services/ai-v2/listen.ts:479` | `set` | UPDATE | `ai_v2_listen_sessions` |  | outro, parametro |
| `src/services/ai-v2/listen.ts:677` | `claimSweep` | UPDATE | `ai_v2_listen_runs`, `ai_v2_listen_sessions` |  | contexto, outro |
| `src/services/ai-v2/listen.ts:708` | `sweepAllListenSessions` | SELECT | `ai_v2_listen_sessions` |  | outro |
| `src/services/ai-v2/listen.ts:768` | `heartbeat` | UPDATE | `ai_v2_listen_runs` |  | parametro |
| `src/services/ai-v2/listen.ts:773` | `runSweep` | UPDATE | `ai_v2_listen_runs` |  | outro, parametro |
| `src/services/ai-v2/listen.ts:809` | `progress` | UPDATE | `ai_v2_listen_runs` |  | outro, parametro |
| `src/services/ai-v2/listen.ts:895` | `replace` | UPDATE | `ai_v2_listen_proposals` |  | contexto, parametro |
| `src/services/ai-v2/listen.ts:1042` | `executeSweep` | UPDATE | `ai_v2_listen_runs` |  | constante, outro, parametro |
| `src/services/ai-v2/listen.ts:1047` | `executeSweep` | UPDATE | `ai_v2_listen_sessions` |  | constante, contexto, outro |
| `src/services/ai-v2/listen.ts:1107` | `mark` | UPDATE | `ai_v2_listen_proposals` |  | contexto, parametro |
| `src/services/ai-v2/listen.ts:1139` | `refuseListenProposal` | UPDATE | `ai_v2_listen_proposals` |  | contexto, outro, parametro |
| `src/services/ai-v2/material-attachments.ts:163` | `addMaterialAttachment` | SELECT | `ai_v2_material_attachments` |  | gerado |
| `src/services/ai-v2/material-attachments.ts:223` | `attachmentsForDocs` | SELECT | `ai_agent_knowledge_docs`, `ai_v2_material_attachments` |  | constante, derivado_de_consulta, parametro |
| `src/services/ai-v2/material-attachments.ts:246` | `attachmentsByIds` | SELECT | `ai_v2_material_attachments` |  | parametro |
| `src/services/ai-v2/model-catalog.ts:476` | `refreshOrgModelCatalog` | UPDATE | `ai_v2_model_catalog_refreshes` |  | constante, gerado |
| `src/services/ai-v2/replay.ts:594` | `runStatus` | SELECT | `ai_simple_replay_runs` |  | parametro |
| `src/services/ai-v2/replay.ts:812` | `startReplay` | UPDATE | `ai_simple_replay_runs` |  | gerado, outro |
| `src/services/ai-v2/replay.ts:833` | `heartbeat` | UPDATE | `ai_simple_replay_runs` |  | parametro |
| `src/services/ai-v2/replay.ts:930` | `executeReplayPoints` | UPDATE | `ai_simple_replay_runs` |  | contexto, parametro |
| `src/services/ai-v2/replay.ts:1030` | `processOne` | UPDATE | `ai_simple_replay_runs` |  | outro, parametro |
| `src/services/ai-v2/replay.ts:1055` | `executeReplayPoints` | UPDATE | `ai_simple_replay_runs` |  | outro, parametro |
| `src/services/ai-v2/reply-quality.ts:673` | `startQualityRun` | UPDATE | `ai_v2_quality_runs` |  | gerado, outro |
| `src/services/ai-v2/reply-quality.ts:708` | `publishedVersions` | SELECT | `ai_agent_config_versions` |  | parametro |
| `src/services/ai-v2/reply-quality.ts:743` | `progress` | UPDATE | `ai_v2_quality_runs` |  | constante, parametro |
| `src/services/ai-v2/reply-quality.ts:848` | `executeQualityRun` | UPDATE | `ai_v2_quality_runs` |  | constante, outro, parametro |
| `src/services/ai-v2/voice.ts:278` | `tryGetAgentVoiceKey` | SELECT | `ai_agent_configs` |  | parametro |
| `src/services/ai-v2/voice.ts:312` | `voiceCharsSince` | SELECT | `ai_simple_voice_usage` |  | parametro |
| `src/lib/conversation-inbound.ts:35` | `touchInbound` | UPDATE | `conversations` | sim | parametro |
| `src/lib/conversation-last-message.ts:108` | `touchConversationLastMessageAt` | UPDATE | `conversations` | sim | parametro |
| `src/lib/conversation-last-message.ts:145` | `run` | UPDATE | `contacts`, `conversations` | sim | parametro |
| `src/lib/conversation-last-message.ts:180` | `carryContactLastMessage` | UPDATE | `contacts` | sim | parametro |
| `src/lib/mcp/tools-tracking.ts:166` | `grouped` | SELECT | `contacts`, `deals`, `pipelines`, `stages` | sim | outro, parametro |
| `src/lib/status-write-buffer.ts:297` | `flushMessages` | UPDATE | `messages` | sim | outro |
| `src/scripts/backfill-conversation-first-inbound-at.ts:196` | `main` | SELECT | `conversations`, `messages` | sim | outro |
| `src/scripts/backfill-conversation-first-inbound-at.ts:281` | `main` | SELECT | `conversations`, `messages` | sim | constante, outro |
| `src/scripts/backfill-conversation-first-inbound-at.ts:308` | `main` | UPDATE | `conversations`, `messages` | sim | outro |
| `src/scripts/backfill-conversation-first-inbound-at.ts:323` | `main` | SELECT | `messages` | sim | outro |
| `src/services/analytics.ts:340` | `getLeadSources` | WITH | `contacts`, `deals` | sim | contexto |
| `src/services/contacts.ts:932` | `getContactById` | SELECT | `contacts` | sim | parametro |
| `src/services/conversations.ts:2041` | `countConversationsLikeList` | SELECT | `conversations` | sim | outro |
| `src/services/conversations.ts:2275` | `tryComputeHistTabCountsOneSql` | SELECT | `conversations` | sim | outro |
| `src/services/conversations.ts:2343` | `tryComputeActiveTabCountsOneSql` | SELECT | `conversations` | sim | outro |
| `src/services/dashboard.ts:600` | `getDashboard` | SELECT | `deals`, `stages` | sim | outro |
| `src/services/deal-product-price-sync.ts:116` | `recalcDealValues` | UPDATE | `deal_products`, `deals` | sim | outro |
| `src/services/deals.ts:2617` | `moveDeal` | SELECT | `deals` | sim | parametro |
| `src/app/api/monitor/agents/route.ts:66` | `GET` | SELECT | `agent_statuses`, `users` |  | — |
| `src/app/api/products/route.ts:66` | `searchProductIds` | SELECT | `course_configs`, `products` |  | outro, parametro |
| `src/app/api/products/route.ts:87` | `searchProductIds` | SELECT | `products` |  | outro |
| `src/app/api/users/[id]/route.ts:349` | `DELETE` | UPDATE | `discount_requests` |  | contexto |
| `src/lib/deal-import-core.ts:196` | `preloadOwnersByEmail` | SELECT | `users` |  | derivado_de_consulta |
| `src/lib/import-helpers.ts:42` | `findUserIdByEmailCI` | SELECT | `users` |  | outro |
| `src/lib/raw-sql/org-scoped.ts:43` | `queryRawForOrg` | OTHER | (SQL dinâmico) |  | parametro |
| `src/lib/raw-sql/org-scoped.ts:53` | `executeRawForOrg` | OTHER | (SQL dinâmico) |  | parametro |
| `src/lib/status-write-buffer.ts:270` | `flushRecipients` | UPDATE | `campaign_recipients` |  | outro |
| `src/services/activity-outbox.ts:202` | `cleanupActivityOutbox` | DELETE | `activity_outbox` |  | parametro |
| `src/services/activity-outbox.ts:371` | `projectTabulationOutboxBatch` | SELECT | `activity_outbox` |  | parametro |
| `src/services/activity-outbox.ts:621` | `projectConversationClosedOutboxBatch` | SELECT | `activity_outbox` |  | parametro |
| `src/services/automation-executor.ts:5143` | `chosenIndex` | UPDATE | `automation_round_robin_states` |  | outro, parametro |
| `src/services/conversations.ts:1265` | `findCollapsedConversationPage` | OTHER | (SQL dinâmico) |  | outro |
| `src/services/custom-fields.ts:384` | `getContactCustomFieldValuesRaw` | SELECT | `custom_fields` |  | — |
| `src/services/custom-fields.ts:489` | `getDealCustomFieldValuesRaw` | SELECT | `custom_fields` |  | — |
| `src/services/db-retention.ts:197` | `runDbRetention` | SELECT | — |  | outro |
| `src/services/db-retention.ts:220` | `runDbRetention` | DELETE | — |  | constante, outro |
| `src/services/deal-duplicates.ts:152` | `runFrozenPairsSql` | WITH | (SQL dinâmico) |  | derivado_de_consulta, outro, parametro |
| `src/services/demands.ts:279` | `ensureDemandTables` | OTHER | (SQL dinâmico) |  | outro |
| `src/services/mcp/retention.ts:32` | `deleteInBatches` | OTHER | (SQL dinâmico) |  | parametro |
| `src/services/system-activity.ts:216` | `sweepInactiveActivitySessions` | WITH | `system_activity_sessions` |  | outro |
| `src/services/tabulation-analytics.ts:365` | `getTabulationAnalytics` | WITH | `activity_events` |  | outro |
| `src/services/tabulation-analytics.ts:375` | `getTabulationAnalytics` | WITH | `activity_events` |  | constante, outro |
| `src/services/tabulation-analytics.ts:384` | `getTabulationAnalytics` | WITH | `activity_events` |  | constante, outro |

