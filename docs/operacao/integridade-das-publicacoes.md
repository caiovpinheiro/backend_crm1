# Integridade das publicações: versão esperada × executada

Runbook do mecanismo de integridade das publicações do backend. Cobre os 11
serviços que saem da mesma imagem (`ghcr.io/caiovpinheiro/backend_crm1`), que
mudam só pelo `APP_MODE`.

Estado desta fatia: **só relata**. A publicação (tags, webhooks, ordem) não muda
até o dono ligar as variáveis da seção 7. **O sinal de vida no runtime é
diferente:** ele vem ligado por padrão no código e passa a existir em todo
processo na próxima publicação (seção 7, item 0). O que ficou para depois está na seção 8.

## 1. O que existe

| Peça | Onde | O que faz |
|---|---|---|
| Manifesto de serviços | `deploy/services.json` | Lista os 11 serviços, o modo, a onda de publicação, as filas, o nome do secret do gatilho (só nome) e se o gatilho é obrigatório. Um teste (`src/lib/deploy-integrity/manifest.test.ts`) quebra se o manifesto divergir do entrypoint, do build dos workers, do compose ou dos dois workflows. |
| Sinal de vida | `src/lib/deploy-integrity/heartbeat.ts` | No boot e a cada 30 s, cada processo grava no Redis `{modo, SHA do commit, instância, início, último sinal}` com validade de 90 s. No SIGTERM a chave é apagada. Workers: via `installGracefulShutdown`. API, api-public e MCP: no primeiro `/api/health`. `RUNTIME_HEARTBEAT=0` desliga. |
| Relatório | `GET /api/health/deploy-integrity?expected=<sha>&env=prod|dev` | Compara, por serviço, o SHA esperado com o SHA de cada instância viva. Acesso: `HEALTH_TOKEN` (mesmo token do detalhe de `/api/health`) ou sessão de super-admin. Sem credencial: 401. Nunca devolve valor de variável de ambiente. |
| Conferência de gatilhos | `.github/scripts/check-required-webhooks.sh` | Serviço obrigatório sem Deploy Hook vira anotação de erro e linha no resumo do run. |
| Verificação pós-publicação | `.github/scripts/verify-fleet.sh` | Consulta o relatório até confirmar ou estourar o prazo (600 s, o que cobre a migração da API) mais a janela de confirmação de 210 s (pior caso do passo: 865 s; `timeout-minutes: 16`). |

O endpoint fica sob `/api/health/` porque o middleware já libera esse prefixo
para chamadas sem cookie; o acesso é fechado na própria rota.

## 2. Como ler o relatório

Estados por serviço:

| Estado | Significa | Bloqueia a verificação? |
|---|---|---|
| `OK` | Todas as instâncias vivas estão no SHA esperado. | Não |
| `DIVERGENTE` | Há instância viva e nenhuma está no SHA esperado: **código desatualizado**. | Sim |
| `PARCIAL` | Instâncias vivas em SHAs diferentes: publicação parcial ou atualização interrompida. | Sim |
| `SEM_SINAL` | Nenhuma instância **assentada**: não subiu, travou no boot, roda uma imagem antiga sem sinal, ou está em **loop de quedas rápido** (só conta a instância que já renovou o sinal ao menos uma vez, ou seja, viveu mais de 25 s). | Sim |
| `INSTAVEL` | Todas as instâncias assentadas estão no SHA certo, mas há **mais instâncias vivas do que réplicas** no manifesto (cada reinício deixa uma chave nova por até 90 s): reinícios em sequência, ou atualização ainda em curso. Também vira `INSTAVEL` o **loop lento** (queda a cada 30 s ou mais): o modo teve mais de **2 × réplicas boots em 10 min** (cada boot deixa um membro no índice que sobrevive à chave de 90 s). | Sim |
| `NAO_VERIFICAVEL` | O manifesto marca que o serviço não declara sinal, ou não há SHA esperado. | Não |
| `SEM GATILHO` | Vem do workflow, não do relatório: serviço obrigatório sem Deploy Hook. | Só com `DEPLOY_STRICT_WEBHOOKS_DEV=1` / `DEPLOY_STRICT_WEBHOOKS_PROD=1` (uma por ambiente). No verify-fleet, em `enforce`, o passo sai vermelho se esse serviço estiver divergente ou sem sinal (ver abaixo) |

