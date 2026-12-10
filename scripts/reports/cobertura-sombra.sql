-- Cobertura de espera humana (modo SOMBRA): resumo dos episódios.
-- SÓ LEITURA (um SELECT). Nenhuma coluna de texto: só ids, códigos e horários.
--
-- Uso (banco de leitura, por exemplo):
--   psql "service=crm_leitura" -f scripts/reports/cobertura-sombra.sql
-- Para filtrar uma org ou mudar a janela, edite a linha `params` abaixo.
--
-- Como ler:
--   - `outcome`: would_act = a regra teria agido (grupo de tratamento);
--     control = teria agido, mas a conversa caiu no grupo de controle (só mede);
--     blocked = a regra bloqueou (motivo em `block_reason`; mede falso positivo).
--   - `would_*`: ações que teriam sido tomadas (nada foi enviado).
--   - Colisão: a pessoa respondeu ATÉ 3 / 30 min depois do instante em que a
--     sombra teria agido (`firstActAt`: quando o episódio virou would_act ou
--     control, já com expediente, bloqueios e relógio da janela aplicados; NÃO é
--     `dueAt`, que é só âncora/abertura da janela + X). É o que teria virado
--     resposta dupla. Só vale para episódios já encerrados por resposta humana;
--     resposta antes de `firstActAt` não conta como colisão.
--   - `human_replied`: a resposta humana fica registrada mesmo se a conversa foi
--     fechada logo depois (o motivo de fim prioriza a resposta).
--   - `reincidence`: episódios com `cycle` > 0 (cliente voltou a escrever depois
--     de um episódio vencido da mesma âncora). `waiting_over_24h`: a sombra agiria
--     com a âncora já com mais de 24 h (espera longa, cliente insistindo).
--   - `prior_*`: origem da última saída antes da âncora (robô, IA, pessoa, nenhuma).
--     Mede o "falso positivo pós-automação".
WITH params AS (
  SELECT NULL::text AS org_id,                       -- NULL = todas as orgs
         now() - interval '14 days' AS since         -- janela (createdAt do episódio)
)
SELECT e."organizationId"                                   AS organization_id,
       e."departmentId"                                     AS department_id,
       e."mode"                                             AS mode,
       e."arm"                                              AS arm,
       e."outcome"                                          AS outcome,
       e."blockReason"                                      AS block_reason,
       count(*)::int                                        AS episodes,
       count(*) FILTER (WHERE 'notify_customer' = ANY (e."plannedActions"))::int   AS would_notify_customer,
       count(*) FILTER (WHERE 'alert_owner' = ANY (e."plannedActions"))::int       AS would_alert_owner,
       count(*) FILTER (WHERE 'alert_supervisor' = ANY (e."plannedActions"))::int  AS would_alert_supervisor,
       count(*) FILTER (WHERE e."endedAt" IS NULL)::int                            AS still_open,
       count(*) FILTER (WHERE e."humanRepliedAt" IS NOT NULL)::int                 AS human_replied,
       count(*) FILTER (WHERE e."outcome" <> 'blocked' AND e."humanRepliedAt" >= e."firstActAt"
                          AND e."humanRepliedAt" - e."firstActAt" <= interval '3 minutes')::int  AS human_within_3min,
       count(*) FILTER (WHERE e."outcome" <> 'blocked' AND e."humanRepliedAt" >= e."firstActAt"
                          AND e."humanRepliedAt" - e."firstActAt" <= interval '30 minutes')::int AS human_within_30min,
       round((percentile_cont(0.5) WITHIN GROUP (
         ORDER BY extract(epoch FROM (e."humanRepliedAt" - e."firstActAt")) / 60.0
       ) FILTER (WHERE e."outcome" <> 'blocked' AND e."humanRepliedAt" >= e."firstActAt"))::numeric, 1)
                                                            AS median_minutes_to_human_after_act,
       count(*) FILTER (WHERE e."cycle" > 0)::int                                  AS reincidence,
       count(*) FILTER (WHERE e."outcome" <> 'blocked'
                          AND e."firstActAt" - e."anchorAt" > interval '24 hours')::int AS waiting_over_24h,
       count(*) FILTER (WHERE e."priorOutboundOrigin" = 'automation')::int AS prior_automation,
       count(*) FILTER (WHERE e."priorOutboundOrigin" = 'ai')::int         AS prior_ai,
       count(*) FILTER (WHERE e."priorOutboundOrigin" = 'human')::int      AS prior_human,
       count(*) FILTER (WHERE e."priorOutboundOrigin" = 'none')::int       AS prior_none
  FROM "conversation_coverage_episodes" e, params p
 WHERE e."createdAt" >= p.since
   AND (p.org_id IS NULL OR e."organizationId" = p.org_id)
 GROUP BY 1, 2, 3, 4, 5, 6
 ORDER BY 1, 2 NULLS FIRST, 5, 6 NULLS FIRST;
