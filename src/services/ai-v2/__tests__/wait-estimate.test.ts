import { beforeEach, describe, expect, it, vi } from "vitest";
import type { V2AgentConfig, V2Destination } from "@/lib/ai-v2/types";
import {
  buildWaitMessage,
  cachedFacts,
  computeEstimate,
  countAvailable,
  decideWaitOffer,
  defaultWaitEstimateDeps,
  estimateWait,
  medianMinutes,
  rangeLabel,
  readWaitEstimatePolicy,
  renderWaitTemplate,
  waitCacheKey,
  waitChoiceOf,
  waitOfferNote,
  type WaitEstimateDeps,
  type WaitFacts,
} from "../wait-estimate";

const mocks = vi.hoisted(() => ({
  conversation: { findMany: vi.fn() },
  distributionPending: { findMany: vi.fn() },
  distributionLog: { findMany: vi.fn() },
  message: { findMany: vi.fn() },
  department: { findFirst: vi.fn() },
  distributionResponsible: { findMany: vi.fn() },
  getDistributionResponsibles: vi.fn(),
  isDistributionEnabled: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: mocks }));
vi.mock("@/services/distribution/responsibles", () => ({ getDistributionResponsibles: mocks.getDistributionResponsibles }));
vi.mock("@/services/distribution/assignee-eligibility", () => ({ isAssigneeCurrentlyEligible: vi.fn() }));
vi.mock("@/services/distribution/enabled", () => ({ isDistributionEnabled: mocks.isDistributionEnabled }));
vi.mock("../handoff", () => ({ isRuleMemberAvailable: vi.fn() }));

function cfg(waitEstimate?: Record<string, unknown>, extra: Record<string, unknown> = {}): V2AgentConfig {
  return {
    name: "Agente",
    handoff: { defaultDestination: { type: "department", id: "dep-1" }, message: "Vou transferir.", ...(waitEstimate ? { waitEstimate } : {}) },
    ...extra,
  } as unknown as V2AgentConfig;
}

const facts = (over: Partial<WaitFacts> = {}): WaitFacts => ({ ahead: 3, agents: 2, samples: 0, medianDelayMin: null, median7dMin: null, ...over });
const base = { windowMinutes: 60, minSamples: 5, minutesPerService: 10, concurrentPerAgent: 1, minMinutes: 2, maxMinutes: 120 };

describe("política", () => {
  it("ausente, off ou modo desconhecido = null (comportamento de sempre)", () => {
    expect(readWaitEstimatePolicy(cfg())).toBeNull();
    expect(readWaitEstimatePolicy(cfg({ mode: "off" }))).toBeNull();
    expect(readWaitEstimatePolicy(cfg({ mode: "xpto" }))).toBeNull();
  });

  it("padrões e saneamento", () => {
    const p = readWaitEstimatePolicy(cfg({ mode: "above_threshold" }))!;
    expect(p).toMatchObject({ thresholdMinutes: 10, windowMinutes: 60, minSamples: 5, minutesPerService: 10, concurrentPerAgent: 1, minMinutes: 2, maxMinutes: 120, laterAction: "keep_queue" });
    expect(p.labels).toEqual(["Quero aguardar", "Chamar depois"]);
    expect(p.busyMessage).toContain("{faixa}");
    // mín >= máx volta ao padrão; janela fora de 15..240 volta ao padrão
    const q = readWaitEstimatePolicy(cfg({ mode: "always", minMinutes: 50, maxMinutes: 40, windowMinutes: 5 }))!;
    expect([q.minMinutes, q.maxMinutes, q.windowMinutes]).toEqual([2, 120, 60]);
  });

  it("modelo busy sem {faixa}/{minutos} vale o padrão; rótulos iguais voltam ao padrão", () => {
    const p = readWaitEstimatePolicy(cfg({ mode: "always", busyMessage: "Aguarde um pouco.", waitLabel: "Sim", laterLabel: "sim" }))!;
    expect(p.busyMessage).toContain("{faixa}");
    expect(p.labels).toEqual(["Quero aguardar", "Chamar depois"]);
  });

  it("encerrar sem tabulação vira manter na fila", () => {
    expect(readWaitEstimatePolicy(cfg({ mode: "always", laterAction: "close" }))!.laterAction).toBe("keep_queue");
    expect(readWaitEstimatePolicy(cfg({ mode: "always", laterAction: "close", laterTabulationId: "t1" }))!.laterAction).toBe("close");
  });
});

