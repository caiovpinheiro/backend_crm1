/**
 * Adversarial: AUTOMAÇÃO. Passo disparado por mensagem recebida (inline) é
 * resposta; passo de gatilho de etapa/etiqueta/manual/campanha é proativo e,
 * com bloqueio, só sai como modelo UTILITY com vínculo verificado. "Conversa
 * criada" só é reativa se o CLIENTE abriu (conferido no banco, não no `source`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  delete process.env.REDIS_URL;
  process.env.CRM_SKIP_BACKGROUND_SERVERS = "1";
  return {
    getActiveContext: vi.fn(async (): Promise<unknown> => null),
    createContext: vi.fn(async () => ({ id: "ctx-new" })),
    advanceContext: vi.fn(async () => ({})),
  };
});

vi.mock("@/lib/prisma-base", async () => {
  const base = (await import("@/test-setup/outbound-prisma-mock")).prismaBaseMock();
  // `conversation_created` confere no banco se o cliente abriu a conversa.
  (base.prismaBase as Record<string, unknown>).message = {
    findFirst: vi.fn(async (a: { where: { conversationId: string } }) => {
      const { harnessState } = await import("@/test-setup/outbound-prisma-mock");
      return (harnessState as unknown as { inboundIn?: Set<string> }).inboundIn?.has(a.where.conversationId) ? { id: "m" } : null;
    }),
  };
  return base;
});
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/services/automation-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/automation-context")>()),
  getActiveContext: h.getActiveContext,
  createContext: h.createContext,
  advanceContext: h.advanceContext,
}));
vi.mock("@/services/automation-triggers", () => ({ fireTrigger: vi.fn(async () => undefined), notifyDealStageChanged: vi.fn() }));
vi.mock("@/lib/sse-bus", () => ({ sseBus: { publish: vi.fn() } }));

import { assertOutboundAllowed } from "@/lib/outbound-decision";
import { harnessState } from "@/test-setup/outbound-prisma-mock";
import { runStepWithProactiveGuard } from "@/services/automation-executor";
import { PHONE, setupKit, teardownKit, template, text, type Kit } from "@/test-setup/outbound-adversarial-kit";
import { inOrg } from "@/test-setup/outbound-harness";

let k: Kit;
const inboundIn = () => ((harnessState as unknown as { inboundIn: Set<string> }).inboundIn ??= new Set());
beforeEach(async () => {
  vi.clearAllMocks();
  h.getActiveContext.mockResolvedValue(null);
  k = await setupKit({ tpl_mkt: "MARKETING", tpl_util: "UTILITY" });
  inboundIn().clear();
});
afterEach(() => teardownKit());

const rt = (over: object = {}) =>
  ({
    automationId: "auto-1", automationName: "Régua", contactId: "ct-blocked", event: "stage_changed", data: {},
    contact: { email: "ana@cliente.test", organizationId: "org-1" }, deal: null, conversation: null,
    contactTagIds: [], contactTagNames: [], dealTagIds: [], dealTagNames: [], contactCustomFields: {}, dealCustomFields: {}, depth: 0,
    ...over,
  }) as never;

const step = (event: string, stepType: string, run: () => Promise<unknown>, over: object = {}, config?: Record<string, unknown>) =>
  inOrg(() =>
    runStepWithProactiveGuard({
      event, step: { id: "step-1", type: stepType }, rt: rt({ event, ...over }), flowVariables: {}, config,
      run: run as never,
    }),
  );

/** Roda o passo e devolve o que chegou (ou não) ao provedor. */
async function runSend(event: string, stepType: string, send: () => Promise<unknown>, over: object = {}) {
  const before = k.meta.providerCalls();
  let threw: unknown = null;
  const r = await step(event, stepType, async () => {
    try {
      await send();
      return { note: "enviado" };
    } catch (e) {
      threw = e;
      throw e;
    }
  }, over).catch((e) => ({ erro: e }));
  return { r, sent: k.meta.providerCalls() - before, threw };
}

describe("automação: gatilho de mensagem recebida (inline)", () => {
  it("resposta de texto com o cliente escrevendo há 1 h: sai", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    const o = await runSend("message_received", "send_whatsapp_message", text(k));
    expect(o.sent).toBe(1);
  });
  it("mesmo passo, sem mensagem do cliente na janela (espera longa persistida, retomada depois de 25 h): barrado", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 25 });
    const o = await runSend("message_received", "send_whatsapp_message", text(k));
    expect(o.sent).toBe(0);
  });
  it("modelo MARKETING dentro de fluxo de mensagem recebida: barrado mesmo com o cliente na janela", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    const o = await runSend("message_received", "send_whatsapp_template", template(k, "tpl_mkt"));
    expect(o.sent).toBe(0);
  });
});

