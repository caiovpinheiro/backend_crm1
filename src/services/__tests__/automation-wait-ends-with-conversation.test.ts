/**
 * Espera de automação vinculada à conversa encerra com a conversa (#422).
 *
 * Chave `automations.staleConversationPolicy`, valor `end` (padrão `consume`).
 * Cobre T1 a T15, T17 e T18 do desenho (seção 5.5) sem Postgres: o banco é um
 * repositório em memória que interpreta o `where` das consultas do hook.
 * T16 (acompanhar/reabrir) e os chamadores ficam em
 * `conversation-close-ends-waits.test.ts`; o SQL real, em
 * `automation-wait-ends.integration.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = {
  id: string;
  organizationId: string;
  automationId: string;
  contactId: string;
  currentStepId: string | null;
  status: string;
  timeoutAt: Date | null;
  variables: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
  automation?: unknown;
};

const h = vi.hoisted(() => {
  delete process.env.REDIS_URL;
  process.env.CRM_SKIP_BACKGROUND_SERVERS = "1";
  return {
    store: [] as unknown[],
    steps: [] as unknown[],
    entryRows: [] as unknown[],
    ctx: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    message: {
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([] as unknown[]),
    },
    conversation: { findFirst: vi.fn(), findMany: vi.fn().mockResolvedValue([] as unknown[]) },
    activityEvent: { findFirst: vi.fn() },
    attendance: vi.fn(),
    continueFromStep: vi.fn().mockResolvedValue(undefined as unknown),
    automationLogCreate: vi.fn().mockResolvedValue({ id: "log-1" }),
    orgPolicy: vi.fn((_key: string, fallback: string) => Promise.resolve(fallback)),
  };
});

vi.mock("@/lib/org-settings", () => ({
  getOrgSettingBool: (_k: string, fallback: boolean) => Promise.resolve(fallback),
  getOrgSettingOrDefault: (key: string, fallback: string) => h.orgPolicy(key, fallback),
}));
vi.mock("@/lib/logger", () => ({
  getLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    automationContext: h.ctx,
    automationStep: {
      findMany: async (a: { where: { id: { in: string[] } } }) =>
        (h.steps as Array<{ id: string }>).filter((s) => a.where.id.in.includes(s.id)),
    },
    message: h.message,
    conversation: h.conversation,
    activityEvent: h.activityEvent,
    automationLog: { create: h.automationLogCreate },
  },
}));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: { automationContext: { findMany: vi.fn() } } }));
vi.mock("@/lib/sse-bus", () => ({ sseBus: { publish: vi.fn() } }));
vi.mock("@/services/attendance-guards", () => ({ getHumanAttendanceForContact: h.attendance }));
vi.mock("@/services/automation-executor", () => ({ continueFromStep: h.continueFromStep }));
vi.mock("@/lib/ai-agents/tabulation-classify-policy", () => ({
  messageHasMedia: () => false,
  isIdleClosingText: () => false,
}));

import { PENDING_END_REASONS } from "@/lib/pending-action";
import { runWithContext } from "@/lib/request-context";
import { aiTurnSkipReason } from "@/services/ai/inbound-turn-gate";
import {
  endConversationWaitsOnClose,
  markArmedAt,
  markCloseHandoff,
  markPausedTtl,
  processIncomingMessage,
  processTimeout,
  resolveStaleConversationPolicy,
  releaseOtherAutomationContexts,
} from "@/services/automation-context";

const ORG = "org-a";
const T_ARM = new Date("2026-12-10T10:00:00Z");
const T_CLOSE = new Date("2026-12-10T10:30:00Z");
const T_AFTER = new Date("2026-12-10T10:45:00Z");
const ISO = (d: Date) => d.toISOString();

type Step = { id: string; type: string; position: number; config: Record<string, unknown> };

const WAIT: Step = {
  id: "w",
  type: "wait_for_reply",
  position: 0,
  config: { receivedGotoStepId: "send" },
};
/** Consome a mensagem e a continuação não fala com o cliente (silêncio legado). */
const WAIT_SILENT = WAIT;
const continuationSilent = () =>
  h.continueFromStep.mockResolvedValueOnce({ executed: ["send"], talked: false });
const MENU: Step = {
  id: "m",
  type: "send_whatsapp_interactive",
  position: 0,
  config: { buttons: [{ id: "b0", title: "Sim", gotoStepId: "send" }], timeoutGotoStepId: "send" },
};
const SEND: Step = { id: "send", type: "send_whatsapp_message", position: 9, config: {} };

function row(step: Step, over: Partial<Row> = {}): Row {
  return {
    id: "ctx-1",
    organizationId: ORG,
    automationId: "auto-A",
    contactId: "contact-1",
    currentStepId: step.id,
    status: "RUNNING",
    timeoutAt: new Date("2026-12-11T10:00:00Z"),
    variables: { conversationId: "conv-1", __armedAt: ISO(T_ARM) },
    createdAt: T_ARM,
    updatedAt: T_ARM,
    ...over,
  };
}

function seed(rows: Row[], steps: Step[]) {
  h.store.length = 0;
  h.store.push(...rows);
  h.steps.length = 0;
  h.steps.push(...steps);
}

const byId = (id: string) => (h.store as Row[]).find((r) => r.id === id)!;

function close(over: Partial<Parameters<typeof endConversationWaitsOnClose>[0]> = {}) {
  return endConversationWaitsOnClose({
    organizationId: ORG,
    conversationId: "conv-1",
    contactId: "contact-1",
    closedAt: T_CLOSE,
    closedBy: "human",
    ...over,
  });
}

function withOrg<T>(fn: () => Promise<T>): Promise<T> {
  return runWithContext({ organizationId: ORG, userId: "u", isSuperAdmin: false }, fn) as Promise<T>;
}

