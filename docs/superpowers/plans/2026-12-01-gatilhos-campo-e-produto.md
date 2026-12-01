# Gatilhos "Campo adicional preenchido" e "Produto enviado" — plano

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** dois tipos novos de gatilho de automação — `custom_field_filled` e `product_sent` — com editor no frontend e disparo no backend.

**Architecture:** o backend ganha duas funções centrais (`notifyCustomFieldsFilled`, `markMessageProductSent`) chamadas nos pontos de gravação de campo adicional e nas rotas de envio de produto; ambas terminam em `fireTrigger`, que já trata fast-path, condições e reentrada. A marca de produto é a coluna nova `messages.product_id`, preenchida a partir do `productId` que o composer passa a enviar.

**Tech Stack:** Next.js API routes, Prisma 6 (Postgres), vitest, React + TanStack Query.

**Spec:** `docs/superpowers/specs/2026-12-01-gatilhos-campo-e-produto-design.md` (backend_crm1).

## Global Constraints

- Trabalho na `DEV_BRANCH` de `backend_crm1` (tasks 1–5) e de `frontend_crm1` (tasks 6–7). Não criar branches; `main` só por cherry-pick, e só quando o usuário pedir.
- Nunca commitar `.env*`, `.secrets/`, `public/changelog.json`, a pasta `Claude outputs`, `src/lib/prisma-base.ts` (backend) nem `src/scripts/import-course-grades.ts` (backend, local).
- Commits terminam com `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Tipos de gatilho (valores exatos): `custom_field_filled` → rótulo "Campo adicional preenchido"; `product_sent` → rótulo "Produto enviado".
- Config de `custom_field_filled`: `{ entity: "contact" | "deal", field: <slug do CustomField.name>, mode: "first_time" | "on_change" }`. Default: `{ entity: "deal", field: "", mode: "on_change" }`.
- Config de `product_sent`: `{ productId: string }` (vazio = qualquer produto). Default `{ productId: "" }`.
- `data` de `custom_field_filled`: `{ entity, field, customFieldId, previousValue, value, firstTime, sourceAutomationId? }`.
- `data` de `product_sent`: `{ productId, productName, messageId, conversationId }`.
- Valor vazio = string aparada `""` ou ausente. "Sempre que alterar" = novo não vazio e diferente do anterior; "Primeira vez" = anterior vazio e novo não vazio.
- Entidade contato: um disparo por negócio `status: "OPEN"` do contato, cada um com seu `dealId`; sem negócio aberto, um disparo sem `dealId`.
- Fora do gatilho de campo: `setDealCustomFieldValuesBulk`, `setContactCustomFieldValuesBulk`, `src/jobs/leads/bulk-update-fields.job.ts`, `src/lib/deal-import-core.ts`, `src/lib/contact-import-core.ts`, `src/services/merge-contacts.ts`.
- `productId` só é gravado se existir `Product` com esse id na org do usuário; inválido é ignorado sem erro.
- Testes locais: o backend não tem vitest/typescript em `node_modules` e o frontend precisa de Node ≥ 20.19 para o vitest. Se não rodarem, registrar no relatório e seguir; o CI (`Checks`) roda `npm test` + typecheck na `main`.

## Review Focus

1. Mensagem comum do consultor logo depois de um "Enviar produto" não pode levar `productId` — testar no composer que a marca some após o envio e quando o rascunho fica vazio.
2. A ação `update_field` de uma automação preenchendo o campo do próprio gatilho não pode disparar a mesma automação — testar `fireTrigger` pulando `data.sourceAutomationId`.
3. Salvar o mesmo valor de novo, ou apagar o campo, não dispara em nenhum modo — testar em `computeFilledChanges`.
4. Envio que falhou (`sendStatus: "failed"`) não dispara `product_sent` — testar no helper com `failed: true`.
5. Org sem automação `custom_field_filled` não paga consulta extra — testar que `notifyCustomFieldsFilled` sai antes de qualquer `prisma` quando `hasActiveAutomations` é falso.

---

### Task 1: Registrar os dois tipos de gatilho no backend

**Files:**
- Modify: `src/lib/automation-workflow.ts` (tipo `AutomationTriggerType`, `AUTOMATION_TRIGGER_TYPES`, `triggerTypeLabel`, `summarizeTriggerConfig`, `defaultTriggerConfig`)
- Modify: `src/services/automations.ts` (`AUTOMATION_TRIGGER_TYPES`, `evaluateTrigger` ~linha 180)
- Modify: `src/services/automation-triggers.ts` (`fireTrigger`, laço `for (const automation of automations)` ~linha 878)
- Test: `src/services/__tests__/custom-field-product-triggers-evaluate.test.ts`

**Interfaces:**
- Produces: `evaluateTrigger("custom_field_filled" | "product_sent", cfg, { data })` conforme abaixo; `fireTrigger` ignora a automação cujo `id === data.sourceAutomationId`.

- [ ] **Step 1: Write the failing test**

```ts
import { describe, expect, it } from "vitest";
import { evaluateTrigger } from "@/services/automations";

