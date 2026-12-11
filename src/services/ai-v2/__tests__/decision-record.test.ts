import { describe, expect, it } from "vitest";

import {
  DECISION_ACTION_TYPES,
  DECISION_DECIDED_BY,
  DECISION_DISCARD_REASONS,
  DECISION_HANDOFF_CAUSES,
  DECISION_LAYERS,
  DECISION_OBSERVATION_KEYS,
  DECISION_OBSERVATION_SOURCES,
  DECISION_OPERATION_BASES,
  DECISION_OPERATIONS,
  DECISION_ORIGINS,
  DECISION_STRATEGIES,
  buildV2DecisionRecord,
  buildV2DecisionRecordSafe,
  decisionOperationOf,
  type DecisionInput,
  type V2DecisionRecord,
} from "../decision-record";

const base = (over: Partial<DecisionInput> = {}): DecisionInput => ({
  facts: { decisionOperation: { key: "support", basis: "explicit_profile" } },
  handoff: false,
  closed: false,
  reply: "ok",
  executedActions: [],
  discardedActions: [],
  inputTokens: 0,
  crmContext: null,
  now: new Date("2026-12-01T12:00:00.000Z"),
  ...over,
});
const llm = { reply: "x" };

describe("propensidade: três casos", () => {
  it("determinística: nenhum modelo no caminho (saída do sistema ou regra) → 1", () => {
    const sys = buildV2DecisionRecord(base({ reply: undefined, discardedActions: [{ type: "no_reply", reason: "queued" }] }));
    expect(sys.decidedBy).toBe("system");
    expect(sys.propensity).toEqual({ kind: "deterministic", value: 1 });
    const rule = buildV2DecisionRecord(base({ appliedRuleId: "regra-1" }));
    expect(rule.decidedBy).toBe("rule");
    expect(rule.propensity).toEqual({ kind: "deterministic", value: 1 });
  });

  it("determinística mesmo com o modelo chamado quando a causa não depende da saída dele (sentimento, falha do provedor)", () => {
    const s = buildV2DecisionRecord(base({ handoff: true, llmOutput: llm, inputTokens: 10, facts: { handoffCause: "sentiment" } }));
    expect(s).toMatchObject({ decidedBy: "engine_policy", modelInfluenced: false, propensity: { kind: "deterministic", value: 1 } });
    const e = buildV2DecisionRecord(base({ handoff: true, inputTokens: 0, reply: undefined, facts: { handoffCause: "error", model: "modelo-x" } }));
    expect(e).toMatchObject({ decidedBy: "engine_policy", propensity: { kind: "deterministic", value: 1 } });
  });

  it("causa no_reply_release (soltura por regra de silêncio) entra no catálogo e não vira other", () => {
    expect(DECISION_HANDOFF_CAUSES).toContain("no_reply_release");
    const d = buildV2DecisionRecord(base({ handoff: true, inputTokens: 0, reply: undefined, facts: { handoffCause: "no_reply_release" } }));
    expect(d.handoffCause).toBe("no_reply_release");
  });

  it("desconhecida: o desfecho dependeu da saída do modelo → nunca 1", () => {
    const m = buildV2DecisionRecord(base({ llmOutput: llm, inputTokens: 10 }));
    expect(m).toMatchObject({ decidedBy: "model", modelInfluenced: true, propensity: { kind: "unknown", value: null } });
    const g = buildV2DecisionRecord(base({ handoff: true, llmOutput: llm, inputTokens: 10, facts: { handoffCause: "guard" } }));
    expect(g).toMatchObject({ decidedBy: "guard", modelInfluenced: true, propensity: { kind: "unknown", value: null } });
    // Modelo chamado sem saída gravada e sem causa independente: também desconhecida.
    const t = buildV2DecisionRecord(base({ inputTokens: 10 }));
    expect(t.propensity.kind).toBe("unknown");
  });

  it("probabilística conhecida: probabilidade do escolhido sob a política, com referência; sem referência ou com modelo influenciando, não vale", () => {
    const k = buildV2DecisionRecord(base({ facts: { decisionDraw: { probabilityOfChosen: 0.2, policyRef: "canario-1" } } }));
    expect(k.propensity).toEqual({ kind: "known_probability", value: 0.2, policyRef: "canario-1" });
    expect(buildV2DecisionRecord(base({ facts: { decisionDraw: { probabilityOfChosen: 0.2 } } })).propensity.kind).toBe("deterministic");
    expect(buildV2DecisionRecord(base({ llmOutput: llm, inputTokens: 5, facts: { decisionDraw: { probabilityOfChosen: 0.2, policyRef: "canario-1" } } })).propensity.kind).toBe("unknown");
    expect(buildV2DecisionRecord(base({ facts: { decisionDraw: { probabilityOfChosen: 1.5, policyRef: "p" } } })).propensity.kind).toBe("deterministic");
  });
});

