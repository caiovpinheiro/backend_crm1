# Runbook — kill switch de envio proativo (E0.1)

Controle operacional por organização: `OrganizationSetting` `proactive.sendsStopped`. Acionado, nenhum envio proativo sai (agenda, inatividade, automação fora de "mensagem recebida", e-mail/aviso a terceiro/grupo de automação, campanha, mensagem agendada, fluxo e modelo do agente, oferta após chamada perdida, API por token, encaminhamento automático de e-mail). Resposta do agente e atendente seguem.

## 1. Deploy (transição)
1. Subir **todos os processos na mesma janela**: API e `worker-whatsapp`, `worker-baileys`, `worker-campaigns`, `worker-automation`. Enquanto existir réplica antiga consumindo fila ou enviando, ela não lê a chave.
2. Ordem preferida: consumidores (`worker-whatsapp`, `worker-baileys`) antes ou junto da API. O consumidor novo retém, quando a org estiver parada, também o job **sem carimbo** criado por produtor antigo (origem desconhecida; inclui atendente e resposta do agente dessa org, só durante a transição).
3. Conferir que nenhuma réplica antiga ficou de pé (lista de processos/containers do deploy).
4. Acompanhar `crm_errors_total{scope="proactive.legacy_unstamped_job"}` por fila. A transição termina quando o contador para de crescer por 3 janelas de 5 min seguidas. Só então dizer "contenção de fila efetiva para todos os jobs".

## 2. Acionar
`PUT /api/settings/proactive-sends` com `{ "stopped": true, "reason": "<motivo sem dado de cliente>" }` (permissão `settings:proactive_sends`; ADMIN tem). Confere com `GET` (`stopped: true`, `readable: true`). Fica em `audit_logs` (`entity=settings`, `action=proactive_sends_stop`).

Efeito: a partir da decisão seguinte de cada origem. Filas: job proativo volta para `delayed` (+5 min) sem gastar tentativa.

## 3. Medir a efetividade (aceite "zero envio proativo após acionar")
- `crm_errors_total{scope="proactive.provider_call", kind="<ponto>:<origem>"}`: chamadas proativas que passaram pelo provedor. **Deve parar de crescer** para todas as origens a partir do acionamento (no total; o rótulo não tem org: para isolar a org, use o passo seguinte).
- `crm_errors_total{scope="proactive.held.<origem>"}`: retidos por origem (denominador: tentativas proativas).
- `crm_errors_total{scope="proactive.unscoped_send", kind="<ponto>:AUTOMATION|SYSTEM"}`: envio automático que chegou ao provedor **sem** escopo — sinal de origem nova sem guarda. Deve ser só o de automação por mensagem recebida.
- Banco (só agregado, sem texto), por org, a partir do instante do acionamento `T` lido em `audit_logs`:
  ```sql
  SELECT count(*) FILTER (WHERE "aiAgentUserId" IS NULL) AS automaticos,
         count(*) FILTER (WHERE "messageType" = 'template') AS modelos
    FROM messages
   WHERE "organizationId" = :org AND direction = 'out' AND "authorType" = 'bot'
     AND "createdAt" >= :T + interval '60 seconds';
  ```
  Esperado: só respostas a mensagens recebidas (automação por mensagem recebida). Qualquer modelo fora disso é falha a investigar.

## 4. Retirar
`PUT` com `{ "stopped": false, "reason": "..." }`. Volta a sair o que estava retido: agenda reavalia (cancela se o cliente respondeu), inatividade reavalia, campanha envia os PENDING, passo de automação retido executa como estava (decisão de produto pendente), jobs `delayed` saem em até 5 min. Oferta de chamada perdida e encaminhamento de e-mail retidos **não** são reenviados.

## 5. Recuperação (só para frente — regra 2.1 do plano)
Reverter o código reabre o P0-3 (some o kill switch). Não é rollback seguro.
1. Defeito na guarda: **hotfix para frente**, mantendo a guarda; isolar só o componente com defeito.
2. Se a guarda estiver retendo indevidamente: retirar o acionamento (`stopped:false`) da org afetada.
3. Reverter o código só com **ordem expressa do dono**, ciente da reabertura do P0. Antes de reverter, conter pelas alavancas antigas (exigem reinício): pausar campanhas, `AI_V2_AGENDA_WORKER=0`, `AI_AGENT_INACTIVITY_WORKER=0`, `SCHEDULED_MESSAGES_WORKER=0`, desativar automações proativas e tokens de API da org.