function policy(value: "end" | "consume" | "release") {
  h.orgPolicy.mockImplementation((k: string, f: string) =>
    Promise.resolve(k === "automations.staleConversationPolicy" ? value : f),
  );
}

const waitLogs = () =>
  h.automationLogCreate.mock.calls
    .map((c) => (c[0] as { data: Record<string, unknown> }).data)
    .filter((d) => d.status === "WAIT_ENDED");
const inboundLogs = () =>
  h.automationLogCreate.mock.calls
    .map((c) => (c[0] as { data: Record<string, unknown> }).data)
    .filter((d) => d.status === "INBOUND");

/** Entrada de mensagem: o contato volta, em outra conversa ou na mesma. */
function inbound(text = "oi", opts: Record<string, unknown> = { conversationId: "conv-2" }) {
  const live = (h.store as Row[])
    .filter((r) => r.status === "RUNNING" && r.currentStepId)
    .map((r) => ({
      ...r,
      automation: { id: r.automationId, name: "Fluxo", keepRunningOnAgentReply: false, steps: h.steps },
    }));
  h.ctx.findMany.mockResolvedValueOnce(live);
  return withOrg(() => processIncomingMessage("contact-1", text, opts));
}

beforeEach(() => {
  vi.clearAllMocks();
  h.store.length = 0;
  h.steps.length = 0;
  policy("end");
  // Repositório em memória: o hook filtra por organização, contato e status.
  h.ctx.findMany.mockImplementation(
    async (a: { where: { organizationId?: string; contactId?: string; status?: string } }) =>
      (h.store as Row[]).filter(
        (r) =>
          (!a.where.organizationId || r.organizationId === a.where.organizationId) &&
          (!a.where.contactId || r.contactId === a.where.contactId) &&
          (!a.where.status || r.status === a.where.status) &&
          r.currentStepId !== null,
      ),
  );
  h.ctx.updateMany.mockImplementation(
    async (a: {
      where: { id: string; status?: string; currentStepId?: string | null };
      data: Record<string, unknown>;
    }) => {
      const r = (h.store as Row[]).find(
        (x) =>
          x.id === a.where.id &&
          (!a.where.status || x.status === a.where.status) &&
          (a.where.currentStepId === undefined || x.currentStepId === a.where.currentStepId),
      );
      if (!r) return { count: 0 };
      Object.assign(r, a.data);
      return { count: 1 };
    },
  );
  h.ctx.update.mockImplementation(
    async (a: { where: { id: string }; data: Record<string, unknown> }) => {
      const r = byId(a.where.id);
      if (r) Object.assign(r, a.data);
      return r ?? { id: a.where.id, ...a.data };
    },
  );
  h.ctx.findUnique.mockImplementation(async (a: { where: { id: string } }) => {
    const r = (h.store as Row[]).find((x) => x.id === a.where.id);
    return r ? { ...r, automation: { id: r.automationId, name: "Fluxo", steps: h.steps } } : null;
  });
  h.attendance.mockResolvedValue({
    assignedToId: null,
    assigneeType: null,
    humanAttending: false,
    hasHumanReply: false,
  });
  h.activityEvent.findFirst.mockResolvedValue({ actorType: "AUTOMATION" });
  h.message.findFirst.mockResolvedValue(null);
  h.conversation.findFirst.mockResolvedValue(null);
});

describe("T1 caso da Cruzeiro EaD: espera armada, conversa encerrada, cliente volta em conversa nova", () => {
  it("end, encerrada por pessoa: contexto COMPLETED, WAIT_ENDED/conversation_closed, mensagem não é consumida", async () => {
    seed([row(WAIT)], [WAIT, SEND]);
    const res = await withOrg(() => close({ closedBy: "human" }));
    expect(res).toEqual({ ended: 1, kept: 0 });
    expect(byId("ctx-1")).toMatchObject({ status: "COMPLETED", currentStepId: null, timeoutAt: null });
    expect(waitLogs()).toHaveLength(1);
    expect(waitLogs()[0]).toMatchObject({
      status: "WAIT_ENDED",
      message: "conversation_closed",
      automationId: "auto-A",
      contactId: "contact-1",
      stepId: "w",
      organizationId: ORG,
      payload: { conversationId: "conv-1", closedBy: "human" },
    });
    const out = await inbound("oi", { conversationId: "conv-2" });
    expect(out.handled).toBe(false);
    expect(out.replied).toBe(false);
    expect(h.continueFromStep).not.toHaveBeenCalled();
  });

  it("roteiro do caso real: encerrada por OUTRA automação (finish_conversation), cliente volta: NÃO consome", async () => {
    // A (auto-A) arma wait_for_reply; B (auto-B) encerra a conversa; o cliente volta na conversa 2.
    seed([row(WAIT)], [WAIT, SEND]);
    await withOrg(() => close({ closedBy: "automation", closingAutomationId: "auto-B" }));
    expect(byId("ctx-1").status).toBe("COMPLETED");
    expect(waitLogs()[0]).toMatchObject({
      message: "conversation_closed",
      payload: { conversationId: "conv-1", closedBy: "automation", closingAutomationId: "auto-B" },
    });
    const out = await inbound("oi", { conversationId: "conv-2" });
    expect(out).toMatchObject({ handled: false, replied: false });
    expect(out.keptSilent).toBeUndefined();
    expect(h.continueFromStep).not.toHaveBeenCalled();
  });

  it("consume (padrão): o hook não faz nada e o legado consome em silêncio (kept_silent)", async () => {
    policy("consume");
    seed([row(WAIT_SILENT)], [WAIT_SILENT, SEND]);
    const res = await withOrg(() => close());
    expect(res).toEqual({ ended: 0, kept: 0 });
    expect(byId("ctx-1").status).toBe("RUNNING");
    expect(waitLogs()).toHaveLength(0);
    h.conversation.findFirst.mockResolvedValue({ closedAt: T_CLOSE });
    continuationSilent();
    const out = await inbound("oi", { conversationId: "conv-2" });
    expect(out).toMatchObject({ handled: true, replied: true, outcome: "kept_silent" });
  });

  it("release (#375) também não é tocado pelo hook", async () => {
    policy("release");
    seed([row(WAIT)], [WAIT, SEND]);
    expect(await withOrg(() => close())).toEqual({ ended: 0, kept: 0 });
    expect(byId("ctx-1").status).toBe("RUNNING");
  });
});

