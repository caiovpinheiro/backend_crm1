/**
 * `continueFromStep` real (sem mock do executor): devolve `{ executed, talked,
 * routed }` para a espera decidir se a mensagem do cliente é devolvida ao
 * webhook. Passo silencioso, passo que fala, passo retido (HELD) e passo que
 * lança erro.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sent: string[] = [];
const fetches: string[] = [];
const logs: Array<{ stepId?: string | null; status: string }> = [];
const upserts: Array<{ value: string }> = [];

const { guard } = vi.hoisted(() => ({ guard: { allowed: true } }));
vi.mock("@/lib/proactive-send-guard", async (orig) => {
  const actual = await orig<typeof import("@/lib/proactive-send-guard")>();
  return {
    ...actual,
    checkProactiveSend: vi.fn(async () =>
      guard.allowed
        ? { allowed: true as const }
        : { allowed: false as const, reason: "stopped" as const, stoppedAt: null, maxHoldMs: 3_600_000 },
    ),
  };
});

let fields: Record<string, string> = {};
let fieldReads = 0;
let dbOwnerId: string | null = null;
let flipAfterFirstRead: Record<string, string> | null = null;

const { metaClientFromConfig } = vi.hoisted(() => ({
  metaClientFromConfig: vi.fn(),
}));

vi.mock("@/lib/meta-whatsapp/client", () => ({
  metaWhatsApp: { configured: false },
  metaClientFromConfig,
  formatMetaSendError: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  isMetaGraphError: () => false,
}));

vi.mock("@/lib/safe-outbound-url", () => ({
  assertSafeOutboundUrl: vi.fn(async () => {}),
}));

vi.mock("@/services/deals", () => ({
  assertStageEntryFields: vi.fn(),
  assignDealOwner: vi.fn(),
  createDealEvent: vi.fn(async () => {}),
  markDealLost: vi.fn(),
  markDealWon: vi.fn(),
  nextDealNumber: vi.fn(),
  propagateOwnerToContactAndChat: vi.fn(),
}));

function model(name: string) {
  const methods: Record<string, ReturnType<typeof vi.fn>> = {};
  return new Proxy(methods, {
    get(target, prop) {
      if (typeof prop !== "string") return undefined;
      if (!target[prop]) {
        target[prop] = vi.fn(async (args?: { data?: { value?: string }; where?: { id?: string } }) => {
          if (name === "dealCustomFieldValue" && prop === "findMany") {
            fieldReads += 1;
            const snapshot = { ...fields };
            if (flipAfterFirstRead && fieldReads === 1) fields = { ...flipAfterFirstRead };
            return Object.entries(snapshot).map(([fieldName, value]) => ({
              value,
              customField: { name: fieldName },
            }));
          }
          if (name === "dealCustomFieldValue" && prop === "upsert") {
            const data = args as { update?: { value?: string }; create?: { value?: string } } | undefined;
            const value = String(data?.update?.value ?? data?.create?.value ?? "");
            upserts.push({ value });
            fields = { ...fields, curso_de_inscricao: value };
            return { id: "val" };
          }
          if (name === "customField" && prop === "findFirst") {
            return { id: "cf-curso" };
          }
          if (name === "automationLog" && prop === "create") {
            const data = (args as { data?: { stepId?: string | null; status?: string } } | undefined)?.data;
            logs.push({ stepId: data?.stepId, status: String(data?.status ?? "") });
            return { id: "log" };
          }
          if (name === "channel" && prop === "findFirst") {
            return {
              id: "ch1",
              organizationId: "org1",
              provider: "META_CLOUD_API",
              config: { accessToken: "tok", phoneNumberId: "phone", businessAccountId: "waba" },
            };
          }
          if (name === "conversation" && (prop === "findFirst" || prop === "findUnique")) {
            const id = args?.where?.id;
            if (id && id !== "conv1") return null;
            return { id: "conv1", status: "OPEN", channel: "whatsapp", channelId: "ch1" };
          }
          if (name === "message" && prop === "create") {
            return { id: "msg1", createdAt: new Date() };
          }
          if (name === "automationContext" && prop === "create") {
            return {
              id: "ctx1",
              contactId: "c1",
              organizationId: "org1",
              status: "RUNNING",
              currentStepId: "delay-long",
              timeoutAt: new Date(),
            };
          }
          if (prop === "findMany") return [];
          if (prop === "count") return 0;
          if (prop === "create" || prop === "update" || prop === "upsert") return { id: "x" };
          return null;
        });
      }
      return target[prop];
    },
  });
}

vi.mock("@/lib/prisma", () => {
  const cache = new Map<string, ReturnType<typeof model>>();
  const prisma = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "$executeRawUnsafe") return vi.fn(async () => 0);
        if (prop === "$transaction") return vi.fn(async (ops: unknown) => ops);
        if (typeof prop !== "string") return undefined;
        let m = cache.get(prop);
        if (!m) {
          m = model(prop);
          cache.set(prop, m);
        }
        return m;
      },
    },
  );
  return { prisma };
});

import { continueFromStep } from "@/services/automation-executor";
import { runWithContext } from "@/lib/request-context";

const CONTACT = "c1";
const AUTO = "auto1";

type S = { id: string; type: string; config: Record<string, unknown> };
const end = { nextStepId: "__none__", __hasExplicitEdges: true };

async function run(steps: S[], fromStepId: string) {
  const { prisma } = await import("@/lib/prisma");
  vi.mocked(prisma.automation.findUnique).mockResolvedValue({
    id: AUTO,
    name: "RB",
    active: true,
    triggerType: "message_received",
    triggerConfig: {},
    organizationId: "org1",
    steps: steps.map((s, position) => ({ ...s, position })),
  } as never);
  vi.mocked(prisma.contact.findUnique).mockResolvedValue({
    id: CONTACT,
    name: "Contato",
    phone: "5511999999999",
    organizationId: "org1",
  } as never);
  vi.mocked(prisma.deal.findFirst).mockResolvedValue(null as never);
  return runWithContext(
    {
      organizationId: "org1",
      userId: "u1",
      isSuperAdmin: false,
      actor: { type: "AUTOMATION", label: "teste" },
    },
    () => continueFromStep(AUTO, CONTACT, fromStepId, {}),
  );
}

beforeEach(() => {
  sent.length = 0;
  fetches.length = 0;
  logs.length = 0;
  guard.allowed = true;
  metaClientFromConfig.mockReturnValue({
    configured: true,
    sendText: vi.fn(async () => ({ messages: [{ id: "wamid" }] })),
    markAsRead: vi.fn(),
    sendTypingIndicator: vi.fn(),
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: { body?: string }) => {
      fetches.push(String(init?.body ?? ""));
      return { ok: true, status: 200 };
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("continueFromStep: retorno { executed, talked, routed }", () => {
  it("só passos silenciosos (set_variable): talked=false", async () => {
    const out = await run(
      [{ id: "v", type: "set_variable", config: { name: "x", value: "1", ...end } }],
      "v",
    );
    expect(out).toEqual({ executed: ["v"], talked: false, routed: false });
  });

  it("passo que pode falar (webhook) executado com sucesso: talked=true", async () => {
    const out = await run(
      [{ id: "h", type: "webhook", config: { url: "https://example.com/x", method: "POST", body: "{}", ...end } }],
      "h",
    );
    expect(out).toMatchObject({ executed: ["h"], talked: true });
    expect(fetches).toHaveLength(1);
  });

  it("silencioso seguido de passo que fala: talked=true e os dois executados", async () => {
    const out = await run(
      [
        { id: "v", type: "set_variable", config: { name: "x", value: "1", nextStepId: "h", __hasExplicitEdges: true } },
        { id: "h", type: "webhook", config: { url: "https://example.com/x", method: "POST", body: "{}", ...end } },
      ],
      "v",
    );
    expect(out).toMatchObject({ executed: ["v", "h"], talked: true });
  });

  it("passo retido (HELD) que falaria: talked=true", async () => {
    guard.allowed = false;
    const out = await run(
      [{ id: "m", type: "send_email", config: { subject: "a", body: "b", ...end } }],
      "m",
    );
    expect(out).toMatchObject({ executed: ["m"], talked: true });
    expect(logs.map((l) => l.status)).toContain("HELD");
  });

  it("passo silencioso que lança erro: talked=false e nada executado", async () => {
    const out = await run([{ id: "v", type: "set_variable", config: { ...end } }], "v");
    expect(out).toEqual({ executed: [], talked: false, routed: false });
    expect(logs.map((l) => l.status)).toContain("FAILED");
  });

  it("passo que pode falar e lança erro (catch): talked=true", async () => {
    const { assertSafeOutboundUrl } = await import("@/lib/safe-outbound-url");
    vi.mocked(assertSafeOutboundUrl).mockRejectedValueOnce(new Error("url bloqueada"));
    const out = await run(
      [{ id: "h", type: "webhook", config: { url: "https://example.com/x", method: "POST", body: "{}", ...end } }],
      "h",
    );
    expect(out).toEqual({ executed: [], talked: true, routed: false });
    expect(logs.map((l) => l.status)).toContain("FAILED");
  });

  it("send_whatsapp_message retido pela trava de última milha: SKIPPED, nunca FAILED nem ramo de falha", async () => {
    const guardErr = Object.assign(new Error("Envio retido pela trava"), {
      code: "OUTBOUND_GUARD_BLOCKED",
      reason: "duplicate",
      origin: "automation",
    });
    metaClientFromConfig.mockReturnValue({
      configured: true,
      sendText: vi.fn(async () => {
        throw guardErr;
      }),
      markAsRead: vi.fn(),
      sendTypingIndicator: vi.fn(),
    });
    await run(
      [{ id: "w", type: "send_whatsapp_message", config: { content: "Olá", failureAction: "goto", failureStepId: "x", ...end } }],
      "w",
    );
    const statuses = logs.map((l) => l.status);
    expect(statuses).toContain("SKIPPED");
    expect(statuses).not.toContain("FAILED");
  });

  it("teto por conversa da trava: passo fica retido no contexto para nova tentativa quando a janela esvazia", async () => {
    const { prisma } = await import("@/lib/prisma");
    const create = vi.mocked(prisma.automationContext.create);
    create.mockClear();
    vi.mocked(prisma.automationContext.findFirst).mockResolvedValue(null as never);
    const guardErr = Object.assign(new Error("Retida pela trava de envio: limite de 6 mensagens automáticas por conversa em 1 min."), {
      code: "OUTBOUND_GUARD_BLOCKED",
      reason: "conversation_cap",
      origin: "automation",
      retryAfterMs: 60_000,
    });
    metaClientFromConfig.mockReturnValue({
      configured: true,
      sendText: vi.fn(async () => {
        throw guardErr;
      }),
      markAsRead: vi.fn(),
      sendTypingIndicator: vi.fn(),
    });
    const before = Date.now();
    await run([{ id: "w", type: "send_whatsapp_message", config: { content: "Curso encontrado", ...end } }], "w");
    expect(logs.map((l) => l.status)).toContain("SKIPPED");
    expect(logs.map((l) => l.status)).not.toContain("FAILED");
    const held = create.mock.calls
      .map((c) => (c[0] as { data: { currentStepId?: string; timeoutAt?: Date | null; variables?: Record<string, unknown> } }).data)
      .find((d) => d.variables?.__guardCapHoldStepId === "w");
    expect(held).toBeDefined();
    expect(held!.currentStepId).toBe("w");
    expect(held!.variables?.__guardCapHoldTries).toBe(1);
    const wait = held!.timeoutAt!.getTime() - before;
    expect(wait).toBeGreaterThanOrEqual(59_000);
    expect(wait).toBeLessThan(65_000);
  });

  it("teto por conversa: depois de 5 tentativas no mesmo passo o fluxo encerra como antes", async () => {
    const { prisma } = await import("@/lib/prisma");
    const create = vi.mocked(prisma.automationContext.create);
    create.mockClear();
    vi.mocked(prisma.automationContext.findFirst).mockResolvedValue({
      id: "ctx1",
      status: "RUNNING",
      currentStepId: "w",
      timeoutAt: null,
      variables: { __guardCapHoldTries: 5 },
    } as never);
    metaClientFromConfig.mockReturnValue({
      configured: true,
      sendText: vi.fn(async () => {
        throw Object.assign(new Error("Retida pela trava de envio"), {
          code: "OUTBOUND_GUARD_BLOCKED",
          reason: "conversation_cap",
          origin: "automation",
          retryAfterMs: 60_000,
        });
      }),
      markAsRead: vi.fn(),
      sendTypingIndicator: vi.fn(),
    });
    await run([{ id: "w", type: "send_whatsapp_message", config: { content: "Curso encontrado", ...end } }], "w");
    const updates = vi.mocked(prisma.automationContext.update).mock.calls.map((c) => JSON.stringify(c[0]));
    expect(updates.some((u) => u.includes("__guardCapHoldStepId"))).toBe(false);
    expect(create.mock.calls.some((c) => JSON.stringify(c[0]).includes("__guardCapHoldStepId"))).toBe(false);
    vi.mocked(prisma.automationContext.findFirst).mockResolvedValue(null as never);
  });

  it("automação inexistente: undefined (legado)", async () => {
    const { prisma } = await import("@/lib/prisma");
    vi.mocked(prisma.automation.findUnique).mockResolvedValue(null as never);
    expect(
      await runWithContext({ organizationId: "org1", userId: "u1", isSuperAdmin: false }, () =>
        continueFromStep(AUTO, CONTACT, "x", {}),
      ),
    ).toBeUndefined();
  });
});
