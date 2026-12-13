/**
 * Ticket que voltou de um atendimento de pessoa (`returnToHuman`) no motor de
 * distribuição REAL, num Postgres descartável.
 *
 * O handler pula o 1º atendimento da IA (`skipAiFirstAttendance`) e agora
 * também não abre o turno do agente. Aqui:
 *  - o inbound do sistema não sorteia: o ticket fica SEM dono, a IA não é atribuída e o
 *    retorno entra na fila humana com origem AUTOMATION;
 *  - pedida a distribuição (automação/pessoa): sem ninguém disponível a pendência
 *    da fila real é criada; com pessoa disponível ela recebe o ticket;
 *  - controle negativo: o mesmo ticket sem dono, entregue ao resolvedor do
 *    agente (o que o turno de IA fazia), vira dono = agente de IA. É por isso
 *    que o handler não pode abrir o turno.
 *
 * Só roda com as TRÊS travas (skip não é validação):
 *   - DATABASE_URL em localhost/127.0.0.1/::1;
 *   - nome do banco terminado em `_test`;
 *   - RETORNO_HUMANO_SYNTHETIC_DB=1.
 * Preparação, num Postgres local descartável:
 *   createdb crm_retorno_test
 *   DATABASE_URL=postgresql://<user>@localhost:5432/crm_retorno_test npx prisma db push --skip-generate
 *   DATABASE_URL=... RETORNO_HUMANO_SYNTHETIC_DB=1 npx vitest run src/services/distribution/__tests__/return-to-human.integration.test.ts
 */
import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { runWithContext } from "@/lib/request-context";
import { hostnameFromConnectionUrl, isDigitalOceanManagedHost } from "@/lib/warn-public-do-managed-hosts";
import { aiTurnSkipReason } from "@/services/ai/inbound-turn-gate";