**O que "confirmado" quer dizer.** Versão certa e sinal de vida contínuo, sem
loop de quedas e sem instância a mais. O verify-fleet só confirma com **duas
consultas OK seguidas, 210 s ou mais distantes, com as mesmas instâncias
assentadas (`instanceId`)**; se uma instância muda no meio (reinício), ou se uma
consulta falha (404, 5xx, timeout), a conta recomeça. Uma única consulta OK não
basta: uma instância nova fica "assentada" em 30 s, e um loop de quedas com
intervalo de 30 s ou mais parece saudável nesse instante.

Medido em simulação de linha do tempo (teste `scripts.test.ts`; sinal a cada
30 s, chave de 90 s, consulta a cada 15 s, relatório real de `evaluateFleet`):

| Cenário | Resultado |
|---|---|
| Loop que COMEÇA junto com a publicação, queda a cada 20, 40, 60, 100, 200 e 240 s | Nunca confirma (pego) |
| Loop que COMEÇA junto com a publicação, queda a cada 250 s ou mais | Confirma em t=240 s (não pego: a 1ª instância ainda está no ar na 2ª consulta). **É o limite: períodos de até 240 s são detectados.** |
| Loop que já vinha acontecendo (200 s, 3 boots em 10 min) | Nunca confirma (`INSTAVEL` pelo índice de boots) |
| Instância saudável, 1 réplica, troca da velha pela nova | Confirma em t=270 s (1ª consulta OK em 60 s + 210 s) |
| Instância saudável, 2 réplicas | Confirma em t=285 s (a segunda assenta em 65 s, 1ª consulta OK em 75 s + 210 s) |
| Redeploy do mesmo SHA | Confirma em t=270 s, só depois da troca de instância (a antiga, no mesmo SHA, não conta) |
| Migração longa (serviço só sobe em t=300 s) | Confirma em t=540 s, dentro do limite de 810 s |

Antes (janela de 90 s) só eram pegos loops de até ~120 s quando começavam junto
com a publicação.

**Pior caso do passo (o resumo precisa ser escrito antes do timeout).** Consultas
até `DEADLINE_SEC` (600 s) mais `CONFIRM_GAP_SEC` (210 s) = 810 s, quando há uma
candidata em curso; mais a última espera (15 s), a última consulta (`curl
--max-time 20`) e a consulta de saúde (20 s): **865 s (14,4 min)**. O passo tem
`timeout-minutes: 16` (960 s, folga de 95 s), e o job tem 40 min (preparação +
redeploy de até 15 min + verificação de até 16 min + folga; antes eram 20 min no
DEV e 30 min na promoção, que não comportavam redeploy + verificação). Um
teste com `curl` de 20 s por chamada e instâncias sempre mudando mede o total e
confirma que o resumo é escrito. **O rollback não atrasa:** em ambos os
workflows o passo de redeploy vem antes da verificação (teste confere a ordem);
a verificação só ocupa a fila de `concurrency` depois, até ~14,4 min.

**Limite:** uma instância que ainda vai cair, depois de mais de ~4 min no ar,
não é detectável por uma verificação de 10 min; o relatório continua acusando
`INSTAVEL` nas consultas seguintes.
A contagem de boots também fica alta por até 10 min depois de dois redeploys
seguidos (falso alarme transitório; espere a janela passar). **Não** prova que o worker consome a
fila nem que a API está saudável. O verify-fleet consulta `/api/health` no fim
e **relata** o HTTP (aviso, não falha); consumidor por fila fica para a próxima
fatia (seção 8). O sinal da API sobe mesmo se `/api/health` responde 503.

Campos de topo: `ok`, `expectedSha`, `expectedSource` (`param` = o workflow
informou o commit; `api-self` = a referência é o SHA da própria API, porque
ninguém informou outro), `summary`, `services[]` (cada um com as instâncias,
SHA, início e último sinal) e `unknownInstances` (processo vivo de um modo que
o manifesto não conhece, por exemplo uma pilha compose esquecida no droplet).

Consulta manual (precisa do token; não cole o token em canal compartilhado):