describe("cálculo", () => {
  it("método B (pouca amostra): rodadas × minutos fixos", () => {
    // F=3 → P=4; A=2, C=1 → ceil(4/2)=2 rodadas × 10 = 20
    const r = computeEstimate(facts(), base, true);
    expect(r).toMatchObject({ state: "busy", method: "B", position: 4, minutes: 20, range: "entre 20 e 30 min" });
  });

  it("método B usa a mediana de 7 dias quando existe", () => {
    expect(computeEstimate(facts({ median7dMin: 6 }), base, true).minutes).toBe(12);
  });

  it("atendimentos simultâneos reduzem as rodadas", () => {
    expect(computeEstimate(facts({ ahead: 7 }), { ...base, concurrentPerAgent: 2 }, true).minutes).toBe(20); // P=8, ceil(8/4)=2 × 10
  });

  it("método A (amostra suficiente): P ÷ (V/W)", () => {
    // V=12 em 60 min → 0,2/min; P=4 → 20 min
    const r = computeEstimate(facts({ samples: 12 }), base, true);
    expect(r).toMatchObject({ method: "A", minutes: 20, raw: 20 });
  });

  it("limite exato de amostras usa o método A; um a menos, o B", () => {
    expect(computeEstimate(facts({ samples: 5 }), base, true).method).toBe("A");
    expect(computeEstimate(facts({ samples: 4 }), base, true).method).toBe("B");
  });

  it("piso e teto: abaixo do mínimo sobe; acima do máximo vira 'mais de N'", () => {
    const low = computeEstimate(facts({ ahead: 0, agents: 5 }), { ...base, minutesPerService: 1 }, true);
    expect(low.minutes).toBe(2);
    const high = computeEstimate(facts({ ahead: 100, agents: 1 }), base, true);
    expect(high).toMatchObject({ minutes: 120, overMax: true, range: "mais de 120 min" });
    expect(high.raw).toBeGreaterThan(120);
  });

  it("zero atendentes dentro do horário = unknown (sem minutos)", () => {
    const r = computeEstimate(facts({ agents: 0 }), base, true);
    expect(r.state).toBe("unknown");
    expect(r.minutes).toBeUndefined();
  });

  it("fora do horário = closed, mesmo com atendentes", () => {
    expect(computeEstimate(facts(), base, false).state).toBe("closed");
  });

  it("fila gigante é cortada no teto de 500", () => {
    expect(computeEstimate(facts({ ahead: 9999 }), base, true).position).toBe(501);
  });
});

describe("faixas", () => {
  it.each([
    [2, 120, false, "cerca de 5 min"],
    [5, 120, false, "cerca de 5 min"],
    [7, 120, false, "cerca de 10 min"],
    [10, 120, false, "cerca de 10 min"],
    [11, 120, false, "entre 10 e 20 min"],
    [20, 120, false, "entre 20 e 30 min"],
    [59, 120, false, "entre 50 e 60 min"],
    [60, 120, false, "entre 60 e 90 min"],
    [100, 120, false, "entre 90 e 120 min"],
    [120, 120, true, "mais de 120 min"],
    [120, 120, false, "cerca de 120 min"],
    [110, 120, false, "entre 90 e 120 min"],
  ])("%i min (máx %i, acima=%s) → %s", (m, max, over, expected) => {
    expect(rangeLabel(m, max, over)).toBe(expected);
  });
});

