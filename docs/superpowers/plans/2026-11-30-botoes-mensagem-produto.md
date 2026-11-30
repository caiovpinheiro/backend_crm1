# Grade sob demanda + botões com ações na mensagem do produto — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A grade curricular só sai sob demanda (botão "Enviar grade" do consultor ou botão "Ver grade curricular" do lead), e a mensagem do produto ganha até 3 botões fixos com ações (mover fila, iniciar automação manual, adicionar tag, adicionar nota).

**Architecture:** Os botões ficam numa coluna JSON nova de `ProductMessageTemplate`. Mensagem com botões sai direto pelo backend como mensagem interativa da Meta (cabeçalho com a imagem do produto) com ids `pm:<buttonId>:<productId>:<dealId>`. O webhook da Meta intercepta cliques `pm:` depois de gravar/notificar a mensagem e antes da IA e das automações, e executa as ações reaproveitando as rotinas das automações.

**Tech Stack:** Next.js (App Router) API routes, Prisma/Postgres, WhatsApp Cloud API, React (frontend_crm1), vitest.

**Spec:** `docs/superpowers/specs/2026-11-30-botoes-mensagem-produto-design.md`

**Repos:** backend = `C:\Users\user\Projects\backend_crm1`, frontend = `C:\Users\user\Projects\frontend_crm1`. Trabalhar na `DEV_BRANCH` dos dois. Nunca commitar `src/lib/prisma-base.ts` (backend, só local), `.env*`, `public/changelog.json` nem `Claude outputs/` (frontend).

**Testes:** backend `NODE_OPTIONS=--experimental-require-module npx vitest run <arquivo>`. Frontend: vitest local está quebrado (falta `@rolldown/binding`) — escrever os testes mesmo assim e validar com `npx tsc --noEmit -p .` filtrando os arquivos tocados.

## Global Constraints

- Máximo **3** botões por mensagem; título de botão **1–20** caracteres, sem repetição no template; corpo da mensagem interativa ≤ **1024** caracteres; id de botão ≤ **256** caracteres.
- No máximo **um** botão `kind: "grade"` por template; rótulo padrão **"Ver grade curricular"**.
- Ações desta entrega, nesta ordem de exibição: `move_queue` (rótulo "Mover fila"), `start_automation` ("Iniciar automação"), `add_tag` ("Adicionar tag"), `add_note` ("Adicionar nota").
- `start_automation` só aceita automação **ativa** com `triggerType === "manual"` ou `allowManualRun === true`.
- Id do botão enviado: `pm:<buttonId>:<productId>:<dealId>`.
- Fora da janela de 24 h: **409** `{ message: "Sessão de 24h encerrada neste canal. Envie um template.", code: "SESSION_CLOSED" }` (mesma do chat).
- Texto ao lead quando a grade sumiu depois do envio: **"No momento a grade deste curso não está disponível."**
- Tooltip do "Enviar grade" desabilitado: **"Curso sem grade cadastrada"**. Confirmação do envio com botões: **"Enviar mensagem com botões para o lead?"**
- Clique `pm:` **não** aciona `ensureInboundAiAttendance`, `processSalesbotMessage`, `fireTrigger("message_received")` nem `onInboundMessageForAi`; a mensagem continua gravada, conta como não lida e notifica.
- Templates existentes **não** ganham o botão de grade sozinhos; só templates de curso **criados** sem `buttons` no corpo nascem com ele.
- Mensagem de produto **sem botões** (ou canal que não é `META_CLOUD_API`) continua no fluxo atual do campo do chat, **sem** anexar a grade.

## Review Focus

- Template só com o botão de grade + curso sem grade → sobram 0 botões: a mensagem cai no fluxo do campo do chat (sem botões), não falha. Teste na Task 7 (`omite grade e cai para composer quando não sobra botão`).
- Automação aguardando resposta na mesma conversa e o lead clica num botão `pm:` → a automação **não** é retomada. Teste na Task 9.
- Botão removido do template (ou template apagado) depois do envio → clique só registrado, nenhuma ação, sem erro. Teste na Task 8.
- `dealId` do botão não existe mais → ações caem no negócio aberto mais recente do contato; sem nenhum negócio aberto, tag/nota de negócio e evento de timeline são pulados sem erro. Teste na Task 8.
- Uma ação falha (ex.: fila apagada) → as seguintes ainda rodam. Teste na Task 8.

