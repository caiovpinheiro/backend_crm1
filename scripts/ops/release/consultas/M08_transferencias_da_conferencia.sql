-- id: M8
-- titulo: Transferencias causadas pela conferencia e reservas que prometeram equipe
-- correcao: #410
-- janela_padrao: 24 hours
-- significado: Por org e agente: turnos, transferencias com causa verification, reservas que prometeram equipe, reservas sem destino e % de transferencia. Esperado no SAC da EaD: 10 a 20 transferencias da conferencia por dia.
-- limiar: Atencao (PROPOSTO): transf_conferencia acima de 20 por dia em qualquer agente, ou pct_transf acima de 33,9% com mais de 1.000 turnos no SAC da Cruzeiro EaD (agente 149c50, por eliminacao: os outros tres agentes da EaD usam conferencia por regras; o 98401a opera normalmente perto de 37% e por isso fica fora da regra de pct). Alarme: transf_conferencia acima de 40 por dia em qualquer agente, ou pct_transf acima de 38% num dia com mais de 1.000 turnos no SAC (faixa diaria normal de 01/12 a 11/12: 21% a 37%). Gatilho de rollback G4: o mesmo alarme (ou 3 ou mais transferencias indevidas em 10 na amostra humana, que e manual).
-- privacidade: so chaves de flag de contextSnapshot e a coluna numerica handoff. Nao toca inboundText, prompt, reply nem llmOutput; nao seleciona conversationId.
SELECT o.name AS org, left(md5(t."agentId"), 6) AS agente,
       count(*) AS turnos,
       count(*) FILTER (WHERE t."contextSnapshot"->'facts'->>'handoffCause' = 'verification') AS transf_conferencia,
       count(*) FILTER (WHERE t."contextSnapshot"->'facts'->'verification'->>'fallbackPromisedTeam' = 'true') AS reserva_prometeu_equipe,
       count(*) FILTER (WHERE t."contextSnapshot"->'facts'->'verification'->>'fallbackTeamDropped' = 'true') AS sem_destino,
       round(100.0 * avg((t.handoff)::int), 1) AS pct_transf
FROM ai_simple_turn_logs t
JOIN organizations o ON o.id = t."organizationId"
WHERE t."createdAt" > now() - (:'janela')::interval
GROUP BY 1, 2
ORDER BY 4 DESC