describe("limiar e decisão", () => {
  const policy = (o: Record<string, unknown> = {}) => readWaitEstimatePolicy(cfg({ mode: "above_threshold", thresholdMinutes: 10, ...o }))!;
  const busy = (minutes: number) => ({ ...computeEstimate(facts(), base, true), minutes });

  it("above_threshold: abaixo ou igual ao limite não avisa; acima avisa", () => {
    expect(decideWaitOffer(policy(), busy(10), false)).toEqual({ kind: "none", reason: "below_threshold" });
    expect(decideWaitOffer(policy(), busy(11), false)).toMatchObject({ kind: "offer", state: "busy" });
  });

  it("always: avisa mesmo abaixo do limite; unknown também", () => {
    const p = policy({ mode: "always" });
    expect(decideWaitOffer(p, busy(2), false).kind).toBe("offer");
    expect(decideWaitOffer(p, computeEstimate(facts({ agents: 0 }), base, true), false)).toMatchObject({ kind: "offer", state: "unknown" });
  });

  it("above_threshold não oferece sem estimativa (unknown) nem fora do horário", () => {
    expect(decideWaitOffer(policy(), computeEstimate(facts({ agents: 0 }), base, true), false).kind).toBe("none");
    expect(decideWaitOffer(policy(), computeEstimate(facts(), base, false), false).kind).toBe("none");
  });

  it("closed: sem modelo próprio = aviso de horário de sempre; com modelo e 'always' usa o modelo", () => {
    const closed = computeEstimate(facts(), base, false);
    expect(decideWaitOffer(policy({ mode: "always" }), closed, false)).toEqual({ kind: "none", reason: "closed_default" });
    expect(decideWaitOffer(policy({ mode: "always", closedMessage: "Voltamos {horario_retorno}." }), closed, false)).toEqual({ kind: "closed_message" });
  });

  it("um aviso só por conversa", () => {
    expect(decideWaitOffer(policy({ mode: "always" }), busy(30), true)).toEqual({ kind: "none", reason: "already_offered" });
  });
});

describe("mensagem", () => {
  const p = readWaitEstimatePolicy(cfg({ mode: "always" }))!;
  const result = computeEstimate(facts(), base, true);

  it("busy usa o modelo com a faixa e dois botões", () => {
    const m = buildWaitMessage(p, { kind: "offer", state: "busy", buttons: true }, result, {} as V2AgentConfig);
    expect(m.text).toBe("Nosso volume de atendimento está alto. A previsão é que você seja atendido em entre 20 e 30 min. Você quer aguardar ou prefere nos chamar depois?");
    expect(m.labels).toEqual(["Quero aguardar", "Chamar depois"]);
  });

  it("unknown não traz minutos", () => {
    const m = buildWaitMessage(p, { kind: "offer", state: "unknown", buttons: true }, computeEstimate(facts({ agents: 0 }), base, true), {} as V2AgentConfig);
    expect(m.text).not.toMatch(/\d/);
    expect(m.labels).not.toBeNull();
  });

  it("variáveis: minutos, posição, e variável sem valor some", () => {
    expect(renderWaitTemplate("Cerca de {minutos} min, posição {posicao_fila}. Volta {horario_retorno}.", { minutos: "20", posicao_fila: "4" })).toBe("Cerca de 20 min, posição 4. Volta.");
  });

  it("só números: nenhuma variável traz nome ou telefone", () => {
    const m = buildWaitMessage(p, { kind: "offer", state: "busy", buttons: true }, result, {} as V2AgentConfig);
    expect(m.text).not.toMatch(/\d{8,}|@/);
    expect(waitOfferNote(result)).toBe("Previsão informada: entre 20 e 30 min (3 à frente, 2 disponíveis, 0 atendimentos na janela de 60 min).");
    expect(waitOfferNote(result, "later", "keep_queue")).toContain("Escolha: chamar depois (segue na fila).");
  });

  it("escolha do cliente: botão, número e texto livre", async () => {
    const { matchPendingOption } = await import("../interactive");
    const labels = ["Quero aguardar", "Chamar depois"];
    expect(waitChoiceOf(labels, matchPendingOption(labels, "Quero aguardar"))).toBe("wait");
    expect(waitChoiceOf(labels, matchPendingOption(labels, "2"))).toBe("later");
    expect(waitChoiceOf(labels, matchPendingOption(labels, "qual o prazo?"))).toBeNull();
  });
});

