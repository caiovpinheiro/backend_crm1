import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { blankPreset, fullAgentPreset, normalizeV2Config, objectiveConfigIssues, onboardingPreset, receptionPreset, retentionPreset, salesPreset, supportPreset, validateV2Config } from "@/lib/ai-v2/config";
import type { V2Objective } from "@/lib/ai-v2/types";
import { decideObjectiveGate, resolveObjective, type FactContext, type FactSnapshot } from "../objective";
import { buildObjectiveDecisionRecord, safeRecordId, OBJECTIVE_REASONS } from "../objective-decisions";

/**
 * T-RES, porta (T-UNK, T-SHADOW, T-WIN, T-CAP), T-C1 (compatibilidade), exemplos
 * de configuração e T-LOG (privacidade do registro). Tudo sintético, sem banco.
 */

const NOW = new Date("2026-12-11T15:00:00.000Z");
const HOUR = 3_600_000;
const ctx: FactContext = { anchorAt: new Date(NOW.getTime() - 5 * HOUR), rowCreatedAt: new Date(NOW.getTime() - 4 * HOUR), now: NOW, timeZone: "America/Sao_Paulo" };

const objective = (over: Partial<V2Objective> = {}): V2Objective => ({
  id: "obj_teste",
  description: "Objetivo sintético",
  completionFact: [{ ref: { source: "deal_field", key: "cf_status" }, operator: "in", value: ["concluida", "aprovado"], missing: "unknown" }],
  pendingFact: [{ ref: { source: "deal_field", key: "cf_status" }, operator: "equals", value: "pendente", missing: "unknown" }],
  followupCondition: { maxFollowups: 3 },
  unknownPolicy: "hold",
  onConflict: "unknown",
  recheckMinutes: 30,
  holdMaxMinutes: 1440,
  sendEnabled: true,
  ...over,
});

const snap = (over: Partial<FactSnapshot> = {}): FactSnapshot => ({
  dealId: "deal-1",
  deal: { status: "OPEN", stageId: "st-1", fields: { cf_status: "pendente" } },
  readErrors: [],
  ...over,
});

