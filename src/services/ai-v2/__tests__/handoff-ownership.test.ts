import { beforeEach, describe, expect, it, vi } from "vitest";

import { freshState, makeFakePrisma, type FakeState } from "@/test-setup/fake-ownership-db";

/**
 * Modo de propriedade por destino na transferência da IA: cada modo em cada
 * tipo de destino, validação do destino, falha mecânica, precedência. Banco em
 * memória + funções reais de dono; só a distribuição inteligente e a por leads
 * são substituídas por gravadores (elas têm teste de motor próprio). Três
 * nichos fictícios: o código não conhece nome de área, etapa ou tag.
 */

const h = vi.hoisted(() => ({
  state: null as unknown as FakeState,
  db: null as unknown,
  departments: [] as Array<Record<string, unknown>>,
  agents: [] as Array<Record<string, unknown>>,
  rules: [] as Array<Record<string, unknown>>,
  executeDistribution: vi.fn(async (_a: Record<string, unknown>): Promise<Record<string, unknown>> => ({ success: true, selectedUserId: "h-2", selectedUserName: "Pessoa B" })),
  leadsExecute: vi.fn(async (_a: Record<string, unknown>) => ({ success: true, selectedUserId: "h-2", selectedUserName: "Pessoa B" })),
  trace: vi.fn(),
  enqueue: vi.fn(async (_a: Record<string, unknown>) => undefined),
}));

