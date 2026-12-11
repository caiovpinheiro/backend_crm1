-- id: M5
-- titulo: Turnos da IA, erro, latencia e transferencia por agente
-- correcao: #409, #410, #414 (motor de IA)
-- janela_padrao: 30 minutes
-- significado: Por org e agente (marca md5 de 6 caracteres do id): turnos, % de transferencia, % de turno com erro, p95 da latencia, transferencias causadas pela conferencia e turnos da mesma janela 7 dias atras. Base da analise: SAC da EaD com 25,6% de transferencia, erro 0,08%, p95 9,7 s.
-- limiar: Alarme: pct_erro acima de 1% (com pelo menos 20 turnos); queda do TOTAL de turnos (todas as orgs) acima de 50% contra a semana passada (base de pelo menos 30 turnos; por agente a queda so gera atencao, com base de pelo menos 50); transf_conferencia acima de 5 em 30 min entre 6h e 9h de Brasilia, ou acima de 15 fora dessa faixa. Atencao (LIMIARES PROPOSTOS): pct_erro acima de 0,5%; queda de turnos acima de 30% (total ou agente); transf_conferencia acima de 60% do limite de alarme. Gatilho de rollback G3: pct_erro acima de 1% ou queda do total de turnos acima de 50%, com a janela completa (30 min depois da publicacao).
-- privacidade: usa so colunas numericas, a nulidade de error (IS NOT NULL, sem ler o texto) e chaves de flag de contextSnapshot. Nao toca inboundText, prompt, reply nem llmOutput.
WITH agora AS (
  SELECT t."organizationId" AS org_id, t."agentId" AS agent_id,
         count(*) AS turnos,
         round(100.0 * avg((t.handoff)::int), 1) AS pct_transf,
         round(100.0 * avg((t.error IS NOT NULL)::int), 2) AS pct_erro,
         percentile_cont(0.95) WITHIN GROUP (ORDER BY t."latencyMs")::int AS p95_ms,
         count(*) FILTER (WHERE t."contextSnapshot"->'facts'->>'handoffCause' = 'verification') AS transf_conferencia
  FROM ai_simple_turn_logs t
  WHERE t."createdAt" > now() - (:'janela')::interval
  GROUP BY 1, 2
), sp AS (
  SELECT t."organizationId" AS org_id, t."agentId" AS agent_id, count(*) AS turnos_semana_passada
  FROM ai_simple_turn_logs t
  WHERE t."createdAt" BETWEEN now() - interval '7 days' - (:'janela')::interval AND now() - interval '7 days'
  GROUP BY 1, 2
)
SELECT o.name AS org, left(md5(coalesce(a.agent_id, s.agent_id)), 6) AS agente,
       coalesce(a.turnos, 0) AS turnos, a.pct_transf, a.pct_erro, a.p95_ms,
       coalesce(a.transf_conferencia, 0) AS transf_conferencia,
       coalesce(s.turnos_semana_passada, 0) AS turnos_semana_passada,
       extract(hour FROM now() AT TIME ZONE 'America/Sao_Paulo')::int AS hora_brt
FROM agora a
FULL JOIN sp s ON s.org_id = a.org_id AND s.agent_id = a.agent_id
JOIN organizations o ON o.id = coalesce(a.org_id, s.org_id)
ORDER BY 3 DESC
