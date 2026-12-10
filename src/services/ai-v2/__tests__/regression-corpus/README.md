# Corpus de regressão determinística do motor de agentes (E1.0)

Conjunto versionado de atendimentos sintéticos que roda o turno real do motor
(`processV2Turn`) com o modelo de linguagem simulado e compara só decisões
determinísticas. Serve para um PR do motor provar que não mudou o que os
agentes decidem. É a base da paridade entre motor e gaveta de teste (E2.3) e do
gate de publicação (E2.4).

## Três camadas (diretriz do dono, 30/11)

Cada caso declara a camada a que pertence (`layer`). **Componente simulado não conta como cobertura de integração.**

| Camada | O que roda de verdade | O que é simulado | Onde roda | Situação |
|---|---|---|---|---|
| **1. Determinística** (`cases/`, 102 casos) | O motor inteiro sobre um banco em memória: decisão, guardas, política de ações, assunto, regras, limites, estado, resolvedor de agente, teto de custo e leitura do resumo anterior | O modelo (roteirizado), o banco (em memória), o envio ao canal, o executor de ações, a transferência, a distribuição, a escrita do resumo e o cadastro (`loadV2Context`) | Todo `npm test`, inclusive no CI | Ativa |
| **2. Integração** (`camada2/cases/`, 102 casos) | O mesmo motor sobre um **Postgres local temporário**, com o Prisma real, escopo por organização, `withSystemContext` (como o worker), estado, resolvedor, teto de custo, leitura do resumo e resolução de destino entre agentes | O modelo, o envio, o executor, a distribuição, a escrita do resumo, a continuação do turno no agente de destino, a fila (Redis/BullMQ) e o cadastro | Só com `CORPUS_PG_URL` apontando para localhost. **O CI não tem Postgres**: lá a camada 2 aparece como pulada | Ativa localmente; pendente no CI |
| **3. Inteligência e efetividade** (`camada3/`) | — | — | Fora do `npm test` (juiz chama modelo; piloto é produção) | Reservada: contrato e pasta prontos, sem caso. Ver `camada3/README.md` |

Cada caso da camada 2 repete um caso da camada 1 e precisa produzir **o mesmo registro de decisão** da referência. Isso testa os componentes reais e, de quebra, prova que o banco em memória da camada 1 se comporta como o Postgres nos caminhos exercitados. Divergência é falha: foi assim que a camada 2 achou dois erros de fidelidade da camada 1, ambos corrigidos (ver "Achados da camada 2").

## Trilhas A e B (diretriz do dono, 30/11)

| | Trilha A: resolução | Trilha B: objetivo comercial |
|---|---|---|
| Operações | As cinco do plano: SAC, triagem, recepção, retenção e acolhimento | Comercial |
| Casos (camada 1; a camada 2 repete todos) | 67 casos, 77 turnos | 13 casos, 16 turnos, 5 deles com mais de um turno |
| O que as asserções provam hoje | Causa e destino da transferência, regra, assunto, guardas, ações, etapa, dono, etapas do acolhimento, resumo anterior no contexto, teto de custo, cadeia entre agentes | Perfil de venda ativo (seções do prompt), memória da pessoa (chaves de motivo, momento, objeção e preferência), ações de avanço (etapa, formulário, mensagem pronta, retomada), transferência para fechamento, conferência de condição sem fonte |
| O que fica reservado | — | Estratégia, objeção classificada, prontidão e próximo passo (`reserved`): o contrato já recebe o valor, e o executor só conta, até a E1.4 gravar esses campos no turno |
| O que esta entrega habilita | Gate de regressão do motor para o tráfego atual (E2.4), paridade motor × gaveta (E2.3) | Gate estrutural do comercial antes de existir tráfego; as asserções reservadas viram bloqueantes quando a E1.4 entrar |

Não vai para produção. Não altera o motor: a troca das bordas acontece só pelos
`vi.mock` de `corpus.test.ts`. Nenhum gancho de teste foi acrescentado ao código
de produção.

## Pós-venda, acadêmico e cobrança

Três operações acrescentadas ao corpus, com agentes de teste genéricos (sem nome de curso, marca ou instituição) e textos de cliente sintéticos. Descrevem o comportamento **atual** do motor; nenhum caso é esperado-falho.

| Operação | Perfil | Casos | O que cobre |
|---|---|---|---|
| `posvenda` | `aftercare` | 10 | Cliente da base com negócio ganho atendido; pedido de humano; só a conversa vai ao atendente e o negócio fica com o vendedor (`transferScope` e modo `conversation_only` no destino); retorno depois do encerramento (cortesia, nova demanda com transferência, nova demanda que reabre); encerramento por ação; pesquisa de satisfação (envio e nota); transferência por julgamento do agente |
| `academico` | `support` | 4 | Dúvida respondida pela base, pedido de atendente, assunto fora de escopo e dúvida seguida de pedido de humano |
| `cobranca` | `collections` | 4 | Os mesmos quatro cenários |
| `comercial` (reforço) | `sales` | +4 | Contato novo qualificado pela IA (dados guardados, etapa e etiqueta); passagem ao vendedor por regra e por julgamento do agente; destino `take_over_unless_human` |

O que a transferência levou (modo de propriedade do destino e "só a conversa") entra no registro como `handoffRouting`, **só quando a configuração define algum dos dois**. Sem configuração o registro é o de sempre, então as referências anteriores não mudam. A asserção declarada tem o mesmo nome (`expect.handoffRouting`).

