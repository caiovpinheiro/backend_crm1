/**
 * Webhook depois de "Executar distribuição".
 *
 * O snapshot do negócio é montado no disparo, quando o lead ainda não
 * tem dono. A distribuição grava o `ownerId` no banco mas não mexia no
 * snapshot, então o Webhook seguinte mandava `{{deal.ownerId}}` e
 * `{{deal.ownerName}}` vazios.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sent: string[] = [];
const fetches: string[] = [];
const logs: Array<{ stepId?: string | null; status: string }> = [];
const upserts: Array<{ value: string }> = [];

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
const DEAL = "d1";
const AUTO = "auto1";

function automation(steps: Array<{ id: string; type: string; config: Record<string, unknown> }>) {
  return {
    id: AUTO,
    name: "RB",
    active: true,
    triggerConfig: {},
    organizationId: "org1",
    steps: steps.map((s, position) => ({ ...s, position })),
  };
}

async function run(
  steps: Array<{ id: string; type: string; config: Record<string, unknown> }>,
  fromStepId: string,
  variables: Record<string, unknown> = {},
) {
  const { prisma } = await import("@/lib/prisma");
  vi.mocked(prisma.automation.findUnique).mockResolvedValue(automation(steps) as never);
  vi.mocked(prisma.contact.findUnique).mockResolvedValue({
    id: CONTACT,
    name: "Raphael",
    phone: "5511999999999",
    organizationId: "org1",
  } as never);
  vi.mocked(prisma.deal.findFirst).mockResolvedValue({
    id: DEAL,
    contactId: CONTACT,
    status: "OPEN",
    title: "Negócio",
    organizationId: "org1",
    stage: { name: "Lead", pipelineId: "p1", pipeline: { name: "Principal" } },
  } as never);
  // Banco já tem o dono que a distribuição gravou depois do disparo.
  vi.mocked(prisma.deal.findUnique).mockResolvedValue({ organizationId: "org1", ownerId: dbOwnerId } as never);
  vi.mocked(prisma.user.findMany).mockResolvedValue([
    { id: "u-diogo", name: "Diogo Alves", email: "diogo@example.com" },
  ] as never);

  await runWithContext(
    {
      organizationId: "org1",
      userId: "u1",
      isSuperAdmin: false,
      actor: { type: "AUTOMATION", label: "teste" },
    },
    () => continueFromStep(AUTO, CONTACT, fromStepId, variables),
  );
}

beforeEach(() => {
  sent.length = 0;
  fetches.length = 0;
  logs.length = 0;
  upserts.length = 0;
  fields = {};
  fieldReads = 0;
  flipAfterFirstRead = null;
  metaClientFromConfig.mockReturnValue({
    configured: true,
    sendText: vi.fn(async (_to: string, content: string) => {
      sent.push(content);
      return { messages: [{ id: "wamid" }] };
    }),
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

describe("webhook lê o responsável atual do negócio", () => {
  it("dono gravado depois do disparo sai no body (id e nome)", async () => {
    dbOwnerId = "u-diogo";
    await run(
      [
        {
          id: "hook",
          type: "webhook",
          config: {
            url: "https://example.com/consultor",
            method: "POST",
            body: "{\"dealId\":\"{{deal.id}}\",\"ownerId\":\"{{deal.ownerId}}\",\"ownerName\":\"{{deal.ownerName}}\"}",
            nextStepId: "__none__",
            __hasExplicitEdges: true,
          },
        },
      ],
      "hook",
    );

    expect(fetches).toHaveLength(1);
    expect(JSON.parse(fetches[0])).toEqual({ dealId: "d1", ownerId: "u-diogo", ownerName: "Diogo Alves" });
  });
});
