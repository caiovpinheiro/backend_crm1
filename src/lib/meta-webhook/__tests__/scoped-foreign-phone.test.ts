/**
 * POST em URL com escopo de org (/api/webhooks/meta/<slug>): evento de numero
 * que pertence a OUTRA org e ignorado (200, sem gravar, sem enfileirar).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const noop = () => {};
  const logger = { info: noop, warn: noop, error: noop, debug: noop, child: () => logger };
  return {
    logger,
    empty: () => ({}),
    stamp: { value: "1" },
    enqueue: vi.fn(async () => "job-1"),
    processMessaging: vi.fn(async () => {}),
    verify: vi.fn((..._a: unknown[]) => true),
    withSystemContext: vi.fn(async (_org: string, fn: () => unknown) => fn()),
    prismaBase: {
      channel: { findMany: vi.fn(), findFirst: vi.fn() },
      metaWebhookEvent: {
        create: vi.fn(async () => ({ id: "evt-new" })),
        findUnique: vi.fn(),
        update: vi.fn(async () => ({})),
      },
    },
  };
});

vi.mock("next/server", () => ({ NextResponse: { json: (b: unknown) => b } }));
vi.mock("@prisma/client", () => ({ Prisma: {} }));
vi.mock("@/lib/logger", () => ({ getLogger: () => mocks.logger }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: mocks.prismaBase }));
vi.mock("@/lib/webhook-context", () => ({ withSystemContext: mocks.withSystemContext }));
vi.mock("@/lib/meta-webhook/messaging-handler", () => ({
  handleMessagingWebhookPost: vi.fn(),
  processMessagingWebhookPayload: mocks.processMessaging,
}));
vi.mock("@/lib/meta-webhook/messaging-payload", () => ({
  asMetaId: (v: unknown) => (typeof v === "string" ? v : ""),
  configMetaIds: () => new Set(),
}));
vi.mock("@/lib/phone", mocks.empty);
vi.mock("@/lib/meta-constants", () => ({ CRM_META_APP_SECRET: "global-secret" }));
vi.mock("@/services/contacts", mocks.empty);
vi.mock("@/services/conversations", mocks.empty);
vi.mock("@/services/distribution", mocks.empty);
vi.mock("@/services/ai/attendance-gate", mocks.empty);
vi.mock("@/lib/meta-webhook-signature", () => ({
  verifyMetaWebhookSignature: (...a: unknown[]) => mocks.verify(...a),
}));
vi.mock("@/lib/crypto/secrets", () => ({ decryptSecret: (s: string) => s, isEncryptedSecret: () => false }));
vi.mock("@/lib/storage/local", mocks.empty);
vi.mock("@/lib/queue", () => ({ enqueueMetaWebhookEvent: mocks.enqueue }));
vi.mock("@/lib/cache", () => ({ cache: { wrap: async (_k: string, _t: number, fn: () => unknown) => fn() } }));
vi.mock("@/lib/cache/keys", () => ({
  metaWebhookPhoneKey: (p: string) => `k:${p}`,
  metaWebhookSecretsKey: async () => "k:secrets",
  channelAnyOrgStamp: async () => mocks.stamp.value,
  wrapChannelLookup: async (_k: string, _t: number, fn: () => unknown) => fn(),
}));
vi.mock("@/lib/conversation-inbound", mocks.empty);
vi.mock("@/lib/whatsapp-catalog-order", mocks.empty);
vi.mock("@/lib/sse-bus", () => ({ sseBus: {} }));
vi.mock("@/lib/request-context", mocks.empty);
vi.mock("@/lib/prisma-helpers", mocks.empty);
vi.mock("@/lib/message-dedup", mocks.empty);
vi.mock("@/services/whatsapp-call-consent-webhook", mocks.empty);
vi.mock("@/services/automation-triggers", mocks.empty);
vi.mock("@/services/meta-ad-resolver", mocks.empty);
vi.mock("@/services/ai/turn-manager", mocks.empty);
vi.mock("@/services/ai-v2/first-attendance", mocks.empty);
vi.mock("@/services/auto-deals", mocks.empty);
vi.mock("@/lib/display-name", mocks.empty);
vi.mock("@/lib/channels/retired-whatsapp", mocks.empty);
vi.mock("@/services/meta-whatsapp-calls-webhook", mocks.empty);
vi.mock("@/services/automation-context", mocks.empty);
vi.mock("@/services/activity-log", mocks.empty);
vi.mock("@/lib/meta-whatsapp/error-catalog", mocks.empty);
vi.mock("@/lib/web-push", mocks.empty);
vi.mock("@/services/scheduled-messages", mocks.empty);
vi.mock("@/services/campaigns", mocks.empty);
vi.mock("@/lib/campaign-counters", mocks.empty);
vi.mock("@/lib/status-write-buffer", mocks.empty);
vi.mock("@/lib/meta-whatsapp/parse-flow-response", mocks.empty);
vi.mock("@/services/whatsapp-flow-response", mocks.empty);
vi.mock("@/services/product-message-buttons", mocks.empty);
vi.mock("@/services/product-button-click", mocks.empty);

import { handleMetaWebhookPost, resetPhoneOwnerCacheForTests } from "@/lib/meta-webhook/handler";

const ORG_A = { organizationId: "org-a", organizationSlug: "a" };

function change(phoneId: string, extra: Record<string, unknown> = {}) {
  return {
    field: "messages",
    value: {
      messaging_product: "whatsapp",
      metadata: { phone_number_id: phoneId, display_phone_number: "5511" },
      statuses: [{ id: "wamid.1", status: "delivered", recipient_id: "5511999" }],
      ...extra,
    },
  };
}

function post(entries: unknown[], url = "http://x/api/webhooks/meta/a") {
  return new Request(url, {
    method: "POST",
    headers: { "x-hub-signature-256": "sha256=ok" },
    body: JSON.stringify({ object: "whatsapp_business_account", entry: entries }),
  });
}

type OwnerRow = { organizationId: string; config?: Record<string, unknown> | null; phoneNumber?: string | null };

/** Linhas devolvidas pela consulta de dono (OR config.phoneNumberId / phoneNumber). */
function ownerRows(rows: OwnerRow[]) {
  mocks.prismaBase.channel.findMany.mockImplementation(async (args: { where: { OR?: unknown[]; organizationId?: string } }) => {
    if (args.where.OR && !args.where.organizationId && (args.where.OR[0] as { config?: unknown })?.config) {
      return rows;
    }
    return [];
  });
}