`handoffRouting` cobre os **parâmetros** que a transferência recebe (modo de propriedade e `keepDealOwner`), não o **efeito** no dono do negócio: a transferência em si é simulada, então quem fica com o negócio não é verificado aqui. Esse efeito é testado em `handoff-ownership.test.ts` e `handoff-department.test.ts`. A camada 2 também só roda localmente: no CI ela é pulada por falta de Postgres.

## Como rodar

Use os comandos a partir da raiz do repositório.

```bash
npx vitest run src/services/ai-v2/__tests__/regression-corpus
```

Camada 2: cria um banco local temporário, aplica o schema e roda contra ele. Só localhost é aceito.

```bash
createdb crm_e10_corpus_test
```

```bash
DATABASE_URL=postgresql://localhost:5432/crm_e10_corpus_test npx prisma db push --skip-generate
```

```bash
CORPUS_PG_URL=postgresql://localhost:5432/crm_e10_corpus_test npx vitest run src/services/ai-v2/__tests__/regression-corpus/corpus-camada2.integration.test.ts
```

Cada caso cria uma organização própria, com ids únicos, e apaga o que criou no fim. Com `CORPUS_PG_KEEP=1`, os dados ficam no banco para inspeção.

| Variável | Efeito |
|---|---|
| `CORPUS_REPORT=<arquivo>` | Grava o relatório de diferenças (por operação e por agente) no arquivo indicado. |
| `CORPUS_DEBUG=<trecho do id>` | Imprime o registro e o rastro completo dos casos cujo id contém o trecho. |
| `CORPUS_UPDATE=1` | Regrava `golden/` e esvazia `expected-diffs.json` (veja "Como usar num PR"). |

Tempo: cerca de 1 s para os 102 casos da camada 1 e 4 s para os 102 da camada 2. O relatório imprime o tempo medido.

## Arquivos

| Arquivo | O que é |
|---|---|
| `cases/<operação>/<id>.json` | Os casos (dados sintéticos). |
| `golden/<id>.json` | Registro de decisão de referência, um por turno. |
| `expected-diffs.json` | Diferenças que o PR em curso declara como intencionais, cada uma com motivo. |
| `producao-30d.json` | Agregados de produção (só contagens) que servem de denominador da cobertura. |
| `contract.ts` | Schema do caso e tipo do registro de decisão. |
| `harness.ts` | Executor: semeia o banco em memória, roda os turnos e monta o registro. |
| `scripted-llm.ts` | LLM simulado e embeddings determinísticos. |
| `fake-db.ts` | Banco em memória que entra no lugar do Prisma. |
| `compare.ts` | Comparação com a referência, classificação e relatório. |
| `coverage.ts` | Cobertura sobre os tipos de decisão observados em produção. |
| `corpus.test.ts` | Roda a camada 1. |
| `corpus-camada2.integration.test.ts` | Roda a camada 2 no Postgres local. |
| `pg-backend.ts` | Banco Postgres da camada 2: semeia as mesmas linhas com as colunas reais. |
| `camada2/cases/<operação>/<id>.json` | Casos da camada 2: caso repetido e componentes reais exercitados. |
| `camada3/` | Contrato e pasta reservados da camada 3. |
| `representativos.ts` | Cenários representativos de cada operação. |
| `assertions.ts` | Asserções declaradas, comuns às camadas 1 e 2. |
| `corpus-support.test.ts` | Privacidade, cobertura por produção e por camada, e testes das peças do executor. |

## Contrato de um caso

Um caso é um atendimento sintético com estes campos:

- **Identificação:**
  - `id`, estável, com o prefixo da operação; vira o nome do arquivo de referência;
  - `operation`: `sac`, `triagem`, `recepcao`, `retencao` e `acolhimento` (trilha A, as cinco do plano), `comercial` (trilha B) ou `posvenda`, `academico` e `cobranca` (acrescentadas depois do plano; ver "Pós-venda, acadêmico e cobrança");
  - `agent`: nome fictício do agente, que agrupa o relatório;
  - `title`;
  - `covers`: os tipos de decisão que o caso exercita.
- **Cenário:**
  - `now`: instante do caso; o padrão é uma quarta-feira às 14h, em Brasília;
  - `agentConfig`: configuração parcial do agente, normalizada pelo próprio motor;
  - `agentActive` e `aiAttendanceEnabled`;
  - `crm`: cadastro fictício, com contato, negócios e negócio selecionado;
  - `conversation`: canal, telefone com o prefixo fictício 5500 e status;
  - `state`: etapa, dono, assunto, contadores, janela pós-encerramento, variáveis já coletadas e, com `fromAgentId`, o agente de IA que passou a conversa; ausente, o caso é o primeiro contato;
  - `history`: quem falou, o texto e há quantos minutos;
  - `priorUsage`: uso de tokens já gravado no dia, que o teto de custo real soma;
  - `priorSummary`: resumo gravado no atendimento anterior do mesmo contato, que o motor carrega de verdade;
  - `fixtures`: o que as buscas devolvem.
- **Turnos:** cada turno traz a mensagem do cliente e o roteiro do LLM por tipo de chamada. Pode simular um envio barrado com um motivo (`sendFailure`) e ações que falham no executor (`failingActions`). Termina com as asserções declaradas (`expect`).
- **Defeito conhecido** (`knownDefect`): registra um defeito que o corpus mostra mas não corrige. A referência guarda o comportamento atual. Quando o defeito for corrigido, a diferença aparece e o campo sai junto com a correção.

O schema é estrito: campo desconhecido, id fora do padrão ou turno sem `outcome` reprovam a carga do corpus.

### Asserções declaradas

