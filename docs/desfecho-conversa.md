# Desfecho do negócio ligado à conversa

Pergunta que isto responde: a conversa atendida pela IA, por pessoa ou por robô virou venda?

## O que grava

Uma linha em `deal_conversation_outcomes` cada vez que um negócio muda para GANHO ou PERDIDO:
org, negócio, contato, a conversa mais recente (aberta, ou encerrada nos últimos N dias), quem atendeu
primeiro e por último (IA = id do agente, pessoa = id do usuário, robô), contagens de saída, horários e
o resumo `attendanceKind` (`ai_only`, `human_only`, `ai_then_human`, ...). Sem texto: nenhuma coluna de
mensagem, nome, telefone ou e-mail é lida ou gravada.

## Onde grava

`createDealEvent` e `createDealEventsMany` (`src/services/deals.ts`), quando o evento é `STATUS_CHANGED`
com destino WON/LOST. Todos os caminhos que gravam ganho/perda já registram esse evento (kanban,
`PUT /status`, lote, jobs de lote, automação), então há um único gancho. A gravação é best-effort, em fila
própria (concorrência 2), depois do commit do negócio. Se falhar, só vira log. O negócio não muda.
Etapa "de conversão" além de Ganho/Perdido não existe no modelo (só `Stage.isWon/isLost`); ficou fora.

## Configuração

| Variável | Padrão | Efeito |
|---|---|---|
| `DEAL_OUTCOME_ATTRIBUTION` | ligado | `0`, `false`, `off` ou `no` desligam |
| `DEAL_OUTCOME_LOOKBACK_DAYS` | 30 | conversa encerrada há até N dias ainda conta (1 a 365) |
| `DB_RETENTION_DEAL_OUTCOMES_DAYS` | 730 | retenção da tabela |

Liga por padrão porque só grava telemetria (ids, códigos e horários), não envia nada, não muda negócio,
conversa nem mensagem, e o custo é de 4 a 6 leituras indexadas por negócio fechado, fora do caminho
da requisição. Sem a variável, o comportamento do produto é o de hoje.

## Relatório

`scripts/reports/desfecho-por-atendimento.sql` (só leitura): taxa de ganho entre negócios decididos, por
org, origem do contato e quem atendeu (e por primeiro/último atendente). A comparação é sempre dentro da
mesma org e origem. É correlação, não causa.

## Limites

- Taxa entre decididos: negócio ainda aberto não entra.
- Negócios fechados antes desta entrega não têm linha (sem backfill: a conversa de então não é recuperável com fidelidade).
- A pessoa que enviou vem do evento `MESSAGE_SENT` (a mensagem não guarda o usuário); sem o evento, o último atendente humano cai para o responsável da conversa.