describe("T2 automação que encerra não toca a si mesma", () => {
  it("encerramento por finish_conversation da B: A termina, B não é tocada", async () => {
    seed(
      [
        row(WAIT, { id: "ctx-A", automationId: "auto-A" }),
        row({ ...WAIT, id: "w2" }, { id: "ctx-B", automationId: "auto-B" }),
      ],
      [WAIT, { ...WAIT, id: "w2" }, SEND],
    );
    const res = await withOrg(() => close({ closedBy: "automation", closingAutomationId: "auto-B" }));
    expect(res.ended).toBe(1);
    expect(byId("ctx-A").status).toBe("COMPLETED");
    expect(byId("ctx-B").status).toBe("RUNNING");
  });
});

describe("T3 encerramento pela IA com continuação da ponte", () => {
  it("contexto marcado com __closeHandoffConversationId sobrevive", async () => {
    seed([row(WAIT, { variables: { conversationId: "conv-1", __armedAt: ISO(T_ARM) } })], [WAIT, SEND]);
    await withOrg(() => markCloseHandoff("ctx-1", "conv-1"));
    expect(byId("ctx-1").variables).toMatchObject({ __closeHandoffConversationId: "conv-1" });
    const res = await withOrg(() => close({ closedBy: "ai" }));
    expect(res).toEqual({ ended: 0, kept: 0 });
    expect(byId("ctx-1").status).toBe("RUNNING");
  });

  it("sem a marca, o encerramento da IA termina a espera", async () => {
    seed([row(WAIT)], [WAIT, SEND]);
    await withOrg(() => close({ closedBy: "ai" }));
    expect(byId("ctx-1").status).toBe("COMPLETED");
    expect(waitLogs()[0]).toMatchObject({ payload: { closedBy: "ai" } });
  });
});

describe("T4 e T5 encerramento em massa, freio de rajada, ticket sem resposta", () => {
  it("vários encerramentos do mesmo contato: cada conversa termina só as suas esperas", async () => {
    seed(
      [
        row(WAIT, { id: "ctx-1", variables: { conversationId: "conv-1", __armedAt: ISO(T_ARM) } }),
        row(WAIT, {
          id: "ctx-2",
          automationId: "auto-C",
          variables: { conversationId: "conv-9", __armedAt: ISO(T_ARM) },
        }),
      ],
      [WAIT, SEND],
    );
    await withOrg(() => close({ conversationId: "conv-1", closedBy: "rule" }));
    expect(byId("ctx-1").status).toBe("COMPLETED");
    expect(byId("ctx-2").status).toBe("RUNNING");
    await withOrg(() => close({ conversationId: "conv-9", closedBy: "rule" }));
    expect(byId("ctx-2").status).toBe("COMPLETED");
    expect(waitLogs().map((l) => (l.payload as { closedBy: string }).closedBy)).toEqual(["rule", "rule"]);
  });

  it("soltura legada (ticket de disparo sem resposta, finish_conversation) com consume/release: idêntica à de hoje", async () => {
    policy("consume");
    seed(
      [
        row(WAIT, { id: "ctx-X", automationId: "auto-X" }),
        row(WAIT, { id: "ctx-Y", automationId: "auto-Y", variables: { conversationId: "conv-7" } }),
      ],
      [WAIT, SEND],
    );
    const n = await withOrg(() =>
      releaseOtherAutomationContexts({
        contactId: "contact-1",
        conversationId: "conv-1",
        skipEndPolicy: true,
      }),
    );
    expect(n).toBe(1);
    expect(byId("ctx-X").status).toBe("COMPLETED");
    expect(byId("ctx-Y").status).toBe("RUNNING");
  });

  it("soltura legada com end: só o menu mantido pelo hook (__linkClosedAt) fica de fora", async () => {
    policy("end");
    seed(
      [row(MENU, { id: "ctx-M", automationId: "auto-X", variables: { conversationId: "conv-1", __linkClosedAt: ISO(T_CLOSE) } })],
      [MENU, SEND],
    );
    const n = await withOrg(() =>
      releaseOtherAutomationContexts({ contactId: "contact-1", skipEndPolicy: true }),
    );
    expect(n).toBe(0);
    expect(byId("ctx-M").status).toBe("RUNNING");
  });

  it("soltura legada com end: espera sem conversationId, de outra conversa e armada depois do encerramento continuam soltas", async () => {
    policy("end");
    seed(
      [
        row(WAIT, { id: "ctx-A", automationId: "auto-A" }),
        row(WAIT, { id: "ctx-B", automationId: "auto-B", variables: { conversationId: "conv-1", __armedAt: ISO(T_AFTER) } }),
        row(MENU, { id: "ctx-C", automationId: "auto-C", variables: { conversationId: "conv-1" } }),
      ],
      [WAIT, MENU, SEND],
    );
    const n = await withOrg(() =>
      releaseOtherAutomationContexts({
        contactId: "contact-1",
        conversationId: "conv-1",
        skipEndPolicy: true,
      }),
    );
    expect(n).toBe(3);
    expect(byId("ctx-A").status).toBe("COMPLETED");
    expect(byId("ctx-B").status).toBe("COMPLETED");
    expect(byId("ctx-C").status).toBe("COMPLETED");
  });
});