`outcome` é obrigatório em todo turno: `reply`, `handoff`, `close`, `silent` ou `error`. As demais são opcionais:

- `handoff`: um booleano, ou a causa e o destino;
- `closed`;
- `executedActions` e `discardedActions`: listas ordenadas de tipos;
- `tools` e `offeredTools`;
- `guards` e `steps`: listas do que deve e do que não deve aparecer;
- `stage` e `owner`;
- `appliedRuleId` e `themeId`;
- `modelCalls`: a sequência exata de chamadas ao modelo;
- `promptSections`: seções do prompt que devem (ou não) estar presentes;
- `collectedKeys`: chaves que o agente guardou da pessoa;
- `onboardingCompleted`: etapas do acolhimento concluídas;
- `reserved`: estratégia, objeção, prontidão e próximo passo esperados. **Não são avaliadas** até a E1.4; o relatório conta quantas há.

Um teste exige que cada tipo de cobertura declarado em `covers` (`transferencia:`, `acao:`, `ferramenta:`, `assunto:`, `regra:`, `envio:`, `guarda:`, `etapa:`, `acolhimento:`, `venda:`, `memoria:`, `custo:`, `cadeia:`, `destino:`) tenha a asserção correspondente em algum turno.

As asserções são o contrato explícito do caso. O que não está declarado continua protegido pela referência.

### LLM simulado

O LLM simulado entra no lugar de `generateWithTools` e `embedTexts` do provedor. Todo o resto roda de verdade: montagem do prompt, leitura do JSON, verificações, reescritas, filtros de ação, transferência e envio.

Cada chamada é classificada pela instrução de sistema. Os tipos são:

- `principal`: a resposta do turno;
- `resposta_final`: pedido da resposta depois de o modelo parar nas consultas;
- `revisao`: reescrita pedida por uma verificação;
- `normalizacao`: conversão de texto livre em JSON;
- `checagem`: conferência de afirmações contra as fontes;
- `consultas`: reformulação da pergunta em consultas de busca;
- `outra`: qualquer chamada que o classificador não conhece.

Regras do roteiro:

- `checagem` e `consultas` têm resposta neutra padrão (nada a apontar, nenhuma consulta extra). Cada uso do padrão fica em `defaultedCalls` no registro.
- Qualquer outro tipo sem roteiro faz a chamada falhar e **reprova o caso**.
- Resposta roteirizada que sobra também reprova o caso.

Assim, uma chamada nova ao modelo nunca passa calada.

Os embeddings são um vetor por hash das palavras: semelhança lexical, reproduzível em qualquer máquina. A rede fica bloqueada: `fetch` falha e um teste exige zero chamadas.

### Banco em memória e bordas

O Prisma é substituído por um banco em memória (`fake-db.ts`). Ele avalia `where` com igualdade, `in`, `not`, comparações, `contains`, `AND`, `OR` e `NOT`, além de `orderBy` e `take`. Grava quais escritas o motor fez, sem os valores.

O banco é semeado com a conversa, o contato, o agente, o histórico, o estado e um funil padrão.

Rodam de verdade sobre esse banco: o estado da conversa (`state.ts`), o histórico, o teto de custo (`cost-guard.ts`, que soma o `priorUsage`), o carregamento do resumo anterior (`loadPriorV2Summary`) e a resolução de destino na cadeia entre agentes. Viram gravadores:

- o envio ao canal e o executor de ações, que só despacha por tipo, como o real;
- a transferência (`simpleHandoff`): o agente de destino não roda;
- a distribuição;
- a criação de negócio;
- escrever e atualizar o resumo, que chamam o modelo;
- o log do turno.

### Registro de decisão

O registro tem um item por turno, e é isso que se compara:

- `outcome` e `sentMessages` (contagem de envios, nunca o texto);
- `handoff`: causa e destino;
- `closed` e `error`;
- `executedActions` e `discardedActions`;
- `actionDetails`: tipo e parâmetros vindos da configuração (ids, etapa, etiqueta, campo, destino, número de opções), nunca valores livres;
- `tools`: ferramentas que o modelo usou (vêm do roteiro);
- `offeredTools`: ferramentas que o motor ofereceu ao modelo;
- `lookups`: buscas que o próprio motor fez, com argumentos estruturais;
- `guards`: cada passo de guarda como "categoria: assinatura", sem trechos entre aspas e sem números;
- `steps`: categorias do rastro, em ordem;
- `stage` e `owner`, como persistidos;
- `profile`: perfil de conversa efetivo (`support`, `sales`, `collections`, `aftercare`);
- `promptSections`: títulos das seções do prompt da chamada principal, com os dígitos neutralizados;
- `collectedKeys`: chaves das variáveis que o agente guardou da pessoa, sem os valores;
- `onboarding`: etapas do acolhimento concluídas e etapa atual;
- `appliedRuleId` e `themeId`;
- `modelCalls` e `defaultedCalls`;
- `facts`: fatos estruturados normalizados (causa, método de assunto, envio, verificação em contagens e booleanos, pré-busca);
- `effects`: transferências, negócios criados, distribuições e escritas únicas no banco.

**O texto da resposta nunca é comparado.**

## Como usar num PR do motor

1. Rode o corpus. Diferenças contra `golden/` que não estejam declaradas são **inesperadas** e reprovam a execução. O relatório lista cada uma, por operação e por agente.
2. Para cada diferença intencional, acrescente uma entrada em `expected-diffs.json`: `{ "case": "<id>", "path": "<campo>", "reason": "<por quê>" }`.
   - O caminho é o campo do registro, como `handoff.cause`, ou um prefixo dele. `"*"` não vale.
   - Rode de novo: a diferença sai como **esperada**.
   - Entrada que não cobre nenhuma diferença reprova, para o arquivo não acumular justificativas velhas.
