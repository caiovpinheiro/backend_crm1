import { describe, expect, it, vi } from "vitest";

import { normalizeV2Config } from "@/lib/ai-v2/config";
import type { V2AgentConfig, V2Destination } from "@/lib/ai-v2/types";
import { notifyTextProblems } from "@/services/coverage/config";
import { validateNoDestination } from "../config-validators";
import {
  DEFAULT_NO_DESTINATION_NOTICE,
  applyNoDestinationPolicy,
  blockedReason,
  checkDestinationReadiness,
  decideNoDestination,
  gateHandoffDestination,
  noDestinationNotice,
  readNoDestinationPolicy,
  type MemberView,
  type ReadinessDeps,
} from "../handoff-readiness";
import { parseV2Counters } from "../limits";

const dept: V2Destination = { type: "department", id: "dep-1" };
const otherDept: V2Destination = { type: "department", id: "dep-2" };

function baseConfig(noDestination?: Record<string, unknown>, limits?: Record<string, unknown>): V2AgentConfig {
  return normalizeV2Config({
    name: "x",
    persona: "x",
    tone: "x",
    handoff: { defaultDestination: dept, message: "Vou transferir.", ...(noDestination ? { noDestination } : {}) },
    ...(limits ? { limits } : {}),
  });
}

function makeDeps(over: Partial<ReadinessDeps> & { members?: Record<string, MemberView[]> } = {}): ReadinessDeps {
  const members = over.members ?? {};
  return {
    departmentExists: async (id) => id in members || id === "dep-1" || id === "dep-2",
    conversationDepartmentId: async () => null,
    departmentMembers: async (id) => members[id] ?? [],
    userUsable: async () => true,
    userEligible: async () => ({ eligible: true, reasons: [] }),
    ruleMembers: async () => [],
    agentAvailable: async () => true,
    ...over,
  };
}

const online: MemberView = { userId: "u1", eligible: true, blockedReasons: [] };
const offline: MemberView = { userId: "u2", eligible: false, blockedReasons: ["OFFLINE"] };
const afterHours: MemberView = { userId: "u3", eligible: false, blockedReasons: ["OUTSIDE_WORKING_HOURS"] };

describe("padrão: sem configuração, nada muda", () => {
  it("config sem noDestination não tem política e não consulta o banco", async () => {
    const cfg = baseConfig();
    expect(cfg.handoff.noDestination).toBeUndefined();
    expect(readNoDestinationPolicy(cfg)).toBeNull();
    const counters = { noDestinationKept: 0 };
    const out = await gateHandoffDestination({ config: cfg, planned: dept, conversationId: "c1", allowKeepAi: true, counters }, "org-1");
    expect(out).toEqual({ decision: { kind: "proceed" } });
    expect(out.fact).toBeUndefined();
    expect(counters).toEqual({ noDestinationKept: 0 });
  });

  it('modo "off", valor desconhecido e plano sem alternativa também são "como sempre"', () => {
    expect(readNoDestinationPolicy(baseConfig({ mode: "off" }))).toBeNull();
    expect(readNoDestinationPolicy(baseConfig({ mode: "qualquer_coisa" }))).toBeNull();
    expect(readNoDestinationPolicy(baseConfig({ mode: "fallback_department" }))).toBeNull();
    expect(readNoDestinationPolicy(baseConfig({ mode: "fallback_department", fallbackDestination: { type: "ai_agent", id: "a" } }))).toBeNull();
  });

  it("contadores antigos continuam lidos igual", () => {
    expect(parseV2Counters({ aiTransferCount: 2 })).toEqual(parseV2Counters({ aiTransferCount: 2, noDestinationKept: 0 }));
    expect(parseV2Counters({ noDestinationKept: 2, noDestinationNoticeSent: true })).toMatchObject({ noDestinationKept: 2, noDestinationNoticeSent: true });
  });
});

