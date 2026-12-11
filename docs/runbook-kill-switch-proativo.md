# Runbook — kill switch de envio proativo (E0.1)

Controle operacional por organização: `OrganizationSetting` `proactive.sendsStopped`. Acionado, nenhum envio proativo sai (agenda, inatividade, automação fora de "mensagem recebida", e-mail/aviso a terceiro/grupo de automação, campanha, mensagem agendada, fluxo e modelo do agente, oferta após chamada perdida, API por token, encaminhamento automático de e-mail). Resposta do agente e atendente seguem. Não existe chave nem variável que desligue a guarda.

## 1. Deploy (transição)
1. Subir **todos os processos na mesma janela**: API e `worker-whatsapp`, `worker-baileys`, `worker-campaigns`, `worker-automation`. Réplica antiga não lê a chave.
2. Ordem preferida: consumidores (`worker-whatsapp`, `worker-baileys`) antes ou junto da API. O consumidor novo retém, quando a org estiver parada, também o job **sem carimbo** de produtor antigo (origem desconhecida; inclui atendente e resposta do agente dessa org, só durante a transição).
3. Conferir que nenhuma réplica antiga ficou de pé.
4. A transição termina quando `proactive.legacy_unstamped_job` para de crescer por 3 janelas de 5 min seguidas.

## 2. Acionar
`PUT /api/settings/proactive-sends` com `{ "stopped": true, "reason": "<motivo sem dado de cliente>" }` (permissão `settings:proactive_sends`). Opcional: `"holdMaxHours": 1..72` (validade dos retidos; padrão 24). Confere com `GET`. Fica em `audit_logs` (`entity=settings`, `action=proactive_sends_stop`). Reenviar `stopped:true` com a chave já acionada não reinicia o relógio da validade.

## 2.1 Soltura em ritmo, teto de atraso e backoff (opcionais, por org)
Todos com padrão = comportamento anterior (sem a chave nada muda). Gravados pelo mesmo `PUT /api/settings/proactive-sends` (com trilha em `audit_logs`); `null` remove a chave.

| Campo | Chave | Faixa | O que faz |
|---|---|---|---|
| `releaseRatePerMinute` | `proactive.release.ratePerMinute` | 1–600 | Ao retirar o freio, o que ficou retido (passo de automação, job de fila) sai a esse ritmo na org, somando todas as réplicas. Cada item reserva um horário (troca condicional no banco) e sai nele. Sem a chave: saem todos assim que a retomada de cada um vence. |
| `maxDelayMinutes` | `proactive.hold.maxDelayMinutes` | 1–4320 | Teto de atraso do retido. Vale o menor entre ele e `holdMaxHours`. Passado o teto, descarta e registra (`expired_on_hold`; automação grava `HELD_EXPIRED` no log). Também vale para quem espera o horário de soltura. |
| `backoffMaxMinutes` | `proactive.hold.backoffMaxMinutes` | 5–240 | A nova leitura do retido dobra de 5 min até esse teto. Sem a chave: 5 min fixos. Atenção: retirado o freio, o retido só volta no próximo horário do backoff (até o teto). |

Estado interno (não editar): `proactive.release.nextSlotAt`.

## 3. Validade do que fica retido
Item retido não fica girando para sempre nem sai atrasado: passada a validade (padrão **24 h**, por org em `proactive.holdMaxHours` entre 1 e 72 h), ele é **descartado e registrado**, nunca enviado. A contagem começa no mais tardio entre o momento do item e o acionamento da chave.

| Origem | Momento do item | Ao vencer | Reavaliação |
|---|---|---|---|
| Agenda (régua/retomada) | 1ª retenção (gravada na linha) | `CANCELLED`, `outcome=proactive_hold_expired` | 5 min; também na 1ª passada após retirar |
| Automação (passo retido) | 1ª retenção do passo (variável do contexto) | contexto encerrado, log `HELD_EXPIRED` | 5 min; também na retomada após retirar |
| Campanha | criação do destinatário | `FAILED` "retida … além da validade", conta como falha | varredura da org parada a cada 5 min |
| Mensagem agendada | horário marcado | `FAILED` com o motivo | 30 s |
| Fila (Meta/Baileys) | enfileiramento (1ª retenção gravada no job) | job concluído sem envio; bolha `failed` com o motivo | 5 min; também na 1ª leitura após retirar |
| Inatividade (lembrete) | horário do lembrete | não sai (o encerramento segue o prazo de sempre) | 60 s |
| **Sem organização** (`no_org`) | — | descartado após **1 h** | — |