---

## Parte 1 — Grade sob demanda (libera a importação das grades)

### Task 1: Grade fora do texto e fora das variáveis (backend)

**Files:**
- Modify: `src/services/product-messages.ts` (`COURSE_VARIABLES` ~L70; `values.grade` ~L309)
- Test: `src/services/__tests__/product-messages-grade-variable.test.ts`

**Interfaces:**
- Produces: `listMessageVariables` deixa de listar `grade`; `renderProductMessageForProduct` passa a renderizar `{{grade}}` como `""` (continua devolvendo `gradeUrl/gradeFileName/gradeMime` no retorno — a UI usa para o botão).

- [ ] **Step 1: Write the failing tests** — seguindo o estilo de `product-messages-main-option.test.ts`:
  - `listMessageVariables({ kind: "COURSE" })` → nenhum item com `key === "grade"`.
  - template com conteúdo `"A {{grade}} B"` e curso com `gradeUrl: "/api/storage/o/automation-media/g.pdf"` → `text === "A  B"` e `gradeUrl` ainda presente no retorno.
- [ ] **Step 2: Run** `NODE_OPTIONS=--experimental-require-module npx vitest run src/services/__tests__/product-messages-grade-variable.test.ts` → FAIL.
- [ ] **Step 3: Implement** — remover a entrada `grade` de `COURSE_VARIABLES`; `values.grade = ""`.
- [ ] **Step 4: Run** o teste novo e `src/services/__tests__/product-messages*.test.ts` → PASS.
- [ ] **Step 5: Commit** `fix(produtos): grade não vai mais no texto da mensagem do produto`.

### Task 2: Grade no item do negócio + "Enviar grade" e sem anexo automático (backend + frontend)

**Files:**
- Modify (backend): `src/app/api/deals/[id]/products/route.ts` (GET, select de `courseConfig` ~L65 e mapeamento ~L93)
- Test (backend): `src/app/api/deals/[id]/products/__tests__/route-grade.test.ts`
- Modify (frontend): `src/components/pipeline/deal-detail/shared.tsx` (`DealProductItem` L111), `src/components/pipeline/deal-detail/sidebar.tsx` (`handleSendCourseOffers` L798–840; linha do item L1206–1230)
- Test (frontend): `src/components/pipeline/deal-detail/__tests__/send-grade-button.test.tsx`

**Interfaces:**
- Produces: cada item do GET ganha `grade: { url: string; fileName: string | null; mimeType: string | null } | null` (só curso com `gradeUrl`); `DealProductItem.grade` com o mesmo tipo (opcional).

- [ ] **Step 1: Failing backend test** — GET de negócio com dois itens: curso com `gradeUrl/gradeFileName/gradeMime` → `grade` preenchido; curso sem grade → `grade: null`.
- [ ] **Step 2: Run** → FAIL. **Step 3:** incluir `gradeUrl, gradeFileName, gradeMime` no select e mapear `grade`. **Step 4:** PASS.
- [ ] **Step 5: Failing frontend test** (`send-grade-button.test.tsx`, mock de `@/lib/composer-insert`):
  - item com `grade` → botão "Enviar grade" habilitado; clique chama `insertComposerSequence([{ text: "", media: [{ url, name: fileName, mimeType, sendBeforeText: false }], productId }])`.
  - item sem `grade` → botão `disabled` com `title="Curso sem grade cadastrada"`.
  - "Enviar produto" com `configured.gradeUrl` preenchido → o passo enviado ao composer **não** contém a URL da grade.
- [ ] **Step 6: Implement** — em `handleSendCourseOffers` remover o bloco que empurra `gradeUrl` para `media`; na coluna do valor (abaixo de `formatCurrency(item.total)`), botão pequeno "Enviar grade" (ícone `FileText`) visível só para itens `productKind === "COURSE"`, desabilitado sem `item.grade`. Conferir que `insertComposerSequence` aceita `text: ""` com mídia; se não aceitar, usar o texto `item.grade.fileName ?? "Grade curricular"` como legenda (call do implementador, registrar no commit).
- [ ] **Step 7: Verify** `npx tsc --noEmit -p .` sem erros nos arquivos tocados.
- [ ] **Step 8: Commit** (um por repo) `feat(produtos): botão Enviar grade no card e grade fora do envio do produto`.

