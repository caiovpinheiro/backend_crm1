-- id: M11
-- titulo: Conversas orfas no SAC da Cruzeiro EaD
-- correcao: geral (#400, #410)
-- janela_padrao: 24 hours
-- significado: Conversas da Cruzeiro EaD nao resolvidas, sem responsavel, cuja ultima mensagem foi de saida e tem entre 2 h e 26 h. E um retrato do momento (nao e historico): so se compara com a linha de base gravada antes da publicacao. Aproximada (HIPOTESE de que estas colunas bastam para caracterizar orfa).
-- limiar: Sem linha de base: so registra. Com linha de base: atencao (PROPOSTO) acima de 1,2x; alarme acima de 1,5x o valor da linha de base (minimo de 10 conversas para avaliar). Sem gatilho de rollback.
-- privacidade: so contagem de conversas pelas colunas status, lastMessageDirection, lastMessageAt e assignedToId. Nao toca contato, nome nem texto. Esta consulta nao usa a variavel janela (a janela e fixa).
SELECT count(*) AS orfas
FROM conversations c
JOIN organizations o ON o.id = c."organizationId"
WHERE o.name = 'Cruzeiro EaD'
  AND c.status <> 'RESOLVED'
  AND c."lastMessageDirection" = 'out'
  AND c."assignedToId" IS NULL
  AND c."lastMessageAt" BETWEEN now() - interval '26 hours' AND now() - interval '2 hours'