```
curl -sS -H "X-Health-Token: $HEALTH_TOKEN" \
  "https://<api>/api/health/deploy-integrity?expected=<sha>&env=prod" | jq '.services[] | {name, state, detail}'
```

Um serviço que **não aparece** no Redis aparece mesmo assim no relatório, como
`SEM_SINAL`, porque a lista vem do manifesto e não do Redis.

No resumo do run (`GITHUB_STEP_SUMMARY`) e nas anotações do run aparecem os
mesmos estados, com o prefixo `(só relata)` ou `(exige)` conforme o modo.

## 3. Publicação parcial ou inconsistente: o que fazer

1. Abra o run e leia o resumo: quais serviços estão `DIVERGENTE`, `PARCIAL` ou
   `SEM_SINAL`, e quais estão `SEM GATILHO`.
2. `SEM GATILHO`: o serviço **nunca** recebe a imagem nova sozinho. Faça o
   procedimento da seção 4 para ele.
3. `DIVERGENTE` ou `PARCIAL` em serviço **com** gatilho: o webhook devolveu 200
   mas o contêiner novo não assumiu. Olhe o log de boot no Easypanel. Causas
   comuns: o campo Image do serviço aponta para outra tag; a atualização do
   Swarm foi pausada por falha; a migração da API ainda corria. Refaça o
   **Deploy** do serviço (não Restart). "Re-run failed jobs" no GitHub é seguro:
   o reaponte das tags é idempotente.
4. `SEM_SINAL`: leia o log de boot. Procure `[entrypoint] build: GIT_SHA=` e a
   linha `started` do worker. Se o log mostra um SHA antigo ou nenhuma linha
   `build:`, a imagem é antiga.
5. Se o código novo é o problema, siga o rollback (seção 5).
6. Instância em `unknownInstances`: há processo vivo que não é de nenhum serviço
   do manifesto. Descubra de onde vem (pilha compose paralela, serviço clonado
   com `APP_MODE` errado) antes de qualquer outra coisa.

## 4. Os dois workers sem gatilho: worker-campaigns e worker-distribution

**Reconstruir a imagem não é necessário (fato). Que Restart não baste é hipótese, a confirmar na tela.**

- A imagem promovida já contém os dois workers (`Dockerfile`, `build:workers`;
  `scripts/build-workers.mjs`). A promoção só reaponta `:latest` e
  `:digitalocean` para o digest do SHA; quem carrega o código novo é o
  **Deploy** do Easypanel, a mesma ação do gatilho.
- Hipótese (nada confirmado na tela do Easypanel): Restart e Stop/Start reusam o digest gravado no
  último Deploy, pelo comportamento padrão do Docker Swarm. Por isso a regra é
  **Deploy, nunca Restart**.
- Os textos antigos que mandam "reiniciar" (`promote-production.yml`) ficam
  como estão nesta fatia; a regra vale mesmo assim.

Antes do Deploy, o dono confere na tela de cada um dos dois serviços:

1. Campo **Image**: `ghcr.io/caiovpinheiro/backend_crm1:latest` ou
   `:digitalocean`. Qualquer outro valor (`:dev`, `:main`, `:<sha>`,
   `@sha256:...`, namespace antigo `mikyxx1234`) é erro.
2. Credencial do registro (GHCR), igual à dos outros serviços.
3. "Tempo de inatividade zero" **desligado** (senão o SIGTERM chega em 2 a 4 s).
4. Prazo de parada (stop grace) de **35 s ou mais**.
5. Réplicas = 1 e nenhuma variável `GIT_SHA` fixa no painel.

Ordem e janela (só quando o dono autorizar):

| Passo | Ação | Critério para seguir |
|---|---|---|
| 0 | Ler o log de boot dos dois serviços. | Se já mostrar o SHA esperado, parar. |
| 1 | Conferências 1 a 5 acima. | Todas corretas. |
| 2 | Escolher janela fora dos picos, **sem campanha em "Processando"**. | Nenhuma campanha em Processando. |
| 3 | **worker-distribution** primeiro: **Deploy**. | Log com `GIT_SHA=<esperado>` e o worker iniciado; o antigo mostra `encerrado`, não `saindo à força`. |
| 4 | Relatório: `worker-distribution` em `OK`. | `OK`. |
| 5 | **worker-campaigns** depois: **Deploy**. | Log com `GIT_SHA=<esperado>` e `Dispatch + rodízio started`. |
| 6 | Relatório: `worker-campaigns` em `OK`. Se apareceu `saindo à força`, conferir destinatários presos em SENDING (o sweep os devolve a PENDING em 5 min). | `OK`. |