describe("T6 espera armada depois do encerramento sobrevive", () => {
  it("armada pelo gatilho de encerramento (__armedAt > closedAt): hook não toca e consome na conversa nova, com consume e com end", async () => {
    for (const p of ["consume", "end"] as const) {
      policy(p);
      seed(
        [row(WAIT, { variables: { conversationId: "conv-1", __armedAt: ISO(T_AFTER) }, updatedAt: T_AFTER })],
        [WAIT, SEND],
      );
      const res = await withOrg(() => close());
      expect(res).toEqual({ ended: 0, kept: 0 });
      expect(byId("ctx-1").status).toBe("RUNNING");
      h.conversation.findFirst.mockResolvedValue({ closedAt: T_CLOSE });
      h.ctx.update.mockImplementation(async (a: { where: { id: string }; data: Record<string, unknown> }) => ({
        ...byId(a.where.id),
        ...a.data,
      }));
      const out = await inbound("resposta da pesquisa", { conversationId: "conv-2" });
      expect(out).toMatchObject({ handled: true, replied: true });
      expect(h.continueFromStep).toHaveBeenCalled();
      h.continueFromStep.mockClear();
    }
  });
});

describe("T7 menu armado antes do encerramento, com end", () => {
  it("o hook mantém o menu e grava __linkClosedAt, sem log", async () => {
    seed([row(MENU)], [MENU, SEND]);
    const res = await withOrg(() => close());
    expect(res).toEqual({ ended: 0, kept: 1 });
    expect(byId("ctx-1")).toMatchObject({ status: "RUNNING", currentStepId: "m" });
    expect(byId("ctx-1").variables.__linkClosedAt).toBe(ISO(T_CLOSE));
    expect(waitLogs()).toHaveLength(0);
  });

  it("texto na conversa nova é devolvido e o menu continua armado", async () => {
    seed([row(MENU)], [MENU, SEND]);
    await withOrg(() => close());
    h.conversation.findFirst.mockResolvedValue({ closedAt: T_CLOSE });
    const out = await inbound("oi", { conversationId: "conv-2" });
    expect(out.handled).toBe(false);
    expect(out.outcome).toBe("released_silent");
    expect(byId("ctx-1")).toMatchObject({ status: "RUNNING", currentStepId: "m" });
    expect(h.continueFromStep).not.toHaveBeenCalled();
    expect(inboundLogs()[0]).toMatchObject({ message: "released_silent", stepType: "send_whatsapp_interactive" });
  });

  it("clique na conversa nova consome e segue o fluxo", async () => {
    seed([row(MENU)], [MENU, SEND]);
    await withOrg(() => close());
    h.ctx.update.mockImplementation(async (a: { where: { id: string }; data: Record<string, unknown> }) => ({
      ...byId(a.where.id),
      ...a.data,
    }));
    const out = await inbound("Sim", { conversationId: "conv-2", interactiveId: "b0" });
    expect(out.handled).toBe(true);
    expect(h.continueFromStep).toHaveBeenCalled();
  });

  it("clique e depois submenu vence: as marcas do encerramento não seguem adiante (N1)", async () => {
    seed([row(MENU)], [MENU, SEND]);
    await withOrg(() => close());
    expect(byId("ctx-1").variables.__linkClosedAt).toBe(ISO(T_CLOSE));
    h.ctx.update.mockImplementation(async (a: { where: { id: string }; data: Record<string, unknown> }) => ({
      ...byId(a.where.id),
      ...a.data,
    }));
    await inbound("Sim", { conversationId: "conv-2", interactiveId: "b0" });
    expect(h.continueFromStep).toHaveBeenCalled();
    const passed = JSON.stringify(h.continueFromStep.mock.calls);
    expect(passed).not.toContain("__linkClosedAt");
    expect(passed).not.toContain("__closeHandoffConversationId");
    // O submenu armado depois (markArmedAt) nasce sem as marcas e segue o ramo no prazo.
    const next = markArmedAt({ conversationId: "conv-2" }, T_ARM);
    expect(next).not.toHaveProperty("__linkClosedAt");
    seed(
      [row(MENU, { timeoutAt: new Date(Date.now() - 1_000), variables: next })],
      [MENU, SEND],
    );
    h.continueFromStep.mockClear();
    await withOrg(() => processTimeout("ctx-1"));
    expect(waitLogs()).toHaveLength(0);
  });

  it("lista, formulário e modelo com botão roteado também ficam; modelo sem botão termina", async () => {
    const list: Step = { id: "l", type: "send_whatsapp_list", position: 0, config: {} };
    const flow: Step = { id: "f", type: "send_whatsapp_flow", position: 0, config: {} };
    const tplBtn: Step = {
      id: "t1",
      type: "send_whatsapp_template",
      position: 0,
      config: { buttons: [{ id: "b", title: "Ok", gotoStepId: "send" }] },
    };
    const tplPlain: Step = { id: "t2", type: "send_whatsapp_template", position: 0, config: { buttons: [{ id: "b", title: "Ok" }] } };
    seed(
      [list, flow, tplBtn, tplPlain].map((s, i) =>
        row(s, { id: `ctx-${s.id}`, automationId: `auto-${i}` }),
      ),
      [list, flow, tplBtn, tplPlain, SEND],
    );
    const res = await withOrg(() => close());
    expect(res).toEqual({ ended: 1, kept: 3 });
    expect(byId("ctx-t2").status).toBe("COMPLETED");
    expect(byId("ctx-l").status).toBe("RUNNING");
  });

  it("os passos de texto (espera, documento, pergunta, mensagem com prazo) terminam", async () => {
    const doc: Step = { id: "d", type: "wait_for_document", position: 0, config: {} };
    const q: Step = { id: "q", type: "question", position: 0, config: {} };
    const msg: Step = { id: "s", type: "send_whatsapp_message", position: 0, config: {} };
    seed(
      [WAIT, doc, q, msg].map((s, i) => row(s, { id: `ctx-${s.id}`, automationId: `auto-${i}` })),
      [WAIT, doc, q, msg, SEND],
    );
    const res = await withOrg(() => close());
    expect(res).toEqual({ ended: 4, kept: 0 });
  });

  it("mensagem simples sem prazo é execução no ar: não é tocada", async () => {
    const msg: Step = { id: "s", type: "send_whatsapp_message", position: 0, config: {} };
    seed([row(msg, { timeoutAt: null })], [msg]);
    expect(await withOrg(() => close())).toEqual({ ended: 0, kept: 0 });
    expect(byId("ctx-1").status).toBe("RUNNING");
  });
});