/** Mapa phoneId -> orgs dona, via config.phoneNumberId. */
function owners(map: Record<string, string[]>) {
  ownerRows(
    Object.entries(map).flatMap(([pid, orgs]) =>
      orgs.map((organizationId) => ({ organizationId, config: { phoneNumberId: pid }, phoneNumber: null })),
    ),
  );
}

const phoneOwnerQueries = () =>
  mocks.prismaBase.channel.findMany.mock.calls.filter((c) => {
    const w = (c[0] as { where: { OR?: unknown[]; organizationId?: string } }).where;
    return !!w.OR && !w.organizationId && !!(w.OR[0] as { config?: unknown })?.config;
  }).length;

beforeEach(() => {
  vi.clearAllMocks();
  resetPhoneOwnerCacheForTests();
  mocks.stamp.value = "1";
  mocks.prismaBase.metaWebhookEvent.create.mockResolvedValue({ id: "evt-new" });
  mocks.prismaBase.channel.findFirst.mockResolvedValue(null);
  mocks.verify.mockImplementation(() => true);
});

/** findFirst do roteamento sem slug: org dona por phone_number_id. */
function routeOwners(map: Record<string, string>) {
  mocks.prismaBase.channel.findFirst.mockImplementation(
    async (args: { where: { config?: { equals?: string } } }) => {
      const org = map[args.where.config?.equals ?? ""];
      return org ? { id: `ch-${org}`, organizationId: org, organization: { slug: org.slice(4) } } : null;
    },
  );
}