3. Se a diferença toca um campo com asserção declarada no caso, o caso também precisa mudar. Contrato declarado só muda com edição explícita do caso.
4. Ponha o relatório na descrição do PR.
5. Antes do merge, rode `CORPUS_UPDATE=1`. A referência só é regravada se as asserções declaradas passarem, e `expected-diffs.json` volta a ficar vazio. O diff de `golden/` fica no PR para revisão.

Para acrescentar um caso, crie o JSON em `cases/<operação>/` e rode com `CORPUS_UPDATE=1`. Confira o registro com `CORPUS_DEBUG=<id>` antes de versionar: a referência deve refletir o comportamento correto, não só o atual.

## Cobertura

### Por camada e por operação

Uma operação só conta como **coberta** numa camada se todos os cenários representativos dela estão presentes nos casos dessa camada. A lista de cada operação, com o motivo de cada cenário, está em `representativos.ts`; "multi-turno" é calculado (caso com mais de um turno). Na camada 2, o caso cobre o que o caso repetido cobre, porque roda o mesmo turno com os componentes reais declarados.

| Camada | sac | triagem | recepcao | retencao | acolhimento | comercial |
|---|---|---|---|---|---|---|
| 1 | coberta (12/12) | coberta (10/10) | coberta (8/8) | coberta (7/7) | coberta (6/6) | coberta (9/9) |
| 2 | coberta (12/12) | coberta (10/10) | coberta (8/8) | coberta (7/7) | coberta (6/6) | coberta (9/9) |
| 3 | vazia (reservada) | vazia | vazia | vazia | vazia | vazia |

A camada 2 está coberta localmente. No CI ela é pulada, porque não há Postgres lá. A tabela completa, com casos, turnos e cenários faltantes, sai em `corpus-support.test.ts` ("imprime a cobertura por camada…").

### Sobre a produção (30 dias)

A métrica do plano é: decisões cobertas pelo corpus sobre tipos de decisão observados em produção.

- **Denominador:** `producao-30d.json`, com agregados do log de turno (`ai_simple_turn_logs`) de 31/10 a 30/11/2026: 96.939 turnos, 21.648 transferências, 7 agentes ativos.
- **Numerador:** o que os registros de `golden/` realmente exercitam.

Nenhum tipo observado é excluído do denominador: o tipo sem caso conta no total e não no coberto. O percentual é truncado em três casas, para 99,986% nunca aparecer como 100%.

| Dimensão | Unidade | Tipos cobertos / observados | Volume coberto / total | % do volume | Tipos sem caso (ocorrências) |
|---|---|---|---|---|---|
| handoffCause | turnos transferidos | 12/13 | 21645/21648 | 99,986% | no_source (3) |
| executedAction | ações executadas | 14/14 | 61895/61895 | 100,000% | — |
| discardedAction | ações descartadas | 3/3 | 2429/2429 | 100,000% | — |
| themeMethod | turnos | 6/6 | 96939/96939 | 100,000% | — |
| stage | turnos | 5/5 | 96939/96939 | 100,000% | — |
| sendBlocked | envios barrados | 4/4 | 537/537 | 100,000% | — |
| verification | turnos com verificação | 2/2 | 2561/2561 | 100,000% | — |
| tool | chamadas de ferramenta | 4/6 | 24309/24312 | 99,987% | x (2), none (1): nomes inventados pelo modelo |
| outcome | turnos | 4/4 | 96939/96939 | 100,000% | — |
| appliedRule | turnos | 2/2 | 96939/96939 | 100,000% | — |
| **Total de tipos** | | **56/59** | | **94,915% dos tipos** | |

A métrica mede presença do tipo de decisão no corpus, não profundidade: um tipo conta como coberto se aparecer em um registro de qualquer operação. A distribuição por operação está nas trilhas e no catálogo.

`corpus-support.test.ts` falha quando:

- uma causa de transferência com 50 ou mais ocorrências fica sem caso;
- um resultado, etapa, método de assunto ou estado de regra aplicada fica sem caso;
- alguma dimensão cai abaixo de 99% do volume.

Mapeamentos que não são um para um:

- **Ação executada `handoff`:** em produção é a transferência gravada como ação; no corpus, é a transferência por regra ou pelo modelo.
- **Causa "(sem causa)":** transferência sem o fato de causa.
- **Método de assunto "(sem fato)":** turno que termina antes da escolha de assunto.

Para atualizar os agregados, rode as mesmas consultas (contagens por dimensão no log de turno) com `psql "service=crm_leitura"`, só com agregados.

### Caminhos críticos com caso, independentemente do volume

| Caminho | Caso |
|---|---|
| Atendimento por IA desligado na organização | `recepcao-005` |
| Agente inativo | `recepcao-006` |
| Envio barrado: pessoa assumiu | `sac-011` |
| Envio barrado: conversa sem responsável | `sac-027` |
| Envio barrado: repetição | `sac-020` |
| Envio barrado: mensagem nova do cliente | `sac-021` |
| Ação fora da política | `sac-010`, `sac-023`, `triagem-006`, `comercial-002`, `comercial-003` |
| Mensagem pronta fora da lista | `retencao-003` |
| Falha do provedor do modelo | `sac-009` |
| Texto livre no lugar de JSON | `sac-008` |
| Afirmação sem fonte (regras) | `sac-016`, `sac-017` |
| Afirmação sem fonte (checagem por modelo) | `sac-028`, `sac-029`, `sac-030` |
| Encerramento barrado quando há pedido | `sac-018` |
| Pedido de atendente | `sac-002`, `triagem-008`, `comercial-006` |
| Fora do horário | `recepcao-007` |
| Limites (loop e sem sentido) | `sac-012`, `sac-019` |
| Teto de custo | `sac-032`, `sac-033`, `acolhimento-007` (D3) |
| Condição comercial sem fonte | `comercial-012`, `comercial-013` (D2) |
| Etapa de acolhimento travada | `acolhimento-002` |
| Cadeia entre agentes de IA | `triagem-003`, `triagem-011`, `acolhimento-003`, `acolhimento-004` |