describe("matriz de camadas (casos ouro)", () => {
  it("modelo pede transferência e o motor desfaz: escolha reply, descarte de estratégia, modelo influenciou", () => {
    const d = buildV2DecisionRecord(base({
      llmOutput: llm,
      inputTokens: 10,
      facts: { decisionDiscards: [{ kind: "strategy", type: "handoff", reason: "confusion_rephrase", layer: "engine_policy" }] },
    }));
    expect(d.chosen.strategy).toBe("reply");
    expect(d.discarded).toEqual([{ kind: "strategy", type: "handoff", reason: "confusion_rephrase", layer: "engine_policy" }]);
    expect(d).toMatchObject({ decidedBy: "model", modelInfluenced: true });
  });

  it("modelo responde e a guarda força a transferência", () => {
    const d = buildV2DecisionRecord(base({ handoff: true, llmOutput: llm, inputTokens: 10, facts: { handoffCause: "guard" } }));
    expect(d.chosen).toEqual({ strategy: "handoff", actions: ["handoff"] });
    expect(d.decidedBy).toBe("guard");
  });

  it("regra passa por cima do modelo; ação escolhida que falha fica em execution", () => {
    const d = buildV2DecisionRecord(base({
      appliedRuleId: "regra-2",
      executedActions: [{ action: { type: "add_tag" }, ok: true }, { action: { type: "move_stage" }, ok: false }],
    }));
    expect(d.chosen.actions).toEqual(["add_tag", "move_stage"]);
    expect(d.execution.failedActions).toEqual(["move_stage"]);
  });

  it("no caminho do modelo, a escolha é a anotada depois da política, não o que deu certo", () => {
    const d = buildV2DecisionRecord(base({
      llmOutput: llm,
      inputTokens: 1,
      facts: { decisionChosenActions: ["send_message_model"] },
      executedActions: [],
    }));
    expect(d.chosen.actions).toEqual(["send_message_model"]);
  });
});

describe("descartes", () => {
  it("anotado pelo motor leva o código e a camada; motivo em texto do motor vira código; desconhecido vira unclassified", () => {
    const d = buildV2DecisionRecord(base({
      llmOutput: llm,
      inputTokens: 1,
      facts: { decisionDiscards: [{ kind: "action", type: "send_product", reason: "product_not_allowed", layer: "config_policy" }] },
      discardedActions: [
        { type: "send_product" },
        { type: "no_reply", reason: "human owner" },
        { type: "no_reply", reason: "o cliente Fulano pediu para esperar" },
        { type: "add_tag" },
      ],
    }));
    expect(d.discarded).toEqual([
      { kind: "action", type: "send_product", reason: "product_not_allowed", layer: "config_policy" },
      { kind: "action", type: "no_reply", reason: "human_owner", layer: "system" },
      { kind: "action", type: "no_reply", reason: "unclassified", layer: "system" },
      { kind: "action", type: "add_tag", reason: "unclassified", layer: "system" },
    ]);
  });
});

describe("observações", () => {
  it("origem por fonte: cadastro é fato, assunto por regra/similaridade é inferência, pelo modelo é hipótese dependente da resposta", () => {
    const d = buildV2DecisionRecord(base({
      llmOutput: llm,
      inputTokens: 1,
      crmContext: { contact: { a: 1 }, selectedDeal: null },
      facts: {
        theme: { method: "model", themeId: "tema-9" },
        prefetch: { searched: true },
        verification: { rewritten: true },
        decisionObservations: [{ key: "option_click", origin: "fact", source: "client_input", independentOfReply: true }],
      },
    }));
    expect(d.observations).toEqual([
      { key: "crm_contact", origin: "fact", source: "crm", independentOfReply: true },
      { key: "option_click", origin: "fact", source: "client_input", independentOfReply: true },
      { key: "theme", origin: "hypothesis", source: "model", independentOfReply: false, ref: "tema-9" },
      { key: "knowledge_retrieval", origin: "inference", source: "knowledge_base", independentOfReply: true },
      { key: "claim_check", origin: "hypothesis", source: "auxiliary_model", independentOfReply: false },
      { key: "model_assessment", origin: "hypothesis", source: "model", independentOfReply: false },
    ]);
    const s = buildV2DecisionRecord(base({ facts: { theme: { method: "semantic", themeId: "t1" } } }));
    expect(s.observations[0]).toEqual({ key: "theme", origin: "inference", source: "embedding_similarity", independentOfReply: true, ref: "t1" });
    const u = buildV2DecisionRecord(base({ facts: { theme: { method: "metodo-novo", themeId: "t1" } } }));
    expect(u.observations[0]).toMatchObject({ origin: "hypothesis", source: "unknown" });
  });
});

