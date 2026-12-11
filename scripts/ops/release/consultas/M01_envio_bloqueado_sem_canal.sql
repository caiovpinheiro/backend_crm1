-- id: M1
-- titulo: Envio bloqueado por falta de canal proprio da org
-- correcao: #405
-- janela_padrao: 30 minutes
-- significado: Mensagens de saida que falharam com o codigo no_org_channel (a org nao tem canal Meta com credencial e o envio nao cai mais no numero das variaveis de ambiente). Agrupa por org e por marca do canal (6 primeiros caracteres do md5 do id do canal, a mesma marca do pre-check do #405).
-- limiar: Esperado 0. Atencao: qualquer valor em org fora das tres principais. Alarme: qualquer valor na Cruzeiro EaD, Cruzeiro Comercial ou Dna Work (investigar ja), ou 10 ou mais em 30 min em qualquer org. Gatilho de rollback G1: 10 ou mais em 30 min em qualquer org, ou qualquer bloqueio no canal marca 882c37 da Cruzeiro EaD (SAC).
-- privacidade: filtra sendError SOMENTE pelo prefixo constante do codigo (no_org_channel); o valor de sendError nunca e selecionado. Nao toca content, waJid, nome, telefone nem e-mail.
SELECT o.name AS org,
       left(md5(m."channelId"), 6) AS canal_marca,
       count(*) AS bloqueadas
FROM messages m
JOIN organizations o ON o.id = m."organizationId"
WHERE m.direction = 'out'
  AND m."createdAt" > now() - (:'janela')::interval
  AND m."sendError" LIKE 'no_org_channel%'
GROUP BY 1, 2
ORDER BY 3 DESC
