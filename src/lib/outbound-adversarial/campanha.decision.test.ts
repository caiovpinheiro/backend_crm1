/**
 * Adversarial: CAMPANHA e envio em massa. Decisão do dono: em massa o bloqueio
 * vale qualquer que seja a categoria (MARKETING, UTILITY com vínculo,
 * AUTHENTICATION). Barrado na origem E na última etapa (segunda barreira),
 * inclusive com o contactId removido do escopo.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma-base", async () => (await import("@/test-setup/outbound-prisma-mock")).prismaBaseMock());

import { checkContactProactiveOptOut, withProactiveSendScope } from "@/lib/proactive-send-guard";
import { guardQueueJob, runProactiveAwareJob } from "@/lib/proactive-send-queue";
import { as, expectBlocked, expectHeld, expectSent, ORG, PHONE, setupKit, teardownKit, template, text, type Kit } from "@/test-setup/outbound-adversarial-kit";
import { inOrg } from "@/test-setup/outbound-harness";

let k: Kit;
beforeEach(async () => {
  k = await setupKit({ tpl_mkt: "MARKETING", tpl_util: "UTILITY", tpl_auth: "AUTHENTICATION" });
});
afterEach(() => teardownKit());

const campanha = (fn: () => Promise<unknown>) => as("campaign", fn);

describe("campanha: última etapa (segunda barreira, por destino)", () => {
  it("MARKETING, UTILITY e AUTHENTICATION: todos barrados, mesmo com vínculo operacional e conversa recente", async () => {
    k.world.deal({ contactId: k.blocked.id, status: "WON" });
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    for (const t of ["tpl_mkt", "tpl_util", "tpl_auth"]) await expectBlocked(k, () => campanha(template(k, t)));
    await expectBlocked(k, () => campanha(text(k)));
  });
  it("contactId removido do escopo (rota que esqueceu o contato): o telefone ainda barra", async () => {
    await expectBlocked(k, () => as("campaign", template(k, "tpl_mkt")));
  });
  it("outro formato do telefone: barrado", async () => {
    for (const to of ["5511987654321", "+55 (11) 9 8765-4321", "551187654321"]) await expectBlocked(k, () => campanha(template(k, "tpl_mkt", to)));
  });
  it("contato sem bloqueio: a campanha sai normalmente", async () => {
    k.world.contact({ id: "ct-livre", phone: "+5531988887777" });
    await expectSent(k, () => campanha(template(k, "tpl_mkt", "+5531988887777")));
  });
  it("reenvio depois do bloqueio (mesmo modelo, mesmo contato): barrado de novo, sem consumir o ponto do provedor", async () => {
    await expectBlocked(k, () => campanha(template(k, "tpl_mkt")));
    await expectBlocked(k, () => campanha(template(k, "tpl_mkt")));
    expect(k.meta.providerCalls()).toBe(0);
  });
  it("consulta fora do ar: retém (nada sai), não presume ausência de bloqueio", async () => {
    k.world.w.fail.add("lookup");
    await expectHeld(k, () => campanha(template(k, "tpl_mkt")), "read_failed");
  });
});

describe("campanha: automação do tipo campanha (campaign_trigger) é envio em massa", () => {
  const massa = (fn: () => Promise<unknown>) => as("automation", fn, { massa: true });
  it("mesmo UTILITY com negócio ganho: barrado", async () => {
    k.world.deal({ contactId: k.blocked.id, status: "WON" });
    await expectBlocked(k, () => massa(template(k, "tpl_util")));
  });
  it("mesmo UTILITY com mensagem comum do cliente depois do bloqueio: barrado (massa é sempre comercial)", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1, content: "ok" });
    await expectBlocked(k, () => massa(template(k, "tpl_util")));
  });
  it("sem a marca de massa, a mesma automação com UTILITY e só mensagem comum do cliente também é barrada (não há vínculo L2)", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1, content: "ok" });
    await expectBlocked(k, () => as("automation", template(k, "tpl_util")));
  });
});

describe("campanha: fila", () => {
  const job = () => ({ id: "job-1", moveToDelayed: vi.fn(async () => undefined) });
  const mark = { origin: "campaign" as const, organizationId: ORG, contactId: "ct-blocked" };
  const input = (payload: object) => ({ queue: "meta-outbound" as const, payload: { guardVersion: 1, ...payload } as never, resolveOrganizationId: async () => ORG });

  it("job enfileirado ANTES do bloqueio e consumido depois: descartado, sem provedor", async () => {
    const onOptedOut = vi.fn(async () => undefined);
    const fn = vi.fn(async () => "enviado");
    const r = await runProactiveAwareJob(job(), "t", { ...input({ proactive: mark }), onOptedOut }, fn);
    expect(r).toBeUndefined();
    expect(fn).not.toHaveBeenCalled();
    expect(onOptedOut).toHaveBeenCalledTimes(1);
  });
  it("job de massa de automação (massa) também é descartado na fila", async () => {
    const g = await guardQueueJob(job(), "t", input({ proactive: { origin: "automation", organizationId: ORG, contactId: "ct-blocked", massa: true } }));
    expect(g).toEqual({ action: "discard" });
  });
  it("job de automação normal com bloqueio: segue para a última etapa, que decide pelo destino", async () => {
    const g = await guardQueueJob(job(), "t", input({ proactive: { origin: "automation", organizationId: ORG, contactId: "ct-blocked" } }));
    expect(g).toMatchObject({ action: "proceed" });
  });
  it("job consumido com o contactId removido do carimbo: a última etapa ainda barra pelo telefone", async () => {
    const send = text(k);
    await expectBlocked(k, () =>
      inOrg(() => runProactiveAwareJob(job(), "t", input({ proactive: { origin: "campaign", organizationId: ORG } }), send)),
    );
  });
  it("leitura do registro falha na fila: job retido (volta com atraso), não descartado nem enviado", async () => {
    k.world.w.fail.add("lookup");
    const j = job();
    const err = await guardQueueJob(j, "t", input({ proactive: mark })).catch((e) => e);
    expect(err?.name).toBe("DelayedError");
    expect(j.moveToDelayed).toHaveBeenCalled();
  });
});

describe("campanha: filtro da origem", () => {
  it("campanha nunca adia para a última etapa", async () => {
    const d = await checkContactProactiveOptOut({ organizationId: ORG, contactId: k.blocked.id, origin: "campaign", deferToLastStep: true });
    expect(d).toMatchObject({ allowed: false, reason: "contact_opted_out" });
  });
  it("origem que adia (automação) deixa para a última etapa, marcando deferred", async () => {
    const d = await checkContactProactiveOptOut({ organizationId: ORG, contactId: k.blocked.id, origin: "automation", deferToLastStep: true });
    expect(d).toMatchObject({ allowed: true, deferred: true });
  });
  it("sem adiar, automação é barrada na origem", async () => {
    const d = await checkContactProactiveOptOut({ organizationId: ORG, contactId: k.blocked.id, origin: "automation" });
    expect(d).toMatchObject({ allowed: false, reason: "contact_opted_out" });
  });
  it("falha de leitura na origem: read_failed (retém)", async () => {
    k.world.w.fail.add("lookup");
    expect(await checkContactProactiveOptOut({ organizationId: ORG, contactId: k.blocked.id, origin: "campaign" })).toEqual({ allowed: false, reason: "read_failed" });
  });
  it("escopo aninhado da mesma origem herda a marca de massa", async () => {
    let seen: unknown;
    await inOrg(() =>
      withProactiveSendScope("automation", async () => {
        await withProactiveSendScope("automation", async () => {
          const { currentProactiveSendScope } = await import("@/lib/proactive-send-guard");
          seen = currentProactiveSendScope();
        }, ORG);
      }, ORG, undefined, { massa: true }),
    );
    expect(seen).toMatchObject({ origin: "automation", massa: true });
    expect(PHONE).toBeTruthy();
  });
});