Tolerância: campanha e agendada vencem na varredura (até 5 min / 30 s depois do prazo); agenda, automação e fila são exatas também na liberação.

**Decisão do dono pendente** (vale o padrão de 24 h até lá): validade por origem — proposta: lembrete de inatividade 2 h; retomada combinada e régua da agenda 24 h; mensagem agendada com data marcada 24 h a partir do horário; campanha 24 h; automação 24 h.

## 4. Primeiras horas depois do deploy — o que acompanhar e quando agir
Métricas (`crm_errors_total`, por `scope`/`kind`):

| Métrica | Esperado com nenhuma org acionada | Agir quando | Ação |
|---|---|---|---|
| `proactive.held.<origem>{kind="no_org"}` | 0 | ≥ 1 | Investigar a origem (envio sem org resolvível é bug). ≥ 10 em 15 min: correção para frente |
| `proactive.expired.<origem>{kind="no_org"}` | 0 | ≥ 1 | Item descartado sem org: alerta; mesma ação acima |
| `proactive.held.<origem>{kind="read_failed"}` | 0 | ≥ 1 por 5 min seguidos | Banco/conexão: tratar o banco. > 30 min retendo todos os proativos: decisão do dono |
| `proactive.held.<origem>{kind="stopped"}` | 0 | ≥ 1 sem acionamento em `audit_logs` | Bug: correção para frente |
| `proactive.legacy_unstamped_job{kind=<fila>}` | cresce e para | crescer depois de 30 min | Réplica antiga de pé: concluir o deploy |
| `proactive.unscoped_send{kind="<ponto>:AUTOMATION"}` | ~28/h (automação por mensagem recebida: 19.980 envios em 30 dias) | > 85/h por 2 h | Possível origem proativa sem escopo: investigar |
| `proactive.provider_call{kind="<ponto>:<origem>"}` | cresce normalmente | parar de crescer sem acionamento | Retenção indevida: investigar |
| `proactive.held.org_mismatch` | 0 | ≥ 1 | Carimbo divergente da dona do recurso: bug |

Consultas (banco de leitura, só agregados):
```sql
-- (a) Toda mensagem de bot tem a org da própria conversa (prova de que não há no_org). Esperado: 0.
SELECT count(*) FILTER (WHERE c.id IS NULL OR c."organizationId" <> m."organizationId") AS sem_org
  FROM messages m LEFT JOIN conversations c ON c.id = m."conversationId"
 WHERE m.direction = 'out' AND m."authorType" = 'bot' AND m."createdAt" >= now() - interval '3 hours';

-- (b) Envio automático por hora antes/depois do deploy (queda em org NÃO acionada = retenção indevida).
SELECT date_trunc('hour', "createdAt") h, count(*)
  FROM messages WHERE direction = 'out' AND "authorType" = 'bot' AND "aiAgentUserId" IS NULL
   AND "createdAt" >= now() - interval '48 hours' GROUP BY 1 ORDER BY 1;

-- (c) Passos de automação retidos e vencidos por hora.
SELECT date_trunc('hour', "executedAt") h, status, count(*) FROM automation_logs
 WHERE status IN ('HELD', 'HELD_EXPIRED') AND "executedAt" >= now() - interval '24 hours' GROUP BY 1, 2 ORDER BY 1;

-- (d) Efetividade de um acionamento: envios automáticos da org depois do instante T (audit_logs). Esperado:
--     só respostas a mensagens recebidas (automação por mensagem recebida); nenhum modelo.
SELECT count(*) FILTER (WHERE "aiAgentUserId" IS NULL) automaticos, count(*) FILTER (WHERE "messageType" = 'template') modelos
  FROM messages WHERE "organizationId" = :org AND direction = 'out' AND "authorType" = 'bot'
   AND "createdAt" >= :T + interval '60 seconds';
```
Tráfego reativo (SAC e triagem): comparar o p95 do tempo de resposta do agente com a semana anterior. Piora > 20% atribuível à guarda: decisão do dono (a resposta do agente não lê a chave; a guarda só lê em envio proativo).