describe("trilha e operação", () => {
  it("perfil explícito, perfil ausente (população própria) e não resolvido", () => {
    expect(decisionOperationOf({ conversationProfile: "sales" })).toEqual({ key: "sales", basis: "explicit_profile" });
    expect(decisionOperationOf({})).toEqual({ key: "support", basis: "missing_profile_defaulted" });
    expect(decisionOperationOf(null)).toEqual({ key: "unresolved", basis: "unresolved" });
    expect(decisionOperationOf({ conversationProfile: "retention", profileGuide: "Escute." })).toEqual({ key: "custom:retention", basis: "explicit_profile" });
    expect(buildV2DecisionRecord(base({ facts: { decisionOperation: { key: "custom:retention", basis: "explicit_profile" } } }))).toMatchObject({ operation: "custom:retention", track: null });
    expect(buildV2DecisionRecord(base({ facts: { decisionOperation: { key: "custom:Texto livre com espaço", basis: "explicit_profile" } } }))).toMatchObject({ operation: "unresolved", track: null });
    expect(buildV2DecisionRecord(base({ facts: { decisionOperation: { key: "collections", basis: "explicit_profile" } } }))).toMatchObject({ track: "B" });
    expect(buildV2DecisionRecord(base({ facts: { decisionOperation: { key: "support", basis: "missing_profile_defaulted" } } }))).toMatchObject({ track: "A", operationBasis: "missing_profile_defaulted" });
    expect(buildV2DecisionRecord(base({ facts: {} }))).toMatchObject({ track: null, operation: "unresolved", operationBasis: "unresolved" });
  });
});

describe("instante da decisão", () => {
  it("anotado no ponto de decisão ou aproximado pela gravação, com a base declarada", () => {
    const p = buildV2DecisionRecord(base({ facts: { decisionAt: "2026-12-01T11:59:59.000Z" } }));
    expect(p).toMatchObject({ decidedAt: "2026-12-01T11:59:59.000Z", decidedAtBasis: "decision_point" });
    const l = buildV2DecisionRecord(base());
    expect(l).toMatchObject({ decidedAt: "2026-12-01T12:00:00.000Z", decidedAtBasis: "log_write" });
  });
});

// --- privacidade: nenhum valor livre em nenhum campo --------------------------

const PERSONAL = [
  "fulano@exemplo.com",
  "+5511987654321",
  "5511987654321",
  "Maria Silva",
  "quero cancelar meu plano",
  "https://exemplo.com/x?y=1",
  "Olá, tudo bem? Meu documento é 123.456.789-00 e o",
];

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;

/** Cada campo de texto do registro tem catálogo; os únicos abertos são ids de configuração. */
function assertNoFreeText(d: V2DecisionRecord) {
  const one = (cat: readonly string[], v: unknown, field: string) => expect(cat, field).toContain(v);
  expect(d.decidedAt).toMatch(ISO_RE);
  one(["complete", "build_failed"], d.status, "status");
  one(["decision_point", "log_write"], d.decidedAtBasis, "decidedAtBasis");
  if (d.track !== null) one(["A", "B"], d.track, "track");
  if (d.operation.startsWith("custom:")) expect(d.operation).toMatch(/^custom:[a-z][a-z0-9_-]{1,39}$/);
  else one(DECISION_OPERATIONS, d.operation, "operation");
  one(DECISION_OPERATION_BASES, d.operationBasis, "operationBasis");
  one(DECISION_DECIDED_BY, d.decidedBy, "decidedBy");
  if (d.handoffCause !== null) one(DECISION_HANDOFF_CAUSES, d.handoffCause, "handoffCause");
  if (d.appliedRuleId !== null) {
    expect(d.appliedRuleId).toMatch(ID_RE);
    expect(d.appliedRuleId).not.toMatch(/^\+?\d{8,}$/);
  }
  const actions = [...DECISION_ACTION_TYPES, "unknown_action"];
  for (const a of d.eligible?.actions ?? []) one(actions, a, "eligible.actions");
  for (const s of d.eligible?.strategies ?? []) one(DECISION_STRATEGIES, s, "eligible.strategies");
  for (const x of d.discarded) {
    one(["action", "strategy"], x.kind, "discarded.kind");
    one(x.kind === "action" ? actions : DECISION_STRATEGIES, x.type, "discarded.type");
    one(DECISION_DISCARD_REASONS, x.reason, "discarded.reason");
    one(DECISION_LAYERS, x.layer, "discarded.layer");
  }
  one(DECISION_STRATEGIES, d.chosen.strategy, "chosen.strategy");
  for (const a of d.chosen.actions) one(actions, a, "chosen.actions");
  for (const a of d.execution.failedActions) one(actions, a, "execution.failedActions");
  one(["deterministic", "known_probability", "unknown"], d.propensity.kind, "propensity.kind");
  if (d.propensity.kind === "known_probability") expect(d.propensity.policyRef).toMatch(ID_RE);
  for (const o of d.observations) {
    one(DECISION_OBSERVATION_KEYS, o.key, "observations.key");
    one(DECISION_ORIGINS, o.origin, "observations.origin");
    one(DECISION_OBSERVATION_SOURCES, o.source, "observations.source");
    if (o.ref !== undefined) {
      expect(["theme", "sentiment"]).toContain(o.key);
      expect(o.ref).toMatch(ID_RE);
      expect(o.ref).not.toMatch(/^\+?\d{8,}$/);
    }
  }
  // Nenhum texto pessoal em lugar nenhum do JSON.
  const json = JSON.stringify(d);
  for (const p of PERSONAL) expect(json).not.toContain(p);
  expect(json).not.toMatch(/@|https?:|\s{1}[a-zà-ú]+\s/i);
}

