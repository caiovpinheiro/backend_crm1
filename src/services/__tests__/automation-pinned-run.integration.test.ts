/**
 * Execução presa à versão em que começou, contra Postgres REAL e descartável
 * (`INTEGRATION_PG=1`, banco local terminado em `_test`). Roda o motor de
 * verdade: início, resposta do cliente, prazo vencido, encerramento da
 * conversa e "encerrar quem está na versão antiga".
 */
import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const ON = process.env.INTEGRATION_PG === "1";
const sfx = randomBytes(4).toString("hex");
const VAR = "__automationVersion";

describe.skipIf(!ON)("execução na versão em que começou (Postgres real)", () => {
  let org = "";
  let seq = 0;

  const db = async () => (await import("@/lib/prisma-base")).prismaBase;
  const engine = async () => ({
    ...(await import("@/services/automation-context")),
    ...(await import("@/services/automation-executor")),
    ...(await import("@/services/automation-pinned-run")),
    ...(await import("@/services/automations")),
  });
  async function run<T>(fn: () => Promise<T>): Promise<T> {
    const { withSystemContext } = await import("@/lib/webhook-context");
    return withSystemContext(org, fn) as Promise<T>;
  }
  async function setting(key: string, value: string) {
    const p = await db();
    await p.organizationSetting.deleteMany({ where: { organizationId: org, key } });
    await p.organizationSetting.create({ data: { organizationId: org, key, value } });
    const { bumpCacheVersion, cacheVersionName } = await import("@/lib/cache/versions");
    await bumpCacheVersion(cacheVersionName("org_settings", org)).catch(() => {});
  }
  const contact = async () => {
    const p = await db();
    seq += 1;
    return (await p.contact.create({ data: { organizationId: org, name: `C${seq} ${sfx}`, number: seq } })).id;
  };
  /** espera → grava "caminho" → espera; o prazo leva a outro valor. */
  const steps = (tag: string) => [
    { id: `${tag}-w1`, type: "wait_for_reply", config: { receivedGotoStepId: `${tag}-set`, timeoutGotoStepId: `${tag}-late`, timeoutMs: 3_600_000 } },
    { id: `${tag}-set`, type: "set_variable", config: { name: "caminho", value: tag, nextStepId: `${tag}-w2` } },
    { id: `${tag}-w2`, type: "wait_for_reply", config: { timeoutMs: 3_600_000 } },
    { id: `${tag}-late`, type: "set_variable", config: { name: "caminho", value: `${tag}-prazo`, nextStepId: `${tag}-w2` } },
  ];
  const tag = (name: string) => `${name}${seq}${sfx}`;
  async function automation(t: string) {
    const { createAutomation } = await engine();
    return run(() => createAutomation({ name: "Fluxo", triggerType: "manual", triggerConfig: {}, active: true, steps: steps(t) }));
  }
  const edit = async (id: string, t: string) => run(async () => (await engine()).updateAutomation(id, { steps: steps(t) }));
  const start = async (automationId: string, contactId: string) =>
    run(async () => (await engine()).runAutomationInline({ automationId, context: { event: "manual", contactId, data: {} } } as never));
  const reply = async (contactId: string) => run(async () => (await engine()).processIncomingMessage(contactId, "oi", {}));
  const ctxOf = async (automationId: string, contactId: string) => {
    const p = await db();
    const row = await p.automationContext.findFirstOrThrow({
      where: { automationId, contactId },
      orderBy: { createdAt: "desc" },
    });
    return { ...row, variables: row.variables as Record<string, unknown> };
  };

  beforeAll(async () => {
    const p = await db();
    org = (await p.organization.create({ data: { name: `Versão ${sfx}`, slug: `versao-${sfx}` } })).id;
    await engine(); // carregar o motor conta aqui, não no primeiro teste
  }, 60_000);
  beforeEach(() => setting("automations.pinRunsToVersion", "true"));
  afterAll(async () => {
    if (org) await (await db()).organization.deleteMany({ where: { id: org } });
  });

  it("edição no meio: quem começou termina nos passos antigos; quem entra depois segue os novos", async () => {
    const [ana, bia] = [await contact(), await contact()];
    const [v1, v2] = [tag("antigo"), tag("novo")];
    const a = await automation(v1);
    await start(a.id, ana);
    expect(await ctxOf(a.id, ana)).toMatchObject({ status: "RUNNING", currentStepId: `${v1}-w1`, variables: { [VAR]: 1 } });

    await edit(a.id, v2); // os passos antigos deixam de existir
    await start(a.id, bia);
    await reply(ana);
    await reply(bia);

    expect(await ctxOf(a.id, ana)).toMatchObject({
      status: "RUNNING",
      currentStepId: `${v1}-w2`,
      variables: { [VAR]: 1, caminho: v1 },
    });
    expect(await ctxOf(a.id, bia)).toMatchObject({
      status: "RUNNING",
      currentStepId: `${v2}-w2`,
      variables: { [VAR]: 2, caminho: v2 },
    });
  });

  it("prazo vencido segue a saída antiga; a limpeza de contexto solto não encerra a espera", async () => {
    const ana = await contact();
    const [v1, v2] = [tag("antigo"), tag("novo")];
    const a = await automation(v1);
    await start(a.id, ana);
    await edit(a.id, v2);
    const p = await db();
    const { id } = await ctxOf(a.id, ana);
    await p.automationContext.update({ where: { id }, data: { timeoutAt: new Date(Date.now() - 1000) } });
    const e = await engine();
    await run(() => e.closeStrandedContext(a.id, ana));
    expect((await ctxOf(a.id, ana)).status).toBe("RUNNING");
    await run(() => e.processTimeout(id));
    expect(await ctxOf(a.id, ana)).toMatchObject({
      status: "RUNNING",
      currentStepId: `${v1}-w2`,
      variables: { caminho: `${v1}-prazo` },
    });
  });

  it("política `end`: a espera de um passo que já foi apagado também termina com a conversa", async () => {
    await setting("automations.staleConversationPolicy", "end");
    const ana = await contact();
    const a = await automation(tag("antigo"));
    await start(a.id, ana);
    await edit(a.id, tag("novo"));
    const p = await db();
    const row = await ctxOf(a.id, ana);
    await p.automationContext.update({
      where: { id: row.id },
      data: { variables: { ...row.variables, conversationId: `conv-${sfx}` } as object },
    });
    const { endConversationWaitsOnClose } = await engine();
    expect(
      await endConversationWaitsOnClose({
        organizationId: org,
        conversationId: `conv-${sfx}`,
        contactId: ana,
        closedAt: new Date(),
        closedBy: "human",
      }),
    ).toEqual({ ended: 1, kept: 0 });
    await setting("automations.staleConversationPolicy", "consume");
  });

  it("encerrar quem está na versão antiga não toca em quem está na atual nem em outra automação", async () => {
    const [ana, bia] = [await contact(), await contact()];
    const a = await automation(tag("antigo"));
    const other = await automation(tag("outra"));
    await start(a.id, ana);
    await start(other.id, ana);
    await edit(a.id, tag("novo"));
    await start(a.id, bia);
    const e = await engine();
    expect(await run(() => e.countOldRuns(a.id))).toBe(1);
    expect(await run(() => e.endOldAutomationRuns(a.id))).toBe(1);
    expect(await run(() => e.countOldRuns(a.id))).toBe(0);
    expect(await ctxOf(a.id, ana)).toMatchObject({ status: "COMPLETED", currentStepId: null, timeoutAt: null });
    expect((await ctxOf(a.id, bia)).status).toBe("RUNNING");
    expect((await ctxOf(other.id, ana)).status).toBe("RUNNING");
  });

  it("disparo manual com a execução antiga parada começa na versão nova; nova tentativa do job fica na antiga", async () => {
    const [ana, bia] = [await contact(), await contact()];
    const [v1, v2] = [tag("antigo"), tag("novo")];
    const a = await automation(v1);
    await start(a.id, ana);
    await start(a.id, bia);
    await edit(a.id, v2);
    await start(a.id, ana);
    expect(await ctxOf(a.id, ana)).toMatchObject({ currentStepId: `${v2}-w1`, variables: { [VAR]: 2 } });
    await run(async () =>
      (await engine()).runAutomationInline({ automationId: a.id, attemptsMade: 1, context: { event: "manual", contactId: bia, data: {} } } as never),
    );
    expect(await ctxOf(a.id, bia)).toMatchObject({ status: "RUNNING", currentStepId: `${v1}-w1`, variables: { [VAR]: 1 } });
  });

  it("automação sem nenhuma versão guardada: a primeira execução guarda a inicial", async () => {
    const ana = await contact();
    const a = await automation(tag("antigo"));
    const p = await db();
    await p.automationVersion.deleteMany({ where: { automationId: a.id } });
    await start(a.id, ana);
    expect((await ctxOf(a.id, ana)).variables).toMatchObject({ [VAR]: 1 });
    expect(await p.automationVersion.findMany({ where: { automationId: a.id } })).toMatchObject([
      { versionNumber: 1, source: "initial", createdById: null },
    ]);
  });

  it("chave desligada: não marca a execução e a edição encerra quem estava num passo apagado, como hoje", async () => {
    await setting("automations.pinRunsToVersion", "false");
    const ana = await contact();
    const a = await automation(tag("antigo"));
    await start(a.id, ana);
    expect((await ctxOf(a.id, ana)).variables).not.toHaveProperty(VAR);
    await edit(a.id, tag("novo"));
    await reply(ana);
    expect((await ctxOf(a.id, ana)).status).toBe("COMPLETED");
    expect(await run(async () => (await engine()).countOldRuns(a.id))).toBe(0);
  });

  it("desligar a chave com a execução no meio volta aos passos no ar; religar não a leva para trás", async () => {
    const ana = await contact();
    const v1 = tag("antigo");
    const a = await automation(v1);
    await start(a.id, ana);
    // Mesmos ids, valor novo, e um passo a mais no lugar da última espera.
    const next = steps(v1);
    next[1] = { ...next[1], config: { name: "caminho", value: "no-ar", nextStepId: `${v1}-w3` } };
    next.push({ id: `${v1}-w3`, type: "wait_for_reply", config: { receivedGotoStepId: `${v1}-late`, timeoutMs: 3_600_000 } } as never);
    await run(async () => (await engine()).updateAutomation(a.id, { steps: next }));
    await setting("automations.pinRunsToVersion", "false");
    await reply(ana);
    expect(await ctxOf(a.id, ana)).toMatchObject({ currentStepId: `${v1}-w3`, variables: { caminho: "no-ar" } });
    expect((await ctxOf(a.id, ana)).variables).not.toHaveProperty(VAR);
    await setting("automations.pinRunsToVersion", "true");
    await reply(ana);
    expect(await ctxOf(a.id, ana)).toMatchObject({
      status: "RUNNING",
      currentStepId: `${v1}-w2`,
      variables: { caminho: `${v1}-prazo` },
    });
  });
});
