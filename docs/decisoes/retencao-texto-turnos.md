# Retenção do texto dos turnos da IA (`ai_simple_turn_logs`)

## O que é

`ai_simple_turn_logs` guarda, por turno do agente de IA, texto de cliente e do agente:
`inboundText`, `prompt`, `reply` e `llmOutput`. Até aqui só saía por exclusão do contato
(cascata pela conversa); nada expurgava por tempo.

O alvo `ai_simple_turn_text` (em `src/services/db-retention.ts`) **anula esses textos** de
linhas mais antigas que N dias, em lotes de 5 mil, e **mantém a linha**: ids, métricas
(tokens, latência), `handoff`, `contextSnapshot` (inclui `facts` e a decisão estruturada),
`executedActions`, `discardedActions`, `error`.

| Coluna | Depois do expurgo |
|---|---|
| `inboundText` | `''` (coluna NOT NULL) |
| `reply` | `NULL` |
| `llmOutput` | `NULL` |
| `prompt` | `''`, exceto marcador estrutural do motor (`rule`, `welcome`, `handoff`, `reset`, `inactivity`, `scheduled_send`, `followup`, `media ask_text`, `notice`...) |
| `contextSnapshot` | ganha `replied` (houve resposta), `reason` (motivo da decisão) e `textScrubbedAt`, gravados antes de anular; o resto fica |

## Como liga (desligado por padrão)

- `DB_RETENTION_AI_TURN_TEXT_DAYS` vazia ou ausente: o alvo não existe; nada roda.
- Preenchida (mínimo 7; valor menor é elevado a 7; só inteiro puro: `7abc`, `7.5` ou não numérica = desligado): o alvo passa a
  existir na rota `/api/cron/db-retention` (`?only=ai_simple_turn_text`, dry-run por GET) e
  entra sozinho na lista do job diário do worker.
- Exige o índice parcial `ai_simple_turn_logs_text_pending_idx` (migração
  `20261210120000_ai_turn_text_retention_index`). Sem ele a rodada é pulada e logada.
- Rodar primeiro o dry-run (GET) e conferir `candidates`.

## O que não é anulado

- Conversa com turno dentro da janela de N dias: sessão de teste/replay recente e o
  histórico que o motor ainda lê (por exemplo, o aviso de transferência do agente anterior,
  `previousAgentAnnouncedTransfer`) ficam inteiros.
- `prompt = 'reset'`: marca de #reset lida por `lastV2ResetAt`, `actions-report`, `test-logs`.
- Turno com `feedback` ("onde o agente errou" marcado por uma pessoa na tela de teste).

## O que depende do texto (e como se comporta depois)

| Consumidor | Efeito em linha anulada |
|---|---|
| Revisão de configuração (`config-review`) | ignora (`inboundText <> ''`) |
| Qualidade da resposta (`reply-quality`) | ignora (exige `reply` e `llmOutput`) |
| Auditoria (`audit`) | `sentSomething` usa `contextSnapshot.replied` quando `reply` foi anulado: sem falso "resposta_descartada"/"transferencia_em_cadeia" |
| Relatório de ações | "Respondeu" e a conta de falha usam `replied`; o motivo da decisão cai para `contextSnapshot.reason`; o texto da resposta sai vazio |
| Decisão, linhagem | usam chaves estruturais do `contextSnapshot`/`executedActions`; texto some da amostra |
| Extração de feedback | fatos estruturais permanecem; campos de texto saem vazios |
| Testar agora / conversas de teste | janela padrão de 7 dias, protegida pela regra da conversa recente |
| Replay (`ai_simple_replay_items`) | tabela própria, não é tocada |

## Resíduo (decisão do dono)

`contextSnapshot` (trace, `toolCalls` com trechos de material, `crmContext` mascarado) e
`error` não são anulados: o pedido era o texto dos quatro campos. Se a política exigir,
um segundo passo anula `trace`/`toolCalls` mantendo `facts`.

## Recomendação (decisão do dono)

**90 dias** como ponto de partida: cobre ciclos de venda e pós-venda, a revisão mensal de
qualidade e a investigação de reclamação tardia. **30 dias** é mais protetor de privacidade,
mas tira da revisão de configuração e da auditoria o texto de turnos de um mês atrás. A
linha em si segue o prazo provisório de 120 dias do registro (`contact-data-registry.ts`).

## Rollback

Esvaziar a variável. O texto já anulado não volta (é o ponto); o índice pode ser removido
com `DROP INDEX IF EXISTS "ai_simple_turn_logs_text_pending_idx"`.