describe("privacidade (ficha §13): nenhum valor livre no registro", () => {
  it("texto pessoal injetado em todas as entradas não chega ao registro", () => {
    for (const p of PERSONAL) {
      const d = buildV2DecisionRecord({
        facts: {
          handoffCause: p,
          model: p,
          theme: { method: p, themeId: p },
          prefetch: { searched: true, queries: [p] },
          verification: { unsupported: [p], trimmed: [p] },
          decisionOperation: { key: p, basis: p },
          decisionDiscards: [{ kind: "action", type: p, reason: p, layer: p }, { kind: "strategy", type: p, reason: p, layer: p }],
          decisionEligible: { actions: [p, "add_tag"], strategies: [p, "reply"] },
          decisionObservations: [
            { key: p, origin: "fact", source: "crm", independentOfReply: true },
            { key: "sentiment", origin: "inference", source: p, independentOfReply: true, ref: p },
            { key: "theme", origin: p, source: "rule", independentOfReply: true, ref: p },
          ],
          decisionChosenActions: [p],
          decisionAt: p,
          decisionDraw: { probabilityOfChosen: 0.5, policyRef: p },
        },
        handoff: true,
        closed: false,
        reply: p,
        error: p,
        executedActions: [{ action: { type: p }, ok: false }],
        discardedActions: [{ type: p, reason: p }, { type: p }],
        appliedRuleId: p,
        llmOutput: { reply: p, reason: p },
        inputTokens: 3,
        crmContext: { contact: { name: p }, selectedDeal: { title: p } },
        now: new Date("2026-12-01T12:00:00.000Z"),
      });
      assertNoFreeText(d);
    }
  });

  it("os casos comuns também passam no validador", () => {
    for (const d of [
      buildV2DecisionRecord(base()),
      buildV2DecisionRecord(base({ handoff: true, llmOutput: llm, inputTokens: 1, facts: { handoffCause: "model", theme: { method: "trigger", themeId: "t-1" } } })),
      buildV2DecisionRecord(base({ facts: { decisionDraw: { probabilityOfChosen: 0.3, policyRef: "politica.v2" } } })),
    ]) assertNoFreeText(d);
  });
});

describe("montagem que nunca lança", () => {
  it("entrada malformada vira registro build_failed, sem lançar e sem texto", () => {
    const evil = new Proxy({}, { get() { throw new Error("quebrado"); } }) as Record<string, unknown>;
    const d = buildV2DecisionRecordSafe(base({ facts: evil, reply: "resposta enviada" }));
    expect(d.status).toBe("build_failed");
    expect(d.chosen.strategy).toBe("reply");
    expect(d.propensity).toEqual({ kind: "unknown", value: null });
    assertNoFreeText(d);
  });

  it("anotações com formato errado não derrubam a montagem", () => {
    const d = buildV2DecisionRecordSafe(base({ facts: { decisionDiscards: "lixo", decisionEligible: { actions: "x" }, decisionObservations: [null, 3, "a"], theme: [] } as never }));
    expect(d.status).toBe("complete");
    expect(d.eligible).toBeNull();
    expect(d.observations).toEqual([]);
  });
});
