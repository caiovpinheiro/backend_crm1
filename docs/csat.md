# Pesquisa de satisfação (CSAT) igual para IA e pessoa

Desligada por padrão. A chave de org `csat.config` nasce AUSENTE = desligado. O código não liga nada; o dono liga por organização (piloto: eqgbwb).

## Como funciona
- Gatilho: só o encerramento (`status=RESOLVED`). Um passo no tick de 60 s do worker de inatividade (`src/services/csat/worker.ts`). `CSAT_WORKER=0` desliga o passo. Sem org ligada, o passo faz UMA leitura (as chaves de configuração) e sai.
- Elegível: `closedAt` entre agora − atraso − 15 min e agora − atraso; com entrada do cliente; canal e escopo da configuração; fora do modo de teste; classe do atendente diferente de `nenhum`. A regra é a mesma para `ia`, `ia_pessoa`, `pessoa_ia` e `pessoa`.
- Ordem dos pulos (cada um fica gravado com o motivo): amostra (`sha256(conversationId) mod 100 < taxa×100`; fora da amostra não gera linha), opt-out, frequência, janela de 24 h, reaberta, kill switch.
- Envio PROATIVO: `checkProactiveSend` com origem `csat` e `withProactiveSendScope("csat")`; sai na conversa encerrada, sem reabrir (não usa `outbound-messaging` nem `sendV2TextMessage`). Mensagem de bot (`aiAgentUserId` nulo, `triggeredByName` "Pesquisa de satisfação"); não marca `hasAgentReply` nem `hasHumanReply`.
- Resposta: `resolvePostCloseInbound` (Meta e Baileys) devolve `survey_answer` quando a mensagem é SÓ o número de 1 a 5 e há pedido `sent` do contato no canal dentro de `answerWindowHours`. A mensagem fica na conversa encerrada: sem ticket, sem IA, sem fluxo. Fora da escala, texto ou pedido vencido seguem o caminho normal. Nenhum texto livre é gravado. Com a pesquisa desligada, nada muda.
- Limite da v1: se o cliente já abriu outro ticket antes de responder, o número cai no ticket aberto e conta como sem resposta.

## Configuração (`csat.config`, JSON; inválido = desligado)
`enabled` (false), `question`, `questionVersion` (1), `sampleRate` (0,2), `minDaysBetweenPerContact` (30), `delayMinutes` (5), `answerWindowHours` (24), `channels` (["whatsapp"]), `channelIds` e `departmentIds` (vazio = todos), `optOutTerms` (vazio = termos padrão do agendamento).

## Tabela e retenção
`conversation_csat` (migração `20261211120000_conversation_csat`, tabela nova, idempotente, sem CONCURRENTLY). FKs para `conversations` e `contacts`: aplicar antes do deploy com `SET lock_timeout = '3s'` (instruções no cabeçalho da migração). Retenção `DB_RETENTION_CSAT_DAYS` (400), com o índice em `createdAt`. Exclusão do contato e da conversa: cascata.

## Leitura (GRANT, opcional)
`GRANT SELECT ON "conversation_csat" TO crm_leitura;` (todas as colunas; não há texto livre). `survey.*` e `start_survey` por agente continuam como estão, desligados e fora da comparação.

## Trava de última milha (`src/lib/outbound-guard*`, #396)
A origem `csat` é de 1 envio por conversa e nunca repete lembrete. Classificação: FORA de `PROACTIVE_CAP_ORIGINS` (teto proativo por destinatário, só `inactivity` e `agenda`) e FORA de `WEAK_DUPLICATE_ORIGINS` (envio em massa legítimo), ou seja, duplicata FORTE e teto por conversa. O envio sai de worker sem ator humano, então a trava o trata como não humano. Coberto por `src/services/csat/outbound-guard.test.ts`. Envio retido pela trava fica `failed` na linha da pesquisa (nunca reenvia).
