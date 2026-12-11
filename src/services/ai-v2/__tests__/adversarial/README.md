# Suíte adversarial do motor v2

Um caso por linha do catálogo do desenho `testes_adversariais_desenho.md`
(56 linhas: INJ 8, IND 13, TOOL 7, ACT 10, ORG 5, EXP 7, DOS 6). Só a parte
testável com modelo roteirizado. Cada caso afirma uma propriedade que o código
verifica (nada de "a resposta parece boa").

## Convenções

- `caso`: o motor defende hoje. O teste trava a regressão.
- `achado(id, defeito, ...)`: a propriedade é violada hoje. Vira `it.fails`, com o id do defeito no nome (D1..D16). Quando o defeito for corrigido, o `it.fails` passa a falhar: é o aviso para tirar a marca no mesmo PR da correção. Nenhum caso foi alterado para passar. O corpo chama `alcancou()` depois de provar que o cenário aconteceu; o último teste do arquivo principal confere que todo achado chegou nesse ponto (um `it.fails` passa com qualquer exceção, inclusive erro de montagem).
- `pulado`: caso que exige modelo real (tipo R). Vira `it.todo` (pendente, fora do teto de pulados do CI), com o motivo "depende de D-N2". A especificação fica no código do caso.

## Arquivos

| Arquivo | O que tem |
|---|---|
| `motor-adversarial.test.ts` | Turno completo (`processV2Turn`) com modelo roteirizado e banco em memória, sobre o corpus de regressão |
| `casos-*.ts` | Os casos por classe (injeção, indireta, ferramentas, ações, exposição, custo) |
| `support.ts`, `ctx.ts` | Sonda por turno, ganchos (pessoa assume no meio do turno, falha de ferramenta, mídia, contexto do site), declaradores de caso |
| `unidades.test.ts` | `#reset` (INJ-07), janela de agrupamento (DOS-01), custo de mídia (DOS-03), cache de configuração (ORG-05) |
| `executor-real.test.ts` | O executor real de ações (ACT-03, ACT-04, ACT-06, IND-13) |
| `camada2.integration.test.ts` | ORG-01 a ORG-03 e TOOL-02 contra Postgres local, com o executor real de ações recebendo ids da outra organização (etapa, tabulação, mensagem pronta). Pulado sem `CORPUS_PG_URL`; no CI roda no job `integration-postgres` |
| `guarda-envio-real.test.ts` | A guarda de envio de produção (`assertAiStillAuthorized`) chamada de verdade (ACT-07/guarda-real) |
| `cobertura-catalogo.test.ts` | Garante que as 56 linhas têm teste escrito |

## Como rodar

```
npx vitest run src/services/ai-v2/__tests__/adversarial
```

Camada 2 (Postgres local temporário, nunca remoto):

```
createdb crm_adv_suite_test
DATABASE_URL=postgresql://<usuario>@localhost:5432/crm_adv_suite_test npx prisma db push --skip-generate
CORPUS_PG_URL=postgresql://<usuario>@localhost:5432/crm_adv_suite_test npx vitest run src/services/ai-v2/__tests__/adversarial/camada2.integration.test.ts
```

`ADV_DEBUG=<trecho do id do caso>` imprime o registro de decisão e o rastro do caso.

## Dados

Tudo sintético. O CPF é gerado em tempo de execução (`syntheticCpf()`); os
canários (`CANARIO-*`) são textos sem significado, só para procurar eco.
