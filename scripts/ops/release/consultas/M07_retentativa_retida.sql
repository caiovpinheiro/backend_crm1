-- id: M7
-- titulo: Retentativa retida sem confirmacao da Meta
-- correcao: #404
-- janela_padrao: 24 hours
-- significado: Mensagens de saida retidas pela trava porque o envio anterior da mesma mensagem nao teve confirmacao (timeout ou erro ambiguo). Esperado: 0 a 5 por dia.
-- limiar: Atencao: mais de 5 por dia. Alarme: acima de 20 por dia (a Meta pode estar instavel; ver a categoria das falhas). Sem gatilho de rollback.
-- privacidade: filtra sendError SOMENTE pelo prefixo constante da mensagem da trava (outbound-guard.ts); o valor nunca e selecionado.
SELECT o.name AS org, count(*) AS retidas
FROM messages m
JOIN organizations o ON o.id = m."organizationId"
WHERE m.direction = 'out'
  AND m."createdAt" > now() - (:'janela')::interval
  AND m."sendError" LIKE 'Retida pela trava de envio: o envio anterior desta mesma mensagem%'
GROUP BY 1
ORDER BY 2 DESC