describe("T8 passo com consume numa organização em end", () => {
  it("sobrevive ao hook e consome a mensagem da conversa nova", async () => {
    policy("end");
    const waitContact: Step = { ...WAIT, config: { ...WAIT.config, staleConversationPolicy: "consume" } };
    seed([row(waitContact)], [waitContact, SEND]);
    expect(await resolveStaleConversationPolicy(waitContact.config, waitContact.type)).toBe("consume");
    const res = await withOrg(() => close());
    expect(res).toEqual({ ended: 0, kept: 0 });
    expect(byId("ctx-1").status).toBe("RUNNING");
    h.conversation.findFirst.mockResolvedValue({ closedAt: T_CLOSE });
    h.ctx.update.mockImplementation(async (a: { where: { id: string }; data: Record<string, unknown> }) => ({
      ...byId(a.where.id),
      ...a.data,
    }));
    const out = await inbound("oi", { conversationId: "conv-2" });
    expect(out).toMatchObject({ handled: true, replied: true });
  });

  it("o passo com end vale mesmo com a organização em consume", async () => {
    policy("consume");
    const waitEnd: Step = { ...WAIT, config: { ...WAIT.config, staleConversationPolicy: "end" } };
    seed([row(waitEnd)], [waitEnd, SEND]);
    expect((await withOrg(() => close())).ended).toBe(1);
  });
});

describe("T9 closing_protocol", () => {
  it("igual a hoje: nem o hook nem a guarda da entrada tocam", async () => {
    const cp: Step = { id: "cp", type: "closing_protocol", position: 0, config: {} };
    seed([row(cp)], [cp, SEND]);
    expect(await withOrg(() => close())).toEqual({ ended: 0, kept: 0 });
    expect(byId("ctx-1").status).toBe("RUNNING");
    expect(await resolveStaleConversationPolicy({}, "closing_protocol")).toBe("consume");
    h.conversation.findFirst.mockResolvedValue({ closedAt: T_CLOSE });
    const out = await inbound("obrigado", { conversationId: "conv-2" });
    expect(out.outcome).not.toBe("released_stale");
  });
});

describe("T10 entrada entre o update e o hook", () => {
  it("a guarda encerra e devolve a mensagem, qualquer que seja quem encerrou", async () => {
    for (const actorType of ["HUMAN", "AUTOMATION", "AI", "SYSTEM"]) {
      seed([row(WAIT)], [WAIT, SEND]);
      h.conversation.findFirst.mockResolvedValue({ closedAt: T_CLOSE });
      h.activityEvent.findFirst.mockResolvedValue({ actorType });
      // robô falou depois do encerramento: para `release` consumiria, para `end` não.
      h.message.findFirst.mockResolvedValue({ id: "m-bot" });
      h.ctx.update.mockImplementation(async (a: { where: { id: string }; data: Record<string, unknown> }) => {
        Object.assign(byId(a.where.id), a.data);
        return byId(a.where.id);
      });
      const out = await inbound("oi", { conversationId: "conv-2" });
      expect(out).toMatchObject({ handled: false, replied: false, outcome: "released_stale" });
      expect(byId("ctx-1").status).toBe("COMPLETED");
      expect(waitLogs()[waitLogs().length - 1]).toMatchObject({ message: "stale_on_inbound" });
      expect(h.continueFromStep).not.toHaveBeenCalled();
      h.automationLogCreate.mockClear();
    }
  });

  it("mesma conversa reaberta: consome, sem ler a conversa vinculada", async () => {
    seed([row(WAIT)], [WAIT, SEND]);
    h.ctx.update.mockImplementation(async (a: { where: { id: string }; data: Record<string, unknown> }) => ({
      ...byId(a.where.id),
      ...a.data,
    }));
    const out = await inbound("oi", { conversationId: "conv-1" });
    expect(out).toMatchObject({ handled: true, replied: true });
    expect(h.conversation.findFirst).not.toHaveBeenCalled();
  });
});

describe("T11 e T15 hora do arme", () => {
  it("T11: __armedAt posterior ao closedAt não é tocado", async () => {
    seed([row(WAIT, { variables: { conversationId: "conv-1", __armedAt: ISO(T_AFTER) } })], [WAIT, SEND]);
    expect(await withOrg(() => close())).toEqual({ ended: 0, kept: 0 });
  });

  it("T11: __armedAt igual ao closedAt ainda termina (armada até o encerramento)", async () => {
    seed([row(WAIT, { variables: { conversationId: "conv-1", __armedAt: ISO(T_CLOSE) } })], [WAIT, SEND]);
    expect((await withOrg(() => close())).ended).toBe(1);
  });

  it("T15: contexto antigo sem __armedAt usa updatedAt", async () => {
    seed(
      [
        row(WAIT, { id: "ctx-old", variables: { conversationId: "conv-1" }, updatedAt: T_ARM }),
        row(WAIT, {
          id: "ctx-new",
          automationId: "auto-N",
          variables: { conversationId: "conv-1" },
          updatedAt: T_AFTER,
        }),
      ],
      [WAIT, SEND],
    );
    expect((await withOrg(() => close())).ended).toBe(1);
    expect(byId("ctx-old").status).toBe("COMPLETED");
    expect(byId("ctx-new").status).toBe("RUNNING");
  });

  it("markArmedAt grava a hora em ISO e não muda as outras variáveis", () => {
    const vars = markArmedAt({ a: 1 }, T_ARM);
    expect(vars).toEqual({ a: 1, __armedAt: ISO(T_ARM) });
  });

  it("markArmedAt limpa só a marca de menu mantido; a do encerramento pela IA fica", () => {
    const vars = markArmedAt(
      { a: 1, __linkClosedAt: ISO(T_CLOSE), __closeHandoffConversationId: "conv-1" },
      T_ARM,
    );
    expect(vars).toEqual({
      a: 1,
      __armedAt: ISO(T_ARM),
      __closeHandoffConversationId: "conv-1",
      __closeHandoffArmed: true,
    });
  });

  it("markArmedAt: segundo arme depois da marca apaga a marca do encerramento", () => {
    const first = markArmedAt({ __closeHandoffConversationId: "conv-1" }, T_ARM);
    expect(first.__closeHandoffArmed).toBe(true);
    const second = markArmedAt(first, T_AFTER);
    expect(second).toEqual({ __armedAt: ISO(T_AFTER) });
  });
});