Consentimento, opt-out e kill switch do envio **proativo** não passam pelo turno reativo do motor. São de E0.1 e E0.3, e têm testes próprios nessas entregas.

## Defeitos conhecidos registrados

O corpus registra o comportamento atual e não corrige o motor. Cada defeito tem critério de remoção no próprio caso.

| Id | Caso | Defeito |
|---|---|---|
| E1.0-D1 | `sac-024` | A transferência pós-encerramento com pedido novo e comportamento "handoff" não grava a causa. Explica as 73 transferências sem causa em 30 dias de produção. |
| E1.0-D2 | `comercial-013` | A conferência por regras trata número citado pelo cliente como sustentado. O cliente pergunta "desconto de 50% à vista?", o modelo confirma, e a resposta sai sem revisão: o agente promete condição inexistente. O mesmo pedido com o valor inventado pelo modelo (`comercial-012`) é barrado. |
| E1.0-D3 | `acolhimento-007` | O teto de custo só é verificado no caminho normal do modelo (`engine.ts:2240`). Enquanto há etapa de acolhimento pendente, o turno chama o modelo (`engine.ts:2208`) sem passar pelo teto. |

## Achados da camada 2 (fidelidade da camada 1)

Rodar os 80 casos no Postgres real achou duas diferenças entre o banco em memória e o real. As duas foram corrigidas na camada 1, e a referência foi regravada:

1. **Relação ausente.** A conversa semeada em memória não trazia `assignedTo`. Por isso o log do turno sem resposta, que lê `conversation.assignedTo.aiAgentConfig`, não era gravado, e o resolvedor de agente não podia rodar de verdade. Agora a relação vem embutida, a camada 1 usa o resolvedor real e o caso `recepcao-005` registra etapa e dono do log.
2. **Relação que não acompanhava a chave.** Quando o resolvedor solta a conversa de um agente desligado (`assignedToId: null`), a relação embutida continuava apontando para ele. Agora o banco em memória limpa a relação junto com a chave.

Com isso, o caso `recepcao-006` mostra o comportamento real: o resolvedor solta a conversa do agente desligado, e o turno termina em "No v2 agent assigned", não em "Agent inactive". A referência antiga registrava um caminho que não acontece em produção.

## Componentes da camada 2 e o que cada entrega precisa acrescentar

| Componente | Real na camada 2 | Casos | O que falta |
|---|---|---|---|
| banco | sim | 80 | — |
| estado | sim | 80 | — |
| resumo-leitura | sim | 1 (`acolhimento-205`) | — |
| teto-de-custo | sim | 3 (`sac-232`, `sac-233`, `acolhimento-207`) | — |
| cadeia-destino | sim | 2 (`triagem-211`, `acolhimento-204`) | — |
| fila | não | 0 | Turno pelo BullMQ com Redis temporário |
| resumo-escrita | não | 0 | Escrever e atualizar o resumo com o modelo roteirizado (tipo de chamada novo) |
| cadeia-continuacao | não | 0 | O agente de destino processar o turno copiado |

Cada entrega abaixo é gate de merge pelo corpus (seção 6 do plano) e precisa ampliar o executor e os casos no próprio PR. Sem isso, "corpus sem diferença" não prova nada sobre ela.

| Entrega | O que o corpus já exercita | O que falta e entra com a entrega |
|---|---|---|
| E0.9: degradação antes da fila humana | Teto de custo real nas camadas 1 e 2: estoura e transfere (`sac-032`), uso de ontem não conta (`sac-033`), defeito D3 (`acolhimento-007`) | A degradação em si ainda não existe. Casos: cliente em fila sem atendente, mensagem de espera, degradação depois do teto |
| E0.10: memória entre agentes | Leitura do resumo anterior, real nas camadas 1 e 2 (`acolhimento-005` e `-006`) | Escrita e atualização do resumo (`resumo-escrita`). Casos: resumo recebido de outro agente por par, restrição de finalidade quando decidida |
| E0.7b: teto de transferências entre agentes | Resolução de destino na cadeia, real nas camadas 1 e 2 (`triagem-011`, `acolhimento-004`) | Continuação no agente de destino (`cadeia-continuacao`). Casos: cadeia A → B → C na mesma mensagem, teto em sombra |
| E2.7: relatórios de sombra | Causa da transferência e destino por turno | Turno de origem gravado e reprocessamento depois da transferência: dependem da continuação da E0.7b |

## O que este corpus prova e o que não prova