describe("T-RES: resolvedor de fato (3 estados)", () => {
  it("campo pendente → pendente; campo concluído → concluído (normaliza caixa e acento)", () => {
    expect(resolveObjective(objective(), snap(), ctx)).toMatchObject({ state: "pending", sources: ["deal_field"] });
    expect(resolveObjective(objective(), snap({ deal: { status: "OPEN", stageId: "st-1", fields: { cf_status: "CONCLUÍDA" } } }), ctx).state).toBe("concluded");
    expect(resolveObjective(objective(), snap({ deal: { status: "OPEN", stageId: "st-1", fields: { cf_status: "Concluida" } } }), ctx).state).toBe("concluded");
  });

  it("sem negócio, campo vazio ou erro de leitura → desconhecido, com o motivo", () => {
    expect(resolveObjective(objective(), snap({ dealId: null, deal: null }), ctx)).toMatchObject({ state: "unknown", why: "no_deal" });
    expect(resolveObjective(objective(), snap({ deal: { status: "OPEN", stageId: "s", fields: { cf_status: null } } }), ctx)).toMatchObject({ state: "unknown", why: "missing_value" });
    expect(resolveObjective(objective(), snap({ readErrors: ["deal_field"] }), ctx)).toMatchObject({ state: "unknown", why: "read_error" });
  });

  it("`missing: no_match` transforma o vazio em 'não confere' (e vira pendente sem pendingFact)", () => {
    const o = objective({
      pendingFact: undefined,
      completionFact: [{ ref: { source: "deal_field", key: "cf_status" }, operator: "filled", missing: "no_match" }],
    });
    expect(resolveObjective(o, snap({ deal: { status: "OPEN", stageId: "s", fields: { cf_status: null } } }), ctx).state).toBe("pending");
    expect(resolveObjective(o, snap({ deal: { status: "OPEN", stageId: "s", fields: { cf_status: "x" } } }), ctx).state).toBe("concluded");
  });

  it("conflito (conclusão e pendência juntas) → desconhecido, com as duas fontes expostas; com onConflict=completion a conclusão vence", () => {
    const o = objective({
      completionFact: [{ ref: { source: "deal_event", eventType: "EXAM_DONE", since: "any" }, operator: "occurred", missing: "unknown" }],
    });
    const s = snap({ dealEvents: [{ id: "ev-1", type: "EXAM_DONE", metaKeys: [], createdAt: new Date(NOW.getTime() - HOUR) }] });
    const r = resolveObjective(o, s, ctx);
    expect(r).toMatchObject({ state: "unknown", why: "conflict" });
    expect(r.sources.sort()).toEqual(["deal_event", "deal_field"]);
    const win = resolveObjective({ ...o, onConflict: "completion" }, s, ctx);
    expect(win).toMatchObject({ state: "concluded", completionEventId: "ev-1" });
  });

  it("etiqueta: ausência é resposta (não dúvida); casa pelo nome ou pelo id; sem leitura → desconhecido", () => {
    const o = objective({
      completionFact: [{ ref: { source: "deal_tag", tag: "Aprovado" }, operator: "present", missing: "unknown" }],
      pendingFact: [{ ref: { source: "deal_tag", tag: "Liberada" }, operator: "present", missing: "unknown" }],
    });
    expect(resolveObjective(o, snap({ dealTags: ["Liberada", "t1"] }), ctx).state).toBe("pending");
    expect(resolveObjective(o, snap({ dealTags: ["liberada", "aprovado"] }), ctx)).toMatchObject({ state: "unknown", why: "conflict" });
    expect(resolveObjective({ ...o, onConflict: "completion" }, snap({ dealTags: ["Liberada", "Aprovado"] }), ctx).state).toBe("concluded");
    // nenhuma etiqueta de nenhum dos dois lados: sem sinal
    expect(resolveObjective(o, snap({ dealTags: ["Outra"] }), ctx)).toMatchObject({ state: "unknown", why: "no_signal" });
    // etiqueta pelo id
    const byId = objective({ completionFact: [{ ref: { source: "deal_tag", tag: "tag-id-9" }, operator: "present", missing: "unknown" }], pendingFact: undefined });
    expect(resolveObjective(byId, snap({ dealTags: ["Nome", "tag-id-9"] }), ctx).state).toBe("concluded");
  });

  it("evento: só vale depois da âncora; fora dela não conta", () => {
    const o = objective({
      pendingFact: undefined,
      completionFact: [{ ref: { source: "deal_event", eventType: "DONE", since: "anchor" }, operator: "occurred", missing: "unknown" }],
    });
    const before = snap({ dealEvents: [{ id: "e0", type: "DONE", metaKeys: [], createdAt: new Date(ctx.anchorAt!.getTime() - HOUR) }] });
    const after = snap({ dealEvents: [{ id: "e1", type: "DONE", metaKeys: [], createdAt: new Date(ctx.anchorAt!.getTime() + HOUR) }] });
    expect(resolveObjective(o, before, ctx).state).toBe("pending");
    expect(resolveObjective(o, after, ctx)).toMatchObject({ state: "concluded", completionEventId: "e1" });
  });

  it("número com vírgula, data no fuso do agente e variável coletada", () => {
    const num = objective({ pendingFact: undefined, completionFact: [{ ref: { source: "deal_field", key: "v" }, operator: "gte", value: "1.000,50", missing: "unknown" }] });
    expect(resolveObjective(num, snap({ deal: { status: "OPEN", stageId: "s", fields: { v: "1234,5" } } }), ctx).state).toBe("concluded");
    expect(resolveObjective(num, snap({ deal: { status: "OPEN", stageId: "s", fields: { v: "abc" } } }), ctx)).toMatchObject({ state: "unknown", why: "unparseable" });
    const date = objective({ pendingFact: undefined, completionFact: [{ ref: { source: "deal_field", key: "d" }, operator: "date_passed", missing: "unknown" }] });
    // "11/12/2026" vale até o fim do dia no fuso: às 15h UTC (12h em SP) ainda não passou.
    expect(resolveObjective(date, snap({ deal: { status: "OPEN", stageId: "s", fields: { d: "11/12/2026" } } }), ctx).state).toBe("pending");
    expect(resolveObjective(date, snap({ deal: { status: "OPEN", stageId: "s", fields: { d: "10/12/2026" } } }), ctx).state).toBe("concluded");
    const v = objective({ pendingFact: undefined, completionFact: [{ ref: { source: "collected_variable", key: "doc" }, operator: "filled", missing: "no_match" }] });
    expect(resolveObjective(v, snap({ collected: { doc: "ok" } }), ctx).state).toBe("concluded");
    expect(resolveObjective(v, snap({ collected: {} }), ctx).state).toBe("pending");
  });
});