> Depois da Parte 1 em produção, a importação das 127 grades restantes pode rodar (fora deste plano).

## Parte 2 — Botões com ações na mensagem do produto

### Task 3: Coluna `buttons` no template

**Files:**
- Modify: `prisma/schema.prisma` (`model ProductMessageTemplate` ~L2577)
- Create: `prisma/migrations/20261201120000_product_message_buttons/migration.sql`

- [ ] **Step 1:** adicionar `buttons Json @default("[]")` com comentário apontando para a spec.
- [ ] **Step 2:** migration: `ALTER TABLE "product_message_templates" ADD COLUMN "buttons" JSONB NOT NULL DEFAULT '[]';`
- [ ] **Step 3:** `npx prisma generate` sem erro; `npx tsc --noEmit -p .` sem erro novo.
- [ ] **Step 4: Commit** `feat(produtos): coluna de botões na mensagem do produto`.

### Task 4: Modelo e validação dos botões

**Files:**
- Create: `src/services/product-message-buttons.ts`
- Test: `src/services/__tests__/product-message-buttons.test.ts`

**Interfaces (Produces):**
```ts
export type ProductButtonAction =
  | { type: "move_queue"; departmentId: string }
  | { type: "start_automation"; automationId: string }
  | { type: "add_tag"; tagId: string }
  | { type: "add_note"; text: string };
export type ProductMessageButton = { id: string; label: string; kind: "grade" | "custom"; actions: ProductButtonAction[] };
export const GRADE_BUTTON_LABEL = "Ver grade curricular";
export function defaultCourseButtons(): ProductMessageButton[];            // [{ kind:"grade", label: GRADE_BUTTON_LABEL, actions: [], id: cuid }]
export function parseStoredButtons(raw: unknown): ProductMessageButton[];  // tolerante: descarta itens inválidos
export async function validateButtonsInput(raw: unknown): Promise<{ ok: true; buttons: ProductMessageButton[] } | { ok: false; message: string }>;
export function buildButtonReplyId(buttonId: string, productId: string, dealId: string): string; // "pm:<b>:<p>:<d>"
export function parseButtonReplyId(id: string | null | undefined): { buttonId: string; productId: string; dealId: string } | null;
export function buttonsForProduct(buttons: ProductMessageButton[], hasGrade: boolean): ProductMessageButton[]; // remove kind "grade" quando !hasGrade
```
`validateButtonsInput` roda no contexto da org (prisma escopado): confere existência de `department`, `tag` e de automação ativa manual (Global Constraints); gera `id` (cuid) para botão sem id; `kind:"grade"` sempre com `actions: []`; `custom` exige ≥1 ação; `add_note.text` aparado e não vazio.