describe("handleMetaWebhookPost com escopo — numero de outra org", () => {
  it("numero da org B na URL da org A: 200 ignored_foreign_phone, sem linha nem job", async () => {
    owners({ "pn-b": ["org-b"] });
    const res = (await handleMetaWebhookPost(post([{ id: "w", changes: [change("pn-b")] }]), ORG_A)) as unknown as { status: string };
    expect(res).toEqual({ status: "ignored_foreign_phone" });
    expect(mocks.prismaBase.metaWebhookEvent.create).not.toHaveBeenCalled();
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("numero da propria org: grava e enfileira como hoje", async () => {
    owners({ "pn-a": ["org-a"] });
    const res = await handleMetaWebhookPost(post([{ id: "w", changes: [change("pn-a")] }]), ORG_A);
    expect(res).toEqual({ status: "accepted" });
    expect(mocks.prismaBase.metaWebhookEvent.create).toHaveBeenCalledTimes(1);
    expect(mocks.enqueue).toHaveBeenCalledWith({ metaWebhookEventId: "evt-new", organizationId: "org-a" });
  });

  it("numero em canais de A e B: processa na URL de A", async () => {
    owners({ "pn-ab": ["org-b", "org-a"] });
    const res = await handleMetaWebhookPost(post([{ id: "w", changes: [change("pn-ab")] }]), ORG_A);
    expect(res).toEqual({ status: "accepted" });
  });

  it("lote misto: grava e enfileira so a parte da org do escopo", async () => {
    owners({ "pn-a": ["org-a"], "pn-b": ["org-b"] });
    const res = await handleMetaWebhookPost(
      post([
        { id: "w1", changes: [change("pn-b")] },
        { id: "w2", changes: [change("pn-a"), change("pn-b")] },
      ]),
      ORG_A,
    );
    expect(res).toEqual({ status: "accepted" });
    expect(mocks.prismaBase.metaWebhookEvent.create).toHaveBeenCalledTimes(1);
    const data = (mocks.prismaBase.metaWebhookEvent.create.mock.calls[0] as unknown as [{ data: { rawBody: { entry: { id: string; changes: unknown[] }[] } } }])[0].data;
    expect(data.rawBody.entry).toHaveLength(1);
    expect(data.rawBody.entry[0].id).toBe("w2");
    expect(JSON.stringify(data.rawBody)).not.toContain("pn-b");
    expect(mocks.enqueue).toHaveBeenCalledTimes(1);
  });

  it("numero desconhecido de qualquer org: igual a hoje (grava e enfileira)", async () => {
    owners({});
    const res = await handleMetaWebhookPost(post([{ id: "w", changes: [change("pn-x")] }]), ORG_A);
    expect(res).toEqual({ status: "accepted" });
    expect(mocks.prismaBase.metaWebhookEvent.create).toHaveBeenCalledTimes(1);
    expect(mocks.enqueue).toHaveBeenCalledTimes(1);
  });

  it("sem slug: nao consulta dono do numero e segue como hoje", async () => {
    mocks.prismaBase.channel.findFirst.mockResolvedValue({
      organizationId: "org-b",
      organization: { slug: "b" },
    });
    owners({ "pn-b": ["org-b"] });
    const res = await handleMetaWebhookPost(post([{ id: "w", changes: [change("pn-b")] }], "http://x/api/webhooks/meta"));
    expect(res).toEqual({ status: "accepted" });
    expect(mocks.enqueue).toHaveBeenCalledWith({ metaWebhookEventId: "evt-new", organizationId: "org-b" });
    expect(phoneOwnerQueries()).toBe(0);
  });

  it("sem slug, lote misto A+B: cada org grava e enfileira só a sua parte (Etapa 1.1)", async () => {
    routeOwners({ "pn-a": "org-a", "pn-b": "org-b" });
    owners({ "pn-a": ["org-a"], "pn-b": ["org-b"] });
    const res = await handleMetaWebhookPost(
      post([
        { id: "w1", changes: [change("pn-a")] },
        { id: "w2", changes: [change("pn-b"), change("pn-a")] },
      ], "http://x/api/webhooks/meta"),
    );
    expect(res).toEqual({ status: "accepted" });
    const bodies = mocks.prismaBase.metaWebhookEvent.create.mock.calls.map(
      (c) => JSON.stringify((c as unknown as [{ data: { rawBody: unknown } }])[0].data.rawBody),
    );
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toContain("pn-a");
    expect(bodies[0]).not.toContain("pn-b");
    expect(bodies[1]).toContain("pn-b");
    expect(bodies[1]).not.toContain("pn-a");
    expect(mocks.enqueue.mock.calls.map((c) => (c as unknown as [{ organizationId: string }])[0].organizationId)).toEqual([
      "org-a",
      "org-b",
    ]);
    // Cada parte roda no contexto da sua org.
    expect(mocks.withSystemContext.mock.calls.map((c) => c[0])).toEqual(["org-a", "org-b"]);
  });

  it("sem slug, lote misto: assinatura conferida sobre o corpo ORIGINAL; parte sem assinatura válida é recusada", async () => {
    routeOwners({ "pn-a": "org-a", "pn-b": "org-b" });
    owners({ "pn-a": ["org-a"], "pn-b": ["org-b"] });
    const original = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [{ id: "w1", changes: [change("pn-a"), change("pn-b")] }],
    });
    mocks.verify.mockImplementation((...a: unknown[]) => a[0] === original);
    const res = await handleMetaWebhookPost(
      new Request("http://x/api/webhooks/meta", {
        method: "POST",
        headers: { "x-hub-signature-256": "sha256=ok" },
        body: original,
      }),
    );
    expect(res).toEqual({ status: "accepted" });
    expect(mocks.enqueue).toHaveBeenCalledTimes(2);
    // Assinatura não casa com o original: nada é gravado nem enfileirado.
    vi.clearAllMocks();
    mocks.verify.mockImplementation(() => false);
    await handleMetaWebhookPost(
      new Request("http://x/api/webhooks/meta", {
        method: "POST",
        headers: { "x-hub-signature-256": "sha256=bad" },
        body: original,
      }),
    );
    expect(mocks.prismaBase.metaWebhookEvent.create).not.toHaveBeenCalled();
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("sem slug, lote com dois números da MESMA org: caminho de sempre (um evento)", async () => {
    routeOwners({ "pn-a": "org-a", "pn-a2": "org-a" });
    await handleMetaWebhookPost(
      post([{ id: "w1", changes: [change("pn-a"), change("pn-a2")] }], "http://x/api/webhooks/meta"),
    );
    expect(mocks.prismaBase.metaWebhookEvent.create).toHaveBeenCalledTimes(1);
    expect(mocks.enqueue).toHaveBeenCalledTimes(1);
  });

  it("numero que trocou de org (B -> A): carimbo mudou, nao usa dono antigo do cache", async () => {
    owners({ "pn-x": ["org-b"] });
    const r1 = (await handleMetaWebhookPost(post([{ id: "w", changes: [change("pn-x")] }]), ORG_A)) as unknown as { status: string };
    expect(r1).toEqual({ status: "ignored_foreign_phone" });
    owners({ "pn-x": ["org-a"] });
    mocks.stamp.value = "2";
    const r2 = await handleMetaWebhookPost(post([{ id: "w", changes: [change("pn-x")] }]), ORG_A);
    expect(r2).toEqual({ status: "accepted" });
    expect(mocks.enqueue).toHaveBeenCalledTimes(1);
  });

  it("cache curto: segundo POST do mesmo numero nao consulta o dono de novo", async () => {
    owners({ "pn-b": ["org-b"] });
    await handleMetaWebhookPost(post([{ id: "w", changes: [change("pn-b")] }]), ORG_A);
    await handleMetaWebhookPost(post([{ id: "w", changes: [change("pn-b")] }]), ORG_A);
    expect(phoneOwnerQueries()).toBe(1);
  });

  it("owner usa o mesmo predicado de processamento: sem filtro de type/provider, casa tambem phoneNumber", async () => {
    owners({ "pn-b": ["org-b"] });
    await handleMetaWebhookPost(post([{ id: "w", changes: [change("pn-b")] }]), ORG_A);
    const call = mocks.prismaBase.channel.findMany.mock.calls.find((c) => {
      const w = (c[0] as { where: { OR?: unknown[] } }).where;
      return !!(w.OR?.[0] as { config?: unknown })?.config;
    });
    const where = (call![0] as { where: Record<string, unknown> }).where;
    expect(where).not.toHaveProperty("type");
    expect(where).not.toHaveProperty("provider");
    expect(where.OR).toEqual([
      { config: { path: ["phoneNumberId"], equals: "pn-b" } },
      { phoneNumber: "pn-b" },
    ]);
  });

  it("numero migrou de B para A: B antiga (config) e A so pela coluna phoneNumber -> processa na URL de A", async () => {
    ownerRows([
      { organizationId: "org-b", config: { phoneNumberId: "pn-x" }, phoneNumber: null },
      { organizationId: "org-a", config: {}, phoneNumber: "pn-x" },
    ]);
    const res = await handleMetaWebhookPost(post([{ id: "w", changes: [change("pn-x")] }]), ORG_A);
    expect(res).toEqual({ status: "accepted" });
    expect(mocks.enqueue).toHaveBeenCalledWith({ metaWebhookEventId: "evt-new", organizationId: "org-a" });
  });

  it("numero so na coluna phoneNumber de B: continua ignorado na URL de A", async () => {
    ownerRows([{ organizationId: "org-b", config: {}, phoneNumber: "pn-y" }]);
    const res = await handleMetaWebhookPost(post([{ id: "w", changes: [change("pn-y")] }]), ORG_A);
    expect(res).toEqual({ status: "ignored_foreign_phone" });
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });
});
