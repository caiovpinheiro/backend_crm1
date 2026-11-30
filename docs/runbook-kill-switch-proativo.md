# Runbook — kill switch de envio proativo (E0.1)

Controle operacional por organização: `OrganizationSetting` `proactive.sendsStopped`. Acionado, nenhum envio proativo sai (agenda, inatividade, automação fora de "mensagem recebida", e-mail/aviso a terceiro/grupo de automação, campanha, mensagem agendada, fluxo e modelo do agente, oferta após chamada perdida, API por token, encaminhamento automático de e-mail). Resposta do agente e atendente seguem. Não existe chave nem variável que desligue a guarda.

## 1. Deploy (transição)
1. Subir **todos os processos na mesma janela**: API e `worker-whatsapp`, `worker-baileys`, `worker-campaigns`, `worker-automation`. Réplica antiga não lê a chave.
2. Ordem preferida: consumidores (`worker-whatsapp`, `worker-baileys`) antes ou junto da API. O consumidor novo retém, quando a org estiver parada, também o job **sem carimbo** de produtor antigo (origem desconhecida; inclui atendente e resposta do agente dessa org, só durante a transição).
3. Conferir que nenhuma réplica antiga ficou de pé.
4. A transição termina quando `proactive.legacy_unstamped_job` para de crescer por 3 janelas de 5 min seguidas.

## 2. Acionar
`PUT /api/settings/proactive-sends` com `{ "stopped": true, "reason": "<motivo sem dado de cliente>" }` (permissão `settings:proactive_sends`). Opcional: `"holdMaxHours": 1..72` (validade dos retidos; padrão 24). Confere com `GET`. Fica em `audit_logs` (`entity=settings`, `action=proactive_sends_stop`). Reenviar `stopped:true` com a chave já acionada não reinicia o relógio da validade.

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