Os dois tratam SIGTERM (teto de 25 s) e são idempotentes. O risco que sobra é
o contêiner ser morto à força antes de terminar: envio duplicado depois de 5
min, ou campanha concluída cedo.

Para eliminar a dependência de ação manual, o dono cadastra os 4 secrets de
gatilho (seção 7, item 3).

## 5. Rollback passo a passo

0. **Antes de tudo, cancele o run anterior** da promoção se ele ainda estiver
   em andamento. A promoção usa `concurrency` com `cancel-in-progress: false`:
   um rollback entra na fila atrás do run em curso, e o passo de verificação
   pode ocupar até ~14,4 min. Cancelar o run antigo (Actions, Cancel workflow) não
   desfaz nada que já foi publicado.
1. **Decida.** O relatório diz o que divergiu. Se um serviço só não subiu,
   refaça o Deploy dele, sem rollback. Se o código novo está ruim, volte.
2. **Promova o SHA anterior.** Só o dono dispara: workflow *Promote to
   Production*, campo `sha` com o commit anterior. O resumo da promoção
   anterior mostra o digest anterior. O SHA anterior já tem run verde no DEV,
   então passa na verificação de evidência.
3. **Serviços sem gatilho** não voltam sozinhos: faça o Deploy manual dos dois
   workers (seção 4), na mesma ordem.
4. **Confirme.** Com `DEPLOY_VERIFY_PROD` ligado, o run usa o SHA do rollback como
   esperado e confere todos os serviços obrigatórios. Sem ele: `GIT_SHA=` no log
   de boot de cada um dos 11 serviços e `/api/app-revision` do frontend.
   Atenção: se o SHA de rollback é anterior a este mecanismo, a API antiga não
   tem o endpoint e a verificação acusa "ainda não tem o endpoint (404)". Nesse
   caso a confirmação é manual, pelo log. Com `DEPLOY_VERIFY_PROD=enforce` esse
   run fica **vermelho** mesmo com o rollback correto; com `report` só anota.
5. **O que não volta sozinho:**
   - migrações (ficam; as recentes são aditivas, e o código antigo funciona com
     o esquema novo; o contrário não);
   - dados gravados com regra nova (por exemplo `ownershipMode`);
   - jobs já na fila com campos novos (o código antigo os ignora);
   - chaves de configuração novas das organizações;
   - mensagens já enviadas;
   - o frontend, que tem rollback à parte no repositório dele;
   - variáveis do Easypanel.
6. **Contingência sem GitHub** (alteração de configuração, só o dono): trocar no
   Easypanel o campo Image para `:<sha anterior>` e fazer **Deploy** serviço a
   serviço. **Depois, voltar para `:latest`.** Um serviço esquecido em tag fixa
   passa a aparecer como `DIVERGENTE` na próxima promoção.

## 6. Compatibilidade entre serviços durante a janela de publicação

Na janela em que API e workers estão em versões diferentes:

- Campo novo em job é sempre opcional (exemplo a seguir: `outboundSender`).
- Nome de job novo só depois de o consumidor estar publicado. Hoje, job de nome
  desconhecido no worker-distribution é tratado como `execute` (risco
  conhecido; correção fica para decisão do dono).
- Migração só aditiva. DROP, RENAME e `SET NOT NULL` sem DEFAULT só numa
  publicação separada, depois de o código parar de usar a coluna.
- A `api` é o único serviço que roda `migrate deploy` no boot. Um worker novo
  que suba antes da migração terminar pode ver erro `P2022` até a coluna
  existir. Por isso a onda de publicação desejada (campo `wave` do manifesto)
  põe a `api` primeiro e `worker-campaigns` e `worker-distribution` por último.
  Esta fatia **registra** a onda; ainda não a impõe.

## 7. O que só o dono faz (Easypanel e GitHub)

