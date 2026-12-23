import { beforeEach, describe, expect, it, vi } from "vitest";

import { freshState, makeFakePrisma, type FakeState } from "@/test-setup/fake-ownership-db";

/**
 * GOLDEN MASTER: com o modo de propriedade AUSENTE (e fila nula) o resultado
 * da transferência é o do legado, byte a byte. As asserções abaixo foram
 * escritas contra o `origin/main` acaf2558 e rodam SEM alteração na branch do
 * modo por destino. Cada caminho registra: dono da conversa, do contato e dos
 * negócios, eventos gravados e o que foi pedido à distribuição.
 *
 * Os dez caminhos: (1) departamento, (2) pessoa, (3) regra com alguém
 * disponível, (4) regra sem ninguém, (5) destino desconhecido, (6) por leads,
 * (7) agente de IA, (8) departamento com "só a conversa" do agente,
 * (9) só marcar o departamento. A fila inteligente, a fila de leads e a
 * proteção contra laço/limite têm golden master próprio
 * (`distribution/__tests__/golden-master-queue.test.ts` e
 * `handoff-golden-master-protection.test.ts`).
 */

const h = vi.hoisted(() => ({
  state: null as unknown as FakeState,
  db: null as unknown,
  departments: [] as Array<Record<string, unknown>>,
  agents: [] as Array<Record<string, unknown>>,
  rules: [] as Array<Record<string, unknown>>,
  executeDistribution: vi.fn(async (_a: Record<string, unknown>): Promise<Record<string, unknown>> => ({ success: true, selectedUserId: "h-2", selectedUserName: "Pessoa B" })),
  leadsExecute: vi.fn(async (_a: Record<string, unknown>) => ({ success: true, selectedUserId: "h-2", selectedUserName: "Pessoa B" })),
  requeue: vi.fn(async (_id: string) => undefined),
}));

