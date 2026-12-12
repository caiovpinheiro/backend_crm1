-- id: M2
-- titulo: Automacoes com falha, contra a base de 7 dias
-- correcao: #405 e #406
-- janela_padrao: 30 minutes
-- significado: Execucoes de automacao com status de falha na janela, por org e status, junto da base (media de 7 dias, antes da janela, escalada para o tamanho da janela). Referencia da analise: Cruzeiro Comercial cerca de 10 por hora, Dna Work menos de 1 por hora, Cruzeiro EaD cerca de 0.
-- limiar: LIMIAR PROPOSTO (a analise nao fixou numero). Atencao: agora maior que 2x a base da janela e pelo menos 5. Alarme: agora maior que 4x a base da janela e pelo menos 20. Sem gatilho de rollback.
-- indicador_g1: o bloqueio no_org_channel (#405) no caminho de automacao grava so automation_logs e a auditoria (nada em messages). Como o motivo da falha esta em automation_logs.message (proibido), o indicador INDIRETO e a falha de passo de envio de WhatsApp (stepType send_whatsapp...) por org: alarme com 5 ou mais e mais de 5x a base da org; gatilho G1 com 10 ou mais e mais de 5x a base. Nao distingue o motivo da falha: confirmar pela auditoria outbound/no_org_channel.
-- privacidade: usa so status, stepType, executedAt e org de automation_logs. Nao toca message nem payload.
WITH agora AS (
  SELECT a."organizationId" AS org_id, a.status, count(*) AS n,
         count(*) FILTER (WHERE a."stepType" LIKE 'send_whatsapp%') AS n_envio
  FROM automation_logs a
  WHERE a."executedAt" > now() - (:'janela')::interval
    AND a.status IN ('FAILED', 'FAILED_HANDLED', 'COMPLETED_WITH_ERRORS')
  GROUP BY 1, 2
), base AS (
  SELECT a."organizationId" AS org_id, a.status, count(*) AS n,
         count(*) FILTER (WHERE a."stepType" LIKE 'send_whatsapp%') AS n_envio
  FROM automation_logs a
  WHERE a."executedAt" > now() - interval '7 days'
    AND a."executedAt" <= now() - (:'janela')::interval
    AND a.status IN ('FAILED', 'FAILED_HANDLED', 'COMPLETED_WITH_ERRORS')
  GROUP BY 1, 2
)
SELECT o.name AS org,
       coalesce(g.status, b.status) AS status,
       coalesce(g.n, 0) AS agora,
       round(coalesce(b.n, 0)
             * extract(epoch FROM (:'janela')::interval)
             / (extract(epoch FROM interval '7 days') - extract(epoch FROM (:'janela')::interval)), 1) AS base_janela,
       coalesce(g.n_envio, 0) AS envio_agora,
       round(coalesce(b.n_envio, 0)
             * extract(epoch FROM (:'janela')::interval)
             / (extract(epoch FROM interval '7 days') - extract(epoch FROM (:'janela')::interval)), 1) AS envio_base_janela
FROM agora g
FULL JOIN base b ON b.org_id = g.org_id AND b.status = g.status
JOIN organizations o ON o.id = coalesce(g.org_id, b.org_id)
WHERE coalesce(g.n, 0) > 0
ORDER BY 3 DESC
