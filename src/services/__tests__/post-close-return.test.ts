import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  conversationFindFirst: vi.fn(),
  ticketFindUnique: vi.fn(),
  prevFindFirst: vi.fn(),
  settings: {} as Record<string, string>,
  /** Orgs sem rota humana (distribuição desligada, Por Leads ou sem widget). */
  noRouteOrgs: new Set<string>(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: { conversation: { findFirst: mocks.conversationFindFirst } } }));
vi.mock("@/lib/prisma-base", () => ({
  prismaBase: { conversation: { findUnique: mocks.ticketFindUnique, findFirst: mocks.prevFindFirst } },
}));
vi.mock("@/lib/org-settings", () => ({
  getOrgSettingFor: async (_org: string, key: string) => mocks.settings[key] ?? null,
  getOrgSettingOrDefault: async (key: string, fallback: string) => mocks.settings[key] ?? fallback,
}));
vi.mock("@/services/distribution/return-route", () => ({
  orgHasHumanRoute: async (org: string) => !mocks.noRouteOrgs.has(org),
}));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));

import { isCourtesyOnlyInbound, isReturnToHumanTicket, resolvePostCloseInbound } from "../post-close-return";

const NOW = new Date("2026-01-10T12:00:00Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);
const resolved = (overrides: Partial<{ closedAt: Date; hasHumanReply: boolean }> = {}) => ({
  id: "conv-old",
  organizationId: "org-1",
  channelId: "ch-1",
  closedAt: minutesAgo(5),
  hasHumanReply: false,
  ...overrides,
});

const base = { contactId: "contact-1", channel: "whatsapp", channelId: "ch-1", messageType: "text", now: NOW };

describe("mensagem logo depois de uma conversa encerrada", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.noRouteOrgs.clear();
    for (const k of Object.keys(mocks.settings)) delete mocks.settings[k];
    mocks.conversationFindFirst.mockResolvedValue(null);
  });

  it("cortesia dentro da janela fica na conversa encerrada", async () => {
    mocks.conversationFindFirst.mockResolvedValueOnce(resolved());
    const out = await resolvePostCloseInbound({ ...base, text: "Ta bm obrigado" });
    expect(out).toMatchObject({ kind: "courtesy", conversation: { id: "conv-old" }, windowMinutes: 15 });
    // Procura só o que foi encerrado nos últimos 15 minutos, no mesmo canal.
    const where = mocks.conversationFindFirst.mock.calls[0][0].where as { closedAt: { gte: Date }; channelId: string; status: string };
    expect(where.status).toBe("RESOLVED");
    expect(where.channelId).toBe("ch-1");
    expect(where.closedAt.gte.getTime()).toBe(minutesAgo(15).getTime());
  });

  it("cortesia sem conversa encerrada recente: caminho normal", async () => {
    const out = await resolvePostCloseInbound({ ...base, text: "ok" });
    expect(out).toBeNull();
  });

  it("pergunta com conteúdo não é cortesia; após atendimento de pessoa vai para a equipe", async () => {
    mocks.conversationFindFirst.mockResolvedValueOnce(resolved({ hasHumanReply: true, closedAt: minutesAgo(40) }));
    const out = await resolvePostCloseInbound({ ...base, text: "A solicitação foi aberta?" });
    expect(out).toMatchObject({ kind: "return_to_human", windowMinutes: 60 });
    const where = mocks.conversationFindFirst.mock.calls[0][0].where as { closedAt: { gte: Date } };
    expect(where.closedAt.gte.getTime()).toBe(minutesAgo(60).getTime());
  });

  it("org sem rota humana: retorno após pessoa não vai para a equipe, a IA atende (unrouted)", async () => {
    mocks.noRouteOrgs.add("org-1");
    mocks.conversationFindFirst.mockResolvedValueOnce(resolved({ hasHumanReply: true, closedAt: minutesAgo(40) }));
    const out = await resolvePostCloseInbound({ ...base, text: "A solicitação foi aberta?" });
    expect(out).toMatchObject({ kind: "return_to_human_unrouted", conversation: { id: "conv-old" }, windowMinutes: 60 });
  });

  it("cross-org: sem rota na org B não muda a org A", async () => {
    mocks.noRouteOrgs.add("org-B");
    mocks.conversationFindFirst.mockResolvedValueOnce(resolved({ hasHumanReply: true, organizationId: "org-1" } as never));
    const a = await resolvePostCloseInbound({ ...base, text: "A solicitação foi aberta?" });
    expect(a).toMatchObject({ kind: "return_to_human" });
    mocks.conversationFindFirst.mockResolvedValueOnce({ ...resolved({ hasHumanReply: true }), organizationId: "org-B" });
    const b = await resolvePostCloseInbound({ ...base, text: "A solicitação foi aberta?" });
    expect(b).toMatchObject({ kind: "return_to_human_unrouted" });
  });

  it("pergunta após atendimento do agente de IA: caminho normal (a IA pode atender)", async () => {
    mocks.conversationFindFirst.mockResolvedValueOnce(resolved({ hasHumanReply: false }));
    const out = await resolvePostCloseInbound({ ...base, text: "E o prazo?" });
    expect(out).toBeNull();
  });

  it("mídia nunca é cortesia", async () => {
    mocks.conversationFindFirst.mockResolvedValue(resolved());
    expect(isCourtesyOnlyInbound("ok", "image")).toBe(false);
    // Adiamento logo depois do encerramento fica na conversa encerrada, sem IA.
    expect(isCourtesyOnlyInbound("Estou no trabalho chamou depoos", "text")).toBe(true);
    const out = await resolvePostCloseInbound({ ...base, text: "ok", messageType: "image" });
    expect(out).toBeNull();
  });

  it("janelas configuráveis; \"0\" desliga", async () => {
    mocks.settings["conversation.postCloseCourtesyMinutes"] = "0";
    mocks.settings["conversation.postCloseReturnToHumanMinutes"] = "0";
    mocks.conversationFindFirst.mockResolvedValue(resolved({ hasHumanReply: true }));
    expect(await resolvePostCloseInbound({ ...base, text: "obrigado" })).toBeNull();
    expect(await resolvePostCloseInbound({ ...base, text: "e agora?" })).toBeNull();
    expect(mocks.conversationFindFirst).not.toHaveBeenCalled();

    mocks.settings["conversation.postCloseCourtesyMinutes"] = "30";
    const out = await resolvePostCloseInbound({ ...base, text: "valeu" });
    expect(out).toMatchObject({ kind: "courtesy", windowMinutes: 30 });
  });

  it("erro no banco não derruba o inbound", async () => {
    mocks.conversationFindFirst.mockRejectedValue(new Error("conexão perdida"));
    expect(await resolvePostCloseInbound({ ...base, text: "obrigado" })).toBeNull();
  });
});