vi.mock("@/lib/prisma", () => ({ get prisma() { return h.db; }, allocateOrgNumber: vi.fn() }));
vi.mock("@/lib/request-context", async (orig) => ({ ...(await orig<object>()), getOrgIdOrThrow: () => "org-1", getOrgIdOrNull: () => "org-1" }));
vi.mock("@/services/activity-log", async (orig) => ({
  ...(await orig<object>()),
  runLogEvent: async (tx: { activityEvent: { create: (a: { data: unknown }) => Promise<unknown> } }, input: Record<string, unknown>) => { await tx.activityEvent.create({ data: input }); },
}));
vi.mock("@/services/deals", async (orig) => ({ ...(await orig<object>()), invalidateBoardsForPipelines: vi.fn(async () => undefined) }));
vi.mock("@/lib/realtime-events", async (orig) => ({ ...(await orig<object>()), publishConversationTimelineUpdated: vi.fn() }));
vi.mock("@/services/distribution", () => ({ executeDistribution: h.executeDistribution }));
vi.mock("@/services/distribution/pending-shared", () => ({ ensureConversationInWaitingQueue: h.enqueue }));
vi.mock("@/services/distribution/leads/engine", () => ({ executeLeadsDistribution: h.leadsExecute }));
vi.mock("../leads-handoff", () => ({ eligibleUserIdsForScope: vi.fn(async () => ["h-2"]) }));
vi.mock("@/services/conversation-department-event", () => ({ logConversationDepartmentChange: vi.fn(async () => undefined) }));
vi.mock("@/services/lead-distribution", () => ({ isAgentAvailable: vi.fn(async (id: string) => id !== "h-off") }));
vi.mock("@/services/ai/turn-manager", () => ({ requeueTurnForAssignee: vi.fn(async () => undefined) }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock("../trace", () => ({ traceStep: h.trace }));

import { normalizeV2Config } from "@/lib/ai-v2/config";
import type { V2Destination } from "@/lib/ai-v2/types";
import type { OwnershipMode } from "@/lib/ownership-modes";
import { simpleHandoff } from "../handoff";
import { handoffRoutingOptions } from "../handoff-options";

const NICHOS = [
  { nome: "clínica odontológica fictícia", deals: 1 },
  { nome: "escola de idiomas fictícia", deals: 2 },
  { nome: "oficina mecânica fictícia", deals: 3 },
];

function seed(deals: number, owners: { contact?: string | null; deal?: string | null; others?: string | null } = {}) {
  const s = freshState();
  s.users = [
    { id: "ai-1", name: "Agente de origem", type: "AI", organizationId: "org-1" },
    { id: "ai-dest", name: "Agente de destino", type: "AI", organizationId: "org-1" },
    { id: "ai-other-org", name: "Agente de outra org", type: "AI", organizationId: "org-2" },
    { id: "h-1", name: "Pessoa A", type: "HUMAN", organizationId: "org-1" },
    { id: "h-2", name: "Pessoa B", type: "HUMAN", organizationId: "org-1" },
    { id: "h-off", name: "Pessoa removida", type: "HUMAN", organizationId: "org-1", isErased: true },
    { id: "h-other-org", name: "Pessoa de outra org", type: "HUMAN", organizationId: "org-2" },
  ];
  s.contacts = [{ id: "ct-1", name: "Cliente", assignedToId: owners.contact ?? null }];
  s.conversations = [{ id: "conv-1", contactId: "ct-1", externalId: "ext-1", assignedToId: "ai-1", departmentId: "dep-conv" }];
  s.deals = Array.from({ length: deals }, (_, i) => ({ id: `d-${i + 1}`, contactId: "ct-1", status: "OPEN" as const, ownerId: i === 0 ? (owners.deal ?? null) : (owners.others ?? null), pipelineId: "pipe-1" }));
  h.state = s;
  h.departments = [
    { id: "dep-1", organizationId: "org-1", keepDealOwner: false },
    { id: "dep-keep", organizationId: "org-1", keepDealOwner: true },
    { id: "dep-conv", organizationId: "org-1", keepDealOwner: false },
    { id: "dep-other-org", organizationId: "org-2", keepDealOwner: false },
  ];
  h.agents = [
    { id: "agent-dest", organizationId: "org-1", userId: "ai-dest", engine: "simple", active: true },
    { id: "agent-off", organizationId: "org-1", userId: "ai-dest", engine: "simple", active: false },
    { id: "agent-other-org", organizationId: "org-2", userId: "ai-other-org", engine: "simple", active: true },
    { id: "agent-user-gone", organizationId: "org-1", userId: "h-off", engine: "simple", active: true },
  ];
  h.rules = [
    { id: "rule-ok", organizationId: "org-1", isActive: true, mode: "ROUND_ROBIN", lastIndex: -1, members: [{ userId: "h-2" }] },
    { id: "rule-nobody", organizationId: "org-1", isActive: true, mode: "ROUND_ROBIN", lastIndex: -1, members: [{ userId: "h-off" }] },
    { id: "rule-empty", organizationId: "org-1", isActive: true, mode: "ROUND_ROBIN", lastIndex: -1, members: [] },
    { id: "rule-off", organizationId: "org-1", isActive: false, mode: "ROUND_ROBIN", lastIndex: -1, members: [{ userId: "h-2" }] },
    { id: "rule-other-org", organizationId: "org-2", isActive: true, mode: "ROUND_ROBIN", lastIndex: -1, members: [{ userId: "h-2" }] },
  ];
  h.db = makeFakePrisma(s, { department: () => h.departments, aIAgentConfig: () => h.agents, distributionRule: () => h.rules });
  return s;
}

const cfg = (handoff: Record<string, unknown> = {}, dest: V2Destination = { type: "department", id: "dep-1" }) =>
  normalizeV2Config({ name: "Agente", tone: "cordial", handoff: { defaultDestination: dest, ...handoff } });

async function go(destination: V2Destination, handoff: Record<string, unknown> = {}) {
  const config = cfg(handoff, destination);
  await simpleHandoff({
    conversationId: "conv-1",
    contactId: "ct-1",
    dealId: "d-1",
    destination: config.handoff.defaultDestination,
    ...handoffRoutingOptions(config, config.handoff.defaultDestination),
  });
}

const conv = () => h.state.conversations[0];
const contactOwner = () => h.state.contacts[0].assignedToId;
const owners = () => h.state.deals.map((d) => d.ownerId);
const untouchedAside = () => h.state.activityEvents.length === 0 && h.state.dealEvents.length === 0;

beforeEach(() => {
  vi.clearAllMocks();
  h.executeDistribution.mockResolvedValue({ success: true, selectedUserId: "h-2", selectedUserName: "Pessoa B" });
});

describe.each(NICHOS)("destino direto × modo ($nome)", ({ deals }) => {
  const DIRECT: Array<[string, V2Destination]> = [
    ["pessoa", { type: "user", id: "h-2" }],
    ["agente de IA", { type: "ai_agent", id: "agent-dest" }],
    ["regra de distribuição (com alguém disponível)", { type: "distribution_rule", id: "rule-ok" }],
  ];
  const targetOf = (d: V2Destination) => (d.type === "ai_agent" ? "ai-dest" : "h-2");

  describe.each(DIRECT)("%s", (_nome, destination) => {
    it("conversation_only: só a conversa muda, mesmo com dono humano no contato e nos negócios", async () => {
      seed(deals, { contact: "h-1", deal: "h-1", others: "h-1" });
      await go({ ...destination, ownership: "conversation_only" });
      expect(conv().assignedToId).toBe(targetOf(destination));
      expect(contactOwner()).toBe("h-1");
      expect(owners()).toEqual(Array(deals).fill("h-1"));
    });

    it("take_over: conversa, contato e todos os negócios abertos", async () => {
      seed(deals, { contact: "h-1", deal: "h-1", others: "h-1" });
      await go({ ...destination, ownership: "take_over" });
      expect(conv().assignedToId).toBe(targetOf(destination));
      expect(contactOwner()).toBe(targetOf(destination));
      expect(owners()).toEqual(Array(deals).fill(targetOf(destination)));
    });

    it("take_over_unless_human: dono humano fica; sem dono ou dono IA, só o negócio em escopo muda", async () => {
      seed(deals, { contact: "h-1", deal: "h-1", others: null });
      await go({ ...destination, ownership: "take_over_unless_human" });
      expect(conv().assignedToId).toBe(targetOf(destination));
      expect(contactOwner()).toBe("h-1");
      expect(h.state.deals[0].ownerId).toBe("h-1");

      seed(deals, { contact: null, deal: "ai-1", others: null });
      await go({ ...destination, ownership: "take_over_unless_human" });
      expect(contactOwner()).toBe(targetOf(destination));
      expect(h.state.deals[0].ownerId).toBe(targetOf(destination));
      expect(h.state.deals.slice(1).map((d) => d.ownerId)).toEqual(Array(deals - 1).fill(null));
    });

    it("follow_department: o departamento da conversa decide (mantém dono humano → só conversa; senão assume)", async () => {
      seed(deals, { contact: "h-1", deal: "h-1" });
      h.departments.find((d) => d.id === "dep-conv")!.keepDealOwner = true;
      await go({ ...destination, ownership: "follow_department" });
      expect(contactOwner()).toBe("h-1");
      expect(h.state.deals[0].ownerId).toBe("h-1");

      // Departamento mantém dono, mas o negócio não tem dono humano: assume.
      seed(deals, { contact: null, deal: "ai-1" });
      h.departments.find((d) => d.id === "dep-conv")!.keepDealOwner = true;
      await go({ ...destination, ownership: "follow_department" });
      expect(contactOwner()).toBe(targetOf(destination));

      // Departamento não mantém dono: assume tudo.
      seed(deals, { contact: "h-1", deal: "h-1" });
      await go({ ...destination, ownership: "follow_department" });
      expect(contactOwner()).toBe(targetOf(destination));
      expect(h.state.deals[0].ownerId).toBe(targetOf(destination));
    });

    it("troca de dono grava evento com a origem do repasse", async () => {
      seed(deals, { contact: null, deal: null });
      await go({ ...destination, ownership: "take_over_unless_human" });
      const ev = h.state.activityEvents.find((e) => e.type === "ASSIGNEE_CHANGED");
      expect(ev).toMatchObject({ conversationId: "conv-1", meta: expect.objectContaining({ origin: "ai_handoff", ownership: "take_over_unless_human" }) });
    });

    it("pessoa assumiu a conversa no meio do caminho: nada é sobrescrito e o aviso fica no rastro", async () => {
      seed(deals, { contact: null, deal: null });
      h.state.conversations[0].assignedToId = "h-1";
      await go({ ...destination, ownership: "take_over" });
      expect(conv().assignedToId).toBe("h-1");
      expect(contactOwner()).toBeNull();
      expect(owners()).toEqual(Array(deals).fill(null));
      expect(untouchedAside()).toBe(true);
      expect(h.trace).toHaveBeenCalledWith("transferência", expect.stringContaining("já assumiu"));
    });
  });
});

describe("destinos que passam pela distribuição levam o modo", () => {
  const MODES: OwnershipMode[] = ["follow_department", "conversation_only", "take_over", "take_over_unless_human"];
  const distArgs = () => h.executeDistribution.mock.calls[0][0];

  it.each(MODES)("departamento (%s): o motor recebe o modo e nenhum 'keepDealOwner' (o modo vale mais que 'o que transferir')", async (mode) => {
    seed(1);
    await go({ type: "department", id: "dep-1", ownership: mode }, { transferScope: "conversation_only" });
    expect(distArgs()).toMatchObject({ conversationId: "conv-1", departmentId: "dep-1", triggerSource: "AI_AGENT", reassign: true, ownershipMode: mode });
    expect(distArgs()).not.toHaveProperty("keepDealOwner");
  });

  it.each(MODES)("regra sem ninguém disponível (%s): a falha mecânica carrega o modo do destino original", async (mode) => {
    seed(1);
    await go({ type: "distribution_rule", id: "rule-nobody", ownership: mode });
    expect(distArgs()).toMatchObject({ conversationId: "conv-1", reassign: true, ownershipMode: mode });
    expect(distArgs()).not.toHaveProperty("departmentId");
    // Sem ninguém disponível a IA larga a conversa (caminho de sempre): ela fica na fila da equipe.
    expect(conv().assignedToId).toBeNull();
  });

  it.each(MODES)("regra sem membros (%s): idem", async (mode) => {
    seed(1);
    await go({ type: "distribution_rule", id: "rule-empty", ownership: mode });
    expect(distArgs()).toMatchObject({ ownershipMode: mode });
  });

  it.each(MODES)("destino desconhecido/automação (%s): cai na distribuição geral com o modo", async (mode) => {
    seed(1);
    await go({ type: "automation", id: "qualquer", ownership: mode });
    expect(distArgs()).toMatchObject({ ownershipMode: mode, reassign: true });
  });

  it.each(MODES)("por leads (%s): o motor de leads recebe o modo", async (mode) => {
    seed(1);
    await go({ type: "department", id: "dep-1", ownership: mode }, { leads: { enabled: true, roleIds: ["r-1"], userIds: ["h-2"] } });
    expect(h.leadsExecute.mock.calls[0][0]).toMatchObject({ conversationId: "conv-1", ownershipMode: mode, onlyUserIds: ["h-2"] });
    expect(h.executeDistribution).not.toHaveBeenCalled();
  });

  it("só marcar o departamento (tag_only): nada de dono muda, com ou sem modo", async () => {
    seed(1, { contact: "h-1", deal: "h-1" });
    await go({ type: "department", id: "dep-1", ownership: "take_over" }, { departmentDistribution: "tag_only" });
    expect(h.executeDistribution).not.toHaveBeenCalled();
    expect(contactOwner()).toBe("h-1");
  });
});

describe("destino de outra organização ou inativo, com modo explícito", () => {
  const INVALIDOS: Array<[string, V2Destination]> = [
    ["pessoa de outra organização", { type: "user", id: "h-other-org" }],
    ["pessoa removida", { type: "user", id: "h-off" }],
    ["pessoa que não existe", { type: "user", id: "nao-existe" }],
    ["pessoa sem id", { type: "user" }],
    ["agente de outra organização", { type: "ai_agent", id: "agent-other-org" }],
    ["agente desligado", { type: "ai_agent", id: "agent-off" }],
    ["agente cujo usuário foi removido", { type: "ai_agent", id: "agent-user-gone" }],
    ["regra de outra organização", { type: "distribution_rule", id: "rule-other-org" }],
    ["regra desligada", { type: "distribution_rule", id: "rule-off" }],
    ["regra que não existe", { type: "distribution_rule", id: "nao-existe" }],
    ["departamento de outra organização", { type: "department", id: "dep-other-org" }],
  ];

  it.each(INVALIDOS)("%s: devolve a conversa à equipe (sem responsável) e não mexe em contato, negócio nem eventos", async (_n, destination) => {
    for (const mode of ["follow_department", "conversation_only", "take_over", "take_over_unless_human"] as OwnershipMode[]) {
      seed(2, { contact: "h-1", deal: "h-1", others: "h-1" });
      await go({ ...destination, ownership: mode });
      expect(conv().assignedToId).toBeNull();
      expect(contactOwner()).toBe("h-1");
      expect(owners()).toEqual(["h-1", "h-1"]);
      expect(untouchedAside()).toBe(true);
      expect(h.executeDistribution).not.toHaveBeenCalled();
      expect(h.leadsExecute).not.toHaveBeenCalled();
    }
  });

  it("os destinos válidos equivalentes passam pela mesma validação", async () => {
    seed(1);
    await go({ type: "user", id: "h-2", ownership: "conversation_only" });
    expect(conv().assignedToId).toBe("h-2");
    seed(1);
    await go({ type: "ai_agent", id: "agent-dest", ownership: "conversation_only" });
    expect(conv().assignedToId).toBe("ai-dest");
    seed(1);
    await go({ type: "distribution_rule", id: "rule-ok", ownership: "conversation_only" });
    expect(conv().assignedToId).toBe("h-2");
  });
});

describe("opções de roteamento: precedência e ausência", () => {
  const withMode = (ownership?: OwnershipMode) => cfg({ transferScope: "conversation_only" }, { type: "department", id: "dep-1", ...(ownership ? { ownership } : {}) });

  it("sem modo no destino: 'o que transferir' do agente vale como sempre e a chave 'ownership' nem aparece", () => {
    const c = withMode();
    const opts = handoffRoutingOptions(c, c.handoff.defaultDestination);
    expect(opts).toStrictEqual({ leads: undefined, departmentDistribution: "org", keepDealOwner: true });
    expect(Object.keys(opts)).not.toContain("ownership");
    expect(handoffRoutingOptions(c)).toStrictEqual(opts);
  });

  it("com modo no destino: o modo vence 'o que transferir'", () => {
    const c = withMode("take_over");
    expect(handoffRoutingOptions(c, c.handoff.defaultDestination)).toStrictEqual({ leads: undefined, departmentDistribution: "org", keepDealOwner: null, ownership: "take_over" });
  });

  it("valor de modo desconhecido volta a ausente na leitura da config e no roteamento", () => {
    const c = cfg({}, { type: "user", id: "h-2", ownership: "inventado" as unknown as OwnershipMode });
    expect(c.handoff.defaultDestination.ownership).toBeUndefined();
    expect(Object.keys(handoffRoutingOptions(c, { type: "user", ownership: "inventado" as unknown as OwnershipMode }))).not.toContain("ownership");
  });
});
