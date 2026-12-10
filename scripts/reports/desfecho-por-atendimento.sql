-- Desfecho do negócio ligado à conversa: taxa de ganho por quem atendeu.
-- SÓ LEITURA (dois SELECTs). Nenhuma coluna de texto: ids, códigos, contagens e horários.
--
-- Uso (banco de leitura, por exemplo):
--   psql "service=crm_leitura" -f scripts/reports/desfecho-por-atendimento.sql
-- Para filtrar uma org ou mudar a janela, edite a CTE `params` (aparece nos dois SELECTs).
--
-- Como ler:
--   - Cada linha de `deal_conversation_outcomes` é um negócio que virou GANHO ou
--     PERDIDO. Taxa de ganho = ganhos / (ganhos + perdidos) entre os negócios já
--     decididos. Negócio ainda aberto NÃO entra (a taxa é entre decididos).
--   - `attendance_kind`: ai_only, human_only, bot_only, ai_then_human, human_then_ai,
--     mixed (conversa ligada) e none (sem saída de atendente). `unlinked` = o contato
--     não tinha conversa aberta nem encerrada na janela `lookbackDays`.
--   - PAREADO: a comparação é sempre DENTRO da mesma org e da mesma origem do contato
--     (`contact_source`), nunca entre orgs. Use `n` para julgar: linha com n pequeno
--     não conclui nada (a coluna `enough` marca n >= min_n).
--   - Correlação, não causa: quem a IA atende não é igual a quem a pessoa atende
--     (horário, canal, tipo de pedido). Use junto do grupo de controle da cobertura.
--   - Sem viés de produto: mesma regra para qualquer org/segmento.
WITH params AS (
  SELECT NULL::text AS org_id,                       -- NULL = todas as orgs
         now() - interval '90 days' AS since,        -- janela (outcomeAt)
         30::int AS min_n                            -- mínimo de negócios decididos por linha
)
-- 1) Por org, origem do contato e resumo do atendimento.
SELECT o."organizationId"                                         AS organization_id,
       COALESCE(o."contactSource", '(sem origem)')                AS contact_source,
       CASE WHEN o."conversationId" IS NULL THEN 'unlinked' ELSE o."attendanceKind" END AS attendance_kind,
       count(*) FILTER (WHERE o."outcome" = 'WON')::int           AS won,
       count(*) FILTER (WHERE o."outcome" = 'LOST')::int          AS lost,
       count(*)::int                                              AS n,
       round(100.0 * count(*) FILTER (WHERE o."outcome" = 'WON') / NULLIF(count(*), 0), 1) AS win_rate_pct,
       (count(*) >= p.min_n)                                      AS enough
  FROM "deal_conversation_outcomes" o, params p
 WHERE o."outcomeAt" >= p.since
   AND (p.org_id IS NULL OR o."organizationId" = p.org_id)
 GROUP BY o."organizationId", 2, 3, p.min_n
 ORDER BY 1, 2, 3;

WITH params AS (
  SELECT NULL::text AS org_id,
         now() - interval '90 days' AS since,
         30::int AS min_n
)
-- 2) Por org, quem atendeu PRIMEIRO e quem atendeu POR ÚLTIMO (ai | human | bot | none).
SELECT o."organizationId"                                         AS organization_id,
       COALESCE(o."contactSource", '(sem origem)')                AS contact_source,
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
  FROM "deal_conversation_outcomes" o, params p
 WHERE o."outcomeAt" >= p.since
   AND o."conversationId" IS NOT NULL
   AND (p.org_id IS NULL OR o."organizationId" = p.org_id)
 GROUP BY o."organizationId", 2, 3, 4, p.min_n
 ORDER BY 1, 2, 3, 4;
