/**
 * Espera de automação que consome a mensagem do cliente sem falar:
 * política `silentReplyPolicy` ("release" devolve a mensagem ao webhook,
 * "keep" é o legado) e `staleConversationPolicy` (espera de conversa
 * encerrada depois de armada). Sem Postgres/Redis.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  delete process.env.REDIS_URL;
  process.env.CRM_SKIP_BACKGROUND_SERVERS = "1";
  return {
    ctx: {
      findFirst: vi.fn(),
      findMany: vi.fn().mockResolvedValue([] as unknown[]),
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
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

import { runWithContext } from "@/lib/request-context";
import {
  linkedConversationClosedAfterArmed,
  processIncomingMessage,
  resolveSilentReplyPolicy,
  resolveStaleConversationPolicy,
} from "@/services/automation-context";
import { SILENT_STEP_TYPES } from "@/services/automation-silent-steps";

const ORG = "org-a";
const ARMED_AT = new Date("2026-12-08T10:00:00Z");

type Step = { id: string; type: string; position: number; config: Record<string, unknown> };
const REL = { silentReplyPolicy: "release" };

function ctxRow(steps: Step[], currentStepId: string, over: Record<string, unknown> = {}) {
  return {
    id: "ctx-1",
    organizationId: ORG,
    automationId: "auto-1",
    contactId: "contact-1",
    currentStepId,
    status: "PAUSED",
    timeoutAt: new Date("2026-12-08T12:00:00Z"),
    variables: { conversationId: "conv-1" },
    createdAt: ARMED_AT,
    updatedAt: ARMED_AT,
    automation: { id: "auto-1", name: "Fluxo", keepRunningOnAgentReply: false, steps },
    ...over,
  };
}

function run(
  rows: unknown[],
  text = "oi",
  opts: Record<string, unknown> = { conversationId: "conv-1" },
) {
  h.ctx.findMany.mockResolvedValueOnce(rows);
  return runWithContext({ organizationId: ORG, userId: "u", isSuperAdmin: false }, () =>
    processIncomingMessage("contact-1", text, opts),
  );
}

const move: Step = { id: "move", type: "move_stage", position: 2, config: { nextStepId: "fin" } };
const send: Step = { id: "send", type: "send_whatsapp_message", position: 2, config: {} };
const fin: Step = { id: "fin", type: "finish", position: 3, config: {} };

beforeEach(() => {
  vi.clearAllMocks();
  h.ctx.findMany.mockResolvedValue([]);
  h.ctx.update.mockImplementation(async (a: { where: { id: string }; data: object }) => ({
    ...ctxRow([], "x"),
    id: a.where.id,
    ...a.data,
  }));
  h.ctx.findUnique.mockImplementation(async (a: { where: { id: string } }) => ({
    id: a.where.id,
    status: "PAUSED",
  }));
  h.attendance.mockResolvedValue({
    assignedToId: null,
    assigneeType: null,
    humanAttending: false,
    hasHumanReply: false,
  });
  h.continueFromStep.mockResolvedValue(undefined);
  h.activityEvent.findFirst.mockResolvedValue({ actorType: "HUMAN" });
  h.message.findFirst.mockResolvedValue(null);
  h.orgPolicy.mockImplementation((_k: string, f: string) => Promise.resolve(f));
});

const inboundLogs = () =>
  h.automationLogCreate.mock.calls
    .map((c) => (c[0] as { data: Record<string, unknown> }).data)
    .filter((d) => d.status === "INBOUND");

describe("wait_for_reply", () => {
  it("received sem saída, release: devolve a mensagem e grava INBOUND sem texto do cliente", async () => {
    const steps: Step[] = [{ id: "w", type: "wait_for_reply", position: 0, config: { ...REL } }];
    const out = await run([ctxRow(steps, "w")], "texto do cliente");
    expect(out).toMatchObject({
      handled: false,
      replied: false,
      consumed: true,
      outcome: "released_silent",
      automationId: "auto-1",
      contextId: "ctx-1",
    });
    const logs = inboundLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ message: "released_silent", stepId: "w", stepType: "wait_for_reply" });
    expect(JSON.stringify(logs)).not.toContain("texto do cliente");
  });

  it("sem configuração e sem setting: decisão legada preservada ({true,true}), com uma escrita extra de telemetria (kept_silent)", async () => {
    const steps: Step[] = [{ id: "w", type: "wait_for_reply", position: 0, config: {} }];
    const out = await run([ctxRow(steps, "w")]);
    expect(out).toMatchObject({ handled: true, replied: true, outcome: "kept_silent" });
  });

  it("setting da org release vale quando o passo não define; keep no passo vence a org", async () => {
    h.orgPolicy.mockImplementation((k: string) =>
      Promise.resolve(k === "automations.silentReplyPolicy" ? "release" : "consume"),
    );
    const open: Step[] = [{ id: "w", type: "wait_for_reply", position: 0, config: {} }];
    expect(await run([ctxRow(open, "w")])).toMatchObject({ handled: false, replied: false });
    const keep: Step[] = [
      { id: "w", type: "wait_for_reply", position: 0, config: { silentReplyPolicy: "keep" } },
    ];
    expect(await run([ctxRow(keep, "w")])).toMatchObject({ handled: true, replied: true });
  });

  it("setting keep na org devolve o legado", async () => {
    h.orgPolicy.mockImplementation(() => Promise.resolve("keep"));
    const steps: Step[] = [{ id: "w", type: "wait_for_reply", position: 0, config: {} }];
    expect(await run([ctxRow(steps, "w")])).toMatchObject({ handled: true, replied: true });
  });

  it("received → move_stage → finish (continueFromStep silencioso): release", async () => {
    const steps: Step[] = [
      { id: "w", type: "wait_for_reply", position: 0, config: { ...REL, receivedGotoStepId: "move" } },
      move,
      fin,
    ];
    h.continueFromStep.mockResolvedValueOnce({ executed: ["move"], talked: false });
    expect(await run([ctxRow(steps, "w")])).toMatchObject({
      handled: false,
      replied: false,
      outcome: "released_silent",
    });
  });

  it("received → passo de roteamento (transfer_department) silencioso: release com routed", async () => {
    const steps: Step[] = [
      { id: "w", type: "wait_for_reply", position: 0, config: { ...REL, receivedGotoStepId: "move" } },
      move,
      fin,
    ];
    h.continueFromStep.mockResolvedValueOnce({ executed: ["move"], talked: false, routed: true });
    expect(await run([ctxRow(steps, "w")])).toMatchObject({
      handled: false,
      replied: false,
      outcome: "released_silent",
      routed: true,
    });
    h.continueFromStep.mockResolvedValueOnce({ executed: ["move"], talked: false, routed: false });
    const out = await run([ctxRow(steps, "w")]);
    expect(out.routed).toBeUndefined();
  });

  it("received → move_stage (talked, pode disparar automação de etapa): não libera", async () => {
    const steps: Step[] = [
      { id: "w", type: "wait_for_reply", position: 0, config: { ...REL, receivedGotoStepId: "move" } },
      move,
      fin,
    ];
    h.continueFromStep.mockResolvedValueOnce({ executed: ["move"], talked: true, routed: false });
    expect(await run([ctxRow(steps, "w")])).toMatchObject({
      handled: true,
      replied: true,
      outcome: "replied",
    });
  });

  it("received → send (talked) continua replied", async () => {
    const steps: Step[] = [
      { id: "w", type: "wait_for_reply", position: 0, config: { ...REL, receivedGotoStepId: "send" } },
      send,
    ];
    h.continueFromStep.mockResolvedValueOnce({ executed: ["send"], talked: true });
    expect(await run([ctxRow(steps, "w")])).toMatchObject({
      handled: true,
      replied: true,
      outcome: "replied",
    });
  });

  it("continueFromStep devolvendo undefined mantém o legado", async () => {
    const steps: Step[] = [
      { id: "w", type: "wait_for_reply", position: 0, config: { ...REL, receivedGotoStepId: "move" } },
      move,
      fin,
    ];
    h.continueFromStep.mockResolvedValueOnce(undefined);
    expect(await run([ctxRow(steps, "w")])).toMatchObject({ handled: true, replied: true });
  });

  it("destino finish e destino inexistente: release", async () => {
    const toFinish: Step[] = [
      { id: "w", type: "wait_for_reply", position: 0, config: { ...REL, receivedGotoStepId: "fin" } },
      fin,
    ];
    expect(await run([ctxRow(toFinish, "w")])).toMatchObject({ outcome: "released_silent" });
    const missing: Step[] = [
      { id: "w", type: "wait_for_reply", position: 0, config: { ...REL, receivedGotoStepId: "nada" } },
    ];
    expect(await run([ctxRow(missing, "w")])).toMatchObject({ outcome: "released_silent" });
  });

  it("cascata wait → wait sem saída: release", async () => {
    const steps: Step[] = [
      { id: "w", type: "wait_for_reply", position: 0, config: { ...REL, receivedGotoStepId: "w2" } },
      { id: "w2", type: "wait_for_reply", position: 1, config: { __hasExplicitEdges: true } },
    ];
    expect(await run([ctxRow(steps, "w")])).toMatchObject({
      handled: false,
      replied: false,
      outcome: "released_silent",
    });
  });
});

describe("menus interativos", () => {
  const buttons = [{ id: "btn_0", title: "CLT", gotoStepId: "move" }];

  it("botão → move_stage → finish: release; botão → send: replied", async () => {
    const steps: Step[] = [
      { id: "m", type: "send_whatsapp_interactive", position: 0, config: { ...REL, buttons } },
      move,
      fin,
    ];
    h.continueFromStep.mockResolvedValueOnce({ executed: ["move"], talked: false });
    expect(
      await run([ctxRow(steps, "m")], "CLT", { conversationId: "conv-1", interactiveId: "btn_0" }),
    ).toMatchObject({ handled: false, replied: false, outcome: "released_silent" });

    h.continueFromStep.mockResolvedValueOnce({ executed: ["move"], talked: true });
    expect(
      await run([ctxRow(steps, "m")], "CLT", { conversationId: "conv-1", interactiveId: "btn_0" }),
    ).toMatchObject({ handled: true, replied: true, outcome: "replied" });
  });

  it("outra resposta → finish (else): release", async () => {
    const steps: Step[] = [
      {
        id: "m",
        type: "send_whatsapp_interactive",
        position: 0,
        config: { ...REL, buttons, elseGotoStepId: "fin" },
      },
      fin,
    ];
    expect(await run([ctxRow(steps, "m")], "qualquer coisa")).toMatchObject({
      handled: false,
      replied: false,
      outcome: "released_silent",
    });
  });

  it("menu recebe mídia (stay non_text): release deixa a espera intacta", async () => {
    const steps: Step[] = [
      {
        id: "m",
        type: "send_whatsapp_interactive",
        position: 0,
        config: { ...REL, buttons, onNonText: "stay" },
      },
    ];
    const out = await run([ctxRow(steps, "m")], "", {
      conversationId: "conv-1",
      messageType: "unsupported",
    });
    expect(out).toMatchObject({ handled: false, replied: false, outcome: "released_silent" });
    expect(h.ctx.update).not.toHaveBeenCalled();
  });

  it("template: clique → move_stage e lista: linha → finish", async () => {
    for (const type of ["send_whatsapp_template", "send_whatsapp_list"]) {
      const steps: Step[] = [
        {
          id: "m",
          type,
          position: 0,
          config: { ...REL, buttons, rows: [{ id: "btn_0", title: "CLT", gotoStepId: "fin" }] },
        },
        move,
        fin,
      ];
      h.continueFromStep.mockResolvedValueOnce({ executed: ["move"], talked: false });
      const out = await run([ctxRow(steps, "m")], "CLT", {
        conversationId: "conv-1",
        interactiveId: "btn_0",
      });
      expect(out).toMatchObject({ outcome: "released_silent" });
    }
  });
});

describe("wait_for_document e closing_protocol", () => {
  it("áudio sem arquivo: release deixa a espera intacta com {false,false}", async () => {
    const steps: Step[] = [{ id: "d", type: "wait_for_document", position: 0, config: { ...REL } }];
    const out = await run([ctxRow(steps, "d")], "", {
      conversationId: "conv-1",
      messageType: "audio",
    });
    expect(out).toMatchObject({ handled: false, replied: false, outcome: "released_silent" });
    expect(h.ctx.update).not.toHaveBeenCalled();
  });

  it("áudio sem arquivo sem configuração: legado {true,true}", async () => {
    const steps: Step[] = [{ id: "d", type: "wait_for_document", position: 0, config: {} }];
    const out = await run([ctxRow(steps, "d")], "", { conversationId: "conv-1", messageType: "audio" });
    expect(out).toMatchObject({ handled: true, replied: true });
  });

  it("closing_protocol: padrão do tipo é keep, mesmo com a org em release; o passo pode pedir release", async () => {
    h.orgPolicy.mockImplementation(() => Promise.resolve("release"));
    const base = { receivedGotoStepId: "fin" };
    const def: Step[] = [{ id: "c", type: "closing_protocol", position: 0, config: base }, fin];
    expect(await run([ctxRow(def, "c")])).toMatchObject({ handled: true, replied: true, outcome: "kept_silent" });
    const rel: Step[] = [
      { id: "c", type: "closing_protocol", position: 0, config: { ...base, ...REL } },
      fin,
    ];
    expect(await run([ctxRow(rel, "c")])).toMatchObject({
      handled: false,
      replied: false,
      outcome: "released_silent",
    });
  });
});

describe("conversa encerrada depois de armada", () => {
  const waitSteps: Step[] = [
    {
      id: "w",
      type: "wait_for_reply",
      position: 0,
      config: { staleConversationPolicy: "release", receivedGotoStepId: "send" },
    },
    send,
  ];
  const stale = (over: Record<string, unknown> = {}) =>
    ctxRow(waitSteps, "w", { variables: { conversationId: "conv-old" }, ...over });
  const NEW = { conversationId: "conv-new" };

  it("encerrada depois de armar + texto: cancela, devolve released_stale e grava INBOUND", async () => {
    h.conversation.findFirst.mockResolvedValueOnce({ closedAt: new Date(ARMED_AT.getTime() + 6_000) });
    const out = await run([stale()], "oi", NEW);
    expect(out).toMatchObject({ handled: false, replied: false, outcome: "released_stale", contextId: "ctx-1" });
    expect(h.ctx.update.mock.calls[0]![0]).toMatchObject({ data: { status: "COMPLETED" } });
    expect(h.continueFromStep).not.toHaveBeenCalled();
    expect(inboundLogs()[0]).toMatchObject({ message: "released_stale" });
  });

  it("outro contexto do contato recebe a mensagem", async () => {
    h.conversation.findFirst.mockResolvedValueOnce({ closedAt: new Date(ARMED_AT.getTime() + 6_000) });
    const other = ctxRow(
      [{ id: "w", type: "wait_for_reply", position: 0, config: { receivedGotoStepId: "send" } }, send],
      "w",
      { id: "ctx-2", automationId: "auto-2", variables: { conversationId: "conv-new" } },
    );
    const out = await run([stale(), other], "oi", NEW);
    expect(out).toMatchObject({ handled: true, replied: true, contextId: "ctx-2" });
  });

  it("pergunta, encerramento por pessoa e resposta: released_stale", async () => {
    h.conversation.findFirst.mockResolvedValueOnce({ closedAt: new Date(ARMED_AT.getTime() + 6_000) });
    h.activityEvent.findFirst.mockResolvedValueOnce({ actorType: "HUMAN" });
    h.message.findFirst.mockResolvedValueOnce(null);
    expect(await run([stale()], "oi", NEW)).toMatchObject({ outcome: "released_stale" });
    expect(h.message.findFirst.mock.calls[0]![0]).toMatchObject({
      where: { conversationId: "conv-old", direction: "out", authorType: "bot" },
    });
  });

  it("pergunta, encerramento, robô fala depois do encerramento e resposta: consome", async () => {
    h.conversation.findFirst.mockResolvedValueOnce({ closedAt: new Date(ARMED_AT.getTime() + 6_000) });
    h.message.findFirst.mockResolvedValueOnce({ id: "m-bot-after-close" });
    expect(await run([stale()], "oi", NEW)).toMatchObject({ handled: true, replied: true });
  });

  it("encerramento por fluxo/automação ou sem evento: consome", async () => {
    h.conversation.findFirst.mockResolvedValue({ closedAt: new Date(ARMED_AT.getTime() + 6_000) });
    h.activityEvent.findFirst.mockResolvedValueOnce({ actorType: "AUTOMATION" });
    expect(await run([stale()], "oi", NEW)).toMatchObject({ handled: true, replied: true });
    h.activityEvent.findFirst.mockResolvedValueOnce(null);
    expect(await run([stale()], "oi", NEW)).toMatchObject({ handled: true, replied: true });
  });

  it("closing_protocol: padrão consome mesmo com a org em release", async () => {
    h.orgPolicy.mockImplementation(() => Promise.resolve("release"));
    h.conversation.findFirst.mockResolvedValue({ closedAt: new Date(ARMED_AT.getTime() + 6_000) });
    const steps: Step[] = [{ id: "w", type: "closing_protocol", position: 0, config: { silentReplyPolicy: "keep" } }];
    const out = await run([ctxRow(steps, "w", { variables: { conversationId: "conv-old" } })], "oi", NEW);
    expect(out.outcome).not.toBe("released_stale");
    expect(await resolveStaleConversationPolicy({}, "closing_protocol")).toBe("consume");
    expect(await resolveStaleConversationPolicy({ staleConversationPolicy: "release" }, "closing_protocol")).toBe("release");
    expect(await resolveStaleConversationPolicy({}, "wait_for_reply")).toBe("release");
  });

  it("encerrada ANTES de armar (gatilho de conversa tabulada): consome", async () => {
    h.conversation.findFirst.mockResolvedValueOnce({ closedAt: new Date(ARMED_AT.getTime() - 6_000) });
    expect(await run([stale()], "oi", NEW)).toMatchObject({ handled: true, replied: true });
  });

  it("clique: consome sem nem ler a conversa", async () => {
    const out = await run([stale()], "ok", { ...NEW, interactiveId: "btn_0" });
    expect(out).toMatchObject({ handled: true, replied: true });
    expect(h.conversation.findFirst).not.toHaveBeenCalled();
  });

  it("mesma conversa reaberta: consome sem ler a conversa", async () => {
    const out = await run([stale({ variables: { conversationId: "conv-new" } })], "oi", NEW);
    expect(out).toMatchObject({ handled: true, replied: true });
    expect(h.conversation.findFirst).not.toHaveBeenCalled();
  });

  it("política consume (padrão do código): legado", async () => {
    const steps: Step[] = [
      { id: "w", type: "wait_for_reply", position: 0, config: { receivedGotoStepId: "send" } },
      send,
    ];
    h.conversation.findFirst.mockResolvedValue({ closedAt: new Date(ARMED_AT.getTime() + 6_000) });
    const out = await run(
      [ctxRow(steps, "w", { variables: { conversationId: "conv-old" } })],
      "oi",
      NEW,
    );
    expect(out).toMatchObject({ handled: true, replied: true });
  });
});

describe("helpers", () => {
  it("linkedConversationClosedAfterArmed", () => {
    expect(linkedConversationClosedAfterArmed(null, ARMED_AT)).toBe(false);
    expect(linkedConversationClosedAfterArmed(new Date(ARMED_AT.getTime() - 1), ARMED_AT)).toBe(false);
    expect(linkedConversationClosedAfterArmed(new Date(ARMED_AT.getTime() + 1), ARMED_AT)).toBe(true);
  });

  it("resolveSilentReplyPolicy: passo > tipo > org > código", async () => {
    expect(await resolveSilentReplyPolicy("wait_for_reply", {})).toBe("keep");
    expect(await resolveSilentReplyPolicy("wait_for_reply", { silentReplyPolicy: "release" })).toBe("release");
    expect(await resolveSilentReplyPolicy("closing_protocol", {})).toBe("keep");
  });

  it("lista fechada de passos silenciosos não inclui quem pode falar depois", () => {
    for (const t of [
      "delay",
      "webhook",
      "transfer_automation",
      "transfer_to_ai_agent",
      "send_email",
      "finish_conversation",
      "tabulate_conversation",
      "send_whatsapp_message",
      "question",
    ]) {
      expect(SILENT_STEP_TYPES.has(t)).toBe(false);
    }
    for (const t of [
      "move_stage",
      "move_to_stage",
      "mark_deal_won",
      "mark_deal_lost",
      "add_tag",
      "remove_tag",
      "update_field",
      "create_deal",
      "execute_distribution",
      "round_robin",
      "assign_owner",
    ]) {
      expect(SILENT_STEP_TYPES.has(t)).toBe(false);
    }
    for (const t of ["condition", "finish", "wait_for_reply", "wait_for_document", "set_variable"]) {
      expect(SILENT_STEP_TYPES.has(t)).toBe(true);
    }
  });
});
