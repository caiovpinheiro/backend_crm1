import { beforeEach, describe, expect, it, vi } from "vitest";

import { freshState, makeFakePrisma, type FakeState } from "@/test-setup/fake-ownership-db";

/**
 * Modos de propriedade aplicados de verdade, sobre um banco em memória e as
 * funções reais de dono de `deals.ts`. Três nichos fictícios (mesmo código,
 * dados diferentes): nenhuma regra depende de nome de área, etapa ou tag.
 */

const h = vi.hoisted(() => ({ state: null as unknown as FakeState, db: null as unknown }));

vi.mock("@/lib/prisma", () => ({
  get prisma() { return h.db; },
  allocateOrgNumber: vi.fn(),
}));
vi.mock("@/lib/request-context", async (orig) => ({ ...(await orig<object>()), getOrgIdOrThrow: () => "org-1", getOrgIdOrNull: () => "org-1" }));
vi.mock("@/services/activity-log", async (orig) => ({
  ...(await orig<object>()),
  runLogEvent: async (tx: { activityEvent: { create: (a: { data: unknown }) => Promise<unknown> } }, input: Record<string, unknown>) => {
    await tx.activityEvent.create({ data: input });
  },
}));
vi.mock("@/services/deals", async (orig) => ({ ...(await orig<object>()), invalidateBoardsForPipelines: vi.fn(async () => undefined) }));
const fire = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => undefined));
vi.mock("@/services/automation-triggers", () => ({ fireTrigger: fire }));
vi.mock("@/lib/realtime-events", async (orig) => ({ ...(await orig<object>()), publishConversationTimelineUpdated: vi.fn() }));

import { assignWithOwnership } from "../ownership-apply";
import type { OwnershipMode } from "@/lib/ownership-modes";
import type { OwnershipPlan } from "../ownership-mode";

type Niche = { nome: string; deals: number };
const NICHOS: Niche[] = [
  { nome: "clínica odontológica fictícia", deals: 1 },
  { nome: "escola de idiomas fictícia", deals: 2 },
  { nome: "oficina mecânica fictícia", deals: 3 },
];

function seed(niche: Niche, owners: { contact?: string | null; deal?: string | null; others?: string | null } = {}) {
  const s = freshState();
  s.users = [
    { id: "ai-1", name: "Agente de origem", type: "AI", organizationId: "org-1" },
    { id: "ai-2", name: "Agente de destino", type: "AI", organizationId: "org-1" },
    { id: "h-1", name: "Pessoa A", type: "HUMAN", organizationId: "org-1" },
    { id: "h-2", name: "Pessoa B (destino)", type: "HUMAN", organizationId: "org-1" },
    { id: "h-off", name: "Pessoa removida", type: "HUMAN", organizationId: "org-1", isErased: true },
  ];
  s.contacts = [{ id: "ct-1", name: "Cliente", assignedToId: owners.contact ?? null }];
  s.conversations = [
    { id: "conv-1", contactId: "ct-1", externalId: "ext-1", assignedToId: "ai-1", departmentId: null },
    { id: "conv-old", contactId: "ct-1", externalId: "ext-0", assignedToId: "h-1", departmentId: null, status: "RESOLVED" },
  ];
  s.deals = Array.from({ length: niche.deals }, (_, i) => ({
    id: `d-${i + 1}`,
    contactId: "ct-1",
    status: "OPEN" as const,
    ownerId: i === 0 ? (owners.deal ?? null) : (owners.others ?? null),
    pipelineId: "pipe-1",
  }));
  h.state = s;
  h.db = makeFakePrisma(s);
  return s;
}

const run = (plan: OwnershipPlan, mode: OwnershipMode, userId = "h-2") =>
  assignWithOwnership({ plan, mode, conversationId: "conv-1", userId, contactId: "ct-1", dealId: "d-1", origin: "ai_handoff" });

const dealOwner = (id: string) => h.state.deals.find((d) => d.id === id)?.ownerId;
const contactOwner = () => h.state.contacts[0].assignedToId;
const convOwner = (id = "conv-1") => h.state.conversations.find((c) => c.id === id)?.assignedToId;
const eventTypes = () => h.state.activityEvents.map((e) => e.type);

