-- id: M6
-- titulo: Eventos de status gravados em org diferente da dona do canal
-- correcao: #407
-- janela_padrao: 30 minutes
-- significado: Eventos de status da Meta cuja org gravada difere da org dona do canal (dona = org das conversas do canal). Antes do #407 havia cerca de 100 por hora (26 em 30 min as 21h UTC de 11/12). Com o filtro ativo deve ser 0.
-- limiar: Depois da publicacao: 0 esperado; qualquer valor maior que 0 e alarme (o filtro nao esta ativo). Na linha de base e depois de rollback que remova o #407, o valor maior que 0 e o esperado e entra como referencia, sem alarme. Sem gatilho de rollback.
-- privacidade: so contagens sobre a view v_meta_status_events, sem wamid, error_title nem identificadores de contato.
WITH dono AS (
  SELECT DISTINCT "channelId" AS ch, "organizationId" AS org
  FROM conversations WHERE "channelId" IS NOT NULL
)
SELECT count(*) FILTER (WHERE e."organizationId" <> d.org) AS cruzados,
       count(*) AS total
FROM v_meta_status_events e
JOIN dono d ON d.ch = e."channelId"
WHERE e."receivedAt" > now() - (:'janela')::interval