vi.mock("@/lib/prisma", () => ({ get prisma() { return h.db; }, allocateOrgNumber: vi.fn() }));
vi.mock("@/lib/request-context", async (orig) => ({ ...(await orig<object>()), getOrgIdOrThrow: () => "org-1", getOrgIdOrNull: () => "org-1" }));
vi.mock("@/services/distribution", () => ({ executeDistribution: h.executeDistribution }));
vi.mock("@/services/distribution/leads/engine", () => ({ executeLeadsDistribution: h.leadsExecute }));
vi.mock("../leads-handoff", () => ({ eligibleUserIdsForScope: vi.fn(async () => ["h-2"]) }));
vi.mock("@/services/conversation-department-event", () => ({ logConversationDepartmentChange: vi.fn(async () => undefined) }));
vi.mock("@/services/lead-distribution", () => ({ isAgentAvailable: vi.fn(async (id: string) => id !== "h-off") }));
vi.mock("@/services/ai/turn-manager", () => ({ requeueTurnForAssignee: h.requeue }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock("../trace", () => ({ traceStep: vi.fn() }));

import { normalizeV2Config } from "@/lib/ai-v2/config";
import type { V2Destination } from "@/lib/ai-v2/types";
import { simpleHandoff } from "../handoff";
import { handoffRoutingOptions } from "../handoff-options";

function seed() {
  const s = freshState();
  s.users = [
    { id: "ai-1", name: "Agente de origem", type: "AI", organizationId: "org-1" },
    { id: "ai-dest", name: "Agente de destino", type: "AI", organizationId: "org-1" },
    { id: "h-1", name: "Pessoa A", type: "HUMAN", organizationId: "org-1" },
    { id: "h-2", name: "Pessoa B", type: "HUMAN", organizationId: "org-1" },
    { id: "h-off", name: "Indisponível", type: "HUMAN", organizationId: "org-1" },
  ];
  s.contacts = [{ id: "ct-1", name: "Cliente", assignedToId: "h-1" }];
  s.conversations = [{ id: "conv-1", contactId: "ct-1", externalId: "ext-1", assignedToId: "ai-1", departmentId: "dep-conv" }];
  s.deals = [
    { id: "d-1", contactId: "ct-1", status: "OPEN", ownerId: "h-1", pipelineId: "pipe-1" },
    { id: "d-2", contactId: "ct-1", status: "OPEN", ownerId: "h-1", pipelineId: "pipe-1" },
  ];
  h.state = s;
  h.departments = [{ id: "dep-1", organizationId: "org-1", keepDealOwner: false }, { id: "dep-conv", organizationId: "org-1", keepDealOwner: false }];
  h.agents = [{ id: "agent-dest", organizationId: "org-1", userId: "ai-dest", engine: "simple", active: true }];
  h.rules = [
    { id: "rule-ok", organizationId: "org-1", isActive: true, mode: "ROUND_ROBIN", lastIndex: -1, members: [{ userId: "h-2" }] },
    { id: "rule-nobody", organizationId: "org-1", isActive: true, mode: "ROUND_ROBIN", lastIndex: -1, members: [{ userId: "h-off" }] },
  ];
  h.db = makeFakePrisma(s, { department: () => h.departments, aIAgentConfig: () => h.agents, distributionRule: () => h.rules });
}

async function go(destination: V2Destination, handoff: Record<string, unknown> = {}) {
  const config = normalizeV2Config({ name: "Agente", tone: "cordial", handoff: { defaultDestination: destination, ...handoff } });
  await simpleHandoff({
    conversationId: "conv-1",
    contactId: "ct-1",
    dealId: "d-1",
    destination: config.handoff.defaultDestination,
    ...handoffRoutingOptions(config),
  });
  return {
    conversa: { dono: h.state.conversations[0].assignedToId, departamento: h.state.conversations[0].departmentId },
    contato: h.state.contacts[0].assignedToId,
    negocios: h.state.deals.map((d) => d.ownerId),
    eventosAtividade: h.state.activityEvents.length,
    eventosNegocio: h.state.dealEvents.length,
    distribuicao: h.executeDistribution.mock.calls.map((c) => c[0]),
    leads: h.leadsExecute.mock.calls.map((c) => c[0]),
    turnoReenfileirado: h.requeue.mock.calls.length,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  seed();
});

describe("golden master: modo de propriedade ausente = legado", () => {
  it("(1) departamento, distribuição da organização: pede ao motor exatamente como antes e deixa a conversa sem a IA", async () => {
    expect(await go({ type: "department", id: "dep-1" })).toEqual({
      conversa: { dono: null, departamento: "dep-1" },
      contato: "h-1",
      negocios: ["h-1", "h-1"],
      eventosAtividade: 0,
      eventosNegocio: 0,
      distribuicao: [{ conversationId: "conv-1", contactId: "ct-1", dealId: "d-1", triggerSource: "AI_AGENT", ownershipOrigin: "ai_agent", departmentId: "dep-1", reassign: true, allowOrgWideFallback: false }],
      leads: [],
      turnoReenfileirado: 0,
    });
  });

  it("(2) pessoa: só a conversa muda, sem evento; contato e negócios ficam como estavam", async () => {
    expect(await go({ type: "user", id: "h-2" })).toEqual({
      conversa: { dono: "h-2", departamento: "dep-conv" },
      contato: "h-1",
      negocios: ["h-1", "h-1"],
      eventosAtividade: 0,
      eventosNegocio: 0,
      distribuicao: [],
      leads: [],
      turnoReenfileirado: 0,
    });
  });

  it("(3) regra de distribuição com alguém disponível: a conversa vai ao membro, sem evento", async () => {
    expect(await go({ type: "distribution_rule", id: "rule-ok" })).toEqual({
      conversa: { dono: "h-2", departamento: "dep-conv" },
      contato: "h-1",
      negocios: ["h-1", "h-1"],
      eventosAtividade: 0,
      eventosNegocio: 0,
      distribuicao: [],
      leads: [],
      turnoReenfileirado: 0,
    });
  });

  it("(4) regra sem ninguém disponível: cai na distribuição geral sem departamento e sem escolha de dono", async () => {
    expect(await go({ type: "distribution_rule", id: "rule-nobody" })).toEqual({
      conversa: { dono: null, departamento: "dep-conv" },
      contato: "h-1",
      negocios: ["h-1", "h-1"],
      eventosAtividade: 0,
      eventosNegocio: 0,
      distribuicao: [{ conversationId: "conv-1", contactId: "ct-1", dealId: "d-1", triggerSource: "AI_AGENT", ownershipOrigin: "ai_agent", reassign: true, allowOrgWideFallback: false }],
      leads: [],
      turnoReenfileirado: 0,
    });
  });

  it("(5) destino desconhecido: distribuição geral, igual ao caminho (4)", async () => {
    expect(await go({ type: "automation", id: "qualquer" })).toEqual({
      conversa: { dono: null, departamento: "dep-conv" },
      contato: "h-1",
      negocios: ["h-1", "h-1"],
      eventosAtividade: 0,
      eventosNegocio: 0,
      distribuicao: [{ conversationId: "conv-1", contactId: "ct-1", dealId: "d-1", triggerSource: "AI_AGENT", ownershipOrigin: "ai_agent", reassign: true, allowOrgWideFallback: false }],
      leads: [],
      turnoReenfileirado: 0,
    });
  });

  it("(6) por leads: o motor de leads recebe o recorte e nada mais (sem escolha de dono)", async () => {
    expect(await go({ type: "department", id: "dep-1" }, { leads: { enabled: true, roleIds: ["r-1"], userIds: ["h-2"] } })).toEqual({
      conversa: { dono: null, departamento: "dep-1" },
      contato: "h-1",
      negocios: ["h-1", "h-1"],
      eventosAtividade: 0,
      eventosNegocio: 0,
      distribuicao: [],
      leads: [{
        conversationId: "conv-1",
        contactId: "ct-1",
        dealId: "d-1",
        triggerSource: "SYSTEM",
        ownershipOrigin: "ai_agent",
        reassign: true,
        onlyUserIds: ["h-2"],
        pendingScope: { departmentId: "dep-1", roleIds: ["r-1"], userIds: ["h-2"] },
      }],
      turnoReenfileirado: 0,
    });
  });

  it("(7) agente de IA: a conversa vai ao usuário do agente e o turno é reenfileirado; contato e negócios não mudam", async () => {
    const config = normalizeV2Config({ name: "Agente", tone: "cordial", handoff: { defaultDestination: { type: "ai_agent", id: "agent-dest" } } });
    await simpleHandoff({ conversationId: "conv-1", contactId: "ct-1", dealId: "d-1", turnId: "turn-1", destination: config.handoff.defaultDestination, ...handoffRoutingOptions(config) });
    expect(h.state.conversations[0].assignedToId).toBe("ai-dest");
    expect(h.state.contacts[0].assignedToId).toBe("h-1");
    expect(h.state.deals.map((d) => d.ownerId)).toEqual(["h-1", "h-1"]);
    expect(h.state.activityEvents).toHaveLength(0);
    expect(h.requeue).toHaveBeenCalledWith("turn-1");
  });

  it("(8) 'só a conversa' do agente em destino departamento: pede ao motor com keepDealOwner=true, como antes", async () => {
    const out = await go({ type: "department", id: "dep-1" }, { transferScope: "conversation_only" });
    expect(out.distribuicao).toEqual([{ conversationId: "conv-1", contactId: "ct-1", dealId: "d-1", triggerSource: "AI_AGENT", ownershipOrigin: "ai_agent", departmentId: "dep-1", reassign: true, allowOrgWideFallback: false, keepDealOwner: true }]);
  });

  it("(9) só marcar o departamento: grava o departamento e não distribui nem mexe em dono", async () => {
    expect(await go({ type: "department", id: "dep-1" }, { departmentDistribution: "tag_only" })).toEqual({
      conversa: { dono: null, departamento: "dep-1" },
      contato: "h-1",
      negocios: ["h-1", "h-1"],
      eventosAtividade: 0,
      eventosNegocio: 0,
      distribuicao: [],
      leads: [],
      turnoReenfileirado: 0,
    });
  });

  it("opções de roteamento sem nada configurado: exatamente as de sempre", () => {
    const config = normalizeV2Config({ name: "Agente", tone: "cordial", handoff: { defaultDestination: { type: "department" } } });
    expect(handoffRoutingOptions(config)).toStrictEqual({ leads: undefined, departmentDistribution: "org", keepDealOwner: null });
  });

  it("a config sem 'ownership' em nenhum destino sai da leitura sem a chave", () => {
    const config = normalizeV2Config({ name: "Agente", tone: "cordial", handoff: { defaultDestination: { type: "user", id: "h-2", message: "oi" } }, themes: [{ id: "t", name: "T", instructions: "i", when: ["x"], handoffDestination: { type: "department", id: "dep-1" } }] });
    expect(config.handoff.defaultDestination).toStrictEqual({ type: "user", id: "h-2", message: "oi" });
    expect(config.themes[0].handoffDestination).toStrictEqual({ type: "department", id: "dep-1" });
  });
});