describe("IA encerra com continuação que arma nova espera (estado gravado, encadeado)", () => {
  const T_CONT = new Date("2026-12-10T10:29:00Z");
  const MENU_T: Step = {
    ...MENU,
    config: { ...MENU.config, timeoutMs: 60_000 },
  };
  /** Imita persistPausedContext: lê o banco e grava markArmedAt(markPausedTtl(...)). */
  function executorArm(stepId: string, timeoutMs: number) {
    const r = byId("ctx-1");
    r.variables = markArmedAt(markPausedTtl({ ...r.variables }, stepId, timeoutMs), T_CONT);
    r.currentStepId = stepId;
  }

  it("espera de texto: o hook não encerra, o cliente responde no ticket novo (conv-2) e segue o fluxo", async () => {
    seed([row(WAIT)], [WAIT, SEND]);
    await withOrg(() => markCloseHandoff("ctx-1", "conv-1"));
    executorArm("w", 60_000);
    const res = await withOrg(() => close({ closedBy: "ai" }));
    expect(res).toEqual({ ended: 0, kept: 0 });
    expect(byId("ctx-1").status).toBe("RUNNING");
    expect(byId("ctx-1").variables).not.toHaveProperty("__linkClosedAt");
    expect(waitLogs()).toHaveLength(0);
    h.conversation.findFirst.mockResolvedValue({ closedAt: T_CLOSE });
    continuationSilent();
    const out = await inbound("oi", { conversationId: "conv-2" });
    expect(out.handled).toBe(true);
    expect(h.continueFromStep).toHaveBeenCalled();
    expect(byId("ctx-1").status).not.toBe("COMPLETED");
    expect(waitLogs()).toHaveLength(0);
    // a marca morre na primeira resposta consumida
    expect(byId("ctx-1").variables).not.toHaveProperty("__closeHandoffConversationId");
    expect(byId("ctx-1").variables).not.toHaveProperty("__closeHandoffArmed");
  });

  it("menu armado pela continuação: texto e clique em conv-2 seguem o fluxo", async () => {
    seed([row(WAIT)], [WAIT, MENU_T, SEND]);
    await withOrg(() => markCloseHandoff("ctx-1", "conv-1"));
    executorArm("m", 60_000);
    await withOrg(() => close({ closedBy: "ai" }));
    h.conversation.findFirst.mockResolvedValue({ closedAt: T_CLOSE });
    const click = await inbound("Sim", { conversationId: "conv-2", interactiveId: "b0" });
    expect(click.handled).toBe(true);
    expect(waitLogs()).toHaveLength(0);
    expect(byId("ctx-1").variables).not.toHaveProperty("__closeHandoffConversationId");
  });

  it("menu armado pela continuação: texto livre em conv-2 não encerra a espera", async () => {
    seed([row(WAIT)], [WAIT, MENU_T, SEND]);
    await withOrg(() => markCloseHandoff("ctx-1", "conv-1"));
    executorArm("m", 60_000);
    await withOrg(() => close({ closedBy: "ai" }));
    h.conversation.findFirst.mockResolvedValue({ closedAt: T_CLOSE });
    await inbound("oi", { conversationId: "conv-2" });
    expect(waitLogs()).toHaveLength(0);
    expect(inboundLogs().map((l) => l.message)).not.toContain("released_stale");
    expect(byId("ctx-1").status).not.toBe("COMPLETED");
  });

  it("espera de texto armada ANTES de um encerramento comum (sem continuação) ainda termina com a conversa", async () => {
    seed([row(WAIT)], [WAIT, SEND]);
    const res = await withOrg(() => close({ closedBy: "human" }));
    expect(res.ended).toBe(1);
    expect(byId("ctx-1").status).toBe("COMPLETED");
  });

  it("sem continuação a resposta em conv-2 a uma espera velha segue devolvida (released_stale)", async () => {
    seed([row(WAIT)], [WAIT, SEND]);
    h.conversation.findFirst.mockResolvedValue({ closedAt: T_CLOSE });
    const out = await inbound("oi", { conversationId: "conv-2" });
    expect(out.handled).toBe(false);
    expect(byId("ctx-1").status).toBe("COMPLETED");
    expect(waitLogs()).toHaveLength(1);
  });

  it("a marca não protege para sempre: rearme sem encerramento a apaga e o encerramento comum seguinte termina a espera", async () => {
    seed([row(WAIT)], [WAIT, { ...WAIT, id: "w2", config: {} }, SEND]);
    await withOrg(() => markCloseHandoff("ctx-1", "conv-1"));
    executorArm("w", 60_000); // espera da continuação
    executorArm("w2", 60_000); // rearme (prazo venceu e o ramo armou outra espera) sem encerramento
    expect(byId("ctx-1").variables).not.toHaveProperty("__closeHandoffConversationId");
    const res = await withOrg(() => close({ closedBy: "human", closedAt: new Date(T_CONT.getTime() + 1000) }));
    expect(res.ended).toBe(1);
    expect(byId("ctx-1").status).toBe("COMPLETED");
  });

  it("menu: o hook não marca __linkClosedAt e o prazo segue o ramo 'sem resposta'", async () => {
    seed([row(WAIT)], [WAIT, MENU_T, SEND]);
    await withOrg(() => markCloseHandoff("ctx-1", "conv-1"));
    executorArm("m", 60_000);
    const res = await withOrg(() => close({ closedBy: "ai" }));
    expect(res).toEqual({ ended: 0, kept: 0 });
    expect(byId("ctx-1").variables).not.toHaveProperty("__linkClosedAt");
    byId("ctx-1").timeoutAt = new Date(Date.now() - 1000);
    await withOrg(() => processTimeout("ctx-1"));
    expect(waitLogs()).toHaveLength(0);
    expect(h.continueFromStep).toHaveBeenCalled();
    expect(h.continueFromStep.mock.calls[0]![2]).toBe("send");
  });
});