Nada disso foi feito, e nada disso é necessário para o código desta fatia ser
revisado ou integrado. Sem as variáveis, **a publicação** (tags, webhooks,
ordem, resultado do run) continua igual. **O runtime não:** ver o item 0.

0. **Decisão do dono: o sinal de vida vem ligado por padrão.** Na próxima
   promoção, todo processo de produção passa a ter uma conexão Redis a mais,
   3 comandos a cada 30 s (SET, ZADD, ZREMRANGEBYSCORE) e, nos workers, um
   passo novo (o primeiro) no shutdown, com teto de 3 s se o Redis estiver
   lento. A carga é desprezível; o registro leva só modo, SHA, `host:pid:aleatório`
   e horários, sem banco, sem segredo e sem dado pessoal. Se preferir o padrão
   desligado, é uma mudança de uma linha (`heartbeatEnabled` passa a exigir
   `RUNTIME_HEARTBEAT=1`), ao custo de cadastrar a variável em cada serviço
   antes de a verificação funcionar. Enquanto isso, `RUNTIME_HEARTBEAT=0` em um
   serviço o desliga.

1. **Agora, só conferir:** o log de boot `GIT_SHA` de worker-campaigns e
   worker-distribution, e as conferências 1 a 5 da seção 4.
2. **Cadastrar os secrets de gatilho** (copiar o Deploy Hook de cada serviço no
   Easypanel):
   - `EASYPANEL_WEBHOOK_DO_WORKER_CAMPAIGNS`
   - `EASYPANEL_WEBHOOK_DO_WORKER_DISTRIBUTION`
   - `EASYPANEL_WEBHOOK_DEV_WORKER_CAMPAIGNS`
   - `EASYPANEL_WEBHOOK_DEV_WORKER_DISTRIBUTION` (opcional no DEV)
   - `EASYPANEL_WEBHOOK_DEV_API_PUBLIC` (opcional no DEV)
3. **Ligar a verificação, quando quiser** (variáveis e secrets do repositório):
   - `HEALTH_TOKEN` nas `api` do Easypanel (se faltar) e os secrets
     `PROD_HEALTH_TOKEN` e `DEV_HEALTH_TOKEN` com o mesmo valor, ambiente a
     ambiente;
   - variáveis `DEPLOY_VERIFY_PROD_URL` e `DEPLOY_VERIFY_DEV_URL` (origem da
     API, sem barra final);
   - variáveis `DEPLOY_VERIFY_DEV` e `DEPLOY_VERIFY_PROD`, **separadas por
     ambiente**: `report` (só relata) e, depois de um tempo sem falso alarme,
     `enforce` (o run fica vermelho se não confirmar, inclusive quando um
     serviço obrigatório **sem gatilho** roda código velho ou sem sinal: o
     verify-fleet não espera por ele, relata e então sai 1; só um Deploy manual
     dele deixa o passo verde). Ligue primeiro o DEV;
     o DEV só é cobrado pelos serviços que existem lá (manifesto, `dev.required`:
     api-public, worker-distribution e crm-mcp são opcionais no DEV).
4. **Tornar a falta de gatilho um erro que bloqueia:** variável
   `DEPLOY_STRICT_WEBHOOKS_PROD=1` (e `_DEV`), só depois de cadastrar os secrets do item 2.
5. Conferir que o `EASYPANEL_WEBHOOK_PROD_BAILEYS` é o Deploy Hook do
   worker-baileys da DigitalOcean; decidir o que fazer com
   `EASYPANEL_WEBHOOK_CRM` (sem uso).
6. Proteger ou apagar a branch `digitalocean` (o workflow antigo dela ainda
   publica em produção a cada push).
7. Confirmar que não há pilha compose paralela de pé no droplet e listar os
   Scheduled Services do Easypanel.

## 8. O que ficou para as próximas fatias

Do desenho (`investigacao_e_desenho.md`):

- Tabela aditiva `runtime_instances` (histórico de boots) e `deploy_expectations`
  com `POST .../expected` (a promoção gravar a versão esperada). Hoje o SHA
  esperado vem do próprio workflow (`?expected=`).
- Nome do consumidor BullMQ com o SHA (`<modo>@<sha12>`) para ver consumidor
  velho por fila, e a sonda de fila (em espera, idade do mais antigo, segunda
  leitura após 60 s).