const ctx = (data: Record<string, unknown>) => ({ event: "x", data } as never);

describe("evaluateTrigger custom_field_filled", () => {
  const base = { entity: "deal", field: "data_matricula", firstTime: false };
  it("casa entidade e campo no modo on_change", () => {
    expect(evaluateTrigger("custom_field_filled", { entity: "deal", field: "data_matricula", mode: "on_change" }, ctx(base))).toBe(true);
  });
  it("recusa outro campo ou outra entidade", () => {
    expect(evaluateTrigger("custom_field_filled", { entity: "deal", field: "outro", mode: "on_change" }, ctx(base))).toBe(false);
    expect(evaluateTrigger("custom_field_filled", { entity: "contact", field: "data_matricula", mode: "on_change" }, ctx(base))).toBe(false);
  });
  it("first_time exige firstTime", () => {
    const cfg = { entity: "deal", field: "data_matricula", mode: "first_time" };
    expect(evaluateTrigger("custom_field_filled", cfg, ctx(base))).toBe(false);
    expect(evaluateTrigger("custom_field_filled", cfg, ctx({ ...base, firstTime: true }))).toBe(true);
  });
  it("sem campo configurado não dispara", () => {
    expect(evaluateTrigger("custom_field_filled", { entity: "deal", field: "", mode: "on_change" }, ctx(base))).toBe(false);
  });
});

