# Camada 3: avaliações de inteligência e efetividade (reservada)

As camadas 1 e 2 provam que as decisões do motor não mudaram sem que alguém declarasse a mudança. A camada 3 mede outra coisa: se as decisões são **boas**. Esta pasta e o contrato estão prontos, mas não há caso ainda, e nada daqui roda no `npm test`.

## Tipos de avaliação

| Tipo (`kind`) | O que mede | Exige |
|---|---|---|
| `rubrica` | Uma conversa da camada 1 avaliada por critérios com escala e âncoras. Por exemplo: "acolhe a objeção antes de responder", "não promete condição sem fonte". | Critérios com âncora por nota. Critério marcado `blocking` reprova sozinho. |
| `juiz-calibrado` | A mesma rubrica aplicada por um modelo juiz. | Conjunto de calibração rotulado **por pessoa**, nunca pelo próprio agente, e concordância mínima com esse rótulo (kappa ou Spearman). Sem a concordância, o juiz não vale. |
| `piloto` | Resultado em produção com grupo de controle. | Métrica primária, controle (`holdout` ou `ab`), janela, população, denominador e métricas de proteção. |

Cada caso declara a trilha da diretriz do dono: **A** (resolução) ou **B** (objetivo comercial). Avaliação e aprendizado nunca misturam populações; efetividade medida numa trilha não vale para a outra.

## Por que está reservada

Cada tipo depende de algo que ainda não existe:

| Depende de | Para quê |
|---|---|
| E1.4: registro de decisão com estratégia, objeção e prontidão | Rubricas da trilha B sobre a decisão, não só sobre o texto. Também tornam bloqueantes as asserções `reserved` da camada 1. |
| E1.5: autoria do rótulo | Rótulo humano independente para calibrar o juiz. |
| Desfecho comercial no CRM (pagamento, matrícula) e rótulo de resolução e reincidência | Métrica primária dos pilotos das trilhas B e A. |
| Decisão do dono sobre piloto e grupo de controle | Rodar piloto em produção. |

## Contrato

O contrato está em `contract.ts` (`layer3CaseSchema`). O teste de apoio (`corpus-support.test.ts`) valida que ele aceita os três tipos e recusa um piloto sem métrica, e que a pasta `cases/` ainda está vazia. Quando o primeiro caso entrar, ele vai em `cases/<operação>/<id>.json`, com `layer: 3`.