- Verificação de hora em hora no GitHub que abre issue (`deploy-integrity-watch.yml`).
- Conferência do `/api/app-revision` do frontend no workflow dele.
- Aba "Publicação" no painel de monitoramento do frontend e a seção "Integridade
  da publicação" no painel executivo permanente (`AI_ENGINE_EXECUTIVE_STATUS.md`).
- Lint de migração aditiva, contratos de fila e publicação em ondas
  (`DEPLOY_ORDERED`).
- Chaves do Redis sem prefixo de ambiente: se DEV e PROD dividirem o mesmo
  Redis, os sinais se misturam (hipótese; conferir antes de ligar o DEV).
- Com `env=dev`, serviços opcionais no DEV somem do relatório mesmo quando
  estão velhos.
- Sem `expected`, a referência é a própria API: se ela estiver velha, o
  relatório engana. O workflow sempre informa `expected`.
- Worker de campanhas e de distribuição ainda iniciam o sinal na instalação do
  shutdown (só o baileys espera o `startup()`).
- Textos "reinicie" em `promote-production.yml` e `build-and-deploy.yml`
  trocados por "faça Deploy".
- Correção do job desconhecido tratado como `execute` (decisão do dono).


## Notas técnicas do sinal de vida (revisão do PR)

- **Carga:** o sinal de vida vem ligado por padrão no código (uma conexão Redis
  a mais por processo e uma gravação a cada 30 s). `RUNTIME_HEARTBEAT=0` desliga.
  Ele não depende de `DEPLOY_VERIFY`.
- **Índice próprio:** cada sinal também atualiza o ZSET
  `deploy-integrity:hb-index` (pontuação = último sinal). A leitura consulta só
  esse índice; não varre o Redis compartilhado (que guarda milhares de chaves de
  outras funções). Entradas com mais de 1 h saem do índice a cada sinal.
- **Identidade:** `instanceId = host:pid:<aleatório por boot>`. No contêiner o
  PID é 1 e o hostname pode se repetir; o sufixo evita que réplicas, ou o
  contêiner velho e o novo, gravem na mesma chave.
- **Ambiente:** o relatório recebe `env=prod|dev` e cobra só os serviços com
  `required` naquele ambiente.
- **Limite conhecido:** api, api-public e crm-mcp só começam o sinal na primeira
  chamada a `/api/health` (o healthcheck da imagem). Se o painel trocar o
  healthcheck, aparecem como `SEM_SINAL`. Iniciar no `instrumentation.ts` não é
  possível sem importar ioredis ali (o arquivo também vai para o runtime Edge);
  fica para uma próxima fatia.
- O sinal prova que o processo está vivo e na versão X, não que consome a fila.
- **Instância assentada:** o relatório só conta a instância com
  `lastSeenAt − startedAt ≥ 25 s` (renovou o sinal ao menos uma vez). Um boot
  em loop de quedas **abaixo de 25 s** nunca chega lá e aparece como `SEM_SINAL`.
  Loop com intervalo maior (30 s ou mais) **chega lá**: quem o pega são a
  confirmação dupla do verify-fleet (mesmas instâncias, 210 s) e a contagem de
  boots; réplicas além do manifesto, ou boots demais na janela, aparecem como
  `INSTAVEL`.
- **Sem gatilho e não exigido no ambiente:** o verify-fleet filtra `SKIPPED` pelo
  `[env].required` de `deploy/services.json`. No DEV, api-public, crm-mcp e
  worker-distribution (`dev.required=false`) não existem no relatório e só são
  anotados (`::notice`), não reprovam. Em PROD nada muda.
- **Sem gatilho não espera:** o verify-fleet não segura o prazo por serviço sem
  Deploy Hook (`SKIPPED`); relata `SEM GATILHO` com a versão que ele roda agora.
  Em `enforce`, depois de relatar, sai 1 se algum deles estiver divergente ou
  sem sinal; em `report` só anota.
- **worker-baileys** só inicia o sinal depois do `startup()`; boot que falha não
  aparece como vivo.
- A API não apaga a chave no SIGTERM: um `PARCIAL` de até 90 s é esperado; a
  verificação repete a consulta e absorve.
