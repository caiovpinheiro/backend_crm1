-- id: M5
-- titulo: Turnos da IA, erro, latencia e transferencia por agente
-- correcao: #409, #410, #414 (motor de IA)
-- janela_padrao: 30 minutes
-- significado: Por org e agente (marca md5 de 6 caracteres do id): turnos, % de transferencia, % de turno com erro, p95 da latencia, transferencias causadas pela conferencia e turnos da mesma janela 7 dias atras. Base da analise: SAC da EaD com 25,6% de transferencia, erro 0,08%, p95 9,7 s.
-- limiar: Alarme: pct_erro acima de 1% (com pelo menos 20 turnos E 3 ou mais turnos com erro); queda do TOTAL de turnos (todas as orgs) acima de 50% contra a semana passada (base de pelo menos 100 turnos; por agente a queda so gera atencao, com base de pelo menos 50); transf_conferencia acima de 5 em 30 min entre 6h e 9h de Brasilia, ou acima de 15 fora dessa faixa. Atencao (LIMIARES PROPOSTOS): pct_erro acima de 0,5%; queda de turnos acima de 30% (total ou agente); transf_conferencia acima de 60% do limite de alarme. Gatilho de rollback G3 (LIMIARES PROPOSTOS, calibrados na linha de base de 7 e 14 dias): pct_erro acima de 1% com 5 ou mais turnos com erro num agente; ou queda do total acima de 50% em 30 min E em 60 min (base de 100 e 200 turnos), com a janela de 60 min completa depois da publicacao.
-- privacidade: usa so colunas numericas, a nulidade de error (IS NOT NULL, sem ler o texto) e chaves de flag de contextSnapshot. Nao toca inboundText, prompt, reply nem llmOutput.
SELECT o.name AS org, left(md5(t."agentId"), 6) AS agente,
       count(*) FILTER (WHERE t."createdAt" > now() - (:'janela')::interval) AS turnos,
       round(100.0 * avg((t.handoff)::int) FILTER (WHERE t."createdAt" > now() - (:'janela')::interval), 1) AS pct_transf,
       round(100.0 * avg((t.error IS NOT NULL)::int) FILTER (WHERE t."createdAt" > now() - (:'janela')::interval), 2) AS pct_erro,
       count(*) FILTER (WHERE t.error IS NOT NULL AND t."createdAt" > now() - (:'janela')::interval) AS erros,
       (percentile_cont(0.95) WITHIN GROUP (ORDER BY t."latencyMs") FILTER (WHERE t."createdAt" > now() - (:'janela')::interval))::int AS p95_ms,
       count(*) FILTER (WHERE t."contextSnapshot"->'facts'->>'handoffCause' = 'verification' AND t."createdAt" > now() - (:'janela')::interval) AS transf_conferencia,
       count(*) FILTER (WHERE t."createdAt" BETWEEN now() - interval '7 days' - (:'janela')::interval AND now() - interval '7 days') AS turnos_semana_passada,
       count(*) FILTER (WHERE t."createdAt" > now() - interval '60 minutes') AS turnos_60,
       count(*) FILTER (WHERE t."createdAt" BETWEEN now() - interval '7 days' - interval '60 minutes' AND now() - interval '7 days') AS turnos_semana_passada_60,
       extract(hour FROM now() AT TIME ZONE 'America/Sao_Paulo')::int AS hora_brt
FROM ai_simple_turn_logs t
JOIN organizations o ON o.id = t."organizationId"
WHERE t."createdAt" > now() - interval '60 minutes'
   OR t."createdAt" BETWEEN now() - interval '7 days' - interval '60 minutes' AND now() - interval '7 days'
GROUP BY 1, 2
ORDER BY 3 DESC