describe("N1/N2: lacunas da contra-revisão", () => {
  it("N1: leitura da conclusão falhou e pendência verdadeira → desconhecido (não envia)", () => {
    const o = objective({
      completionFact: [{ ref: { source: "deal_event", eventType: "prova_concluida", since: "any" }, operator: "occurred", missing: "unknown" }],
      pendingFact: [{ ref: { source: "deal_tag", tag: "pendente" }, operator: "present", missing: "unknown" }],
    });
    const r = resolveObjective(o, snap({ readErrors: ["deal_event"], dealTags: ["pendente"] } as Partial<FactSnapshot>), ctx);
    expect(r).toMatchObject({ state: "unknown", why: "read_error" });
    expect(decideObjectiveGate({ now: NOW, heldSince: null, firstPendingAt: null, deadlinePassed: null, sentForObjective: 0, objective: o, fact: r })).toMatchObject({ action: "hold" });
  });

  it("N2: evento de conclusão anterior à âncora conta por padrão (since = any)", () => {
    const parsed = validateV2Config({ ...fullAgentPreset(), objectives: [{
      id: "obj_n2", description: "x",
      completionFact: { ref: { source: "deal_event", eventType: "prova_concluida" }, operator: "occurred" },
      followupCondition: {},
    }] });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const o = parsed.data.objectives![0];
    const before = new Date(ctx.anchorAt!.getTime() - HOUR).toISOString();
    const r = resolveObjective(o, snap({ dealEvents: [{ id: "ev1", type: "prova_concluida", createdAt: before, metaKeys: [] }] } as Partial<FactSnapshot>), ctx);
    expect(r).toMatchObject({ state: "concluded", completionEventId: "ev1" });
  });
});

describe("porta do objetivo (T-UNK, T-SHADOW, T-WIN, T-CAP)", () => {
  const base = { now: NOW, heldSince: null, firstPendingAt: new Date(NOW.getTime() - 2 * 24 * HOUR), deadlinePassed: null as boolean | null, sentForObjective: 0 };
  const fact = (state: "pending" | "concluded" | "unknown", why?: "conflict" | "no_deal") => ({ state, sources: ["deal_field"], ...(why ? { why } : {}) });

  it("concluído → cancela (nunca depende de sendEnabled)", () => {
    expect(decideObjectiveGate({ ...base, objective: objective({ sendEnabled: false }), fact: fact("concluded") })).toEqual({ action: "cancel", reason: "objective_met" });
  });

  it("desconhecido: hold segura até recheckMinutes; depois de holdMaxMinutes cancela; cancel cancela; send segue", () => {
    const o = objective();
    const hold = decideObjectiveGate({ ...base, objective: o, fact: fact("unknown", "no_deal") });
    expect(hold).toMatchObject({ action: "hold", reason: "objective_unknown" });
    expect((hold as { until: Date }).until.getTime()).toBe(NOW.getTime() + 30 * 60_000);
    expect(decideObjectiveGate({ ...base, objective: o, fact: fact("unknown", "conflict") })).toMatchObject({ action: "hold", reason: "conflict" });
    expect(decideObjectiveGate({ ...base, objective: o, fact: fact("unknown"), heldSince: new Date(NOW.getTime() - 25 * HOUR) })).toEqual({ action: "cancel", reason: "objective_unknown_expired" });
    expect(decideObjectiveGate({ ...base, objective: objective({ unknownPolicy: "cancel" }), fact: fact("unknown") })).toEqual({ action: "cancel", reason: "objective_unknown" });
    expect(decideObjectiveGate({ ...base, objective: objective({ unknownPolicy: "send" }), fact: fact("unknown") })).toEqual({ action: "send" });
  });

  it("envio desligado (padrão): segura sem prazo e marca a decisão sombra", () => {
    expect(decideObjectiveGate({ ...base, objective: objective({ sendEnabled: false }), fact: fact("pending") })).toEqual({ action: "hold", reason: "send_disabled", until: null, shadow: "send" });
  });

  it("janela: data-limite passada ou dias além de windowDays fecham; teto fecha", () => {
    const o = objective({ followupCondition: { windowDays: 1, maxFollowups: 2 } });
    expect(decideObjectiveGate({ ...base, objective: o, fact: fact("pending") })).toEqual({ action: "cancel", reason: "window_closed" });
    expect(decideObjectiveGate({ ...base, objective: objective(), fact: fact("pending"), deadlinePassed: true })).toEqual({ action: "cancel", reason: "window_closed" });
    expect(decideObjectiveGate({ ...base, objective: objective(), fact: fact("pending"), sentForObjective: 3 })).toEqual({ action: "cancel", reason: "cap_reached" });
    expect(decideObjectiveGate({ ...base, objective: objective(), fact: fact("pending"), sentForObjective: 2 })).toEqual({ action: "send" });
  });
});