## 5. Retirar
`PUT` com `{ "stopped": false, "reason": "..." }`. Sai o que estava retido **dentro da validade**; o que venceu já foi descartado (ou é descartado na 1ª leitura). Agenda e inatividade reavaliam; passo de automação retido executa como estava (decisão de produto pendente). Oferta de chamada perdida e encaminhamento de e-mail retidos não são reenviados.

## 6. Recuperação (só para frente — regra 2.1 do plano)
Reverter o código reabre o P0-3. Não é rollback seguro.
1. Defeito na guarda: **hotfix para frente**, mantendo a guarda.
2. Retenção indevida: retirar o acionamento (`stopped:false`) da org afetada.
3. Reverter o código só com **ordem expressa do dono**, depois de conter pelas alavancas antigas (exigem reinício): pausar campanhas, `AI_V2_AGENDA_WORKER=0`, `AI_AGENT_INACTIVITY_WORKER=0`, `SCHEDULED_MESSAGES_WORKER=0`, desativar automações proativas e tokens de API da org.

## 7. Trava de última milha contra rajada (incidente de 10/12)
Defesa independente de quem gerou o envio (lembrete, agenda, automação, campanha, IA, retry de fila). Fica nos mesmos pontos do kill switch: Graph/Meta (`meta-whatsapp/client.ts`), Messenger/Instagram (`meta-messaging/client.ts`), Baileys (`baileys-session.ts`) resposta de agente no webchat e e-mail SMTP ao contato (`sendSmtpMail`). **Só envio não humano**: ator HUMAN e job de fila carimbado `outboundSender: human` ficam fora. **Autor segue a regra do escopo mais interno:** escopo proativo ou `campaign_trigger` aberto DEPOIS de `outboundSender: human` (ex.: automação de `message_sent` dentro do consumidor de envio humano) força `nonhuman`, na trava e no carimbo da fila; só o envio que o atendente digita, sem escopo proativo interno, fica isento. Código: `src/lib/outbound-guard.ts` (+ `outbound-guard-scope.ts`, `outbound-guard-breaker.ts`).

**Ligada por padrão, de propósito (pedido do dono): é trava de segurança.** Desligar é exceção e fica registrada.

