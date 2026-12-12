-- id: M4
-- titulo: Volume de entrada e saida contra a mesma janela de 7 dias atras
-- correcao: #407 e geral
-- janela_padrao: 30 minutes
-- significado: Mensagens de entrada (in) e saida (out) por org na janela, contra a mesma janela da semana anterior. Queda forte na entrada pode indicar que o filtro do #407 ou o webhook descarta evento legitimo.
-- limiar: So avalia org com pelo menos 200 mensagens na janela da semana passada (org grande; LIMIAR PROPOSTO de amostra). Entrada de Cruzeiro EaD, Cruzeiro Comercial ou Dna Work sem essa amostra fica NAO VERIFICAVEL (nunca ok) e o G2 fica NAO AVALIAVEL (FATO, 14 dias: as 07:00 BRT nenhuma org chegou a 200 em 30 min). A janela pode ser ampliada com --janela-m4 (ex.: 2 hours); o G2 so vale com a janela completa depois da publicacao. Atencao: queda de 25% ou mais (proposto). Alarme: queda acima de 40% (entrada ou saida). Gatilho de rollback G2: entrada com queda acima de 50% em org grande, fora de feriado. Compare com o calendario antes de agir.
-- privacidade: so contagens por direcao. Nao toca content nem identificadores de contato.
SELECT o.name AS org, m.direction,
       count(*) FILTER (WHERE m."createdAt" > now() - (:'janela')::interval) AS agora,
       count(*) FILTER (WHERE m."createdAt" <= now() - interval '7 days') AS semana_passada
FROM messages m
JOIN organizations o ON o.id = m."organizationId"
WHERE m.direction IN ('in', 'out')
  AND (m."createdAt" > now() - (:'janela')::interval
       OR m."createdAt" BETWEEN now() - interval '7 days' - (:'janela')::interval AND now() - interval '7 days')
GROUP BY 1, 2
ORDER BY 1, 2