describe("conferência do destino", () => {
  it("destino válido com gente online não muda nada", async () => {
    const deps = makeDeps({ members: { "dep-1": [online, offline] } });
    expect(await checkDestinationReadiness(dept, { conversationId: "c", requireOnline: true }, deps)).toEqual({ ready: true, reason: "ready" });
    for (const mode of ["keep_ai", "queue_with_notice", "fallback_department"] as const) {
      const cfg = baseConfig({ mode, fallbackDestination: otherDept });
      const counters = {};
      const out = await applyNoDestinationPolicy({ config: cfg, planned: dept, conversationId: "c", allowKeepAi: true, counters }, deps);
      expect(out.decision).toEqual({ kind: "proceed" });
      expect(out.fact?.reason).toBe("ready");
      expect(counters).toEqual({ noDestinationKept: 0 });
    }
  });

  it("classifica o motivo: departamento inexistente, sem membros, ninguém online, fora do expediente", async () => {
    const ctx = { conversationId: "c", requireOnline: true };
    expect((await checkDestinationReadiness({ type: "department", id: "nao-existe" }, ctx, makeDeps({ departmentExists: async () => false }))).reason).toBe("destination_missing");
    expect((await checkDestinationReadiness(dept, ctx, makeDeps({ members: { "dep-1": [] } }))).reason).toBe("no_members");
    expect((await checkDestinationReadiness(dept, ctx, makeDeps({ members: { "dep-1": [offline] } }))).reason).toBe("no_one_online");
    expect((await checkDestinationReadiness(dept, ctx, makeDeps({ members: { "dep-1": [afterHours] } }))).reason).toBe("outside_hours");
    expect(blockedReason([{ userId: "x", eligible: false, blockedReasons: ["QUEUE_LIMIT_REACHED"] }])).toBe("no_eligible");
  });

  it("requireOnline=false só confere existência e membros", async () => {
    const deps = makeDeps({ members: { "dep-1": [offline] } });
    expect(await checkDestinationReadiness(dept, { conversationId: "c", requireOnline: false }, deps)).toEqual({ ready: true, reason: "ready" });
    expect((await checkDestinationReadiness(dept, { conversationId: "c", requireOnline: false }, makeDeps({ members: { "dep-1": [] } }))).reason).toBe("no_members");
  });

  it("departamento sem id usa o da conversa; sem nenhum, é a distribuição da organização (pronto)", async () => {
    const ctx = { conversationId: "c", requireOnline: true };
    expect(await checkDestinationReadiness({ type: "department" }, ctx, makeDeps())).toEqual({ ready: true, reason: "ready" });
    const deps = makeDeps({ conversationDepartmentId: async () => "dep-1", members: { "dep-1": [offline] } });
    expect((await checkDestinationReadiness({ type: "department" }, ctx, deps)).reason).toBe("no_one_online");
  });

  it("pessoa e regra de distribuição", async () => {
    const ctx = { conversationId: "c", requireOnline: true };
    expect((await checkDestinationReadiness({ type: "user", id: "u" }, ctx, makeDeps({ userUsable: async () => false }))).reason).toBe("destination_missing");
    expect((await checkDestinationReadiness({ type: "user", id: "u" }, ctx, makeDeps({ userEligible: async () => ({ eligible: false, reasons: ["OFFLINE"] }) }))).reason).toBe("no_one_online");
    expect((await checkDestinationReadiness({ type: "distribution_rule", id: "r" }, ctx, makeDeps({ ruleMembers: async () => null }))).reason).toBe("destination_missing");
    expect((await checkDestinationReadiness({ type: "distribution_rule", id: "r" }, ctx, makeDeps({ ruleMembers: async () => [] }))).reason).toBe("no_members");
    expect((await checkDestinationReadiness({ type: "distribution_rule", id: "r" }, ctx, makeDeps({ ruleMembers: async () => ["a"], agentAvailable: async () => false }))).reason).toBe("no_one_online");
  });

  it("agente de IA e automação nunca são barrados; erro na consulta não impede a transferência", async () => {
    const ctx = { conversationId: "c", requireOnline: true };
    expect((await checkDestinationReadiness({ type: "ai_agent", id: "a" }, ctx, makeDeps())).ready).toBe(true);
    expect((await checkDestinationReadiness({ type: "automation", id: "a" }, ctx, makeDeps())).ready).toBe(true);
    const boom = makeDeps({ departmentMembers: async () => { throw new Error("banco fora do ar"); } });
    expect(await checkDestinationReadiness(dept, ctx, boom)).toEqual({ ready: true, reason: "check_failed" });
  });
});

