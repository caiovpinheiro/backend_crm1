-- Desfecho do negócio ligado à conversa: taxa de ganho por quem atendeu.
-- SÓ LEITURA (dois SELECTs). Nenhuma coluna de texto: ids, códigos, contagens e horários.
--
-- Uso (banco de leitura, por exemplo):
--   psql "service=crm_leitura" -f scripts/reports/desfecho-por-atendimento.sql
-- Para filtrar uma org ou mudar a janela, edite a CTE `params` (aparece nos dois SELECTs).
--
-- Como ler:
--   - Um desfecho por negócio (o último; negócio reaberto sai). A tabela guarda o
--     histórico, uma linha por (negócio, resultado, instante). Cada negócio virou GANHO ou
--     PERDIDO. Taxa de ganho = ganhos / (ganhos + perdidos) entre os negócios já
--     decididos. Negócio ainda aberto NÃO entra (a taxa é entre decididos).
--   - `attendance_kind`: ai_only, human_only, bot_only, ai_then_human, human_then_ai,
--     mixed (conversa ligada) e none (sem saída de atendente). `unlinked` = o contato
--     não tinha conversa aberta nem encerrada na janela `lookbackDays`.
--   - PAREADO: a comparação é sempre DENTRO da mesma org e do mesmo canal da conversa
--     (`channel`, código do canal; sem conversa = '(sem canal)'), nunca entre orgs. A origem do contato
--     (Contact.source) não é gravada nem usada: texto livre pode ter nome de pessoa. Use `n` para julgar: linha com n pequeno
--     não conclui nada (a coluna `enough` marca n >= min_n).
--   - `source` (origem do fechamento): por padrão só decisões individuais (`status_changed`).
--     `bulk` (rota/jobs em lote), `automation` (mark_deal_won/lost), `integration` (token da API
--     pública, ERP/n8n) e `ai` ficam de fora; ajuste
--     `sources` na CTE `params`. Rajadas de fechamento em massa não refletem o atendimento.
--   - `*_attendant_id_source`: id humano vem do evento da própria mensagem (`event`); `assignee`
--     é o responsável atual, só se for pessoa (pode não ser quem enviou); nulo = sem vínculo confiável.
--     ATENÇÃO: automação "enviar como responsável" é gravada como humana (sem evento): entra na
--     contagem humana e no `assignee`. Só `event` confirma pessoa.
--   - Correlação, não causa: quem a IA atende não é igual a quem a pessoa atende
--     (horário, canal, tipo de pedido). Use junto do grupo de controle da cobertura.
--   - Sem viés de produto: mesma regra para qualquer org/segmento.
WITH params AS (
  SELECT NULL::text AS org_id,                       -- NULL = todas as orgs
         now() - interval '90 days' AS since,        -- janela (outcomeAt)
         30::int AS min_n,                           -- mínimo de negócios decididos por linha
         -- Origem do fechamento. Padrão: só decisão individual (status_changed). Lote
         -- ('bulk') e automação ('automation') fecham negócios em rajada e distorcem a
         -- taxa; para incluí-los, liste-os aqui (ex.: ARRAY['status_changed','bulk']).
         ARRAY['status_changed']::text[] AS sources
),
-- Um desfecho por negócio: o ÚLTIMO, e só se o status atual do negócio ainda for esse
-- (descarta negócio reaberto e evita contar o mesmo negócio mais de uma vez).
latest AS (
  SELECT DISTINCT ON (x."dealId") x.*
    FROM "deal_conversation_outcomes" x, params p
   WHERE x."outcomeAt" >= p.since
     AND (p.org_id IS NULL OR x."organizationId" = p.org_id)
   ORDER BY x."dealId", x."outcomeAt" DESC
),
o AS (
  SELECT l.*
    FROM latest l
    JOIN "deals" d ON d."id" = l."dealId" AND d."status"::text = l."outcome"::text
    CROSS JOIN params p
   -- A origem vale para o ÚLTIMO desfecho do negócio (o que define o status atual).
   WHERE l."source" = ANY (p.sources)
)
-- 1) Por org, canal e resumo do atendimento.
SELECT o."organizationId"                                         AS organization_id,
       COALESCE(o."conversationChannel", '(sem canal)')            AS channel,
       CASE WHEN o."conversationId" IS NULL THEN 'unlinked' ELSE o."attendanceKind" END AS attendance_kind,
       count(*) FILTER (WHERE o."outcome" = 'WON')::int           AS won,
       count(*) FILTER (WHERE o."outcome" = 'LOST')::int          AS lost,
       count(*)::int                                              AS n,
       round(100.0 * count(*) FILTER (WHERE o."outcome" = 'WON') / NULLIF(count(*), 0), 1) AS win_rate_pct,
       (count(*) >= p.min_n)                                      AS enough
  FROM o, params p
 GROUP BY o."organizationId", 2, 3, p.min_n
 ORDER BY 1, 2, 3;

WITH params AS (
  SELECT NULL::text AS org_id,                       -- NULL = todas as orgs
         now() - interval '90 days' AS since,        -- janela (outcomeAt)
         30::int AS min_n,                           -- mínimo de negócios decididos por linha
         -- Origem do fechamento. Padrão: só decisão individual (status_changed). Lote
         -- ('bulk') e automação ('automation') fecham negócios em rajada e distorcem a
         -- taxa; para incluí-los, liste-os aqui (ex.: ARRAY['status_changed','bulk']).
         ARRAY['status_changed']::text[] AS sources
),
-- Um desfecho por negócio: o ÚLTIMO, e só se o status atual do negócio ainda for esse
-- (descarta negócio reaberto e evita contar o mesmo negócio mais de uma vez).
latest AS (
  SELECT DISTINCT ON (x."dealId") x.*
    FROM "deal_conversation_outcomes" x, params p
   WHERE x."outcomeAt" >= p.since
     AND (p.org_id IS NULL OR x."organizationId" = p.org_id)
   ORDER BY x."dealId", x."outcomeAt" DESC
),
o AS (
  SELECT l.*
    FROM latest l
    JOIN "deals" d ON d."id" = l."dealId" AND d."status"::text = l."outcome"::text
    CROSS JOIN params p
   -- A origem vale para o ÚLTIMO desfecho do negócio (o que define o status atual).
   WHERE l."source" = ANY (p.sources)
)
-- 2) Por org, canal, quem atendeu PRIMEIRO e quem atendeu POR ÚLTIMO (ai | human | bot | none).
SELECT o."organizationId"                                         AS organization_id,
       COALESCE(o."conversationChannel", '(sem canal)')            AS channel,
       o."firstAttendantKind"                                     AS first_attendant,
       o."lastAttendantKind"                                      AS last_attendant,
       count(*) FILTER (WHERE o."outcome" = 'WON')::int           AS won,
       count(*) FILTER (WHERE o."outcome" = 'LOST')::int          AS lost,
       count(*)::int                                              AS n,
       round(100.0 * count(*) FILTER (WHERE o."outcome" = 'WON') / NULLIF(count(*), 0), 1) AS win_rate_pct,
       round((percentile_cont(0.5) WITHIN GROUP (
         ORDER BY extract(epoch FROM (o."outcomeAt" - o."firstInboundAt")) / 86400.0
       ) FILTER (WHERE o."firstInboundAt" IS NOT NULL))::numeric, 1) AS median_days_first_inbound_to_outcome,
       (count(*) >= p.min_n)                                      AS enough
  FROM o, params p
 WHERE o."conversationId" IS NOT NULL
 GROUP BY o."organizationId", 2, 3, 4, p.min_n
 ORDER BY 1, 2, 3, 4;