describe("T-C1: compatibilidade e validação da configuração", () => {
  it("configuração sem `objectives` sai idêntica (nenhuma chave nova), em todos os presets", () => {
    for (const preset of [blankPreset(), receptionPreset(), fullAgentPreset(), salesPreset(), supportPreset(), onboardingPreset(), retentionPreset()]) {
      const out = normalizeV2Config(preset) as unknown as Record<string, unknown>;
      expect("objectives" in out).toBe(false);
      expect(JSON.stringify(out)).not.toContain("objectiveId");
      expect(JSON.stringify(out)).not.toContain("presendRecheck");
    }
  });

  it("id órfão (régua, assunto, inatividade) e operador incompatível barram a publicação", () => {
    const cfg = {
      name: "A", tone: "x",
      objectives: [{ id: "o1", description: "d", completionFact: { ref: { source: "deal_tag", tag: "T" }, operator: "equals", value: "x" } }],
      followUpSequences: [{ id: "s1", objectiveId: "nao_existe", dealStages: [], steps: [] }],
      inactivity: { enabled: true, objectiveId: "nao_existe" },
      themes: [{ id: "t", name: "T", instructions: "i", objectiveId: "nao_existe" }],
    };
    const r = validateV2Config(cfg);
    expect(r.ok).toBe(false);
    const issues = objectiveConfigIssues(normalizeV2Config(cfg));
    expect(issues.map((i) => i.path.join("."))).toEqual(expect.arrayContaining([
      "objectives.0.completionFact.0.operator",
      "followUpSequences.0.objectiveId",
      "themes.0.objectiveId",
      "inactivity.objectiveId",
    ]));
  });

  it("padrões do objetivo: envio desligado, 'hold', teto 3", () => {
    const cfg = normalizeV2Config({
      name: "A", tone: "x",
      objectives: [{ id: "o1", description: "d", completionFact: { ref: { source: "deal_field", key: "k" }, operator: "filled" } }],
    });
    expect(cfg.objectives?.[0]).toMatchObject({ sendEnabled: false, unknownPolicy: "hold", onConflict: "unknown", recheckMinutes: 30, holdMaxMinutes: 1440, followupCondition: { maxFollowups: 3 } });
  });

  const dir = path.resolve(__dirname, "../../../../docs/objetivo-da-missao");
  const load = (f: string) => JSON.parse(readFileSync(path.join(dir, f), "utf8")) as Record<string, unknown>;
  it.each(["config_prova_pendente.json", "config_sac_chamado.json", "config_retencao_pendencia.json"])("exemplo %s é uma configuração válida", (f) => {
    const r = validateV2Config({ name: "Agente exemplo", tone: "Consultivo", ...load(f) });
    expect(r.ok, JSON.stringify(r.ok ? "" : r.errors.issues)).toBe(true);
  });

  it("prova pendente: envio DESLIGADO (fonte oficial indefinida) e o resultado vence as etiquetas de andamento", () => {
    const cfg = normalizeV2Config({ name: "A", tone: "x", ...load("config_prova_pendente.json") });
    expect(cfg.objectives?.[0]).toMatchObject({ id: "prova_pendente", sendEnabled: false, onConflict: "completion" });
    expect(cfg.followUpSequences?.[0].objectiveId).toBe("prova_pendente");
    const o = cfg.objectives![0];
    const tags = (n: string[]) => snap({ dealTags: n });
    expect(resolveObjective(o, tags(["Prova liberada", "Abriu a prova"]), ctx).state).toBe("pending");
    expect(resolveObjective(o, tags(["Prova liberada", "Aprovado na prova", "cmwza0u1d01oep6016ooyzk71"]), ctx).state).toBe("concluded");
    expect(resolveObjective(o, tags(["cmwza0u5z0136o601pub59irn"]), ctx).state).toBe("concluded"); // reprovado conta como concluída (D2)
    expect(resolveObjective(o, tags([]), ctx)).toMatchObject({ state: "unknown", why: "no_signal" }); // vestibular sem etiqueta: não enviar
  });

  it("retenção: qualquer decisão (inclusive 'cancelar') conclui; proposta vencida fecha a janela; teto 1", () => {
    const cfg = normalizeV2Config({ name: "A", tone: "x", ...load("config_retencao_pendencia.json") });
    const o = cfg.objectives![0];
    const s = (decisao: string | null, validade = "01/01/2027") => snap({ deal: { status: "OPEN", stageId: "x", fields: { cf_decisao_retencao_SINTETICO: decisao, cf_proposta_enviada_em_SINTETICO: "10/12/2026", cf_validade_proposta_SINTETICO: validade } } });
    expect(resolveObjective(o, s("cancelar"), ctx).state).toBe("concluded");
    expect(resolveObjective(o, s(null), ctx).state).toBe("pending");
    expect(o.followupCondition.maxFollowups).toBe(1);
    expect(decideObjectiveGate({ objective: o, fact: resolveObjective(o, s(null, "10/12/2026"), ctx), now: NOW, heldSince: null, firstPendingAt: null, deadlinePassed: true, sentForObjective: 0 })).toEqual({ action: "cancel", reason: "window_closed" });
  });
});