describe("planos quando o destino não tem quem atenda", () => {
  const deps = makeDeps({ members: { "dep-1": [offline], "dep-2": [online] } });

  it("keep_ai: a IA mantém a conversa, com aviso neutro, e conta as vezes", async () => {
    const cfg = baseConfig({ mode: "keep_ai" });
    const counters: { noDestinationKept?: number } = {};
    const out = await applyNoDestinationPolicy({ config: cfg, planned: dept, conversationId: "c", allowKeepAi: true, counters }, deps);
    expect(out.decision).toEqual({ kind: "keep_ai", notice: DEFAULT_NO_DESTINATION_NOTICE });
    expect(counters.noDestinationKept).toBe(1);
    expect(out.fact).toEqual({ policy: "keep_ai", reason: "no_one_online", outcome: "keep_ai", destinationType: "department" });
  });

  it("keep_ai: mantém uma vez só; com o aviso já enviado transfere do jeito de sempre", async () => {
    const cfg = baseConfig({ mode: "keep_ai" }, { maxAiTransfers: 50 });
    const counters: { noDestinationKept?: number; noDestinationNoticeSent?: boolean } = {};
    const first = await applyNoDestinationPolicy({ config: cfg, planned: dept, conversationId: "c", allowKeepAi: true, counters }, deps);
    expect(first.decision.kind).toBe("keep_ai");
    // Quem chama marca o aviso só quando ele saiu.
    counters.noDestinationNoticeSent = true;
    for (let i = 0; i < 3; i++) {
      const out = await applyNoDestinationPolicy({ config: cfg, planned: dept, conversationId: "c", allowKeepAi: true, counters }, deps);
      expect(out.decision.kind).toBe("proceed");
    }
    expect(counters.noDestinationKept).toBe(0);
  });

  it("keep_ai: o texto padrão não promete registro nem prazo", () => {
    expect(DEFAULT_NO_DESTINATION_NOTICE.toLowerCase()).not.toContain("registrei");
  });

  it("keep_ai fora do caminho do modelo não mantém: transfere como sempre", async () => {
    const cfg = baseConfig({ mode: "keep_ai" });
    const out = await applyNoDestinationPolicy({ config: cfg, planned: dept, conversationId: "c", allowKeepAi: false, counters: {} }, deps);
    expect(out.decision).toEqual({ kind: "proceed" });
    expect(out.fact?.reason).toBe("no_one_online");
  });

  it("fallback_department: troca por outro destino pronto, uma vez só", async () => {
    const cfg = baseConfig({ mode: "fallback_department", fallbackDestination: otherDept });
    const out = await applyNoDestinationPolicy({ config: cfg, planned: dept, conversationId: "c", allowKeepAi: true, counters: {} }, deps);
    expect(out.decision).toEqual({ kind: "redirect", destination: otherDept });
    expect(out.fact).toMatchObject({ outcome: "redirect", reason: "no_one_online", fallbackReason: "ready" });
  });

  it("fallback_department: alternativo também sem ninguém → destino original (fila), sem encadear", async () => {
    const both = makeDeps({ members: { "dep-1": [offline], "dep-2": [afterHours] } });
    const cfg = baseConfig({ mode: "fallback_department", fallbackDestination: otherDept });
    const out = await applyNoDestinationPolicy({ config: cfg, planned: dept, conversationId: "c", allowKeepAi: true, counters: {} }, both);
    expect(out.decision).toEqual({ kind: "proceed" });
    expect(out.fact).toMatchObject({ outcome: "proceed", fallbackReason: "outside_hours" });
  });

  it("queue_with_notice: aviso neutro uma vez; depois transfere com a mensagem de sempre", async () => {
    const cfg = baseConfig({ mode: "queue_with_notice", notice: "Seu pedido foi anotado pela equipe." });
    const counters: { noDestinationNoticeSent?: boolean } = {};
    const first = await applyNoDestinationPolicy({ config: cfg, planned: dept, conversationId: "c", allowKeepAi: true, counters }, deps);
    expect(first.decision).toEqual({ kind: "queue_notice", notice: "Seu pedido foi anotado pela equipe." });
    // Quem envia marca o aviso só quando ele saiu: o gate não marca sozinho.
    expect(counters.noDestinationNoticeSent).toBeUndefined();
    counters.noDestinationNoticeSent = true;
    const second = await applyNoDestinationPolicy({ config: cfg, planned: dept, conversationId: "c", allowKeepAi: true, counters }, deps);
    expect(second.decision).toEqual({ kind: "proceed" });
  });

  it("decideNoDestination é pura: sem política ou destino pronto = proceed", () => {
    expect(decideNoDestination({ policy: null, readiness: { ready: false, reason: "no_members" }, allowKeepAi: true, keptCount: 0, noticeAlreadySent: false })).toEqual({ kind: "proceed" });
  });
});