describe.each(NICHOS)("modos de propriedade ($nome)", (niche) => {
  describe("conversation_only", () => {
    it.each([
      ["sem dono", null],
      ["dono IA", "ai-1"],
      ["dono humano", "h-1"],
    ])("contato e negócios com %s: só a conversa muda", async (_label, owner) => {
      seed(niche, { contact: owner, deal: owner, others: owner });
      const r = await run("conversation_only", "conversation_only");
      expect(r).toEqual({ status: "assigned", conversationChanged: true });
      expect(convOwner()).toBe("h-2");
      expect(contactOwner()).toBe(owner);
      for (const d of h.state.deals) expect(d.ownerId).toBe(owner);
      expect(convOwner("conv-old")).toBe("h-1");
      expect(eventTypes()).toEqual(["ASSIGNEE_CHANGED"]);
      expect(h.state.dealEvents).toHaveLength(0);
    });
  });

  describe("take_over (responsável único: todos os negócios abertos)", () => {
    it("troca conversa, contato, todos os negócios abertos e as outras conversas do contato, inclusive de dono humano", async () => {
      seed(niche, { contact: "h-1", deal: "h-1", others: "h-1" });
      await run("take_over", "take_over");
      expect(convOwner()).toBe("h-2");
      expect(convOwner("conv-old")).toBe("h-2");
      expect(contactOwner()).toBe("h-2");
      for (const d of h.state.deals) expect(d.ownerId).toBe("h-2");
      // Evento de cada troca real, com a origem.
      expect(h.state.dealEvents.filter((e) => e.type === "OWNER_CHANGED")).toHaveLength(niche.deals);
      expect(eventTypes().filter((t) => t === "ASSIGNEE_CHANGED")).toHaveLength(2);
      expect(eventTypes()).toContain("CONTACT_OWNER_CHANGED");
      for (const e of h.state.dealEvents) expect(e.meta).toMatchObject({ via: "ai_handoff", ownership: "take_over" });
    });
  });

  describe("take_over_unless_human", () => {
    it("sem dono ou com dono IA: conversa, contato e SÓ o negócio em escopo mudam", async () => {
      for (const owner of [null, "ai-1"] as const) {
        seed(niche, { contact: owner, deal: owner, others: owner });
        await run("unless_human", "take_over_unless_human");
        expect(convOwner()).toBe("h-2");
        expect(contactOwner()).toBe("h-2");
        expect(dealOwner("d-1")).toBe("h-2");
        // Os outros negócios abertos não são do escopo: ficam como estavam.
        for (const d of h.state.deals.filter((x) => x.id !== "d-1")) expect(d.ownerId).toBe(owner);
        expect(h.state.dealEvents).toHaveLength(1);
        expect(h.state.dealEvents[0].meta).toMatchObject({ via: "ai_handoff", ownership: "take_over_unless_human" });
      }
    });

    it("dono humano nunca é trocado: contato e negócio humanos ficam; a conversa muda", async () => {
      seed(niche, { contact: "h-1", deal: "h-1", others: "h-1" });
      await run("unless_human", "take_over_unless_human");
      expect(convOwner()).toBe("h-2");
      expect(contactOwner()).toBe("h-1");
      for (const d of h.state.deals) expect(d.ownerId).toBe("h-1");
      expect(h.state.dealEvents).toHaveLength(0);
      expect(eventTypes()).toEqual(["ASSIGNEE_CHANGED"]);
    });

    it("dono humano removido (inativo) continua sendo humano: não é trocado", async () => {
      seed(niche, { contact: "h-off", deal: "h-off" });
      await run("unless_human", "take_over_unless_human");
      expect(contactOwner()).toBe("h-off");
      expect(dealOwner("d-1")).toBe("h-off");
    });

    it("cada um por si: contato humano e negócio sem dono → só o negócio muda", async () => {
      seed(niche, { contact: "h-1", deal: null });
      await run("unless_human", "take_over_unless_human");
      expect(contactOwner()).toBe("h-1");
      expect(dealOwner("d-1")).toBe("h-2");
    });

    it("sem negócio em escopo, nenhum negócio muda", async () => {
      seed(niche, { contact: null, deal: null, others: null });
      await assignWithOwnership({ plan: "unless_human", mode: "take_over_unless_human", conversationId: "conv-1", userId: "h-2", contactId: "ct-1", dealId: null, origin: "ai_handoff" });
      expect(contactOwner()).toBe("h-2");
      for (const d of h.state.deals) expect(d.ownerId).toBeNull();
    });
  });

  describe("compare-and-set: humano que assumiu não é sobrescrito", () => {
    it.each([
      ["conversation_only", "conversation_only"],
      ["take_over", "take_over"],
      ["unless_human", "take_over_unless_human"],
    ] as Array<[OwnershipPlan, OwnershipMode]>)("%s: conversa já é de uma pessoa → nada muda, nem contato nem negócio, nem evento", async (plan, mode) => {
      seed(niche, { contact: null, deal: null, others: null });
      h.state.conversations[0].assignedToId = "h-1";
      const r = await run(plan, mode);
      expect(r).toEqual({ status: "kept_human", humanUserId: "h-1" });
      expect(convOwner()).toBe("h-1");
      expect(contactOwner()).toBeNull();
      for (const d of h.state.deals) expect(d.ownerId).toBeNull();
      expect(h.state.activityEvents).toHaveLength(0);
      expect(h.state.dealEvents).toHaveLength(0);
    });

    it("corrida: a pessoa assume entre a leitura e a escrita → a escrita condicional perde", async () => {
      seed(niche, { contact: null, deal: null });
      h.state.beforeConversationWrite = () => { h.state.conversations[0].assignedToId = "h-1"; };
      const r = await run("take_over", "take_over");
      expect(r.status).toBe("kept_human");
      expect(convOwner()).toBe("h-1");
      expect(contactOwner()).toBeNull();
      expect(dealOwner("d-1")).toBeNull();
    });

    it("conversa já é do escolhido: sem troca e sem evento duplicado", async () => {
      seed(niche);
      h.state.conversations[0].assignedToId = "h-2";
      const r = await run("conversation_only", "conversation_only");
      expect(r).toEqual({ status: "assigned", conversationChanged: false });
      expect(h.state.activityEvents).toHaveLength(0);
    });
  });

  describe("eventos de histórico", () => {
    it("troca real grava ASSIGNEE_CHANGED com origem, modo e de quem para quem", async () => {
      seed(niche);
      await run("conversation_only", "conversation_only");
      expect(h.state.activityEvents).toHaveLength(1);
      expect(h.state.activityEvents[0]).toMatchObject({
        type: "ASSIGNEE_CHANGED",
        entityType: "CONVERSATION",
        conversationId: "conv-1",
        oldValue: "Agente de origem",
        newValue: "Pessoa B (destino)",
        meta: { fromUserId: "ai-1", toUserId: "h-2", origin: "ai_handoff", ownership: "conversation_only" },
      });
    });

    it("tudo na mesma transação: falha ao gravar um evento desfaz as trocas", async () => {
      seed(niche, { contact: null, deal: null });
      const original = (h.db as { dealEvent: { create: unknown } }).dealEvent.create;
      (h.db as { dealEvent: { create: unknown } }).dealEvent.create = async () => { throw new Error("db"); };
      await expect(run("unless_human", "take_over_unless_human")).rejects.toThrow("db");
      expect(convOwner()).toBe("ai-1");
      expect(contactOwner()).toBeNull();
      expect(dealOwner("d-1")).toBeNull();
      expect(h.state.activityEvents).toHaveLength(0);
      (h.db as { dealEvent: { create: unknown } }).dealEvent.create = original;
    });
  });

  it("destino IA com take_over: leva o dono humano para a IA (é por isso que o validador avisa)", async () => {
    seed(niche, { contact: "h-1", deal: "h-1" });
    await run("take_over", "take_over", "ai-2");
    expect(contactOwner()).toBe("ai-2");
    expect(dealOwner("d-1")).toBe("ai-2");
  });

  it("destino IA com unless_human: dono humano fica", async () => {
    seed(niche, { contact: "h-1", deal: "h-1" });
    await run("unless_human", "take_over_unless_human", "ai-2");
    expect(contactOwner()).toBe("h-1");
    expect(dealOwner("d-1")).toBe("h-1");
    expect(convOwner()).toBe("ai-2");
  });
});