describe("T-LOG: o registro só leva ids, códigos e números", () => {
  const input = {
    decision: "cancel" as const, reason: "objective_met", objective: objective(), entryPoint: "agenda_gate" as const, channel: "none" as const,
    factState: "concluded" as const, factSources: ["deal_field", "texto livre do cliente"], costTokens: { input: 120, output: 30 },
    costTts: { chars: 80 }, completionEventId: "ev-1", organizationId: "org-1", conversationId: "conv-1", agentId: "agent-1",
    scheduledSendId: "row-1", messageId: "msg-1",
  };

  it("lista fechada de chaves; strings só em catálogo ou formato de id; sem conteúdo", () => {
    const rec = buildObjectiveDecisionRecord(input, { id: "ver-1", number: 4, match: "exact" })!;
    expect(Object.keys(rec).sort()).toEqual([
      "agentId", "channel", "completionEventId", "configVersionId", "configVersionMatch", "configVersionNumber", "conversationId", "costTokens", "costTts",
      "decision", "entryPoint", "factSources", "factState", "idempotencyKey", "kind", "messageId", "objectiveHash", "objectiveId", "organizationId", "reason",
      "schemaVersion", "scheduledSendId", "shadow", "shadowDecision",
    ].sort());
    expect(rec.factSources).toEqual(["deal_field"]); // fonte fora do catálogo é descartada
    expect(rec.shadow).toBe(false);
    expect(rec.objectiveHash).toMatch(/^[0-9a-f]{12}$/);
    for (const [k, v] of Object.entries(rec)) {
      if (typeof v !== "string") continue;
      if (["kind", "decision", "reason", "channel", "entryPoint", "factState", "configVersionMatch"].includes(k)) continue;
      expect(v, k).toMatch(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/);
    }
  });

  it("motivo fora do catálogo vira 'other'; texto, telefone ou e-mail no lugar de id derrubam o registro; modo sombra marcado", () => {
    expect(buildObjectiveDecisionRecord({ ...input, reason: "o cliente disse que terminou" })!.reason).toBe("other");
    expect(OBJECTIVE_REASONS).toContain("other");
    expect(buildObjectiveDecisionRecord({ ...input, conversationId: "Maria Silva" })).toBeNull();
    expect(buildObjectiveDecisionRecord({ ...input, agentId: "maria@exemplo.com" })).toBeNull();
    expect(buildObjectiveDecisionRecord({ ...input, conversationId: "5511999990000" })).toBeNull();
    expect(safeRecordId("+5511999990000")).toBeNull();
    const shadow = buildObjectiveDecisionRecord({ ...input, objective: objective({ sendEnabled: false }), decision: "hold", reason: "send_disabled", shadowDecision: "send" })!;
    expect(shadow).toMatchObject({ shadow: true, shadowDecision: "send", decision: "hold" });
  });

  it("completion_observed tem chave por conversa e objetivo (grava uma vez)", () => {
    const a = buildObjectiveDecisionRecord({ ...input, kind: "completion_observed", decision: null, entryPoint: "agenda_plan" })!;
    const b = buildObjectiveDecisionRecord({ ...input, kind: "completion_observed", decision: null, entryPoint: "inactivity" })!;
    expect(a.idempotencyKey).toBe("completion:conv-1:obj_teste");
    expect(b.idempotencyKey).toBe(a.idempotencyKey);
    expect(a.decision).toBeNull();
  });
});
