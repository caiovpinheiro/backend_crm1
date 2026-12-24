-- id: M9
-- titulo: Passos auxiliares degradados (rastro novo do #409)
-- correcao: #409
-- janela_padrao: 24 hours
-- significado: Contagem por codigo e passo dos turnos em que um passo auxiliar (por exemplo a reformulacao da busca) degradou sem derrubar a resposta, junto do total de turnos da janela.
-- limiar: Alarme: rewrite_timeout acima de 5% dos turnos. Atencao (PROPOSTO): acima de 2%. Os demais codigos sao informativos. Sem gatilho de rollback.
-- privacidade: so os campos code e step do rastro auxDegraded (codigos fixos do codigo). Nao toca texto do turno.
WITH tot AS (
  SELECT count(*) AS turnos_total
  FROM ai_simple_turn_logs
  WHERE "createdAt" > now() - (:'janela')::interval
)
SELECT e->>'code' AS codigo, e->>'step' AS passo, count(*) AS n, (SELECT turnos_total FROM tot) AS turnos_total
FROM ai_simple_turn_logs t,
     jsonb_array_elements(CASE WHEN jsonb_typeof(t."contextSnapshot"->'facts'->'auxDegraded') = 'array'
                               THEN t."contextSnapshot"->'facts'->'auxDegraded' ELSE '[]'::jsonb END) e
WHERE t."createdAt" > now() - (:'janela')::interval
GROUP BY 1, 2
ORDER BY 3 DESC
