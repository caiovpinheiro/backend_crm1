# Desfecho do negócio ligado à conversa

Pergunta que isto responde: a conversa atendida pela IA, por pessoa ou por robô virou venda?

## O que grava

Uma linha em `deal_conversation_outcomes` cada vez que um negócio muda para GANHO ou PERDIDO:
org, negócio, contato, a conversa mais recente (aberta, ou encerrada nos últimos N dias), quem atendeu
primeiro e por último (IA = id do agente, pessoa = id do usuário, robô), contagens de saída, horários e
o resumo `attendanceKind` (`ai_only`, `human_only`, `ai_then_human`, ...). Sem texto: nenhuma coluna de
mensagem, nome, telefone ou e-mail é lida ou gravada.

## Onde grava

Onde o status muda de fato, sempre depois do commit, com `source` por caminho:

| Caminho | `source` |
|---|---|
| evento `STATUS_CHANGED` para WON/LOST, decisão individual (kanban, `PUT /status`; ator pessoa) | `status_changed` |
| mesmo evento sem dica, pelo ator do contexto: token Bearer da API pública (`INTEGRATION`), automação (`AUTOMATION`), IA (`AI`) | `integration`, `automation`, `ai` |
| mesmo evento vindo da rota `/api/deals/bulk` e dos jobs `bulk-mark-status`/`bulk-move-stage` | `bulk` |
| mesmo evento com `meta.automationId` (`mark_deal_won`/`mark_deal_lost`) | `automation` |
| `updateDeal` com troca de etapa que sincroniza o status (IA v2, importação) | `update_deal` |
| `createDeal` já em etapa Ganho/Perdido | `created_closed` |
| passo `move_stage` da automação | `automation_move_stage` |
| passo `update_field` (etapa) da automação | `automation_update_field` |

Mais de um gancho para o mesmo fechamento é seguro (unique por negócio, resultado e instante). A gravação é
best-effort, em fila própria com concorrência 1 e leituras em série (no máximo 1 conexão do pool por processo),
fora do caminho da requisição. Se falhar, só vira log. O negócio não muda.
A atribuição é ancorada no fechamento (`closedAt`): só contam conversas criadas, mensagens e eventos até esse instante,
então o resultado não depende do atraso da fila. Ao mesclar contatos, as linhas do duplicado passam para o contato que
fica (a cascata só vale na exclusão do contato).
Etapa "de conversão" além de Ganho/Perdido não existe no modelo (só `Stage.isWon/isLost`); ficou fora.

## Configuração

| Variável | Padrão | Efeito |
|---|---|---|
| `DEAL_OUTCOME_ATTRIBUTION` | ligado | `0`, `false`, `off` ou `no` desligam |
| `DEAL_OUTCOME_LOOKBACK_DAYS` | 30 | conversa encerrada há até N dias ainda conta (1 a 365) |
| `DB_RETENTION_DEAL_OUTCOMES_DAYS` | 730 | retenção da tabela |

Liga por padrão porque só grava telemetria (ids, códigos e horários), não envia nada, não muda negócio,
conversa nem mensagem, e o custo é de 4 a 6 leituras indexadas, em série, por negócio fechado, fora do caminho
da requisição. Sem a variável, o comportamento do produto é o de hoje.

## Relatório

`scripts/reports/desfecho-por-atendimento.sql` (só leitura): taxa de ganho entre negócios decididos, por
org, origem do contato e quem atendeu, com um desfecho por negócio (o último; negócio reaberto sai) (e por primeiro/último atendente). Por padrão só entram decisões individuais
(`source = 'status_changed'`): lote e automação fecham em rajada (em produção, mais da metade dos perdidos e quase
todos os ganhos saíram em rajadas de 20 ou mais por minuto) e distorcem a taxa. Para incluí-los, edite `sources` na
CTE `params`. A comparação é sempre dentro da mesma org e origem. É correlação, não causa.

## Limites

- Taxa entre decididos: negócio ainda aberto não entra.
- Negócios fechados antes desta entrega não têm linha (sem backfill: a conversa de então não é recuperável com fidelidade).
- A mensagem não guarda o usuário que enviou. A pessoa vem do evento `MESSAGE_SENT` da PRÓPRIA mensagem
  (`entityId` = id da mensagem, ator humano). Envio humano pela API da Meta é gravado pelo job `meta-outbound` como
  SISTEMA (sem usuário): fica sem vínculo. Colunas `firstAttendantIdSource`/`lastAttendantIdSource`:
  `event` (evento da mensagem), `assignee` (só o último: responsável atual da conversa, só se for pessoa
  (`users.type = HUMAN`); pode não ser quem enviou) ou nulo (sem vínculo confiável; o id fica nulo, inclusive quando o
  responsável é agente de IA).
- Automação com "enviar como responsável" (`sendAs = assignee`) grava a mensagem como `authorType = human`, sem
  `triggeredByName` e sem evento `MESSAGE_SENT`. Não dá para distingui-la de envio humano: ela entra em `humanOutCount`,
  pode virar `human_only`/`ai_then_human` e o último atendente cai no responsável com origem `assignee`. Ou seja, parte do
  "humano" pode ser robô falando como o consultor. Trate `assignee` e contagem humana como incertos nas orgs que usam
  esse modo; o `*_attendant_id_source = 'event'` é o único vínculo confirmado de pessoa.
- Mudança de status só pelo campo `status` (PATCH, IA v2 actions, importação, `update_field` de status) não preenche
  `closedAt`: negócio OPEN→fechado fica sem linha (`no_closed_at`) e WON→LOST pode manter o `outcomeAt` antigo.
- Até a migration rodar no boot da API, o `updateMany` do `mergeContacts` falha (janela de deploy).

## Privacidade

- `contactSource` não guarda o texto de `Contact.source` (já veio com e-mail dentro de parênteses e pode ter nome de
  pessoa, ex.: "Indicação de <nome>"). Grava só um código normalizado (minúsculas, sem acento, `a-z0-9_`, até 40
  caracteres); some o trecho entre parênteses/colchetes e grava nulo se sobrar `@`, sequência de 4+ dígitos ou texto de
  mais de 5 palavras (`normalizeContactSource`). O filtro de texto NÃO reconhece nome; a garantia vem da regra de
  repetição: o código só é gravado se o valor cru de `Contact.source` se repete em pelo menos 5 contatos da mesma org
  (`SOURCE_MIN_CONTACTS`, índice `(organizationId, source)`). Origem rara fica nula.
- Nenhuma coluna da tabela guarda nome, telefone, e-mail ou texto de mensagem. Registro: `contact-data-registry.ts`
  (`deal_conversation_outcomes`: ids, códigos, contadores e horários; apaga em cascata com o contato; retenção 730 dias).
- Mesclar contatos e corrigir contato LID (Baileys) movem as linhas para o contato que fica.
