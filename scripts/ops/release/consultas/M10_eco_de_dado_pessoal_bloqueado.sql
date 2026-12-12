-- id: M10
-- titulo: Turnos com eco de dado pessoal bloqueado (so contagem)
-- correcao: #411
-- janela_padrao: 24 hours
-- significado: Quantos turnos tiveram o fato pii_echo_blocked, isto e, a protecao do #411 impediu a IA de repetir dado pessoal na resposta. Qualquer valor e normal: e so protecao agindo.
-- limiar: Informativo. Sem atencao, alarme nem gatilho.
-- privacidade: so a existencia da chave pii_echo_blocked em contextSnapshot.facts; o conteudo bloqueado nunca e lido.
SELECT o.name AS org, count(*) AS turnos_com_bloqueio
FROM ai_simple_turn_logs t
JOIN organizations o ON o.id = t."organizationId"
WHERE t."createdAt" > now() - (:'janela')::interval
  AND t."contextSnapshot"->'facts' ? 'pii_echo_blocked'
GROUP BY 1
ORDER BY 2 DESC