function isSafeLocalPostgres(url: string | undefined): boolean {
  if (!url?.trim()) return false;
  const host = hostnameFromConnectionUrl(url);
  if (!host || isDigitalOceanManagedHost(host)) return false;
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}
function isTestDatabaseName(url: string | undefined): boolean {
  try {
    return new URL(url ?? "").pathname.replace(/^\//, "").endsWith("_test");
  } catch {
    return false;
  }
}
const ENABLED =
  isSafeLocalPostgres(process.env.DATABASE_URL) &&
  isTestDatabaseName(process.env.DATABASE_URL) &&
  process.env.RETORNO_HUMANO_SYNTHETIC_DB === "1";

vi.mock("@/services/automation-triggers", () => ({ fireTrigger: vi.fn(async () => undefined) }));
vi.mock("@/lib/realtime-events", async (orig) => ({
  ...(await orig<object>()),
  publishConversationTimelineUpdated: vi.fn(),
  publishConversationAssigned: vi.fn(),
}));

const sfx = randomBytes(4).toString("hex");
const WIDGET = "smart_distribution";
const ids: Record<string, string> = {};
let createdWidget = false;
const asOrg = <T,>(fn: () => Promise<T>) =>
  Promise.resolve(runWithContext({ organizationId: ids.org, userId: ids.h1, isSuperAdmin: false }, fn)) as Promise<T>;

describe.skipIf(!ENABLED)("ticket devolvido à equipe no motor de distribuição real (Postgres descartável)", () => {
  let db: typeof import("@/lib/prisma-base").prismaBase;
  let seq = 0;

  async function newTicket() {
    seq += 1;
    const contact = await db.contact.create({
      data: { organizationId: ids.org, number: seq, name: `c-${seq}-${sfx}` } as never,
      select: { id: true },
    });
    const conv = await db.conversation.create({
      data: { organizationId: ids.org, channel: "whatsapp", number: seq, contactId: contact.id, assignedToId: null, lastInboundAt: new Date() } as never,
      select: { id: true },
    });
    return { contactId: contact.id, convId: conv.id };
  }
  const owner = async (convId: string) =>
    (await db.conversation.findUnique({ where: { id: convId }, select: { assignedToId: true } }))?.assignedToId ?? null;
  const pending = (convId: string) =>
    db.distributionPending.findMany({ where: { conversationId: convId, status: "PENDING" }, select: { id: true } });
  const setHuman = (status: "ONLINE" | "OFFLINE") =>
    db.agentStatus.upsert({
      where: { userId: ids.h1 },
      create: { organizationId: ids.org, userId: ids.h1, status },
      update: { status },
    });

  beforeAll(async () => {
    ({ prismaBase: db } = await import("@/lib/prisma-base"));
    const org = await db.organization.create({ data: { name: `RET ${sfx}`, slug: `ret-${sfx}` }, select: { id: true } });
    ids.org = org.id;
    const mk = async (k: string, type: "HUMAN" | "AI") =>
      (await db.user.create({ data: { name: k, email: `${k}-${sfx}@t.local`, role: "MEMBER", type, organizationId: org.id }, select: { id: true } })).id;
    ids.h1 = await mk("h1", "HUMAN");
    ids.ai = await mk("ai", "AI");
    await db.distributionResponsible.create({
      data: { organizationId: org.id, userId: ids.h1, participates: true, queueLimit: 10 },
    });
    await db.aIAgentConfig.create({
      data: { organizationId: org.id, userId: ids.ai, active: true, engine: "simple", systemPromptTemplate: "x" } as never,
    });
    const widget = await db.widget.findUnique({ where: { slug: WIDGET }, select: { id: true } });
    if (!widget) {
      await db.widget.create({
        data: { slug: WIDGET, name: "Distribuição", description: "x", icon: "route", category: "x", ownerType: "INTERNAL", status: "ONLINE" },
      });
      createdWidget = true;
    }
    await db.organizationWidget.create({ data: { organizationId: org.id, widgetSlug: WIDGET, status: "ACTIVE" } });
    // IA ligada para atendimento novo: sem o gate do handler, o resolvedor atribuiria o agente.
    await db.organizationSetting.create({ data: { organizationId: org.id, key: "ai.newAttendanceEnabled", value: "true" } });
  }, 60_000);

  afterAll(async () => {
    if (!ids.org) return;
    await db.distributionPending.deleteMany({ where: { organizationId: ids.org } }).catch(() => undefined);
    await db.distributionLog.deleteMany({ where: { organizationId: ids.org } }).catch(() => undefined);
    for (const m of ["conversation", "contact", "agentStatus", "distributionResponsible", "organizationWidget", "organizationSetting"] as const) {
      await (db[m] as unknown as { deleteMany: (a: unknown) => Promise<unknown> })
        .deleteMany({ where: { organizationId: ids.org } })
        .catch(() => undefined);
    }
    await db.activityEvent.deleteMany({ where: { organizationId: ids.org } }).catch(() => undefined);
    await db.user.deleteMany({ where: { organizationId: ids.org } });
    await db.organization.deleteMany({ where: { id: ids.org } });
    if (createdWidget) await db.widget.deleteMany({ where: { slug: WIDGET } }).catch(() => undefined);
  }, 60_000);

  const distribute = async (t: { convId: string; contactId: string }) => {
    const { maybeDistributeNewInboundTicket } = await import("../pending-inbound");
    await asOrg(() =>
      maybeDistributeNewInboundTicket({ conversationId: t.convId, contactId: t.contactId, assignedToId: null, skipAiFirstAttendance: true, returnToHuman: true }),
    );
  };

  const requestQueue = async (t: { convId: string; contactId: string }) => {
    const { executeDistribution } = await import("../engine");
    return asOrg(() =>
      executeDistribution({ dealId: null, contactId: t.contactId, conversationId: t.convId, distributionType: null, triggerSource: "AUTOMATION" }),
    );
  };

  it("sem pessoa disponível: ticket sem dono (Entrada), nenhum turno de IA; a fila humana existe quando alguém pede", async () => {
    await setHuman("OFFLINE");
    const t = await newTicket();
    await distribute(t);

    // Ninguém elegível: o retorno não fica sem dono nem sem fila. Entra na fila humana
    // com origem AUTOMATION (a fila mostra e a drenagem atende; SYSTEM não).
    expect(await owner(t.convId)).toBeNull();
    const queued = await db.distributionPending.findMany({ where: { conversationId: t.convId, status: "PENDING" }, select: { triggerSource: true } });
    expect(queued).toHaveLength(1);
    expect(queued[0]!.triggerSource).toContain("AUTOMATION");
    // O handler decide pelo mesmo gate: o motivo é o do pós-encerramento e só ele.
    expect(aiTurnSkipReason({ hasText: true, returnToHuman: true, automationReplied: false })).toBe("post_close_return_to_human");

    // Pedida a distribuição (automação/pessoa), sem ninguém disponível a pendência da fila real é criada.
    const r = await requestQueue(t);
    expect(r.success).toBe(false);
    expect(await owner(t.convId)).toBeNull();
    expect(await pending(t.convId)).toHaveLength(1);
  });

  it("com pessoa disponível: o inbound não atribui, mas o retorno entra na fila humana; a distribuição entrega à pessoa", async () => {
    await setHuman("ONLINE");
    const t = await newTicket();
    await distribute(t);
    expect(await owner(t.convId)).toBeNull();
    expect(await pending(t.convId)).toHaveLength(1);

    const r = await requestQueue(t);
    expect(r.success).toBe(true);
    expect(await owner(t.convId)).toBe(ids.h1);
    expect(await pending(t.convId)).toHaveLength(0);
  });

  /** Ticket aberto pelo cliente (1ª mensagem recebida) logo após atendimento de pessoa; `withPrev=false` = ticket comum. */
  async function newReturnTicket(withPrev: boolean) {
    const t = await newTicket();
    if (withPrev) {
      seq += 1;
      await db.conversation.create({
        data: {
          organizationId: ids.org, channel: "whatsapp", number: seq, contactId: t.contactId, status: "RESOLVED",
          hasHumanReply: true, closedAt: new Date(Date.now() - 60_000), createdAt: new Date(Date.now() - 3_600_000),
        } as never,
      });
    }
    await db.message.create({
      data: { organizationId: ids.org, conversationId: t.convId, direction: "in", content: "x", messageType: "text" } as never,
    });
    return t;
  }
  // Caminho do ticket existente (2ª mensagem em diante), SEM skipAiFirstAttendance: o que o handler chama.
  const distributeExisting = async (t: { convId: string; contactId: string }) => {
    const { maybeDistributeNewInboundTicket } = await import("../pending-inbound");
    await asOrg(() => maybeDistributeNewInboundTicket({ conversationId: t.convId, contactId: t.contactId, assignedToId: null }));
  };

  it("2ª mensagem do ticket de retorno, sem skip e sem pessoa disponível: a IA não assume o ticket nem o contato", async () => {
    await setHuman("OFFLINE");
    const t = await newReturnTicket(true);
    const { isReturnToHumanTicket } = await import("@/services/post-close-return");
    expect(await asOrg(() => isReturnToHumanTicket(t.convId))).toBe(true);

    await distributeExisting(t);
    await distributeExisting(t); // 3ª mensagem
    expect(await owner(t.convId)).toBeNull();
    // Fila humana com origem AUTOMATION (uma só pendência, sem SYSTEM escondida).
    const queued = await db.distributionPending.findMany({ where: { conversationId: t.convId, status: "PENDING" }, select: { triggerSource: true } });
    expect(queued).toHaveLength(1);
    expect(queued[0]!.triggerSource).toContain("AUTOMATION");
    const contact = await db.contact.findUnique({ where: { id: t.contactId }, select: { assignedToId: true } });
    expect(contact?.assignedToId ?? null).toBeNull();
    expect(await asOrg(() => isReturnToHumanTicket(t.convId))).toBe(true);
  });

  it("controle: ticket comum (sem retorno) na mesma situação, sem skip, é assumido pela IA", async () => {
    await setHuman("OFFLINE");
    const t = await newReturnTicket(false);
    await distributeExisting(t);
    expect(await owner(t.convId)).toBe(ids.ai);
  });

  it("controle negativo: o mesmo ticket sem dono, entregue ao resolvedor do agente, vira dono = IA", async () => {
    await setHuman("OFFLINE");
    const t = await newTicket();
    await distribute(t);
    expect(await owner(t.convId)).toBeNull();

    const { resolveV2AgentForConversation } = await import("@/services/ai-v2/agent-resolver");
    const resolved = await asOrg(() => resolveV2AgentForConversation(t.convId));
    expect(resolved?.userId).toBe(ids.ai);
    expect(await owner(t.convId)).toBe(ids.ai);
  });
});