describe("automação: gatilhos proativos (etapa, etiqueta, manual, tempo, campanha)", () => {
  for (const ev of ["stage_changed", "tag_added", "manual", "conversation_tabulated", "message_sent", "campaign_trigger"]) {
    it(`${ev}: texto é pulado na origem, mesmo com o cliente na janela, e nada sai`, async () => {
      k.world.inbound(k.conv.id, { hoursAgo: 1 });
      const o = await runSend(ev, "send_whatsapp_message", text(k));
      expect(o.sent).toBe(0);
      expect(o.r).toMatchObject({ note: expect.stringContaining("CONTACT_OPTED_OUT") });
    });
  }
  it("modelo MARKETING: pulado, nada sai", async () => {
    const o = await runSend("stage_changed", "send_whatsapp_template", template(k, "tpl_mkt"));
    expect(o.sent).toBe(0);
    expect(o.r).toMatchObject({ note: expect.stringContaining("CONTACT_OPTED_OUT") });
  });
  it("modelo UTILITY: negócio ganho NÃO é vínculo (pulado); mensagem comum do cliente depois do bloqueio também NÃO libera", async () => {
    expect((await runSend("stage_changed", "send_whatsapp_template", template(k, "tpl_util"))).sent).toBe(0);
    k.world.deal({ contactId: k.blocked.id, status: "WON" });
    expect((await runSend("stage_changed", "send_whatsapp_template", template(k, "tpl_util"))).sent).toBe(0);
    k.world.inbound(k.conv.id, { hoursAgo: 1, content: "ok" });
    expect((await runSend("stage_changed", "send_whatsapp_template", template(k, "tpl_util"))).sent).toBe(0);
  });
  it("campanha que aciona automação: UTILITY com vínculo atual também é barrado (envio em massa)", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    const o = await runSend("campaign_trigger", "send_whatsapp_template", template(k, "tpl_util"));
    expect(o.sent).toBe(0);
  });
  it("consulta fora do ar: o passo é retido (contexto parado), nada sai", async () => {
    k.world.w.fail.add("lookup");
    const o = await runSend("stage_changed", "send_whatsapp_template", template(k, "tpl_mkt"));
    expect(o.sent).toBe(0);
    expect(o.r).toMatchObject({ proactiveHeld: true });
  });
});

describe("automação: conversa criada", () => {
  const conv = { id: "cv-novo" };
  it("aberta pelo cliente (há mensagem recebida registrada no banco): reativa, sai", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    inboundIn().add(conv.id);
    const o = await runSend("conversation_created", "send_whatsapp_message", text(k), { conversation: conv });
    expect(o.sent).toBe(1);
  });
  it("aberta por atendente/API/`source` forjado (sem mensagem do cliente): proativa, pulada", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1 }); // contexto de resposta existe em outra conversa; não basta
    const o = await runSend("conversation_created", "send_whatsapp_message", text(k), { conversation: conv, data: { source: "customer" } });
    expect(o.sent).toBe(0);
    expect(o.r).toMatchObject({ note: expect.stringContaining("CONTACT_OPTED_OUT") });
  });
  it("sem conversa conhecida: proativa, pulada", async () => {
    const o = await runSend("conversation_created", "send_whatsapp_message", text(k), { conversation: null });
    expect(o.sent).toBe(0);
  });
});

describe("automação: e-mail", () => {
  const email = (to: string[]) => () => assertOutboundAllowed({ point: "email", destination: { emails: to }, content: { kind: "livre" }, mailbox: "caixa@org.test" });
  beforeEach(() => {
    k.world.w.contacts.find((c) => c.id === k.blocked.id)!.email = "ana@cliente.test";
  });
  it("e-mail ao contato bloqueado (sem 'Para'): pulado na origem", async () => {
    const run = vi.fn(async () => ({ note: "enviado" }));
    const r = await step("stage_changed", "send_email", run);
    expect(run).not.toHaveBeenCalled();
    expect(r).toMatchObject({ note: expect.stringContaining("CONTACT_OPTED_OUT") });
  });
  it("'Para' interno fixo: passa (não é o contato) e não leva o contato no escopo", async () => {
    const run = vi.fn(async () => ({ note: "enviado" }));
    expect(await step("stage_changed", "send_email", run, {}, { to: "vendas@org.test" })).toEqual({ note: "enviado" });
  });
  it("'Para' interno que é igual ao e-mail do contato bloqueado: barrado", async () => {
    const run = vi.fn(async () => ({ note: "enviado" }));
    const r = await step("stage_changed", "send_email", run, {}, { to: "ana@cliente.test" });
    expect(run).not.toHaveBeenCalled();
    expect(r).toMatchObject({ note: expect.stringContaining("CONTACT_OPTED_OUT") });
  });
  it("última etapa do e-mail, por destinatário real: barra o e-mail do contato (qualquer caixa), deixa o interno", async () => {
    await expect(inOrg(email(["ANA@cliente.test"]))).rejects.toMatchObject({ reason: "contact_opted_out" });
    await expect(inOrg(email(["vendas@org.test"]))).resolves.toBeUndefined();
  });
  it("e-mail para o contato bloqueado dentro de resposta (cliente escreveu por e-mail na janela, mesma caixa): sai", async () => {
    k.world.w.emails.push({ id: "e1", organizationId: "org-1", accountEmail: "caixa@org.test", contactId: k.blocked.id, folder: "INBOX", receivedAt: k.world.hoursAgo(1) });
    await expect(inOrg(email(["ana@cliente.test"]))).resolves.toBeUndefined();
  });
  it("e-mail recebido em OUTRA caixa não é contexto de resposta", async () => {
    k.world.w.emails.push({ id: "e1", organizationId: "org-1", accountEmail: "outra@org.test", contactId: k.blocked.id, folder: "INBOX", receivedAt: k.world.hoursAgo(1) });
    await expect(inOrg(email(["ana@cliente.test"]))).rejects.toMatchObject({ reason: "contact_opted_out" });
  });
  it("sem destinatário identificável: retém, não passa em silêncio", async () => {
    await expect(inOrg(email([]))).rejects.toMatchObject({ reason: "read_failed" });
    expect(PHONE).toBeTruthy();
  });
});