beforeEach(() => vi.clearAllMocks());

describe("origem da atribuição (assignedVia) e gatilho agent_changed", () => {
  const flush = () => new Promise((r) => setTimeout(r, 100));

  it.each([
    ["conversation_only", "conversation_only"],
    ["take_over", "take_over"],
    ["unless_human", "take_over_unless_human"],
  ] as Array<[OwnershipPlan, OwnershipMode]>)("%s: assignedVia antigo da conversa e do negócio é zerado", async (plan, mode) => {
    seed(NICHOS[0], { contact: null, deal: null });
    h.state.conversations[0].assignedVia = "leads";
    h.state.deals[0].assignedVia = "leads";
    await run(plan, mode);
    expect(h.state.conversations[0].assignedVia).toBeNull();
    if (plan !== "conversation_only") expect(h.state.deals[0].assignedVia).toBeNull();
    else expect(h.state.deals[0].assignedVia).toBe("leads");
  });

  it("unless_human dispara agent_changed uma vez, só para o negócio que mudou, no formato do take_over", async () => {
    seed(NICHOS[1], { contact: null, deal: "ai-1", others: null });
    await run("unless_human", "take_over_unless_human");
    await flush();
    expect(fire).toHaveBeenCalledTimes(1);
    expect(fire).toHaveBeenCalledWith("agent_changed", { dealId: "d-1", contactId: "ct-1", data: { fromOwnerId: "ai-1", toOwnerId: "h-2" } });
  });

  it("unless_human com negócio de dono humano (não mudou): nenhum gatilho", async () => {
    seed(NICHOS[1], { contact: "h-1", deal: "h-1" });
    await run("unless_human", "take_over_unless_human");
    await flush();
    expect(fire).not.toHaveBeenCalled();
  });

  it("conversation_only não dispara; take_over dispara uma vez por negócio que mudou", async () => {
    seed(NICHOS[2], { contact: "h-1", deal: "h-1", others: "h-1" });
    await run("conversation_only", "conversation_only");
    await flush();
    expect(fire).not.toHaveBeenCalled();
    seed(NICHOS[2], { contact: "h-1", deal: "h-1", others: "h-1" });
    await run("take_over", "take_over");
    await flush();
    expect(fire).toHaveBeenCalledTimes(3);
  });
});