| Camada | Padrão | Retenção |
|---|---|---|
| Duplicata | mesma org + canal/destinatário + conteúdo normalizado (texto; modelo = nome+parâmetros; mídia = id/url) em 10 min. **Zera quando o contato escreve** (época do destinatário, incrementada no inbound de WhatsApp Meta, Baileys, Messenger/Instagram e webchat): menu reenviado após opção inválida ou "Ok" repetido numa conversa ativa não é retido | `failed` com `sendError` "Retida pela trava de envio…", log `bloqueio_duplicata` |
| Teto por conversa | 6 mensagens não humanas em 60 s | log `bloqueio_teto` |
| Teto proativo | 2 por conversa em 10 min, **só nas origens `inactivity` e `agenda`** (as que repetem lembrete). Automação, `agent_flow`, `agent_template`, `scheduled_message`, grupo, stakeholder e API externa enviam legitimamente mais de 2 ao mesmo destino: para elas valem duplicata e teto por conversa | idem |
| Disjuntor por org | 20 bloqueios em 5 min **ou** 10 conversas distintas. Contam para os 20 bloqueios: duplicata e teto proativo. O teto por conversa **dentro do escopo proativo** conta só para as 10 conversas distintas (laço de texto variável em muitas conversas aciona; uma conversa sozinha, como 26 alertas ao mesmo grupo ou gestor, nunca aciona). **Não conta** o teto por conversa em resposta a mensagem recebida (fora do escopo proativo) **Duplicata por origem:** de `campaign` **não conta** (a campanha já é idempotente por destinatário; telefone repetido no público gera cópia retida, não incidente). Execução de **automação disparada por campanha** (`campaign_trigger`, campanha do tipo AUTOMATION) conta como `campaign`: cópia retida, sem registrar no disjuntor. Só são "fracas" as origens explicitamente conhecidas de envio em massa legítimo: `automation`, `automation_email`, `api_external`, `stakeholder_notify`, `group_send` e `scheduled_message`. **Todas as demais são fortes** e contam desde a 1ª duplicata: `inactivity`, `agenda`, `ai`, `agent_template`, `agent_flow`, `missed_call_offer` e, por segurança, `unknown`/`system`/`legacy_queue_job`. A origem real é carimbada no payload da fila (`outboundOrigin`) no enfileiramento e restaurada no consumidor (Baileys roda sem ator; Meta roda como `system`); job anterior ao deploy não tem `outboundSender`: vira `human` no consumidor e sai do `reserveOutbound` **antes** de olhar a origem (isento da trava; só o kill switch proativo o retém). `unknown` = forte vale apenas para envio não humano sem origem. Retomadas de campanha AUTOMATION (sweeper/HELD/continuação) contam como `automation` (fraca), o que é conservador (menos disjuntor, nunca mais). A origem declarada herdada **não** vence escopo mais interno: escopo proativo aberto dentro do consumidor (ex.: automação de `message_sent`) ou `campaign_trigger` interno prevalece. Duplicata fraca (membro `d|`) só pesa quando o MESMO assunto acumula 2+ duplicatas na janela (3ª cópia em diante) e **só para as 10 conversas distintas**, nunca para os 20 bloqueios; assim lista com telefone repetido (2 cópias) e aviso fixo repetido numa conversa só não aciona a org, e laço em 10+ conversas aciona. Chaves antigas sem marca contam como bloqueio normal. A janela lida pelo disjuntor (até 500 membros) traz os mais NOVOS, igual no Redis e na memória. | aciona `proactive.sendsStopped` (mesma gravação da rota, trilha em `audit_logs` com autor "sistema — disjuntor automático", validade de retenção 1 h), avisa administradores (push + e-mail), **uma vez por rajada**. Nunca religa: retomar é `PUT /api/settings/proactive-sends` por pessoa |

Retido **nunca** é reenviado depois nem repetido pela fila (erro terminal `UnrecoverableError`); a bolha fica `failed` com o motivo e a conversa não ganha marca de erro. Reserva de duplicata antes de enviar (Redis `SET NX`); só **rejeição definitiva** libera a chave (Meta WhatsApp e Messenger/Instagram: HTTP 4xx com código de erro, fora dos códigos transientes e do 408). Também é **definitiva** a falha de conexão **antes** do envio (a Meta nunca recebeu a requisição): DNS (`ENOTFOUND`, `EAI_AGAIN`), `ECONNREFUSED`, `UND_ERR_CONNECT_TIMEOUT` e erro de certificado TLS (`CERT_*` e afins); libera a chave e a fila reenvia. **Erro ambíguo** (timeout do AbortSignal, conexão caída depois do envio como `ECONNRESET`/`UND_ERR_SOCKET`/"socket hang up", 5xx, 408, código transiente) **mantém a chave até o fim da janela**: a Meta pode ter entregue. A nova tentativa idêntica (retry do `meta-outbound`, 3 tentativas) é retida como `duplicate_unconfirmed` (`sendError` "…não teve confirmação da Meta…"), **não conta no disjuntor** (é retentativa, não laço) e não gera reenvio automático. Vale só para envio não humano: **o atendente humano está fora da trava e pode reenviar na hora**. O retry interno de 502/503 dentro da mesma chamada segue reaproveitando a reserva.