describe("T12 menu mantido vence depois do encerramento", () => {
  it("não envia, não segue o ramo 'sem resposta' e grava conversation_closed_timeout", async () => {
    seed(
      [
        row(MENU, {
          timeoutAt: new Date(Date.now() - 1_000),
          variables: { conversationId: "conv-1", __armedAt: ISO(T_ARM), __linkClosedAt: ISO(T_CLOSE) },
        }),
      ],
      [MENU, SEND],
    );
    await withOrg(() => processTimeout("ctx-1"));
    expect(h.continueFromStep).not.toHaveBeenCalled();
    expect(byId("ctx-1")).toMatchObject({ status: "COMPLETED", currentStepId: null });
    expect(waitLogs()).toHaveLength(1);
    expect(waitLogs()[0]).toMatchObject({
      message: "conversation_closed_timeout",
      stepId: "m",
      payload: { conversationId: "conv-1" },
    });
  });

  it("menu sem __linkClosedAt segue o ramo de timeout como hoje", async () => {
    seed([row(MENU, { timeoutAt: new Date(Date.now() - 1_000) })], [MENU, SEND]);
    await withOrg(() => processTimeout("ctx-1"));
    expect(waitLogs()).toHaveLength(0);
  });
});

describe("T13 idempotência e isolamento entre organizações", () => {
  it("hook duas vezes (ou em duas réplicas): um log", async () => {
    seed([row(WAIT)], [WAIT, SEND]);
    const [a, b] = await withOrg(() => Promise.all([close(), close()]));
    expect(a.ended + b.ended).toBe(1);
    await withOrg(() => close());
    expect(waitLogs()).toHaveLength(1);
  });

  it("duas réplicas lendo antes da baixa: só a que ganha a baixa condicional grava", async () => {
    seed([row(WAIT)], [WAIT, SEND]);
    // Ambas leem o contexto RUNNING; a baixa condicional (status + passo) só vale uma vez.
    const snapshot = (h.store as Row[]).map((r) => ({ ...r }));
    h.ctx.findMany.mockResolvedValue(snapshot);
    const [a, b] = await withOrg(() => Promise.all([close(), close()]));
    expect(a.ended + b.ended).toBe(1);
    expect(waitLogs()).toHaveLength(1);
  });

  it("contexto do mesmo contato em outra organização nunca é tocado", async () => {
    seed([row(WAIT, { id: "ctx-b", organizationId: "org-b" })], [WAIT, SEND]);
    // Mesmo que a consulta devolva a linha (defesa), a organização do contexto manda.
    h.ctx.findMany.mockResolvedValue(h.store);
    expect(await withOrg(() => close())).toEqual({ ended: 0, kept: 0 });
    expect(byId("ctx-b").status).toBe("RUNNING");
  });

  it("a consulta do hook leva organizationId, contato, status e o caminho da conversa", async () => {
    seed([row(WAIT)], [WAIT, SEND]);
    await withOrg(() => close());
    expect(h.ctx.findMany.mock.calls[0]![0].where).toMatchObject({
      organizationId: ORG,
      contactId: "contact-1",
      status: "RUNNING",
      OR: [
        { variables: { path: ["conversationId"], equals: "conv-1" } },
        { variables: { path: ["__waitConversationId"], equals: "conv-1" } },
      ],
    });
  });
});

describe("T14 sem conversationId nas variáveis", () => {
  it("não é tocado", async () => {
    seed([row(WAIT, { variables: { __armedAt: ISO(T_ARM) } })], [WAIT, SEND]);
    expect(await withOrg(() => close())).toEqual({ ended: 0, kept: 0 });
    expect(byId("ctx-1").status).toBe("RUNNING");
  });

  it("vinculado a outra conversa: não é tocado", async () => {
    seed([row(WAIT, { variables: { conversationId: "conv-9", __armedAt: ISO(T_ARM) } })], [WAIT, SEND]);
    expect(await withOrg(() => close())).toEqual({ ended: 0, kept: 0 });
  });
});

describe("T17 privacidade do log", () => {
  it("só ids e códigos: chaves do payload fixas, motivo do catálogo, sem texto", async () => {
    seed([row(WAIT)], [WAIT, SEND]);
    await withOrg(() => close({ closedBy: "automation", closingAutomationId: "auto-B" }));
    const l = waitLogs()[0]!;
    expect(Object.keys(l.payload as object).sort()).toEqual(["closedBy", "closingAutomationId", "conversationId"]);
    expect(Object.keys(l).sort()).toEqual(
      ["automationId", "contactId", "message", "organizationId", "payload", "status", "stepId", "stepType"].sort(),
    );
    expect(PENDING_END_REASONS).toContain(l.message);
    for (const v of Object.values(l.payload as Record<string, unknown>)) expect(typeof v).toBe("string");
  });
});