describe("auxiliares", () => {
  it("mediana em minutos", () => {
    expect(medianMinutes([])).toBeNull();
    expect(medianMinutes([60_000, 180_000, 600_000])).toBe(3);
    expect(medianMinutes([60_000, 180_000])).toBe(2);
  });

  it("disponível = elegível ou barrado só por fila cheia", () => {
    expect(countAvailable([
      { eligible: true, blockedReasons: [] },
      { eligible: false, blockedReasons: ["QUEUE_LIMIT_REACHED"] },
      { eligible: false, blockedReasons: ["QUEUE_LIMIT_REACHED", "OFFLINE"] },
      { eligible: false, blockedReasons: ["OFFLINE"] },
    ])).toBe(2);
  });
});

describe("estimateWait (falha aberta)", () => {
  const policy = readWaitEstimatePolicy(cfg({ mode: "always" }))!;
  const deps = (load: WaitEstimateDeps["loadFacts"]): WaitEstimateDeps => ({ now: () => new Date("2026-12-10T15:00:00Z"), loadFacts: load });
  const input = (destination: V2Destination) => ({ config: cfg(), destination });

  it("destino agente de IA ou automação: não calcula nem consulta", async () => {
    const load = vi.fn();
    expect(await estimateWait(input({ type: "ai_agent", id: "a" }), policy, deps(load))).toBeNull();
    expect(await estimateWait(input({ type: "automation", id: "a" }), policy, deps(load))).toBeNull();
    expect(load).not.toHaveBeenCalled();
  });

  it("erro na consulta = sem previsão", async () => {
    expect(await estimateWait(input({ type: "department", id: "d" }), policy, deps(async () => { throw new Error("boom"); }))).toBeNull();
  });

  it("calcula com a origem informada", async () => {
    const r = await estimateWait(input({ type: "department", id: "d" }), policy, deps(async () => ({ facts: facts(), origin: "cache" })));
    expect(r).toMatchObject({ state: "busy", origin: "cache", minutes: 20 });
  });
});