describe("texto ao cliente", () => {
  it("aviso com prazo ou promessa volta ao texto padrão", () => {
    expect(noDestinationNotice("Responderemos em 10 minutos")).toBe(DEFAULT_NO_DESTINATION_NOTICE);
    expect(noDestinationNotice("  ")).toBe(DEFAULT_NO_DESTINATION_NOTICE);
    expect(noDestinationNotice(undefined)).toBe(DEFAULT_NO_DESTINATION_NOTICE);
    expect(noDestinationNotice("Anotamos o seu pedido.")).toBe("Anotamos o seu pedido.");
  });

  it("o texto padrão passa no validador de promessa da cobertura", () => {
    expect(notifyTextProblems(DEFAULT_NO_DESTINATION_NOTICE)).toEqual([]);
  });
});

describe("validador de configuração", () => {
  const codes = (nd?: Record<string, unknown>) => {
    const out: string[] = [];
    validateNoDestination(baseConfig(nd), (f) => out.push(f.code));
    return out;
  };

  it("sem plano ou plano off: nenhum achado", () => {
    expect(codes()).toEqual([]);
    expect(codes({ mode: "off" })).toEqual([]);
    expect(codes({ mode: "keep_ai", notice: "Anotamos o seu pedido." })).toEqual([]);
  });

  it("outro destino sem alternativa válida ou com agente de IA bloqueia a publicação", () => {
    expect(codes({ mode: "fallback_department" })).toContain("sem_destino_alternativo");
    expect(codes({ mode: "fallback_department", fallbackDestination: { type: "ai_agent", id: "a" } })).toContain("sem_destino_alternativo");
    expect(codes({ mode: "fallback_department", fallbackDestination: otherDept })).toEqual([]);
  });

  it("aviso com prazo bloqueia", () => {
    expect(codes({ mode: "queue_with_notice", notice: "Retornamos em 5 minutos" })).toContain("aviso_sem_destino_invalido");
  });
});

describe("modo por leads: confere o recorte do sorteio, não o departamento inteiro", () => {
  const ctx = { conversationId: "c", requireOnline: true, scope: { roleIds: ["r1"], userIds: [] as string[] } };

  it("ninguém com peso no recorte = sem quem atenda, mesmo com membro online fora dele", async () => {
    const deps = makeDeps({ members: { "dep-1": [online] }, scopeMembers: async () => [] });
    expect(await checkDestinationReadiness(dept, ctx, deps)).toEqual({ ready: false, reason: "no_members" });
  });

  it("alguém com peso e online no recorte = pronto", async () => {
    const deps = makeDeps({ members: { "dep-1": [offline] }, scopeMembers: async () => ["u9"], userEligible: async () => ({ eligible: true, reasons: [] }) });
    expect(await checkDestinationReadiness(dept, ctx, deps)).toEqual({ ready: true, reason: "ready" });
  });

  it("presença é julgada só no recorte: membro online fora dele não salva", async () => {
    const deps = makeDeps({ members: { "dep-1": [online] }, scopeMembers: async () => ["u9"], userEligible: async () => ({ eligible: false, reasons: ["OFFLINE"] }) });
    expect(await checkDestinationReadiness(dept, ctx, deps)).toEqual({ ready: false, reason: "no_one_online" });
  });

  it("sem exigir presença, basta ter alguém com peso", async () => {
    const deps = makeDeps({ scopeMembers: async () => ["u9"], userEligible: async () => ({ eligible: false, reasons: ["OFFLINE"] }) });
    expect((await checkDestinationReadiness(dept, { ...ctx, requireOnline: false }, deps)).ready).toBe(true);
  });

  it("a política passa o recorte da config do agente", async () => {
    const cfg = baseConfig({ mode: "queue_with_notice" });
    (cfg.handoff as any).leads = { enabled: true, roleIds: ["r1"], userIds: ["u9"] };
    let seen: unknown;
    const deps = makeDeps({ scopeMembers: async (_d, scope) => { seen = scope; return []; } });
    const out = await applyNoDestinationPolicy({ config: cfg, planned: dept, conversationId: "c", allowKeepAi: false, counters: {} }, deps);
    expect(seen).toEqual({ roleIds: ["r1"], userIds: ["u9"] });
    expect(out.fact?.reason).toBe("no_members");
  });

  it("leads desligado: segue o caminho do departamento", async () => {
    const deps = makeDeps({ members: { "dep-1": [offline] }, scopeMembers: async () => ["u9"] });
    expect((await checkDestinationReadiness(dept, { conversationId: "c", requireOnline: true }, deps)).reason).toBe("no_one_online");
  });
});
