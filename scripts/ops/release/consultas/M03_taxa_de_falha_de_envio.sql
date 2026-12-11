-- id: M3
-- titulo: Taxa de falha de envio, contra a base de 7 dias
-- correcao: #404, #405 e geral
-- janela_padrao: 30 minutes
-- significado: Mensagens de saida com sendStatus failed sobre o total de saidas, por org, na janela e nos ultimos 60 min (para saber se a alta e sustentada), contra a base de 7 dias (ate 60 min atras). Referencia da analise: EaD 0,62%; Comercial 4,0%; Dna Work 0,36%.
-- limiar: Atencao: pct maior que 1,5x a base, com pelo menos 5 falhas e 50 envios na janela. Alarme: pct maior que 2x a base nessa mesma amostra. Gatilho de rollback G5: pct de 60 min tambem maior que 2x a base (pelo menos 100 envios e 10 falhas) e pelo menos 60 min desde a publicacao.
-- privacidade: so contagens por sendStatus. Nao seleciona sendError nem content.
WITH j AS (
  SELECT m."organizationId" AS org_id,
         count(*) FILTER (WHERE m."createdAt" > now() - (:'janela')::interval) AS total,
         count(*) FILTER (WHERE m."createdAt" > now() - (:'janela')::interval AND m."sendStatus" = 'failed') AS falhas,
         count(*) FILTER (WHERE m."createdAt" > now() - interval '60 minutes') AS total_60,
         count(*) FILTER (WHERE m."createdAt" > now() - interval '60 minutes' AND m."sendStatus" = 'failed') AS falhas_60,
         count(*) FILTER (WHERE m."createdAt" <= now() - interval '60 minutes') AS total_base,
         count(*) FILTER (WHERE m."createdAt" <= now() - interval '60 minutes' AND m."sendStatus" = 'failed') AS falhas_base
  FROM messages m
  WHERE m.direction = 'out'
    AND m."createdAt" > now() - interval '7 days'
  GROUP BY 1
)
SELECT o.name AS org, j.falhas, j.total,
       round(100.0 * j.falhas / nullif(j.total, 0), 2) AS pct,
       j.falhas_60, j.total_60,
       round(100.0 * j.falhas_60 / nullif(j.total_60, 0), 2) AS pct_60,
       round(100.0 * j.falhas_base / nullif(j.total_base, 0), 2) AS base_pct
FROM j JOIN organizations o ON o.id = j.org_id
WHERE j.total > 0 OR j.total_60 > 0
ORDER BY j.total DESC
