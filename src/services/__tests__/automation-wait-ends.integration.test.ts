/**
 * Espera vinculada à conversa encerra com a conversa (#422), contra Postgres
 * REAL e descartável (`INTEGRATION_PG=1`, banco local terminado em `_test`).
 * Roda o SQL de verdade: filtro por caminho JSON (`variables.conversationId`),
 * baixa condicional (`updateMany` com status e passo), isolamento por
 * organização e a gravação do `WAIT_ENDED`. Sem o banco, é pulado.
 *
 * Preparar: `DATABASE_URL=postgresql://.../xxx_test bash scripts/ci/migrate-test-db.sh`
 * e rodar com `INTEGRATION_PG=1`.
 */
import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ON = process.env.INTEGRATION_PG === "1";
const sfx = randomBytes(4).toString("hex");

describe.skipIf(!ON)("espera termina com a conversa (Postgres real)", () => {
  const ids = { orgA: "", orgB: "", contactA: "", contactB: "", autoA: "", autoB: "" };
  const steps: Record<string, string> = {};
  const T_ARM = new Date("2026-12-10T10:00:00Z");
  const T_CLOSE = new Date("2026-12-10T10:30:00Z");
  const T_AFTER = new Date("2026-12-10T10:45:00Z");

  async function db() {
    return (await import("@/lib/prisma-base")).prismaBase;
  }
  async function hook(orgId: string, over: Record<string, unknown> = {}) {
    const { endConversationWaitsOnClose } = await import("@/services/automation-context");
    return endConversationWaitsOnClose({
      organizationId: orgId,
      conversationId: "conv-1",
      contactId: ids.contactA,
      closedAt: T_CLOSE,
      closedBy: "human",
      ...over,
    });
  }
  async function addCtx(
    key: string,
    stepKey: string,
    vars: Record<string, unknown>,
    over: { orgId?: string; contactId?: string; autoId?: string; updatedAt?: Date } = {},
  ) {
    const p = await db();
    const row = await p.automationContext.create({
      data: {
        organizationId: over.orgId ?? ids.orgA,
        contactId: over.contactId ?? ids.contactA,
        automationId: over.autoId ?? ids.autoA,
        currentStepId: steps[stepKey]!,
        status: "RUNNING",
        timeoutAt: new Date("2030-01-01T00:00:00Z"),
        variables: vars as object,
      },
    });
    steps[`ctx:${key}`] = row.id;
    return row.id;
  }
  async function ctx(key: string) {
    const p = await db();
    return p.automationContext.findUniqueOrThrow({ where: { id: steps[`ctx:${key}`]! } });
  }
  async function reset() {
    const p = await db();
    await p.automationContext.deleteMany({ where: { organizationId: { in: [ids.orgA, ids.orgB] } } });
    await p.automationLog.deleteMany({ where: { organizationId: { in: [ids.orgA, ids.orgB] } } });
  }

  beforeAll(async () => {
    const p = await db();
    const orgA = await p.organization.create({ data: { name: `Espera A ${sfx}`, slug: `espera-a-${sfx}` } });
    const orgB = await p.organization.create({ data: { name: `Espera B ${sfx}`, slug: `espera-b-${sfx}` } });
    ids.orgA = orgA.id;
    ids.orgB = orgB.id;
    const mkContact = (orgId: string, n: number) =>
      p.contact.create({ data: { organizationId: orgId, name: `Contato ${n} ${sfx}`, number: n } });
    ids.contactA = (await mkContact(ids.orgA, 1)).id;
    ids.contactB = (await mkContact(ids.orgB, 1)).id;
    const mkAuto = (orgId: string, n: number) =>
      p.automation.create({
        data: { organizationId: orgId, number: n, name: `Fluxo ${n} ${sfx}`, triggerType: "manual", triggerConfig: {} },
      });
    ids.autoA = (await mkAuto(ids.orgA, 1)).id;
    ids.autoB = (await mkAuto(ids.orgB, 1)).id;
    const mkStep = async (key: string, orgId: string, autoId: string, type: string, config: object) => {
      steps[key] = (
        await p.automationStep.create({
          data: { organizationId: orgId, automationId: autoId, type, config, position: Object.keys(steps).length },
        })
      ).id;
    };
    await mkStep("wait", ids.orgA, ids.autoA, "wait_for_reply", { receivedGotoStepId: "x" });
    await mkStep("menu", ids.orgA, ids.autoA, "send_whatsapp_interactive", { buttons: [{ id: "b", title: "Sim", gotoStepId: "x" }] });
    await mkStep("contactWait", ids.orgA, ids.autoA, "wait_for_reply", { staleConversationPolicy: "consume" });
    await mkStep("waitB", ids.orgB, ids.autoB, "wait_for_reply", {});
    await p.organizationSetting.create({
      data: { organizationId: ids.orgA, key: "automations.staleConversationPolicy", value: "end" },
    });
  });

  afterAll(async () => {
    if (!ON || !ids.orgA) return;
    const p = await db();
    await p.organization.deleteMany({ where: { id: { in: [ids.orgA, ids.orgB] } } });
  });

  it("termina a espera de texto armada antes do encerramento e grava o WAIT_ENDED só com ids e códigos", async () => {
    await reset();
    await addCtx("wait", "wait", { conversationId: "conv-1", __armedAt: T_ARM.toISOString() });
    const res = await hook(ids.orgA);
    expect(res).toEqual({ ended: 1, kept: 0 });
    expect(await ctx("wait")).toMatchObject({ status: "COMPLETED", currentStepId: null, timeoutAt: null });
    const p = await db();
    const logs = await p.automationLog.findMany({ where: { organizationId: ids.orgA, status: "WAIT_ENDED" } });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      message: "conversation_closed",
      automationId: ids.autoA,
      contactId: ids.contactA,
      stepId: steps.wait,
      payload: { conversationId: "conv-1", closedBy: "human" },
    });
  });

  it("duas chamadas (réplicas): um log só", async () => {
    await reset();
    await addCtx("wait", "wait", { conversationId: "conv-1", __armedAt: T_ARM.toISOString() });
    const [a, b] = await Promise.all([hook(ids.orgA), hook(ids.orgA)]);
    expect(a.ended + b.ended).toBe(1);
    await hook(ids.orgA);
    const p = await db();
    expect(await p.automationLog.count({ where: { organizationId: ids.orgA, status: "WAIT_ENDED" } })).toBe(1);
  });

  it("menu fica para o clique com __linkClosedAt; espera do contato (consume) e espera armada depois sobrevivem", async () => {
    await reset();
    await addCtx("menu", "menu", { conversationId: "conv-1", __armedAt: T_ARM.toISOString() });
    await addCtx("contactWait", "contactWait", { conversationId: "conv-1", __armedAt: T_ARM.toISOString() });
    await addCtx("after", "wait", { conversationId: "conv-1", __armedAt: T_AFTER.toISOString() });
    await addCtx("otherConv", "wait", { conversationId: "conv-9", __armedAt: T_ARM.toISOString() });
    await addCtx("noConv", "wait", { __armedAt: T_ARM.toISOString() });
    const res = await hook(ids.orgA);
    expect(res).toEqual({ ended: 0, kept: 1 });
    expect((await ctx("menu")).status).toBe("RUNNING");
    expect((await ctx("menu")).variables).toMatchObject({ __linkClosedAt: T_CLOSE.toISOString() });
    for (const k of ["contactWait", "after", "otherConv", "noConv"]) {
      expect((await ctx(k)).status).toBe("RUNNING");
    }
  });

  it("pergunta enviada em outro ticket: termina com o ticket da pergunta, não com o de origem", async () => {
    await reset();
    await addCtx("sent", "wait", {
      conversationId: "conv-1",
      __waitConversationId: "conv-2",
      __armedAt: T_ARM.toISOString(),
    });
    expect(await hook(ids.orgA)).toEqual({ ended: 0, kept: 0 });
    expect((await ctx("sent")).status).toBe("RUNNING");
    expect(await hook(ids.orgA, { conversationId: "conv-2" })).toEqual({ ended: 1, kept: 0 });
    expect((await ctx("sent")).status).toBe("COMPLETED");
  });

  it("a automação que encerra não toca a si mesma; a de outra organização nunca é tocada", async () => {
    await reset();
    await addCtx("self", "wait", { conversationId: "conv-1", __armedAt: T_ARM.toISOString() });
    await addCtx(
      "orgB",
      "waitB",
      { conversationId: "conv-1", __armedAt: T_ARM.toISOString() },
      { orgId: ids.orgB, contactId: ids.contactB, autoId: ids.autoB },
    );
    expect(await hook(ids.orgA, { closingAutomationId: ids.autoA })).toEqual({ ended: 0, kept: 0 });
    expect((await ctx("self")).status).toBe("RUNNING");
    // Mesmo pedindo o encerramento na organização B com o contato de A: nada de A é tocado.
    await hook(ids.orgB, { contactId: ids.contactA });
    expect((await ctx("self")).status).toBe("RUNNING");
    expect((await ctx("orgB")).status).toBe("RUNNING");
  });

  it("IA encerra conv-1, a continuação arma a espera de texto antes do encerramento e o cliente responde em conv-2 (#427)", async () => {
    await reset();
    const p = await db();
    const ac = await import("@/services/automation-context");
    const { runWithContext } = await import("@/lib/request-context");
    const run = <T,>(fn: () => Promise<T>) =>
      runWithContext({ organizationId: ids.orgA, userId: "u", isSuperAdmin: false }, fn) as Promise<T>;
    const conv1 = await p.conversation.create({
      data: { organizationId: ids.orgA, channel: "whatsapp", contactId: ids.contactA, status: "OPEN", number: 9001 },
    });
    const ctxId = await addCtx("handoff", "wait", { conversationId: conv1.id });
    // closeState: continueV2AutomationOnClose -> markCloseHandoff -> persistPausedContext (lê do banco)
    await run(() => ac.markCloseHandoff(ctxId, conv1.id));
    const before = await p.automationContext.findUniqueOrThrow({ where: { id: ctxId } });
    const armed = ac.markArmedAt(
      ac.markPausedTtl({ ...(before.variables as object) }, steps.wait!, 3_600_000),
      new Date(Date.now() - 5 * 60_000),
    );
    await run(() => ac.advanceContext(ctxId, steps.wait!, armed, 3_600_000));
    // closeState: resolveConversationsInline grava closedAt e chama o hook
    const closed = await p.conversation.update({
      where: { id: conv1.id },
      data: { status: "RESOLVED", closedAt: new Date() },
    });
    const res = await ac.endConversationWaitsOnClose({
      organizationId: ids.orgA,
      conversationId: conv1.id,
      contactId: ids.contactA,
      closedAt: closed.closedAt!,
      closedBy: "ai",
    });
    expect(res).toEqual({ ended: 0, kept: 0 });
    // ticket novo (reabrir = novo id): a resposta segue o fluxo, a espera não morre como velha
    const conv2 = await p.conversation.create({
      data: { organizationId: ids.orgA, channel: "whatsapp", contactId: ids.contactA, status: "OPEN", number: 9002 },
    });
    await run(() => ac.processIncomingMessage(ids.contactA, "oi", { conversationId: conv2.id }));
    expect(await p.automationLog.count({ where: { organizationId: ids.orgA, status: "WAIT_ENDED" } })).toBe(0);
    const after = await ctx("handoff");
    expect(after.variables).not.toHaveProperty("__closeHandoffConversationId");
    await p.conversation.deleteMany({ where: { id: { in: [conv1.id, conv2.id] } } });
  });

  it("política consume na organização: o hook não faz nada", async () => {
    await reset();
    const p = await db();
    await p.organizationSetting.updateMany({
      where: { organizationId: ids.orgA, key: "automations.staleConversationPolicy" },
      data: { value: "consume" },
    });
    // O cache de 60 s das settings vale no mesmo processo: troca a versão para reler.
    const { bumpCacheVersion, cacheVersionName } = await import("@/lib/cache/versions");
    await bumpCacheVersion(cacheVersionName("org_settings", ids.orgA)).catch(() => {});
    await addCtx("wait", "wait", { conversationId: "conv-1", __armedAt: T_ARM.toISOString() });
    expect(await hook(ids.orgA)).toEqual({ ended: 0, kept: 0 });
    expect((await ctx("wait")).status).toBe("RUNNING");
  });
});