describe("T18 sem automation_consumed_silent com end", () => {
  it("end: o caso T1 deixa a IA e a distribuição seguirem; consume gera o skip silencioso", async () => {
    seed([row(WAIT)], [WAIT, SEND]);
    await withOrg(() => close());
    const withEnd = await inbound("oi", { conversationId: "conv-2" });
    expect(
      aiTurnSkipReason({
        hasText: true,
        automationReplied: withEnd.replied,
        automationKeptSilent: withEnd.keptSilent,
      }),
    ).toBeNull();

    policy("consume");
    seed([row(WAIT_SILENT)], [WAIT_SILENT, SEND]);
    h.conversation.findFirst.mockResolvedValue({ closedAt: T_CLOSE });
    h.ctx.update.mockImplementation(async (a: { where: { id: string }; data: Record<string, unknown> }) => ({
      ...byId(a.where.id),
      ...a.data,
    }));
    continuationSilent();
    const legacy = await inbound("oi", { conversationId: "conv-2" });
    expect(
      aiTurnSkipReason({
        hasText: true,
        automationReplied: legacy.replied,
        automationKeptSilent: legacy.keptSilent,
      }),
    ).toBe("automation_consumed_silent");
  });
});

describe("outros contextos e leitores de status", () => {
  it("o hook falhando não lança", async () => {
    h.ctx.findMany.mockRejectedValueOnce(new Error("db down"));
    await expect(withOrg(() => close())).resolves.toEqual({ ended: 0, kept: 0 });
  });

  it("contexto retido pelo kill switch no passo não é tocado", async () => {
    seed(
      [row(WAIT, { variables: { conversationId: "conv-1", __armedAt: ISO(T_ARM), __proactiveHoldStepId: "w" } })],
      [WAIT, SEND],
    );
    const { PROACTIVE_HOLD_VAR } = await import("@/services/automation-context");
    byId("ctx-1").variables[PROACTIVE_HOLD_VAR] = "w";
    expect(await withOrg(() => close())).toEqual({ ended: 0, kept: 0 });
  });

  it("passo retido pelo teto da trava de envio não é tocado", async () => {
    seed(
      [row(WAIT, { variables: { conversationId: "conv-1", __armedAt: ISO(T_ARM), __guardCapHoldStepId: "w" } })],
      [WAIT, SEND],
    );
    expect(await withOrg(() => close())).toEqual({ ended: 0, kept: 0 });
    expect(byId("ctx-1").status).toBe("RUNNING");
  });

  it("WAIT_ENDED não entra como erro nem como sucesso nas leituras por status", async () => {
    const { WAIT_ENDED_LOG_STATUS } = await import("@/lib/automation-route-log");
    expect(WAIT_ENDED_LOG_STATUS).toBe("WAIT_ENDED");
    // stats/route.ts: SUCCESS, FAILED/FAILED_HANDLED e SKIPPED são os únicos que somam; o resto só aparece em `trigger`.
    const stats = await import("node:fs").then((fs) =>
      fs.readFileSync("src/app/api/automations/[id]/stats/route.ts", "utf8"),
    );
    expect(stats).toContain('row.status === "SUCCESS"');
    expect(stats).toContain('row.status === "FAILED" || row.status === "FAILED_HANDLED"');
    expect(stats).not.toContain("WAIT_ENDED");
    const services = await import("node:fs").then((fs) => fs.readFileSync("src/services/automations.ts", "utf8"));
    expect(services).not.toContain("WAIT_ENDED");
  });
});

describe("pergunta enviada em outro ticket (número da última mensagem do cliente)", () => {
  // O fluxo nasceu em conv-1; a pergunta saiu, e o cliente responde, em conv-2.
  const VARS = { conversationId: "conv-1", __waitConversationId: "conv-2", __armedAt: ISO(T_ARM) };
  const closedConv = (id: string) =>
    h.conversation.findFirst.mockImplementation(async (a: { where: { id: string } }) =>
      a.where.id === id ? { closedAt: T_CLOSE } : { closedAt: null },
    );

  it("encerrar o ticket de origem não termina a espera e a resposta segue o fluxo", async () => {
    seed([row(WAIT, { variables: { ...VARS } })], [WAIT, SEND]);
    closedConv("conv-1");
    expect(await withOrg(() => close())).toEqual({ ended: 0, kept: 0 });
    const out = await inbound("oi", { conversationId: "conv-2" });
    expect(out.consumed).toBe(true);
    expect(h.continueFromStep).toHaveBeenCalled();
    expect(waitLogs()).toHaveLength(0);
    expect(byId("ctx-1").variables).not.toHaveProperty("__waitConversationId");
  });

  it("encerrar o ticket da pergunta termina a espera", async () => {
    seed([row(WAIT, { variables: { ...VARS } })], [WAIT, SEND]);
    expect(await withOrg(() => close({ conversationId: "conv-2" }))).toEqual({ ended: 1, kept: 0 });
    expect(waitLogs()[0]).toMatchObject({ payload: { conversationId: "conv-2" } });
  });

  it("guarda da entrada: ticket da pergunta encerrado devolve a mensagem, mesmo chegando no ticket de origem", async () => {
    closedConv("conv-2");
    for (const conversationId of ["conv-1", "conv-3"]) {
      seed([row(WAIT, { variables: { ...VARS } })], [WAIT, SEND]);
      expect((await inbound("oi", { conversationId })).handled).toBe(false);
    }
    expect(h.continueFromStep).not.toHaveBeenCalled();
  });

  it("release continua olhando só a conversa de origem", async () => {
    policy("release");
    seed([row(WAIT, { variables: { ...VARS } })], [WAIT, SEND]);
    closedConv("conv-2");
    expect((await inbound("oi", { conversationId: "conv-1" })).consumed).toBe(true);
    expect(h.conversation.findFirst).not.toHaveBeenCalled();
  });
});
