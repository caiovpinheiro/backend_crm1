# Gatilhos "Campo adicional preenchido" e "Produto enviado" — design

Data: 2026-12-01 · Repositórios: backend_crm1 e frontend_crm1

## Intenção

A operação quer que automações reajam a dois momentos do atendimento que hoje
não têm gatilho:

1. **Um campo adicional (do contato ou do negócio) foi preenchido** — por
   exemplo "Data de Matrícula" preenchida → mover etapa, avisar gestor.
2. **O consultor enviou um produto na conversa do negócio** — pelo avião de
   papel de um produto ou pelo botão "Enviar produto" da lateral.

## Objetivos

- Dois tipos novos no seletor "Tipo de gatilho" do editor de automações:
  `custom_field_filled` ("Campo adicional preenchido") e `product_sent`
  ("Produto enviado").
- `custom_field_filled` com três configurações:
  - **Entidade**: Contato ou Negócio (o mesmo seletor da ação "Atualizar campo");
  - **Campo**: só campos adicionais da entidade (sem campos nativos);
  - **Quando**: "Primeira vez" ou "Sempre que alterar".
- `product_sent` com filtro opcional de produto (vazio = qualquer produto).
- `product_sent` reconhece o envio por uma **marca interna gravada na
  mensagem** (coluna `product_id`), nunca pelo texto.

## Não-objetivos

- Reconhecer produto pelo texto da mensagem (custo em toda mensagem e falha
  quando o consultor edita o texto).
- Disparar `custom_field_filled` em importação de planilha e edição em massa.
- Mostrar a marca do produto na bolha ou em relatórios (a coluna permite no
  futuro; não entra agora).
- Mudar o fluxo de edição do texto do produto pelo consultor.

## Anti-objetivos (seria falha mesmo funcionando)

- A marca de produto "vazar" para outra mensagem do consultor, antes ou depois
  do envio do produto.
- Uma importação de milhares de leads disparar milhares de automações.
- Uma automação que preenche o campo disparar a si mesma em laço.
- O lead ver qualquer marca no texto.

## Abordagens consideradas

**Campo adicional — onde o gatilho fica preso**