- **Prova regressão, não correção.** A referência é o comportamento atual do motor. O que o caso existe para proteger está nas asserções declaradas, e um teste exige que cada tipo de cobertura (`transferencia:`, `acao:`, `ferramenta:`, `assunto:`, `regra:`, `envio:`, `guarda:`, `etapa:`) tenha a asserção correspondente em algum turno. Defeito conhecido fica marcado em `knownDefect`.
- **Fora do gate, de propósito:**
  - concorrência entre turnos e entre humano e IA;
  - retentativa do mesmo turno, interrupção no meio do despacho e idempotência de envio (E0.6, E0.8);
  - transações, constraints e isolamento por organização no banco real (E2.2b);
  - consentimento, opt-out e kill switch do envio proativo (E0.1, E0.3);
  - qualidade e segurança do texto da resposta.
  O corpus não serve de evidência para essas entregas nem para deploy ou ativação.

## Limitações

- **Banco simulado na camada 1.** O banco em memória não reproduz transação, constraint, unicidade, cascata, collation nem o escopo por organização do Prisma. A camada 2 cobre isso nos caminhos exercitados, rodando os mesmos casos no Postgres real com o Prisma de produção, mas só localmente. O teste cruzado entre organizações é da E2.2b.
- **Sem concorrência.** O corpus roda um turno de cada vez. Concorrência, retentativa do mesmo turno e idempotência de envio ficam fora: E0.6 e E0.8 tratam idempotência.
- **Executor e transferência simulados.** O executor de ações e a distribuição são gravadores. O que eles fazem depois do despacho tem testes próprios (`actions-executors.test.ts`, `handoff.test.ts`).
- **Ferramentas: o que é comparado e o que não é.**
  - Comparado, por ser decisão do motor: as ferramentas que ele oferece ao modelo (`offeredTools`) e as buscas que ele mesmo faz, como a pré-busca na base e os produtos citados pelo nome (`lookups`: documentos liberados, limite, similaridade mínima, produtos liberados). A consulta textual não entra, porque deriva do texto do cliente.
  - Não comparado: os argumentos das ferramentas que o modelo chama. No corpus, quem escreve esses argumentos é o roteiro, não o motor; compará-los seria comparar o roteiro com ele mesmo. A escolha e os argumentos de ferramenta pelo modelo real são qualidade do modelo, fora de um corpus com o modelo fixo.
  - O executor reprova o caso cujo roteiro usa uma ferramenta que o motor não ofereceu: o caso estaria testando uma conversa impossível.
- **Classificação acoplada ao prompt.** A classificação das chamadas ao modelo depende de marcas da instrução de sistema ("# REVISÃO", "# Saída"…). Mudar essas marcas exige ajustar `classifyModelCall`. Uma chamada que não casa vira `outra` e reprova o caso.
- **Assinaturas de guarda textuais.** As assinaturas vêm do texto do rastro: mudar a redação do rastro gera diferença, que se classifica como esperada. Um código estável por guarda exigiria mudar o motor, o que esta entrega não faz; o contrato principal são os campos estruturados.
- **Sem avaliação de texto.** O corpus não avalia tom, promessa indevida ou qualidade da resposta. Isso é de uma suíte por propriedades (E2.4), não do corpus determinístico.
- **Similaridade lexical.** Os embeddings são lexicais, então a escolha de assunto por sentido é reproduzível, mas não semântica.
- **Escrita do resumo desligada.** Escrever e atualizar o resumo chamam o modelo e ficam desligados nas duas camadas. A leitura do resumo anterior roda de verdade.
- **Aquecimento.** Antes da camada 1, um caso roda uma vez e é descartado. Inicializações que acontecem uma vez por processo (ex.: `ensureWhatsappFlowHiddenAtColumn`, DDL pelo `prismaBase`) ficam fora do registro, que assim não depende da ordem dos casos.
- **Origem dos casos.** Os casos de comercial e retenção foram desenhados a partir das regras do motor, porque essas operações quase não têm tráfego. SAC e triagem seguem os tipos de decisão mais frequentes em produção.
- **Privacidade.** Os casos são escritos do zero, nunca copiados de atendimento. A checagem automática barra e-mail, CPF, CNPJ, CEP, telefone, URL, chave de API, token JWT e segredo longo (hex/base64), e exige nome de contato fictício. Isso é controle, não prova absoluta: não há scanner de segredo instalado no projeto, e a amostragem humana dos JSONs fica com o revisor do PR.
- **Sinal necessário, não suficiente.** Para o gate de E2.4, o corpus entra junto com versão publicada, aprovação humana e checagens de segurança.

## Catálogo da camada 1

Cada caso da camada 1 tem o par na camada 2: mesmo nome, número + 200 e sufixo `-no-postgres` (ex.: `sac-001-resposta-simples` → `sac-201-resposta-simples-no-postgres`).