**Campanha fora da trava em erro ambíguo (padrão):** a origem `campaign` (inclui automação disparada por campanha) se comporta como `releaseOnAmbiguousError=true`: o erro ambíguo libera a chave e os códigos transientes (1, 2, 131000, 131016, 133004) seguem fazendo o destinatário voltar a `PENDING` e ser reenviado, como antes do PR. A trava em timeout vale para a fila `meta-outbound` (inbox, IA, automação). Para incluir a campanha na trava a org liga `holdCampaignOnAmbiguousError` (padrão `false`): aí a retentativa sai como `duplicate_unconfirmed`, o destinatário fica `FAILED` com o motivo "…não teve confirmação da Meta…" e não é reenviado sozinho (a mensagem pode ter chegado). `releaseOnAmbiguousError=true` vence e libera inclusive fora da campanha. As chaves valem a partir do próximo erro ambíguo (cache de configuração de 30 s) e não soltam chave já retida.

**Erro misto na mesma chamada:** o retry interno de 502/503 pode produzir erros de natureza diferente. Basta **uma** tentativa ambígua para a chave ficar mantida; só libera se **nenhuma** tentativa foi ambígua. Exemplos: 502 e depois `ENOTFOUND` mantém; 503 e depois 4xx definitivo mantém; só 4xx definitivo libera.

**Rede inalcançável:** `EHOSTUNREACH` e `ENETUNREACH` continuam **ambíguos** de propósito (podem ocorrer no meio de uma conexão já aberta); mantêm a chave. Custo: uma retentativa retida, nunca uma cópia.

Baileys, webchat e e-mail seguem liberando em qualquer erro (sem mudança).

**Configurar por org:** `OrganizationSetting` `outbound.guard`, JSON com qualquer de `enabled`, `dupWindowSec`, `convMax`, `convWindowSec`, `proactiveMax`, `proactiveWindowSec`, `breakerBlocks`, `breakerWindowSec`, `breakerConversations`, `releaseOnAmbiguousError` (booleano, padrão `false`: erro ambíguo mantém a chave; `true` = comportamento antigo, libera em qualquer erro), `holdCampaignOnAmbiguousError` (booleano, padrão `false`: campanha fica fora da trava em erro ambíguo; `true` inclui a campanha). `{"enabled":false}` desliga só aquela org. Valor fora da faixa volta ao padrão do campo.
**Emergência (todas as réplicas, após reiniciar):** `OUTBOUND_GUARD_DISABLED=1` desliga a trava toda.

**Redis fora do ar:** duplicata e teto **abrem** (fail-open) para não derrubar o atendimento, com log `ALERTA: Redis indisponível` (no máx. 1/min) e métrica `outbound_guard.redis_falha`; caem para memória por processo (proteção parcial, sem coordenação entre réplicas). O disjuntor e a correção da causa seguem protegendo.

Métricas (`crm_errors_total`, `scope`, `kind="<org>:<origem>"`): `outbound_guard.bloqueio_duplicata`, `outbound_guard.bloqueio_teto`, `outbound_guard.disjuntor_acionado`, `outbound_guard.redis_falha`, `outbound_guard.falha_interna`, `outbound_guard.chave_mantida_ambiguo`.

Fora da trava (decisão registrada): e-mail da plataforma (convite, senha; `mail/transport`), reação/leitura/"digitando", resposta humana. E-mail SMTP ao contato **está** na trava (duplicata e teto). Mensagem agendada por pessoa roda como sistema + escopo proativo, mas `scheduled_message` **não** entra no teto proativo: vale duplicata, teto por conversa e, por ser escopo proativo, o disjuntor.

Na automação, envio retido pela trava vira passo `SKIPPED` (não `FAILED`, sem ramo de falha): o fluxo termina e libera o contato.

**Telefone repetido no público de campanha:** o contato duplicado gera destinatário `FAILED` com "Retida pela trava de envio…" (comportamento desejado: a 1ª cópia sai, as demais ficam retidas) e **não aciona o disjuntor**, mesmo com milhares de repetidos. Não é falha a investigar; se quiser enviar a todos, deduplique o público ou altere o texto/parâmetros do modelo.