- [ ] **Step 1: Failing tests** (prisma mockado): 4 botões → erro "Máximo de 3 botões."; label de 21 chars → erro; labels repetidos (case-insensitive) → erro; dois `grade` → erro; `custom` sem ação → erro; automação com `triggerType:"message_received"` e `allowManualRun:false` → erro; departamento de outra org (não encontrado) → erro; entrada válida → `ok` com ids gerados; `buildButtonReplyId`/`parseButtonReplyId` ida e volta, `parseButtonReplyId("abc")` e `parseButtonReplyId(null)` → `null`; `buttonsForProduct(btns, false)` sem o de grade.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(produtos): modelo e validação dos botões da mensagem do produto`.

### Task 5: API de templates aceita e devolve botões; renderização devolve botões

**Files:**
- Modify: `src/app/api/product-messages/route.ts` (POST L49–94), `src/app/api/product-messages/[id]/route.ts` (PATCH L17–90), `src/services/product-messages.ts` (`renderProductMessageForProduct` L212)
- Test: `src/app/api/product-messages/__tests__/buttons.test.ts`, `src/services/__tests__/product-messages-buttons.test.ts`

**Interfaces:**
- Consumes: Task 4.
- Produces: GET/POST/PATCH devolvem `buttons: ProductMessageButton[]`; `renderProductMessageForProduct` ganha no retorno `buttons: ProductMessageButton[]` (já filtrados por `buttonsForProduct`), `imageUrl: string | null`, `imageMime: string | null`, `imageName: string | null`.

- [ ] **Step 1: Failing tests:** POST de template `COURSE` sem `buttons` → salvo com `defaultCourseButtons()`; POST `PRODUCT` sem `buttons` → `[]`; POST/PATCH com `buttons` inválido → 400 com a mensagem do validador; PATCH sem a chave `buttons` → não mexe na coluna; render de curso sem grade com template `[grade, custom]` → `buttons` só com o `custom`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS (inclui os testes de product-messages existentes).
- [ ] **Step 5: Commit** `feat(produtos): API de mensagens de produto com botões`.

### Task 6: Mensagem interativa com imagem no cabeçalho

**Files:**
- Modify: `src/lib/meta-whatsapp/client.ts` (`sendInteractiveButtons` L641), `src/services/outbound-messaging.ts` (`sendInteractiveButtonsToConversation` L454)
- Test: `src/services/__tests__/outbound-interactive-image-header.test.ts`

**Interfaces:**
- Produces: `sendInteractiveButtons(to, body, buttons, header?: string | { imageMediaId: string }, footer?, recipient?)` → cabeçalho `{ type: "image", image: { id } }` quando objeto. `sendInteractiveButtonsToConversation` aceita `headerImageUrl?: string | null`: lê com `readStoredMediaForSend` (`src/lib/storage/read-for-send.ts`), sobe com `uploadMedia`, envia com `{ imageMediaId }`; falha ao ler/subir a imagem → envia sem cabeçalho (log warn), não falha o envio. A mensagem gravada guarda a URL da imagem como mídia da mensagem, no mesmo formato das mensagens de imagem.

- [ ] **Step 1: Failing tests:** com `headerImageUrl` → `uploadMedia` chamado e `sendInteractiveButtons` recebe `{ imageMediaId: "m1" }`; `readStoredMediaForSend` rejeita → envia com `header` indefinido e retorna `ok`.
- [ ] **Step 2–4:** FAIL → implementar → PASS (rodar também os testes existentes de `outbound-messaging`).
- [ ] **Step 5: Commit** `feat(whatsapp): mensagem interativa com imagem no cabeçalho`.

### Task 7: Endpoint de envio da mensagem do produto com botões

**Files:**
- Create: `src/app/api/deals/[id]/product-message/route.ts`
- Test: `src/app/api/deals/[id]/product-message/__tests__/route.test.ts`

**Interfaces:**
- Consumes: Tasks 4–6; resolução de conversa do negócio igual a `src/app/api/deals/[id]/messages/route.ts` (~L321–342) e checagem de 24 h igual a `src/app/api/conversations/[id]/products/route.ts` L56–72.
- Produces: `POST /api/deals/:id/product-message` body `{ productId: string; unitPrice?: number; discount?: number; quantity?: number }` →
  - `200 { sent: true, messageId }` quando enviou com botões;
  - `200 { sent: false, reason: "NO_BUTTONS" | "CHANNEL_UNSUPPORTED", text, imageUrl, imageMime, imageName }` quando não há botão a enviar ou o canal não é `META_CLOUD_API` (a UI cai no composer);
  - `409 SESSION_CLOSED` (Global Constraints); `404` negócio/produto fora do negócio; `403` sem permissão (mesma permissão do envio de mensagens do negócio).

- [ ] **Step 1: Failing tests:** curso com grade e template `[grade, custom]` → `sendInteractiveButtonsToConversation` com 2 botões, ids `pm:<b>:<productId>:<dealId>`, `headerImageUrl` = imagem do produto; `omite grade e cai para composer quando não sobra botão` (template só `[grade]`, curso sem grade → `sent:false, reason:"NO_BUTTONS"`); sessão fechada → 409 `SESSION_CLOSED` e nada enviado; canal Baileys → `sent:false, reason:"CHANNEL_UNSUPPORTED"`; produto que não está no negócio → 404.
- [ ] **Step 2–4:** FAIL → implementar → PASS.
- [ ] **Step 5: Commit** `feat(produtos): envio da mensagem do produto com botões`.

### Task 8: Tratamento do clique

**Files:**
- Create: `src/services/product-button-click.ts`
- Modify: `src/components/crm/feed/event-config.ts` (frontend; `EVENT_CONFIG` L26 e `eventDescription` L451)
- Test: `src/services/__tests__/product-button-click.test.ts`

**Interfaces:**
- Consumes: Task 4 (`parseButtonReplyId`, `parseStoredButtons`).
- Produces:
```ts
export async function handleProductButtonClick(args: {
  organizationId: string; conversationId: string; contactId: string; replyId: string; buttonTitle: string | null;
}): Promise<{ handled: boolean; actionsRun: string[]; errors: string[] }>;
```
  `handled:false` só quando `parseButtonReplyId` devolve `null`. Busca o template da org cujo `buttons` contém `buttonId` (`prisma.productMessageTemplate.findMany` + `parseStoredButtons`). Negócio: o do id se existir; senão o aberto mais recente do contato; senão nenhum. `grade` → envia o PDF do `productId` com `readStoredMediaForSend` + `uploadMedia` + `sendMediaById(..., "document", ..., gradeFileName)` gravando a mensagem como saída do sistema (mesmo padrão de `automation-executor.ts` L4057–4118); sem grade → texto das Global Constraints via `sendTextToConversation` equivalente de `outbound-messaging.ts`. `custom` → ações em ordem, cada uma em `try/catch`:
  - `move_queue`: mesma lógica de `transfer_department` (atualiza `conversation.departmentId` + `logConversationDepartmentChange`);
  - `start_automation`: revalida ativa+manual e chama `enqueueAutomation(automationId, { contactId, dealId, event: "manual", data: { conversationId, dealId, manuallyTriggered: true, triggeredBy: "product_button" } })`;
  - `add_tag`: upsert `tagOnContact` e, com negócio, `tagOnDeal` (como o `add_tag` das automações);
  - `add_note`: `createInternalNoteOnConversation({ conversationId, actor: SYSTEM, content: text, dealId })`.
  Ao fim, com negócio: `createDealEvent(dealId, null, "PRODUCT_BUTTON_CLICKED", { buttonLabel, productName, actions: actionsRun }, { type: "SYSTEM", label: "Sistema" })`. Frontend: `PRODUCT_BUTTON_CLICKED` com rótulo "Botão do produto" e descrição `Lead clicou em "<buttonLabel>" (<productName>)`.

- [ ] **Step 1: Failing tests:** `grade` com grade → `sendMediaById` tipo document; `grade` sem grade → texto "No momento a grade deste curso não está disponível."; `custom` com `[move_queue, add_tag, add_note]` → as três rodam em ordem; `move_queue` lança → `add_tag` e `add_note` ainda rodam e `errors` tem 1 item; botão inexistente → `handled:true`, nenhuma ação; `dealId` inexistente → usa o aberto mais recente; sem negócio aberto → sem `tagOnDeal` nem `createDealEvent`, sem erro; `start_automation` com automação que deixou de ser manual → não enfileira e registra erro.
- [ ] **Step 2–4:** FAIL → implementar → PASS.
- [ ] **Step 5: Commit** (backend + frontend) `feat(produtos): ações dos botões da mensagem do produto`.

### Task 9: Interceptar `pm:` no webhook da Meta

**Files:**
- Modify: `src/lib/meta-webhook/handler.ts` (depois de `notifyInboundMessage` ~L3633–3641, antes do bloco que chama `ensureInboundAiAttendance` ~L3644)
- Test: `src/lib/meta-webhook/__tests__/product-button-click.test.ts` (base: `messaging-handler.test.ts`)

**Interfaces:** Consumes Task 8 (`handleProductButtonClick`), `parseButtonReplyId`.

- [ ] **Step 1: Failing tests:** inbound `button_reply.id = "pm:b1:p1:d1"` → mensagem gravada, unread incrementado, `notifyInboundMessage` chamado, `handleProductButtonClick` chamado; `ensureInboundAiAttendance`, `processSalesbotMessage`, `fireTrigger("message_received")` e `onInboundMessageForAi` **não** chamados, **mesmo com automação pausada aguardando resposta**; `button_reply.id = "auto_1"` → fluxo atual (processSalesbotMessage chamado, handleProductButtonClick não).
- [ ] **Step 2–4:** FAIL → implementar (`if (parseButtonReplyId(interactiveButtonId)) { await handleProductButtonClick(...).catch(log); continue; }`) → PASS; rodar também `messaging-handler.test.ts`.
- [ ] **Step 5: Commit** `feat(whatsapp): clique em botão de produto não aciona IA nem automações`.

### Task 10: Editor de botões na tela de mensagens (frontend)

**Files:**
- Create: `src/features/products-v2/product-message-buttons-editor.tsx`
- Modify: `src/features/products-v2/product-messages-page.tsx` (`MessageDialog` L181; prévia L370–375; payload do save L223)
- Test: `src/features/products-v2/__tests__/product-message-buttons-editor.test.tsx`

**Interfaces:**
- Consumes: formato `ProductMessageButton` (Task 4), GET/POST/PATCH com `buttons` (Task 5); listas de filas, tags e automações pelas rotas que o editor de automações já usa (ver `src/components/automations/inline-editor.tsx` `ButtonsBuilder` L1932 para visual e fontes de dados).
- Produces: `<ProductMessageButtonsEditor value={ProductMessageButton[]} onChange={(v) => void} kind={"COURSE" | ...} />`.

- [ ] **Step 1: Failing tests:** "+ Adicionar botão" some com 3 botões; label com 21 chars bloqueado (input `maxLength=20` + contador); botão de grade mostra só nome e "Remover" (sem ações) e "+ Botão de grade" só aparece se não houver um e `kind === "COURSE"`; adicionar ação "Adicionar nota" exige texto; seletor de automação lista só automações ativas manuais; o save envia `buttons`.
- [ ] **Step 2: Implement** o editor (visual do `ButtonsBuilder`: lista de botões, cada um com nome + lista de ações com tipo e alvo) e plugar no `MessageDialog` abaixo da textarea; prévia mostra os botões sob o texto; contador "x/1024" do corpo quando houver botões.
- [ ] **Step 3: Verify** `npx tsc --noEmit -p .` sem erros nos arquivos tocados.
- [ ] **Step 4: Commit** `feat(produtos): editor de botões da mensagem do produto`.

### Task 11: Envio com botões a partir do card (frontend)

**Files:**
- Modify: `src/components/pipeline/deal-detail/sidebar.tsx` (`handleSendCourseOffers` L798)
- Test: `src/components/pipeline/deal-detail/__tests__/send-product-with-buttons.test.tsx`

**Interfaces:** Consumes Task 7.

- [ ] **Step 1: Failing tests:** "Enviar produto" → confirmação "Enviar mensagem com botões para o lead?"; confirmado → `POST /api/deals/:id/product-message` por item; resposta `sent:true` → toast de sucesso e nada no composer; `sent:false` → monta o passo do composer com `text` + imagem (fluxo atual, sem grade); 409 `SESSION_CLOSED` → toast com a mensagem do servidor; cancelado → nenhuma chamada.
- [ ] **Step 2: Implement** — por item, chamar o endpoint; juntar os `sent:false` num único `insertComposerSequence`. Pedir confirmação uma vez por clique, antes da primeira chamada.
- [ ] **Step 3: Verify** tsc dos arquivos tocados.
- [ ] **Step 4: Commit** `feat(produtos): envio da mensagem do produto com botões pelo card`.

### Task 12: Verificação final

- [ ] Backend: rodar os testes novos + `src/services/__tests__/product-messages*.test.ts`, `src/lib/meta-webhook/__tests__/messaging-handler.test.ts`, testes de `outbound-messaging` e `npx tsc --noEmit -p .` (comparar com a baseline de erros conhecida do repo).
- [ ] Frontend: `npx tsc --noEmit -p .` sem erros novos nos arquivos tocados.
- [ ] Teste manual em DEV com o lead #91403: criar mensagem de curso com `[Ver grade curricular, Falar com atendente → Mover fila + Adicionar nota]`; enviar curso com grade (2 botões, imagem no topo); clicar em cada botão pelo WhatsApp e conferir PDF, fila, nota e evento na timeline; enviar curso sem grade (só 1 botão); clicar não aciona IA.
- [ ] Push na `DEV_BRANCH` só com autorização do usuário; migration listada no resumo para o deploy.