describe("evaluateTrigger product_sent", () => {
  it("sem filtro casa qualquer produto; com filtro, só o produto", () => {
    expect(evaluateTrigger("product_sent", { productId: "" }, ctx({ productId: "p1" }))).toBe(true);
    expect(evaluateTrigger("product_sent", { productId: "p1" }, ctx({ productId: "p1" }))).toBe(true);
    expect(evaluateTrigger("product_sent", { productId: "p1" }, ctx({ productId: "p2" }))).toBe(false);
  });
});
```

- [ ] **Step 2: Run test to verify it fails** — `npx vitest run src/services/__tests__/custom-field-product-triggers-evaluate.test.ts` → FAIL (casos caem no default).

- [ ] **Step 3: Implement** — casos novos em `evaluateTrigger` (`field` vazio → `false`; `mode === "first_time"` exige `data.firstTime === true`); tipos/rótulos/defaults/resumo em `automation-workflow.ts` (resumo: "Negócio · <field> · Primeira vez" / "Sempre que alterar"; "Qualquer produto" / "Produto: <id>"); em `fireTrigger`, `continue` quando `asRecord(context.data)?.sourceAutomationId === automation.id`.

- [ ] **Step 4: Run test to verify it passes** — mesmo comando → PASS.

- [ ] **Step 5: Commit** — `feat(automacoes): tipos de gatilho custom_field_filled e product_sent`.

### Task 2: `notifyCustomFieldsFilled`

**Files:**
- Create: `src/services/custom-field-filled-trigger.ts`
- Test: `src/services/__tests__/custom-field-filled-trigger.test.ts`

**Interfaces:**
- Consumes: `fireTrigger`, `hasActiveAutomations` de `@/services/automation-triggers`.
- Produces:
  - `computeFilledChanges(previous: { fieldId: string; value: string | null }[], next: { fieldId: string; value: string }[]): { fieldId: string; previousValue: string; value: string; firstTime: boolean }[]` (puro);
  - `notifyCustomFieldsFilled(opts: { entity: "contact" | "deal"; entityId: string; previous: { fieldId: string; value: string | null }[]; next: { fieldId: string; value: string }[]; depth?: number; sourceAutomationId?: string | null }): Promise<void>` — nunca lança.

- [ ] **Step 1: Write the failing test** — `computeFilledChanges`:
  - `[]` anterior + `[{fieldId:"f",value:"05/12"}]` → `[{fieldId:"f",previousValue:"",value:"05/12",firstTime:true}]`;
  - anterior `"05/12"` → novo `"06/12"` → `firstTime:false`;
  - anterior `"05/12"` → novo `" 05/12 "` → `[]`;
  - anterior `"05/12"` → novo `""` → `[]`.
  
  `notifyCustomFieldsFilled` (com `vi.mock("@/services/automation-triggers")` e `vi.mock("@/lib/prisma")`):
  - `hasActiveAutomations` falso → `prisma.customField.findMany` e `fireTrigger` não chamados;
  - entidade `deal` → um `fireTrigger("custom_field_filled", { dealId, contactId, data: { entity:"deal", field:<name>, customFieldId, previousValue, value, firstTime }, depth })`;
  - entidade `contact` com 2 negócios OPEN → 2 chamadas, `dealId` de cada; com 0 → 1 chamada sem `dealId`;
  - `sourceAutomationId` repassado em `data`.

- [ ] **Step 2: Run test to verify it fails** — `npx vitest run src/services/__tests__/custom-field-filled-trigger.test.ts` → FAIL (módulo não existe).

- [ ] **Step 3: Implement** — resolve `CustomField.name` dos `fieldId` alterados (`prisma.customField.findMany({ where: { id: { in } }, select: { id, name } })`); negócio → `prisma.deal.findUnique({ select: { contactId } })`; contato → `prisma.deal.findMany({ where: { contactId, status: "OPEN" }, select: { id } })`; tudo em `try/catch` com `log.warn`.

- [ ] **Step 4: Run test to verify it passes** → PASS.

- [ ] **Step 5: Commit** — `feat(automacoes): disparo central do gatilho de campo adicional`.

### Task 3: Ligar o disparo de campo nos pontos de gravação individual

**Files:**
- Modify: `src/services/custom-fields.ts` (`upsertContactCustomFieldValues` ~414, `upsertDealCustomFieldValues` ~556 — já leem `existing`; chamar `void notifyCustomFieldsFilled` após a transação, com `existing` e `writable`)
- Modify: `src/services/automation-executor.ts` (`update_field`, upserts ~3401 e ~3455: ler o valor anterior antes, chamar com `depth: (rt.depth ?? 0) + 1` e `sourceAutomationId: rt.automationId`)
- Modify: `src/services/whatsapp-flow-response.ts` (~531, ~560)
- Modify: `src/lib/webchat/contact-match.ts` (~90), `src/lib/webchat/conversation-ref.ts` (~86), `src/lib/webchat/deal-identity.ts` (~227), `src/lib/webchat/identify-signed.ts` (~344)
- Test: `src/services/__tests__/custom-fields-filled-notify.test.ts`

**Interfaces:**
- Consumes: `notifyCustomFieldsFilled` (Task 2).

- [ ] **Step 1: Write the failing test** — `upsertDealCustomFieldValues("d1", [{fieldId:"f",value:"x"}])` com `existing` `[{customFieldId:"f",value:""}]` chama `notifyCustomFieldsFilled` com `{ entity:"deal", entityId:"d1", previous:[{fieldId:"f",value:""}], next:[{fieldId:"f",value:"x"}] }`; idem contato; `setDealCustomFieldValuesBulk` não chama.
- [ ] **Step 2: Run test to verify it fails** → FAIL.
- [ ] **Step 3: Implement** — chamadas `void` (não bloqueiam a resposta) nos arquivos listados; nos pontos que não leem o valor anterior, ler com `findUnique` só do campo gravado.
- [ ] **Step 4: Run test to verify it passes** → PASS.
- [ ] **Step 5: Commit** — `feat(automacoes): campo adicional preenchido dispara nas gravações individuais`.

### Task 4: Coluna `messages.product_id` e `markMessageProductSent`

**Files:**
- Modify: `prisma/schema.prisma` (model `Message`: `productId String? @map("product_id")` + `@@index([productId])`)
- Create: `prisma/migrations/20261202120000_message_product_id/migration.sql`
- Create: `src/services/product-sent-trigger.ts`
- Test: `src/services/__tests__/product-sent-trigger.test.ts`

**Interfaces:**
- Produces: `markMessageProductSent(opts: { messageId: string; productId: string | null | undefined; conversationId: string; contactId: string | null; dealId?: string | null; failed?: boolean }): Promise<void>` — nunca lança. Sem `productId`, `failed` ou produto inexistente na org → não faz nada. Senão `prisma.message.update({ where:{id}, data:{ productId } })` e `fireTrigger("product_sent", { contactId, dealId, data: { productId, productName, messageId, conversationId } })`. `dealId` só é usado se o negócio for do `contactId`.

- [ ] **Step 1: Write the failing test** — casos: sem `productId` → nada; `failed:true` → nada; produto inexistente → nada; válido → `update` + `fireTrigger` com o `data` exato; `dealId` de outro contato → dispara sem `dealId`.
- [ ] **Step 2: Run test to verify it fails** → FAIL.
- [ ] **Step 3: Implement** — migração:

```sql
ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "product_id" TEXT;
CREATE INDEX IF NOT EXISTS "messages_product_id_idx" ON "messages"("product_id");
```

- [ ] **Step 4: Run test to verify it passes** → PASS.
- [ ] **Step 5: Commit** — `feat(mensagens): marca de produto na mensagem e gatilho product_sent`.

### Task 5: Rotas de envio gravam a marca

**Files:**
- Modify: `src/app/api/conversations/[id]/messages/route.ts` (POST: ler `productId`/`dealId` do body; após cada envio de saída salvo — webchat ~1709, canal ~1828, Meta ~2089 — chamar `markMessageProductSent` com `failed` do resultado)
- Modify: `src/app/api/conversations/[id]/attachments/route.ts` (aceitar `productId`/`dealId` no form/JSON; chamar após cada `message.create` de saída)
- Modify: `src/app/api/deals/[id]/product-message/route.ts` (após envio com botões aceito: `productId` e `dealId` da rota)
- Modify: `src/app/api/conversations/[id]/products/route.ts` (um `markMessageProductSent` por produto enviado; `dealId` opcional do body)
- Test: `src/app/api/deals/[id]/product-message/__tests__/route.test.ts` (caso novo) e `src/app/api/conversations/[id]/messages/__tests__/product-mark.test.ts`

**Interfaces:**
- Consumes: `markMessageProductSent` (Task 4).
- Produces (para o frontend): `POST /api/conversations/:id/messages` e `/attachments` aceitam `productId?: string` e `dealId?: string`.

- [ ] **Step 1: Write the failing tests** — product-message com envio aceito chama `markMessageProductSent({ productId, dealId, messageId, ... })`; messages POST com `productId` chama com `failed:false`; sem `productId` não chama.
- [ ] **Step 2: Run tests to verify they fail** → FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run tests to verify they pass** → PASS.
- [ ] **Step 5: Commit** — `feat(mensagens): rotas de envio gravam o produto de origem`.

### Task 6: Editor dos gatilhos no frontend

**Files:**
- Modify: `src/lib/automation-workflow.ts` (frontend_crm1; mesmos pontos da Task 1)
- Modify: `src/components/automations/trigger-config-fields.tsx` (casos novos, junto de `tag_added` ~541)
- Test: `src/components/automations/__tests__/trigger-config-custom-field.test.tsx`

**Interfaces:**
- Consumes: `useFieldOptions(entity)` de `src/components/automations/editor-data.ts` (filtrar `group === "Campos personalizados"`); lista de produtos como em `src/components/automations/send-product-config.tsx`.

- [ ] **Step 1: Write the failing test** — render de `custom_field_filled`: selects "Entidade" (Contato/Negócio), "Campo" sem campos nativos, "Quando" ("Primeira vez"/"Sempre que alterar"); trocar a entidade limpa `field`; `product_sent` mostra "Qualquer produto" por padrão.
- [ ] **Step 2: Run test to verify it fails** → FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run test to verify it passes** → PASS.
- [ ] **Step 5: Commit** — `feat(automacoes): editor dos gatilhos de campo adicional e produto enviado`.

### Task 7: Composer envia a marca do produto

**Files:**
- Modify: `src/features/inbox-v2/extras/composer/use-composer-insert-bridge.ts` (um produto: expor `productId` do passo via novo `setPendingProductId`)
- Modify: `src/features/inbox-v2/extras/composer.tsx` (estado `pendingProductId`; limpar quando o rascunho fica vazio, a conversa muda ou após o envio; passar `productId` + `dealId` na mensagem de texto, ou na última mídia se não houver texto)
- Modify: `src/features/inbox-v2/extras/composer/send-product-steps.ts` (cada passo: `productId` na mensagem de texto/legenda, ou na última mídia)
- Modify: `src/features/inbox-v2/api/messages.ts` (`sendMessage` e `sendAttachmentReuse` aceitam `productId?`, `dealId?`)
- Test: `src/features/inbox-v2/__tests__/composer-product-mark.test.tsx`

**Interfaces:**
- Consumes: contrato da Task 5.

- [ ] **Step 1: Write the failing test** — `sendProductSteps` com 2 passos envia `productId` certo em cada; produto com capa + texto curto → `productId` só no `sendAttachmentReuse` com legenda; bridge com um passo chama `setPendingProductId("p1")`; após o envio, a mensagem seguinte sai sem `productId`; rascunho apagado limpa a marca.
- [ ] **Step 2: Run test to verify it fails** → FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run test to verify it passes** → PASS.
- [ ] **Step 5: Commit** — `feat(inbox): mensagem de produto leva a marca do produto`.

### Task 8: Verificação final

- [ ] Typecheck dos dois repos (quando o ambiente permitir) e testes das tasks.
- [ ] Na hora do cherry-pick para a `main` do backend, rodar `npx tsx scripts/config-liveness.ts --write` e commitar `docs/matriz-8d-config-ia.*` se mudarem.
- [ ] Teste manual na org depois do deploy: automação com cada gatilho + "Nota na conversa", preencher "Data de Matrícula" e enviar um produto.