- **A (escolhida pelo Claude; o usuário não escolheu entre A/B/C):** uma função
  central compara valor antigo × novo e dispara, chamada em todos os pontos de
  gravação individual (lateral, API de leads, agente de IA, ação "Atualizar
  campo", Flow do WhatsApp, webchat). Importação e edição em massa ficam de
  fora. Cobre "venha de onde vier" sem enxurrada em lote.
- B: só na edição manual da lateral — menor, mas integração/IA/automação não
  disparam.
- C: tudo, inclusive lote — risco de disparo em massa.

**Produto enviado — como reconhecer**

- **Marca na mensagem (escolhida pelo usuário):** o `productId` que a lateral
  já entrega ao composer é enviado junto com a mensagem e gravado na coluna
  nova `messages.product_id`; o backend dispara o gatilho quando a mensagem
  marcada é criada.
- Texto da mensagem: descartado pelo usuário (custo e edição).

## Comportamento decidido

### `custom_field_filled`

- **"Sempre que alterar"**: dispara quando o valor novo não é vazio e é
  diferente do anterior (inclui o primeiro preenchimento). Não dispara ao
  apagar nem ao salvar o mesmo valor.
- **"Primeira vez"**: dispara só quando o valor anterior era vazio (ou não
  existia) e o novo não é vazio. *Chamada do Claude:* campo apagado e
  preenchido de novo conta como "primeira vez" outra vez — o CRM não guarda
  histórico de preenchimento e criar esse histórico não foi pedido.
- Comparação de valor: texto aparado (`trim`); vazio = `""` ou ausente.
- Contexto do disparo: `contactId` sempre; `dealId` quando a entidade é
  negócio. Para entidade **contato** (decisão do usuário): **um disparo por
  negócio aberto (OPEN) do contato**, cada um com o seu `dealId`; contato sem
  negócio aberto dispara uma vez, sem `dealId`.
- Importação de planilha e edição em massa **não** disparam (decisão do
  usuário, para evitar disparo em massa).
- `data` do disparo: `{ entity, field (slug), customFieldId, previousValue,
  value, firstTime }`. O filtro do gatilho compara `entity` e `field`; o modo
  "Primeira vez" exige `firstTime === true`.
- Proteção contra laço: a ação "Atualizar campo" repassa `depth` ao disparar,
  como já fazem os outros gatilhos internos.
- Pontos de gravação cobertos: serviços `upsertDealCustomFieldValues` e
  `upsertContactCustomFieldValues` (lateral, API de leads, agente de IA), a
  ação `update_field` do executor, o Flow do WhatsApp e o webchat. Fora:
  `setDealCustomFieldValuesBulk`, `setContactCustomFieldValuesBulk`,
  `bulk-update-fields.job`, `deal-import-core`, `contact-import-core`,
  `merge-contacts`.
- O valor anterior é lido antes da gravação, na mesma função, só quando a org
  tem automação ativa `custom_field_filled` (fast-path existente
  `hasActiveAutomations`), para não pesar gravações de orgs sem o gatilho.

### `product_sent`

- **Marca**: coluna nova `messages.product_id` (texto, nula, sem FK — produto
  apagado não pode quebrar o histórico), com índice. Migração aditiva.
- **Quem grava a marca**:
  - composer: mensagem cujo rascunho veio de "Enviar produto"/avião de papel
    envia `productId` no POST de mensagem; o backend grava e dispara;
  - `POST /api/deals/:id/product-message` (mensagem com botões);
  - `POST /api/conversations/:id/products` (catálogo Meta), um disparo por
    produto.
- **Regras da marca no composer** (frontend):
  - vale só para o envio daquele rascunho; após o envio, é descartada;
  - some se o rascunho ficar vazio ou a conversa mudar;
  - vários produtos: cada passo/mensagem leva o seu `productId`;
  - mídia do produto enviada antes do texto não dispara de novo: um disparo
    por produto (a marca vai só na mensagem de texto; quando o produto é só
    imagem, vai na mídia).
- **Quando dispara**: ao criar a mensagem de saída marcada (envio aceito pelo
  CRM), não na confirmação de entrega da Meta. *Chamada do Claude:* é o mesmo
  momento de `message_sent`; esperar o webhook de entrega atrasaria e
  complicaria sem pedido.
- Contexto: `contactId`, `dealId` (o negócio da conversa/da requisição),
  `data: { productId, productName, messageId, conversationId }`.
- Filtro do gatilho: `productId` opcional na config.

## Decisões complementares (revisão do builder; chamadas do Claude salvo indicação)

- **Laço**: o disparo carrega `sourceAutomationId` quando a gravação vem da
  ação `update_field`; a mesma automação nunca é disparada pela própria
  gravação. Outras automações podem encadear, limitadas pelo `depth`
  existente do `fireTrigger`.
- **Concorrência**: o valor anterior é lido antes da gravação, sem lock. Um
  disparo duplicado raro em dois salvamentos simultâneos do mesmo campo é
  aceito (custo de transação/lock não se paga).
- **Produto — envios que contam**: só envio aceito (mensagem criada e não
  `failed` na resposta da rota). Falha não dispara; "Reenviar" cria mensagem
  nova sem marca (o reenvio atual não carrega `productId`). Um disparo por
  `messageId` (a marca é gravada uma vez, na criação).
- **Produto — rotas que aceitam `productId`**: `POST
  /api/conversations/:id/messages` (texto, Meta e Baileys) e
  `POST /api/conversations/:id/attachments`; mais `product-message` e
  `products`, que já sabem o produto. Encaminhar mensagem não leva marca.
- **Produto — texto + mídias**: a marca vai na mensagem de texto do passo;
  passo só com mídia, na última mídia enviada do passo.
- **Produto — validação**: `productId` precisa existir na org do usuário;
  inválido é ignorado (mensagem sai sem marca).
- **Produto — gating**: segue as mesmas regras de `message_sent` para envio
  humano (inclusive o cancelamento de automações por resposta humana, que
  acontece antes do disparo).
- **Campo ou produto apagado** numa automação salva: o gatilho simplesmente
  não casa; nada de erro.
- **Flow do WhatsApp e webchat**: gravam direto no Prisma
  (`whatsapp-flow-response.ts`, `lib/webchat/*`); recebem a chamada da
  função central ao lado da gravação.

## Interface (frontend)

- `triggerTypeLabel`, `AUTOMATION_TRIGGER_TYPES`, `defaultTriggerConfig`,
  resumo do nó (`summarizeTriggerConfig`) para os dois tipos, nos dois repos.
- Editor do gatilho (`trigger-config-fields.tsx`):
  - campo: selects "Entidade", "Campo" (só `group: "Campos personalizados"`
    de `useFieldOptions`), "Quando" (Primeira vez / Sempre que alterar);
  - produto: select de produto opcional ("Qualquer produto").

## Restrições

- Trabalho na `DEV_BRANCH` dos dois repos; para a `main` só por cherry-pick.
- Não commitar `.env*`, `public/changelog.json`, "Claude outputs",
  `src/lib/prisma-base.ts`.
- Migração Prisma aditiva; `docs/matriz-8d-config-ia.*` regenerada na `main`
  se o CI pedir (`npx tsx scripts/config-liveness.ts --write`).

## Fica a critério de quem implementa

- Nomes internos de funções auxiliares e onde ficam os testes.
- Layout exato dos selects no nó, seguindo os existentes.