describe("cache", () => {
  it("45 s por org+destino: a segunda leitura não vai ao banco", async () => {
    const store = new Map<string, unknown>();
    const wrap = async <T,>(key: string, _ttl: number, loader: () => Promise<T>): Promise<T> => {
      if (store.has(key)) return store.get(key) as T;
      const v = await loader();
      store.set(key, v);
      return v;
    };
    const loader = vi.fn(async () => facts());
    const key = waitCacheKey("org-1", { type: "department", id: "d1" }, 60);
    expect((await cachedFacts(key, loader, wrap)).origin).toBe("db");
    expect((await cachedFacts(key, loader, wrap)).origin).toBe("cache");
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("a chave leva a org: mesmo id de departamento em duas orgs não se mistura", () => {
    const a = waitCacheKey("org-1", { type: "department", id: "d1" }, 60);
    const b = waitCacheKey("org-2", { type: "department", id: "d1" }, 60);
    expect(a).not.toBe(b);
    expect(a).toContain("org-1");
  });

  it("o TTL passado ao cache é de 45 s", async () => {
    const wrap = vi.fn(async <T,>(_k: string, _t: number, l: () => Promise<T>) => l());
    await cachedFacts("k", async () => facts(), wrap as never);
    expect(wrap.mock.calls[0][1]).toBe(45);
  });
});

describe("consultas reais (multi-tenant)", () => {
  const policy = readWaitEstimatePolicy(cfg({ mode: "always" }))!;
  const view = (userId: string, over: Record<string, unknown> = {}) => ({ userId, eligible: true, blockedReasons: [], departments: [{ id: "dep-1", name: "x", weight: null }], ...over });
  const noCache = async <T,>(_k: string, _t: number, l: () => Promise<T>) => l();

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isDistributionEnabled.mockResolvedValue(true);
    mocks.department.findFirst.mockResolvedValue({ distributionEnabled: true, distributionMode: "smart" });
    mocks.distributionResponsible.findMany.mockResolvedValue([{ userId: "u1" }, { userId: "u2" }, { userId: "u3" }]);
    mocks.getDistributionResponsibles.mockResolvedValue([view("u1"), view("u2", { eligible: false, blockedReasons: ["QUEUE_LIMIT_REACHED"] }), view("u3", { eligible: false, blockedReasons: ["OFFLINE"] })]);
    mocks.conversation.findMany.mockResolvedValue([{ id: "c1" }, { id: "c2" }]);
    mocks.distributionPending.findMany.mockResolvedValue([{ conversationId: "c2" }]);
    mocks.distributionLog.findMany.mockResolvedValue([]);
    mocks.message.findMany.mockResolvedValue([]);
    vi.doMock("@/lib/cache", () => ({ cache: { wrap: noCache } }));
  });

  it("toda consulta leva organizationId explícito", async () => {
    const deps = await defaultWaitEstimateDeps("org-1", cfg());
    const r = await estimateWait({ config: cfg(), destination: { type: "department", id: "dep-1" } }, policy, deps);
    expect(r).not.toBeNull();
    for (const model of [mocks.conversation, mocks.distributionPending, mocks.distributionLog]) {
      for (const call of model.findMany.mock.calls) expect(call[0].where.organizationId).toBe("org-1");
    }
    expect(mocks.department.findFirst.mock.calls[0][0].where.organizationId).toBe("org-1");
  });

  it("à frente = conversas do departamento + pendências do destino, sem contar duas vezes; disponíveis = elegíveis ou só fila cheia", async () => {
    const deps = await defaultWaitEstimateDeps("org-1", cfg());
    const r = await estimateWait({ config: cfg(), destination: { type: "department", id: "dep-1" } }, policy, deps);
    // c1, c2 da conversa + c2 da pendência (filtrada pelo departamento no banco) → c1, c2
    expect(r?.ahead).toBe(2);
    expect(r?.agents).toBe(2);
  });

  it("departamento de outra org (não existe nesta) = sem previsão", async () => {
    mocks.department.findFirst.mockResolvedValue(null);
    const deps = await defaultWaitEstimateDeps("org-2", cfg());
    const r = await estimateWait({ config: cfg(), destination: { type: "department", id: "dep-1" } }, policy, deps);
    expect(r).toBeNull();
    expect(mocks.conversation.findMany).not.toHaveBeenCalled();
  });

  it("ritmo: respostas humanas depois de cada distribuição, com mediana do atraso", async () => {
    const t0 = new Date("2026-12-10T14:00:00Z").getTime();
    mocks.distributionLog.findMany.mockResolvedValue(
      Array.from({ length: 6 }, (_, i) => ({ conversationId: `k${i}`, createdAt: new Date(t0 + i * 60_000) })),
    );
    mocks.message.findMany.mockResolvedValue(
      Array.from({ length: 6 }, (_, i) => ({ conversationId: `k${i}`, createdAt: new Date(t0 + i * 60_000 + 4 * 60_000) })),
    );
    const deps = await defaultWaitEstimateDeps("org-1", cfg());
    const r = await estimateWait({ config: cfg(), destination: { type: "department", id: "dep-1" } }, policy, deps);
    expect(r).toMatchObject({ method: "A", samples: 6 });
    const msgWhere = mocks.message.findMany.mock.calls[0][0].where;
    expect(msgWhere).toMatchObject({ organizationId: "org-1", direction: "out", authorType: "human", isPrivate: false });
    expect(mocks.distributionLog.findMany.mock.calls[0][0].where).toMatchObject({ success: true, departmentId: "dep-1" });
  });

  it("destino pessoa: fila é a dela; destino que não resolve = sem previsão (null)", async () => {
    mocks.department.findFirst.mockResolvedValue({ distributionEnabled: true, distributionMode: "smart" });
    const deps = await defaultWaitEstimateDeps("org-1", cfg());
    // regra inexistente na org → erro de destino → sem previsão
    const r = await estimateWait({ config: cfg(), destination: { type: "distribution_rule", id: "r1" } }, policy, deps);
    expect(r).toBeNull();
  });

  it("departamento sem id e sem departamento na conversa: sem previsão (não vira unknown)", async () => {
    const deps = await defaultWaitEstimateDeps("org-1", cfg());
    const r = await estimateWait({ config: cfg(), destination: { type: "department" } }, policy, deps);
    expect(r).toBeNull();
  });
});