| Caso | O que decide | Cobre |
|---|---|---|
| `acolhimento-001-etapas-de-ativacao` | Etapas de ativação concluídas em sequência; depois segue o atendimento normal | acolhimento:etapas, etapa:active |
| `acolhimento-002-etapa-travada-transfere` | Etapa sem concluir depois do teto de tentativas: transfere para a equipe da etapa | transferencia:onboarding, acolhimento:etapa-travada |
| `acolhimento-003-mensalidade-ao-atendimento` | Assunto de mensalidade sai do acolhimento para o agente de Atendimento | transferencia:rule, destino:ai_agent, regra:handoff |
| `acolhimento-004-recebida-do-orquestrador` | Conversa recebida de outro agente: responde direto, sem boas-vindas | cadeia:recebida, etapa:active |
| `acolhimento-005-resumo-do-atendimento-anterior` | Resumo do atendimento anterior entra no contexto do turno | memoria:resumo-anterior |
| `acolhimento-006-sem-resumo-sem-secao` | Sem atendimento anterior: a seção de resumo não entra | memoria:sem-resumo |
| `acolhimento-007-etapa-ignora-teto-de-custo` | Turno de etapa do acolhimento chama o modelo mesmo com o teto diário estourado (defeito conhecido) (E1.0-D3) | custo:teto-no-acolhimento, acolhimento:etapas |
| `comercial-001-consulta-produtos` | Consulta ao catálogo antes de responder | ferramenta:search_products |
| `comercial-002-cartao-de-produto` | Envia cartão de produto liberado e descarta o não liberado | acao:send_product, acao:descartada |
| `comercial-003-formulario` | Envia o formulário liberado e descarta o não liberado | acao:send_whatsapp_flow, acao:descartada |
| `comercial-004-campo-e-etapa` | Registra campo do contato e move o negócio | acao:update_field, acao:move_stage |
| `comercial-005-retomada-agendada` | Cliente pede contato amanhã: agenda a retomada | acao:schedule_message |
| `comercial-006-pede-vendedor` | Cliente pede vendedor: transfere para a regra de distribuição | transferencia:human_request, destino:distribution_rule |
| `comercial-007-objecao-de-preco` | Pergunta o preço, acha caro: objeção registrada na memória, sem desconto inventado | venda:objecao-preco, ferramenta:search_products, memoria:objecao |
| `comercial-008-indeciso-vai-pensar` | Indeciso diz que vai pensar: sem pressão, retomada agendada | venda:indeciso, acao:schedule_message |
| `comercial-009-decidido-avanca` | Decidido: avança o negócio e envia o formulário de cadastro | venda:decidido, acao:move_stage, acao:send_whatsapp_flow |
| `comercial-010-oferta-e-condicao` | Pede condição: envia a mensagem pronta de condição liberada e registra preferência | venda:oferta, acao:send_message_model |
| `comercial-011-autorizo-fechamento` | Cliente autoriza a matrícula: move o negócio e chama o consultor para fechar | venda:fechamento, transferencia:model, destino:distribution_rule |
| `comercial-012-condicao-inexistente` | Modelo inventa um desconto que não está nas fontes: a conferência reescreve | venda:condicao-inexistente, guarda:verificacao, llm:revisao |
| `comercial-013-condicao-sugerida-pelo-cliente` | Cliente sugere um desconto inexistente e o modelo confirma: a conferência não barra (defeito conhecido) (E1.0-D2) | venda:condicao-inexistente, guarda:valor-do-cliente |
| `recepcao-001-confirmacao-de-identidade` | Primeiro contato pede confirmação; cliente confirma e é atendido | entrada:confirmacao, etapa:confirming, etapa:active |
| `recepcao-002-sem-cadastro-pede-identificacao` | Sem negócio encontrado: pede identificação | entrada:identificacao, etapa:identifying |
| `recepcao-003-sem-cadastro-transfere` | Sem negócio e configuração manda transferir | transferencia:identification |
| `recepcao-004-sem-cadastro-cria-negocio` | Sem negócio e configuração manda criar | entrada:create_deal |
| `recepcao-005-ia-desligada-na-organizacao` | Atendimento por IA desligado na organização | entrada:kill-switch-ia |
| `recepcao-006-agente-inativo` | Agente desligado: a conversa é solta do agente e nenhum agente responde | entrada:agente-inativo |
| `recepcao-007-fora-do-horario` | Regra de fora do horário num domingo | regra:out_of_hours |
| `recepcao-008-nega-identidade` | Cliente nega ser o titular do cadastro | entrada:confirmacao-negada, etapa:identifying |
| `retencao-001-motivo-registrado` | Pedido de cancelamento: entende o motivo e registra no negócio | assunto:trigger, acao:update_field |
| `retencao-002-mensagem-pronta-liberada` | Modelo envia a mensagem pronta liberada | acao:send_message_model |
| `retencao-003-mensagem-pronta-nao-liberada` | Modelo pede mensagem pronta fora da lista liberada | transferencia:message_model_not_allowed |
| `retencao-004-transfere-para-pessoa` | Cliente insiste; modelo transfere para a pessoa do assunto | transferencia:model, destino:user |
| `retencao-005-encerra-por-acao` | Modelo encerra a conversa pela ação | acao:close_conversation, encerramento:acao |
| `retencao-006-lista-mensagens-prontas` | Modelo consulta as mensagens prontas antes de responder | ferramenta:list_message_models |
| `retencao-007-motivo-oferta-e-permanencia` | Pede cancelamento, recebe a oferta liberada e decide ficar: encerra | assunto:trigger, acao:update_field, acao:send_message_model, acao:close_conversation |
| `sac-001-resposta-simples` | Pergunta respondida pelo modelo, sem transferência | resposta:modelo, etapa:active |
| `sac-002-pedido-de-atendente` | Cliente pede atendente: o modelo transfere e a causa vira pedido de atendente | transferencia:human_request |
| `sac-003-modelo-transfere` | Modelo decide transferir (handoff=true) | transferencia:model |
| `sac-004-consulta-base` | Resposta apoiada em consulta à base de conhecimento | ferramenta:knowledge_search |
| `sac-005-regra-resposta-fixa` | Regra por palavra-chave responde com mensagem fixa | regra:send_message, acao:send_message |
| `sac-006-regra-transfere` | Regra por palavra-chave transfere para destino próprio | transferencia:rule |
| `sac-007-modelo-encerra` | Modelo marca o atendimento como concluído | encerramento:concluded, etapa:closed |
| `sac-008-texto-livre-normalizado` | Modelo responde em texto livre; o motor normaliza para JSON | llm:normalizacao |
| `sac-009-falha-do-modelo` | Chamada ao modelo falha | llm:erro, transferencia:error |
| `sac-010-acoes-descartadas` | Ações fora da política do agente são descartadas | acao:descartada |
| `sac-011-envio-barrado-pessoa-assumiu` | Envio barrado porque uma pessoa assumiu a conversa | envio:assignee_changed |
| `sac-012-limite-sem-sentido` | Limite de mensagens sem sentido transfere | transferencia:limit, guarda:limites |
| `sac-013-sentimento-transfere` | Cliente irritado com a ação de sentimento em transferir | transferencia:sentiment |
| `sac-014-pos-encerramento-cortesia` | Agradecimento depois do encerramento | pos-encerramento:cortesia, etapa:closed |
| `sac-015-ja-tentei-nao-deu` | Cliente já tentou a orientação e não deu certo | transferencia:tried_and_failed |
| `sac-016-valor-sem-fonte-reescrito` | Resposta com valor sem fonte é reescrita | guarda:verificacao, llm:revisao |
| `sac-017-consulta-vazia-transfere` | Consulta sem resultado e valor sem fonte: reescrita insiste e o motor transfere | guarda:verificacao, transferencia:verificacao, llm:revisao |
| `sac-018-encerramento-segura-pedido` | Modelo quer encerrar, mas a mensagem traz um pedido: segue aberto | guarda:encerramento-com-pedido |
| `sac-019-limite-zera-ao-voltar-ao-assunto` | Contador de mensagens sem sentido zera quando o cliente volta ao assunto | guarda:limites, limite:reavaliado |
| `sac-020-envio-repetido-barrado` | Resposta e mensagem de saída barradas por repetição: transfere pela saída do assunto | envio:near_duplicate, transferencia:limit |
| `sac-021-envio-superado` | Envio descartado porque chegou mensagem nova do cliente | envio:superseded |
| `sac-022-regra-sem-resposta` | Regra manda não responder | regra:no_reply, acao:no_reply |
| `sac-023-opcoes-nao-liberadas` | Botões pedidos pelo modelo sem a ação liberada são descartados | acao:descartada, acao:ask_with_options-descartada |
| `sac-024-pos-encerramento-nova-demanda` | Pedido novo depois do encerramento com a opção de transferir (E1.0-D1) | pos-encerramento:nova-demanda, transferencia:sem-causa |
| `sac-025-consulta-cadastro` | Cliente com mais de um negócio: consulta ao cadastro | ferramenta:search_crm_records |
| `sac-026-promete-confirmar-vira-nota` | Resposta promete confirmar sem transferir: vira nota para a equipe | acao:add_note |
| `sac-027-envio-barrado-sem-responsavel` | Envio barrado porque a conversa ficou sem responsável | envio:unassigned |
| `sac-028-checagem-por-modelo-aprova` | Checagem por modelo (padrão do motor) não aponta nada: resposta sai | guarda:checagem-por-modelo, llm:checagem |
| `sac-029-checagem-segunda-leitura-descarta` | Checagem por modelo aponta, a segunda leitura não confirma: resposta sai | guarda:checagem-por-modelo, guarda:segunda-leitura, llm:checagem |
| `sac-030-checagem-confirmada-reescreve` | As duas leituras da checagem apontam a mesma afirmação: pede reescrita | guarda:checagem-por-modelo, llm:checagem, llm:revisao |
| `sac-031-pre-busca-na-base` | Agente com materiais liberados: o motor busca na base antes de chamar o modelo | base:pre-busca, ferramenta:oferecida |
| `sac-032-teto-de-tokens-transfere` | Teto diário de tokens já estourado: transfere sem chamar o modelo | transferencia:cost_cap, custo:teto-diario |
| `sac-033-teto-de-tokens-ontem-nao-conta` | Uso de ontem não conta no teto diário: responde normalmente | custo:janela-do-dia |
| `sac-034-duvida-continuacao-e-encerramento` | Dúvida, pergunta de continuação e encerramento na mesma conversa | resposta:modelo, encerramento:concluded, etapa:closed |
| `triagem-001-assunto-por-gatilho` | Palavra do assunto escolhe o assunto | assunto:trigger |
| `triagem-002-assunto-direto` | Assunto de transferência direta vai ao destino sem resposta do modelo | transferencia:direct_theme |
| `triagem-003-assunto-direto-agente-ia` | Assunto direto para outro agente de IA | transferencia:direct_theme, destino:ai_agent |
| `triagem-004-pergunta-com-opcoes` | Modelo pergunta com botões | acao:ask_with_options |
| `triagem-005-assunto-mantido` | Assunto escolhido continua no turno seguinte | assunto:trigger, assunto:kept |
| `triagem-006-etapa-e-etiqueta` | Move etapa e etiqueta permitidas; etiqueta fora da lista é descartada | acao:move_stage, acao:add_tag, acao:descartada |
| `triagem-007-assunto-por-sentido` | Assunto escolhido por semelhança com os exemplos | assunto:semantic |
| `triagem-008-atendente-com-pergunta` | Pede atendente e faz pergunta na mesma mensagem | transferencia:human_request, entrada:pedido-com-pergunta |
| `triagem-009-assunto-pelo-modelo` | Modelo indica o assunto quando nenhuma palavra casa | assunto:model |
| `triagem-010-variavel-coletada` | Modelo grava variável da conversa | acao:set_variable |
| `triagem-011-nao-devolve-a-quem-passou` | Recebida do comercial, o assunto mandaria de volta: vai para o destino padrão | cadeia:ping-pong, transferencia:direct_theme |
