-- id: M5
-- titulo: Turnos da IA, erro por codigo (previsto, provedor, aplicacao), latencia e transferencia por agente
-- correcao: #409, #410, #414 (motor de IA)
-- janela_padrao: 30 minutes
-- significado: Por org e agente (marca md5 de 6 caracteres do id): turnos, % de transferencia, turnos com erro CLASSIFICADOS POR CODIGO (lista fechada de src/services/ai-v2/turn-error.ts, linha 14), p95 da latencia, transferencias causadas pela conferencia e turnos da mesma janela 7 dias atras. Previsto = limit_tokens, limit_turns, limit_tools (o motor parou de proposito; fora do alarme). Ignorado = os engine_* que o motor trata como turno ignorado (engine_ai_disabled, engine_phone_not_allowed, engine_agent_inactive, engine_no_v2_agent, engine_config_invalid, engine_no_contact, engine_conversation_not_found; turn-error.ts, isSkipTurnError; fora do alarme). Provedor = llm_timeout, llm_error, rewrite_timeout, rewrite_error. Aplicacao = qualquer outro codigo da lista (inclusive engine_no_response) e qualquer valor fora dela ("outros"). O valor da coluna nunca e lido: so comparacoes com constantes e contagens. O codigo so e gravado desde o #390 (10/12/2026). Base da analise: SAC da EaD com 25,6% de transferencia, erro 0,08%, p95 9,7 s.
-- limiar: Alarme: falha do provedor OU regressao da aplicacao acima de 1% dos turnos (com pelo menos 20 turnos E 3 ou mais turnos com erro da classe); queda do TOTAL de turnos (todas as orgs) acima de 50% contra a semana passada (base de pelo menos 100 turnos; por agente a queda so gera atencao, com base de pelo menos 50); transf_conferencia acima de 5 em 30 min entre 6h e 9h de Brasilia, ou acima de 15 fora dessa faixa. Atencao (LIMIARES PROPOSTOS): erro de uma classe acima de 0,5% com 2 ou mais turnos; queda de turnos acima de 30% (total ou agente); transf_conferencia acima de 60% do limite de alarme. Alarme para avaliacao humana (G3, LIMIARES PROPOSTOS, a rever ao fim dos 14 dias): uma classe com 5 ou mais turnos com erro em 30 min num agente; ou queda do total acima de 50% em 30 min E em 60 min (base de 100 e 200 turnos), com a janela de 60 min completa depois da publicacao. Nao vira rollback automatico.
-- privacidade: usa so colunas numericas, comparacoes de error com listas constantes de codigos (sem ler o valor) e chaves de flag de contextSnapshot. Nao toca inboundText, prompt, reply nem llmOutput.
SELECT o.name AS org, left(md5(t."agentId"), 6) AS agente,
       count(*) FILTER (WHERE t."createdAt" > now() - (:'janela')::interval) AS turnos,
       round(100.0 * avg((t.handoff)::int) FILTER (WHERE t."createdAt" > now() - (:'janela')::interval), 1) AS pct_transf,
       count(*) FILTER (WHERE t.error IN ('limit_tokens', 'limit_turns', 'limit_tools') AND t."createdAt" > now() - (:'janela')::interval) AS erros_previstos,
       count(*) FILTER (WHERE t.error IN ('llm_timeout', 'llm_error', 'rewrite_timeout', 'rewrite_error') AND t."createdAt" > now() - (:'janela')::interval) AS erros_provedor,
       count(*) FILTER (WHERE t.error IN ('engine_no_v2_agent', 'engine_config_invalid', 'engine_agent_inactive', 'engine_no_contact', 'engine_ai_disabled', 'engine_phone_not_allowed', 'engine_conversation_not_found') AND t."createdAt" > now() - (:'janela')::interval) AS erros_ignorados,
       count(*) FILTER (WHERE t.error IS NOT NULL AND t.error NOT IN ('limit_tokens', 'limit_turns', 'limit_tools', 'llm_timeout', 'llm_error', 'rewrite_timeout', 'rewrite_error', 'engine_no_v2_agent', 'engine_config_invalid', 'engine_agent_inactive', 'engine_no_contact', 'engine_ai_disabled', 'engine_phone_not_allowed', 'engine_conversation_not_found') AND t."createdAt" > now() - (:'janela')::interval) AS erros_aplicacao,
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
