-- id: M3
-- titulo: Taxa de falha de envio, contra a base de 7 dias, separada em atendimento e campanhas e modelos
-- correcao: #404, #405 e geral
-- janela_padrao: 30 minutes
-- significado: Mensagens de saida com sendStatus failed sobre o total de saidas, por org e por categoria, na janela e nos ultimos 60 min (para saber se a alta e sustentada), contra a base de 7 dias (ate 60 min atras) da MESMA categoria. Categoria atendimento = messageType diferente de template; categoria campanhas_modelos = messageType igual a template. FATO (30 dias): 96% das falhas de envio sao de template (taxa de falha propria de 9,5%); sem template, por meia hora em todas as orgs somadas: mediana 0, p90 2, p95 3, p99 7, maximo 39. Referencia da analise (sem separar): EaD 0,62%; Comercial 4,0%; Dna Work 0,36%.
-- limiar: PROPOSTO, a rever ao fim dos 14 dias de observacao. Atendimento: atencao com pct maior que 1,5x a base, pelo menos 5 falhas e 20 envios; alarme com pct maior que 2x a base e piso absoluto de 8 falhas (acima do p99 de 7) e 20 envios. Campanhas e modelos (informativo): alarme so com desvio grande, pct maior que 3x a base de modelos, 50 falhas e 100 envios. Alarme para avaliacao humana (G5): a mesma condicao tambem em 60 min (pct de 60 min acima de 2x a base no atendimento, 3x nos modelos) e pelo menos 60 min desde a publicacao. Nao vira rollback automatico.
-- privacidade: so contagens por sendStatus e messageType. Nao seleciona sendError nem content.
WITH j AS (
  SELECT m."organizationId" AS org_id,
         CASE WHEN m."messageType" = 'template' THEN 'campanhas_modelos' ELSE 'atendimento' END AS categoria,
         count(*) FILTER (WHERE m."createdAt" > now() - (:'janela')::interval) AS total,
         count(*) FILTER (WHERE m."createdAt" > now() - (:'janela')::interval AND m."sendStatus" = 'failed') AS falhas,
         count(*) FILTER (WHERE m."createdAt" > now() - interval '60 minutes') AS total_60,
         count(*) FILTER (WHERE m."createdAt" > now() - interval '60 minutes' AND m."sendStatus" = 'failed') AS falhas_60,
         count(*) FILTER (WHERE m."createdAt" <= now() - interval '60 minutes') AS total_base,
         count(*) FILTER (WHERE m."createdAt" <= now() - interval '60 minutes' AND m."sendStatus" = 'failed') AS falhas_base
  FROM messages m
  WHERE m.direction = 'out'
    AND m."createdAt" > now() - interval '7 days'
  GROUP BY 1, 2
)
SELECT o.name AS org, j.categoria, j.falhas, j.total,
       round(100.0 * j.falhas / nullif(j.total, 0), 2) AS pct,
       j.falhas_60, j.total_60,
       round(100.0 * j.falhas_60 / nullif(j.total_60, 0), 2) AS pct_60,
       round(100.0 * j.falhas_base / nullif(j.total_base, 0), 2) AS base_pct
FROM j JOIN organizations o ON o.id = j.org_id
WHERE j.total > 0 OR j.total_60 > 0
ORDER BY j.categoria, j.total DESC