describe("estado persistido de retorno ao humano (isReturnToHumanTicket)", () => {
  beforeEach(() => mocks.noRouteOrgs.clear());

  const ticket = (o: Record<string, unknown> = {}) => ({
    organizationId: "org-1",
    contactId: "contact-1",
    channel: "whatsapp",
    channelId: "ch-1",
    status: "OPEN",
    createdAt: minutesAgo(10),
    assignedTo: null,
    messages: [{ direction: "in" }],
    ...o,
  });
  const prev = (o: Record<string, unknown> = {}) => ({ closedAt: minutesAgo(12), hasHumanReply: true, ...o });

  beforeEach(() => {
    vi.clearAllMocks();
    for (const k of Object.keys(mocks.settings)) delete mocks.settings[k];
    mocks.ticketFindUnique.mockResolvedValue(ticket());
    mocks.prevFindFirst.mockResolvedValue(prev());
  });

  it("vale para o ticket novo e para qualquer mensagem seguinte, sem expirar por relógio", async () => {
    expect(await isReturnToHumanTicket("conv-1")).toBe(true);
    // Ticket aberto no minuto 59 do encerramento segue da equipe depois do minuto 60.
    mocks.ticketFindUnique.mockResolvedValue(ticket({ createdAt: minutesAgo(1) }));
    mocks.prevFindFirst.mockResolvedValue(prev({ closedAt: minutesAgo(60) }));
    expect(await isReturnToHumanTicket("conv-1")).toBe(true);
  });

  it("o prazo decide só se o ticket nasceu como retorno (e 0 desliga)", async () => {
    mocks.prevFindFirst.mockResolvedValue(prev({ closedAt: minutesAgo(200) }));
    expect(await isReturnToHumanTicket("conv-1")).toBe(false);
    mocks.prevFindFirst.mockResolvedValue(prev());
    mocks.settings["conversation.postCloseReturnToHumanMinutes"] = "0";
    expect(await isReturnToHumanTicket("conv-1")).toBe(false);
  });

  it("org sem rota humana: o ticket sem dono não é da equipe, a IA pode atender; com pessoa dona segue dela", async () => {
    mocks.noRouteOrgs.add("org-1");
    expect(await isReturnToHumanTicket("conv-1")).toBe(false);
    mocks.ticketFindUnique.mockResolvedValue(ticket({ assignedTo: { type: "HUMAN" } }));
    expect(await isReturnToHumanTicket("conv-1")).toBe(true);
    // Outra org com rota humana: nada muda.
    mocks.ticketFindUnique.mockResolvedValue(ticket({ organizationId: "org-2" }));
    expect(await isReturnToHumanTicket("conv-1")).toBe(true);
  });

  it("pessoa respondeu sem assumir: continua da equipe, a IA não assume", async () => {
    mocks.ticketFindUnique.mockResolvedValue(ticket({ hasHumanReply: true }));
    expect(await isReturnToHumanTicket("conv-1")).toBe(true);
  });

  it("dono humano continua valendo; dono agente de IA volta ao caminho normal", async () => {
    mocks.ticketFindUnique.mockResolvedValue(ticket({ assignedTo: { type: "HUMAN" } }));
    expect(await isReturnToHumanTicket("conv-1")).toBe(true);
    mocks.ticketFindUnique.mockResolvedValue(ticket({ assignedTo: { type: "AI" } }));
    expect(await isReturnToHumanTicket("conv-1")).toBe(false);
  });

  it("ticket aberto por envio nosso (1ª mensagem de saída ou sem mensagem): caminho normal", async () => {
    mocks.ticketFindUnique.mockResolvedValue(ticket({ messages: [{ direction: "out" }] }));
    expect(await isReturnToHumanTicket("conv-1")).toBe(false);
    mocks.ticketFindUnique.mockResolvedValue(ticket({ messages: [] }));
    expect(await isReturnToHumanTicket("conv-1")).toBe(false);
  });

  it("outros canais (webchat, Instagram, Messenger) não entram", async () => {
    mocks.ticketFindUnique.mockResolvedValue(ticket({ channel: "instagram" }));
    expect(await isReturnToHumanTicket("conv-1")).toBe(false);
  });

  it("encerramento anterior sem resposta de pessoa ou inexistente: não vale", async () => {
    mocks.prevFindFirst.mockResolvedValue(prev({ hasHumanReply: false }));
    expect(await isReturnToHumanTicket("conv-1")).toBe(false);
    mocks.prevFindFirst.mockResolvedValue(null);
    expect(await isReturnToHumanTicket("conv-1")).toBe(false);
  });

  it("ticket encerrado, inexistente ou erro de banco: caminho normal", async () => {
    mocks.ticketFindUnique.mockResolvedValue(ticket({ status: "RESOLVED" }));
    expect(await isReturnToHumanTicket("conv-1")).toBe(false);
    mocks.ticketFindUnique.mockResolvedValue(null);
    expect(await isReturnToHumanTicket("conv-1")).toBe(false);
    mocks.ticketFindUnique.mockRejectedValue(new Error("db"));
    expect(await isReturnToHumanTicket("conv-1")).toBe(false);
  });
});
