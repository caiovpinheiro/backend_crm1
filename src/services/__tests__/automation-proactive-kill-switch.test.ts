/**
 * Kill switch de envio proativo (E0.1) nos passos de automação: B1 fora de
 * mensagem recebida, execução manual, retomada por tempo, B2 (e-mail), B3
 * (aviso a terceiro) e G1a (grupo). Banco e contexto simulados.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  delete process.env.REDIS_URL;
  process.env.CRM_SKIP_BACKGROUND_SERVERS = "1";
  return {
    killSwitch: null as string | null,
    backoffMax: null as string | null,
    readFails: false,
    getActiveContext: vi.fn(async (): Promise<unknown> => null),
    createContext: vi.fn(async () => ({ id: "ctx-new" })),
    advanceContext: vi.fn(async () => ({})),
  };
});

vi.mock("@/lib/prisma-base", async () => ({
  prismaBase: { contactProactiveOptOut: (await import("@/test-setup/contact-optout-fake")).installOptOutFake(),
    organizationSetting: {
      findFirst: vi.fn(async (a?: { where?: { key?: string } }) => {
        if (h.readFails) throw new Error("db down");
        if (a?.where?.key === "proactive.hold.backoffMaxMinutes") return h.backoffMax === null ? null : { value: h.backoffMax };
        if (a?.where?.key === "proactive.hold.maxDelayMinutes") return null;
        return h.killSwitch === null ? null : { value: h.killSwitch };
      }),
    },
  },
}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/services/automation-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/automation-context")>()),
  getActiveContext: h.getActiveContext,
  createContext: h.createContext,
  advanceContext: h.advanceContext,
}));
vi.mock("@/services/automation-triggers", () => ({ fireTrigger: vi.fn(async () => undefined), notifyDealStageChanged: vi.fn() }));
vi.mock("@/lib/sse-bus", () => ({ sseBus: { publish: vi.fn() } }));

import { AUTOMATION_PROACTIVE_HOLD_MS, runStepWithProactiveGuard } from "@/services/automation-executor";
import {
  currentProactiveSendScope,
  ProactiveSendHeldError,
  withProactiveSendScope,
} from "@/lib/proactive-send-guard";
import { runWithContext } from "@/lib/request-context";
import { getOptOutFake, resetOptOutFake } from "@/test-setup/contact-optout-fake";

const rt = {
  automationId: "auto-1",
  automationName: "Régua",
  contactId: "ct-1",
  event: "stage_changed",
  data: {},
  contact: null,
  deal: null,
  conversation: null,
  contactTagIds: [],
  contactTagNames: [],
  dealTagIds: [],
  dealTagNames: [],
  contactCustomFields: {},
  dealCustomFields: {},
  depth: 0,
};

const inOrg = <T>(fn: () => Promise<T>) =>
  runWithContext({ organizationId: "org-1", userId: "system", isSuperAdmin: false }, fn) as Promise<T>;

function guard(event: string, stepType: string, run: () => Promise<Record<string, unknown>> = vi.fn(async () => ({ note: "enviado" })), contactId: string | null = "ct-1", config?: Record<string, unknown>) {
  return inOrg(() =>
    runStepWithProactiveGuard({
      event,
      step: { id: "step-1", type: stepType },
      rt: { ...rt, contactId: contactId ?? undefined } as never,
      flowVariables: { nome: "Ana" },
      config,
      run,
    }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  resetOptOutFake();
  h.killSwitch = null;
  h.backoffMax = null;
  h.readFails = false;
  h.getActiveContext.mockResolvedValue(null);
});

describe("automação — kill switch de envio proativo", () => {
  it("B1 por etapa, acionado: o passo não roda; o contexto fica parado NESTE passo com timer de 5 min", async () => {
    h.killSwitch = "true";
    const run = vi.fn(async () => ({}));
    const r = await guard("stage_changed", "send_whatsapp_message", run);
    expect(run).not.toHaveBeenCalled();
    expect(r).toMatchObject({ skipRemaining: true, proactiveHeld: true });
    expect(h.createContext).toHaveBeenCalledTimes(1);
    const [automationId, contactId, stepId, timeoutMs, vars] = h.createContext.mock.calls[0] as unknown as [string, string, string, number, Record<string, unknown>];
    expect([automationId, contactId, stepId, timeoutMs]).toEqual(["auto-1", "ct-1", "step-1", AUTOMATION_PROACTIVE_HOLD_MS]);
    expect(vars).toMatchObject({ nome: "Ana", __proactiveHoldStepId: "step-1" });
  });

  it("contexto existente é reaproveitado (advance), não duplicado", async () => {
    h.killSwitch = "true";
    h.getActiveContext.mockResolvedValue({ id: "ctx-1", currentStepId: "step-0", variables: { conversationId: "conv-1" } });
    await guard("deal_created", "send_whatsapp_template");
    expect(h.createContext).not.toHaveBeenCalled();
    expect(h.advanceContext).toHaveBeenCalledWith("ctx-1", "step-1", expect.objectContaining({ conversationId: "conv-1", __proactiveHoldStepId: "step-1" }), AUTOMATION_PROACTIVE_HOLD_MS);
  });

  it("execução manual e campanha que aciona automação: proativas", async () => {
    h.killSwitch = "true";
    for (const ev of ["manual", "campaign_trigger", "message_sent", "conversation_tabulated", "tag_added"]) {
      const run = vi.fn(async () => ({}));
      expect(await guard(ev, "send_whatsapp_message", run)).toMatchObject({ proactiveHeld: true });
      expect(run).not.toHaveBeenCalled();
    }
  });

  it("B1 por mensagem recebida é reativa: roda mesmo acionado, sem escopo e sem ler a chave", async () => {
    h.killSwitch = "true";
    let seen: unknown = "unset";
    const run = vi.fn(async () => {
      seen = currentProactiveSendScope();
      return {};
    });
    await guard("message_received", "send_whatsapp_message", run);
    expect(run).toHaveBeenCalledTimes(1);
    expect(seen).toBeUndefined();
  });

  it("retomada por tempo de automação de mensagem recebida (escopo aberto pelo sweeper): retida", async () => {
    h.killSwitch = "true";
    const run = vi.fn(async () => ({}));
    const r = await withProactiveSendScope("automation", () => guard("message_received", "send_whatsapp_message", run));
    expect(r).toMatchObject({ proactiveHeld: true });
    expect(run).not.toHaveBeenCalled();
  });

  it("B2 e-mail, B3 aviso a terceiro e G1a grupo: retidos mesmo em automação de mensagem recebida", async () => {
    h.killSwitch = "true";
    for (const step of ["send_email", "stakeholder_notify", "send_company_group"]) {
      const run = vi.fn(async () => ({}));
      expect(await guard("message_received", step, run)).toMatchObject({ proactiveHeld: true });
      expect(run).not.toHaveBeenCalled();
    }
  });

  it("leitura da chave falha: retém (falha fechada)", async () => {
    h.readFails = true;
    const run = vi.fn(async () => ({}));
    expect(await guard("stage_changed", "question", run)).toMatchObject({ proactiveHeld: true });
    expect(run).not.toHaveBeenCalled();
  });

  it("liberado: o passo roda no escopo proativo da origem (o provedor relê a chave)", async () => {
    const seen: unknown[] = [];
    for (const [step, origin] of [["send_whatsapp_message", "automation"], ["send_email", "automation_email"], ["stakeholder_notify", "stakeholder_notify"], ["send_company_group", "group_send"]] as const) {
      await guard("stage_changed", step, vi.fn(async () => {
        seen.push(currentProactiveSendScope());
        return {};
      }));
      expect(seen.at(-1)).toMatchObject({ origin, organizationId: "org-1" });
    }
    expect(h.createContext).not.toHaveBeenCalled();
  });

  it("acionado no meio do passo (o provedor recusa): retém em vez de falhar", async () => {
    const run = vi.fn(async () => {
      throw new ProactiveSendHeldError("automation", "stopped");
    });
    expect(await guard("stage_changed", "send_whatsapp_media", run)).toMatchObject({ proactiveHeld: true });
    expect(h.createContext).toHaveBeenCalledTimes(1);
  });

  it("erro comum do passo continua sendo erro (rota de falha da automação)", async () => {
    const boom = new Error("131047");
    await expect(guard("stage_changed", "send_whatsapp_message", vi.fn(async () => { throw boom; }))).rejects.toBe(boom);
  });

  it("sem contato: não há contexto para reter; o passo não sai e o log diz isso", async () => {
    h.killSwitch = "true";
    const run = vi.fn(async () => ({}));
    const r = await guard("deal_created", "send_email", run, null);
    expect(run).not.toHaveBeenCalled();
    expect(r).toMatchObject({ proactiveHeld: true, note: expect.stringContaining("sem contato") });
    expect(h.createContext).not.toHaveBeenCalled();
  });

  it("passo que não fala com ninguém roda normalmente mesmo acionado", async () => {
    h.killSwitch = "true";
    const run = vi.fn(async () => ({}));
    await guard("stage_changed", "move_stage", run);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe("automação — validade da retenção (E0.1, ajuste do dono)", () => {
  const HOUR = 3_600_000;

  it("1ª retenção grava o início; a seguinte do MESMO passo mantém o início", async () => {
    h.killSwitch = "true";
    await guard("stage_changed", "send_whatsapp_message");
    const vars1 = (h.createContext.mock.calls[0] as unknown as unknown[])[4] as Record<string, unknown>;
    expect(typeof vars1.__proactiveHoldSince).toBe("string");

    const since = new Date(Date.now() - 3 * HOUR).toISOString();
    h.getActiveContext.mockResolvedValue({ id: "ctx-1", currentStepId: "step-1", variables: { __proactiveHoldStepId: "step-1", __proactiveHoldSince: since } });
    await guard("stage_changed", "send_whatsapp_message");
    expect((h.advanceContext.mock.calls.at(-1) as unknown as unknown[] | undefined)?.[2]).toMatchObject({ __proactiveHoldSince: since });
  });

  it("retido há mais de 24 h: fluxo encerrado sem envio, marcado como descarte", async () => {
    h.killSwitch = "true";
    h.getActiveContext.mockResolvedValue({
      id: "ctx-1",
      currentStepId: "step-1",
      variables: { conversationId: "c", __proactiveHoldStepId: "step-1", __proactiveHoldSince: new Date(Date.now() - 25 * HOUR).toISOString() },
    });
    const run = vi.fn(async () => ({}));
    const r = await guard("stage_changed", "send_whatsapp_message", run);
    expect(run).not.toHaveBeenCalled();
    expect(r).toMatchObject({ proactiveHeld: true, proactiveExpired: true });
    expect(h.advanceContext).toHaveBeenCalledWith("ctx-1", null, { conversationId: "c" });
  });

  it("início antigo de OUTRO passo não conta: retenção nova", async () => {
    h.killSwitch = "true";
    h.getActiveContext.mockResolvedValue({
      id: "ctx-1",
      currentStepId: "step-0",
      variables: { __proactiveHoldSince: new Date(Date.now() - 25 * HOUR).toISOString() },
    });
    const r = await guard("stage_changed", "send_whatsapp_message");
    expect(r.proactiveExpired).toBeUndefined();
  });
});

describe("automação — backoff da nova leitura do retido (opcional por org)", () => {
  const MIN = 60_000;
  const heldFor = (ms: number) => ({
    id: "ctx-1",
    currentStepId: "step-1",
    variables: { __proactiveHoldStepId: "step-1", __proactiveHoldSince: new Date(Date.now() - ms).toISOString() },
  });
  const lastTimer = () => (h.advanceContext.mock.calls.at(-1) as unknown as unknown[])[3];
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-12-11T12:00:00Z"), toFake: ["Date"] });
    return () => vi.useRealTimers();
  });

  it("padrão sem config: 5 min fixos, por mais tempo que fique retido", async () => {
    h.killSwitch = "true";
    for (const ms of [0, 10 * MIN, 5 * 3_600_000]) {
      h.getActiveContext.mockResolvedValue(ms === 0 ? null : heldFor(ms));
      await guard("stage_changed", "send_whatsapp_message");
    }
    expect((h.createContext.mock.calls[0] as unknown as unknown[])[3]).toBe(AUTOMATION_PROACTIVE_HOLD_MS);
    expect(h.advanceContext.mock.calls.map((c) => (c as unknown as unknown[])[3])).toEqual([AUTOMATION_PROACTIVE_HOLD_MS, AUTOMATION_PROACTIVE_HOLD_MS]);
  });

  it("com teto de 60 min: 1ª retenção 5 min; depois dobra até 60 min", async () => {
    h.killSwitch = "true";
    h.backoffMax = "60";
    await guard("stage_changed", "send_whatsapp_message");
    expect((h.createContext.mock.calls[0] as unknown as unknown[])[3]).toBe(5 * MIN);
    h.getActiveContext.mockResolvedValue(heldFor(20 * MIN));
    await guard("stage_changed", "send_whatsapp_message");
    expect(lastTimer()).toBe(20 * MIN);
    h.getActiveContext.mockResolvedValue(heldFor(10 * 3_600_000));
    await guard("stage_changed", "send_whatsapp_message");
    expect(lastTimer()).toBe(60 * MIN);
  });
});

function runStepWithProactiveGuardWithContact(run: () => Promise<Record<string, unknown>>, config: Record<string, unknown>) {
  return inOrg(() =>
    runStepWithProactiveGuard({
      event: "stage_changed",
      step: { id: "step-1", type: "send_email" },
      rt: { ...rt, contact: { email: "ana@cliente.test", organizationId: "org-1" } } as never,
      flowVariables: {},
      config,
      run,
    }),
  );
}

describe("automação — opt-out gravado no contato", () => {
  const optOut = (org = "org-1", contact = "ct-1") =>
    getOptOutFake().rows.push({
      id: "oo-1", organizationId: org, contactId: contact, active: true, optedOutAt: new Date("2026-12-01T00:00:00Z"),
      source: "ai", channel: "whatsapp", originConversationId: null, actorUserId: null, aiAgentId: null, automationId: null,
      revokedAt: null, revokedSource: null, revokedByUserId: null,
    });

  it("passo proativo com envio é PULADO (o fluxo segue) e o motivo é só um código", async () => {
    optOut();
    for (const [event, step] of [["campaign_trigger", "send_whatsapp_message"], ["stage_changed", "send_whatsapp_message"], ["campaign_trigger", "send_whatsapp_template"], ["stage_changed", "send_email"]] as const) {
      const run = vi.fn(async () => ({}));
      const r = await guard(event, step, run);
      expect(run, `${event}/${step}`).not.toHaveBeenCalled();
      expect(r).toMatchObject({ note: expect.stringContaining("CONTACT_OPTED_OUT") });
      expect(r).not.toMatchObject({ skipRemaining: true });
      expect(r).not.toMatchObject({ proactiveHeld: true });
    }
    expect(h.createContext).not.toHaveBeenCalled();
  });

  it("modelo fora de campanha segue para a última etapa (UTILITY com vínculo pode passar); se ela recusa, o passo é pulado com o código", async () => {
    optOut();
    let seen: unknown = null;
    const run = vi.fn(async () => {
      seen = currentProactiveSendScope();
      return { note: "enviado" };
    });
    expect(await guard("stage_changed", "send_whatsapp_template", run)).toEqual({ note: "enviado" });
    expect(seen).toMatchObject({ origin: "automation", contactId: "ct-1" });
    expect((seen as { massa?: boolean }).massa).toBeUndefined();
    const { OutboundGuardBlockedError } = await import("@/lib/outbound-guard");
    const refused = vi.fn(async () => {
      throw new OutboundGuardBlockedError("contact_opted_out", "automation", "Não enviada (CONTACT_OPTED_OUT).");
    });
    const r = await guard("stage_changed", "send_whatsapp_template", refused);
    expect(refused).toHaveBeenCalled();
    expect(r).toMatchObject({ note: expect.stringContaining("CONTACT_OPTED_OUT") });
    expect(r).not.toMatchObject({ skipRemaining: true });
  });

  it("automação disparada por campanha leva o escopo de envio em massa (sempre comercial)", async () => {
    let seen: unknown = null;
    const run = vi.fn(async () => {
      seen = currentProactiveSendScope();
      return { note: "enviado" };
    });
    await guard("campaign_trigger", "send_whatsapp_message", run, "ct-sem-bloqueio");
    expect(seen).toMatchObject({ origin: "automation", massa: true });
  });

  it("e-mail com 'Para' fixo e interno não é barrado e não leva o contato no escopo; sem 'Para' ou igual ao do contato, é barrado", async () => {
    optOut();
    let seen: unknown = null;
    const internal = vi.fn(async () => {
      seen = currentProactiveSendScope();
      return { note: "enviado" };
    });
    expect(await guard("stage_changed", "send_email", internal, "ct-1", { to: "vendas@empresa.test" })).toEqual({ note: "enviado" });
    expect(seen).toMatchObject({ origin: "automation_email" });
    expect((seen as { contactId?: string }).contactId).toBeUndefined();
    for (const config of [{}, { to: "" }, { to: "{{contact.email}}" }, { to: "vendas@empresa.test, ana@cliente.test" }]) {
      const run = vi.fn(async () => ({}));
      const r = await runStepWithProactiveGuardWithContact(run, config);
      expect(run, JSON.stringify(config)).not.toHaveBeenCalled();
      expect(r).toMatchObject({ note: expect.stringContaining("CONTACT_OPTED_OUT") });
    }
  });

  it("e-mail com 'Para' em variável: decide pelo endereço resolvido (interno passa; o do contato é barrado)", async () => {
    optOut();
    const internal = vi.fn(async () => ({ note: "enviado" }));
    const vars = { vendedor: "vendas@empresa.test", cliente: "ana@cliente.test" };
    expect(await runStepWithProactiveGuardWithContact(internal, { to: "{{vendedor}}", __variables: vars })).toEqual({ note: "enviado" });
    expect(internal).toHaveBeenCalledTimes(1);
    for (const to of ["{{cliente}}", "{{vendedor}}, {{cliente}}"]) {
      const run = vi.fn(async () => ({}));
      const r = await runStepWithProactiveGuardWithContact(run, { to, __variables: vars });
      expect(run, to).not.toHaveBeenCalled();
      expect(r).toMatchObject({ note: expect.stringContaining("CONTACT_OPTED_OUT") });
    }
  });

  it("gatilho de mensagem recebida (reativo) continua enviando: o cliente é atendido", async () => {
    optOut();
    const run = vi.fn(async () => ({ note: "enviado" }));
    expect(await guard("message_received", "send_whatsapp_message", run)).toEqual({ note: "enviado" });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("passo que não fala com o contato (aviso a terceiro, grupo) não é pulado", async () => {
    optOut();
    for (const step of ["stakeholder_notify", "send_company_group"]) {
      const run = vi.fn(async () => ({ note: "ok" }));
      await guard("stage_changed", step, run);
      expect(run).toHaveBeenCalledTimes(1);
    }
  });

  it("o passo que roda leva o contactId no escopo proativo", async () => {
    let seen: unknown = null;
    await guard("stage_changed", "send_whatsapp_message", vi.fn(async () => {
      seen = currentProactiveSendScope();
      return {};
    }));
    expect(seen).toMatchObject({ origin: "automation", contactId: "ct-1" });
  });

  it("outra organização com o mesmo contato: não é pulado", async () => {
    optOut("org-outra");
    const run = vi.fn(async () => ({}));
    await guard("stage_changed", "send_whatsapp_message", run);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("falha ao ler o registro: o passo fica retido (como o kill switch), sem enviar nem pular", async () => {
    optOut();
    getOptOutFake().state.failReads = true;
    const run = vi.fn(async () => ({}));
    expect(await guard("stage_changed", "send_whatsapp_message", run)).toMatchObject({ proactiveHeld: true });
    expect(run).not.toHaveBeenCalled();
  });

  it("contato sem registro: inalterado", async () => {
    const run = vi.fn(async () => ({ note: "enviado" }));
    expect(await guard("stage_changed", "send_whatsapp_message", run)).toEqual({ note: "enviado" });
  });
});
