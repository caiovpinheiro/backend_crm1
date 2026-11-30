import { describe, expect, it } from "vitest";

import {
  PROTECTED_CONFIG_PATHS,
  ProtectedChangeError,
  applyConfigChanges,
  applyUnprotectedChanges,
  changedNestedGuards,
  findProtectedChange,
  getAtPath,
  parseConfigPath,
  protectedChangePaths,
  touchesProtectedPath,
} from "../config-patch";

const base = {
  handoff: { defaultDestination: { type: "ai_agent", id: "a1" }, message: "Vou transferir." },
  themes: [
    { id: "t1", name: "Entrega", when: ["prazo"] },
    { id: "t2", name: "Troca", when: ["trocar", "prazo"] },
  ],
  rules: [{ id: "r1", conditions: [{ type: "keywords", values: ["pessoa", "humano"] }] }],
  allowedMessageModelIds: ["m1", "m2"],
};

describe("alterações na configuração", () => {
  it("lê o caminho com seletor por id e por posição", () => {
    expect(parseConfigPath("themes[id=t2].when")).toHaveLength(3);
    expect(getAtPath(base, "themes[id=t2].when")).toEqual(["trocar", "prazo"]);
    expect(getAtPath(base, "rules[id=r1].conditions[0].values")).toEqual(["pessoa", "humano"]);
    expect(getAtPath(base, "fallback.noSource.message")).toBeUndefined();
  });

  it("set, add, remove e remoção de item — sem mexer no original", () => {
    const out = applyConfigChanges(base, [
      { path: "handoff.defaultDestination", op: "set", value: { type: "department", id: "d1" } },
      { path: "themes[id=t1].when", op: "add", value: ["troca de prazo", "prazo"] },
      { path: "themes[id=t2].when", op: "remove", value: "prazo" },
      { path: "rules[id=r1].conditions[0].values", op: "set", value: ["falar com uma pessoa"] },
      { path: "allowedMessageModelIds", op: "remove", value: "m2" },
      { path: "fallback.noSource.message", op: "set", value: "Não tenho essa informação." },
    ]);
    expect(out.handoff.defaultDestination).toEqual({ type: "department", id: "d1" });
    expect(out.themes[0].when).toEqual(["prazo", "troca de prazo"]);
    expect(out.themes[1].when).toEqual(["trocar"]);
    expect(out.rules[0].conditions[0].values).toEqual(["falar com uma pessoa"]);
    expect(out.allowedMessageModelIds).toEqual(["m1"]);
    expect((out as unknown as { fallback: { noSource: { message: string } } }).fallback.noSource.message).toBe("Não tenho essa informação.");
    expect(base.themes[1].when).toEqual(["trocar", "prazo"]);

    const removed = applyConfigChanges(base, [{ path: "themes[id=t2]", op: "remove" }]);
    expect(removed.themes.map((t) => t.id)).toEqual(["t1"]);
  });

  it("caminho ou item inexistente: erro e nada muda", () => {
    expect(() => applyConfigChanges(base, [{ path: "themes[id=nao-existe].when", op: "add", value: "x" }])).toThrow(/Item não encontrado/);
    expect(() => applyConfigChanges(base, [{ path: "themes..when", op: "add", value: "x" }])).toThrow(/Caminho inválido/);
    expect(() => applyConfigChanges(base, [{ path: "handoff.message", op: "add", value: "x" }])).toThrow(/exige uma lista/);
  });

  it("nunca toca no protótipo dos objetos", () => {
    for (const path of ["__proto__.x", "handoff.__proto__.x", "themes[__proto__=a].when", "constructor.prototype.x", "handoff.constructor"]) {
      expect(() => applyConfigChanges(base, [{ path, op: "set", value: "y" }])).toThrow(/inválid/);
    }
    expect(({} as Record<string, unknown>).x).toBeUndefined();
    expect(getAtPath(base, "__proto__")).toBeUndefined();
  });
});

describe("campos protegidos contra sugestão automática (E0.7d)", () => {
  const guarded = {
    ...base,
    themes: [
      { id: "t1", name: "Entrega", when: ["prazo"], allowedTools: ["add_tag"], productPolicy: { enabled: true, maxItems: 2 } },
      { id: "t2", name: "Troca", when: ["trocar"] },
    ],
    onboarding: { steps: [{ id: "s1", name: "Passo", allowedTools: [] }] },
  };

  it("a lista cobre publicação, conferência, domínios, política de produto, teto de custo e listas de ação", () => {
    for (const p of [
      "allowedPhoneNumbers", "channelIds", "model", "autonomyMode",
      "groundingCheck", "groundingFallback", "allowedDomains", "productPolicy",
      "costCap", "dailyTokenCap", "toolGovernor", "enabledTools", "allowedFlowIds", "actionOptions",
    ]) expect(PROTECTED_CONFIG_PATHS).toContain(p);
  });

  it("pelo caminho: topo, filho do topo e os guardas dentro de assunto ou passo", () => {
    for (const p of [
      "groundingCheck",
      "allowedDomains",
      "productPolicy.showPrice",
      "costCap.maxUsdPerDay",
      "toolGovernor.maxCallsPerTurn",
      "enabledTools",
      "allowedFlowIds",
      "themes[id=t1].allowedTools",
      "themes[0].productPolicy.enabled",
      "onboarding.steps[id=s1].allowedTools",
      "actionOptions.stageIds",
    ]) expect(touchesProtectedPath(p)).toBe(true);
  });

  it("o resto continua livre para sugestão", () => {
    for (const p of [
      "themes[id=t1].when",
      "themes[id=t1].instructions",
      "fallback.noSource.message",
      "handoff.message",
      "allowedMessageModelIds",
      "themes[id=t1].allowedMessageModelIds",
      "rules[id=r1].conditions[0].values",
      "caminho..invalido",
    ]) expect(touchesProtectedPath(p)).toBe(false);
  });

  it("pelo pai: trocar o assunto inteiro ou a lista não passa por cima do guarda", () => {
    const viaItem = [{ path: "themes[id=t2]", op: "set" as const, value: { id: "t2", name: "Troca", when: ["trocar"], allowedTools: ["move_stage"] } }];
    expect(findProtectedChange(guarded, viaItem)).toBe("themes[id=t2].allowedTools");
    const viaList = [{ path: "themes", op: "set" as const, value: [{ ...guarded.themes[0], productPolicy: { enabled: true, maxItems: 5 } }, guarded.themes[1]] }];
    expect(findProtectedChange(guarded, viaList)).toBe("themes[id=t1].productPolicy");
    const viaOnboarding = [{ path: "onboarding", op: "set" as const, value: { steps: [{ id: "s1", name: "Passo", allowedTools: ["create_deal"] }] } }];
    expect(findProtectedChange(guarded, viaOnboarding)).toBe("onboarding.steps[id=s1].allowedTools");
    // Remover assunto que restringia as ações também é mudança de guarda.
    expect(findProtectedChange(guarded, [{ path: "themes[id=t1]", op: "remove" }])).toBe("themes[id=t1].allowedTools");
  });

  it("pelo pai sem tocar guarda: continua aplicável", () => {
    const sameGuards = [{ path: "themes[id=t1]", op: "set" as const, value: { ...guarded.themes[0], when: ["prazo", "entrega"] } }];
    expect(findProtectedChange(guarded, sameGuards)).toBeNull();
    // Assunto novo sem restrição nem política ligada, e remoção de assunto sem guarda.
    expect(findProtectedChange(guarded, [{ path: "themes", op: "add", value: { id: "t3", name: "Novo", when: ["x"], allowedTools: [], productPolicy: { enabled: false } } }])).toBeNull();
    expect(findProtectedChange(guarded, [{ path: "themes[id=t2]", op: "remove" }])).toBeNull();
    expect(changedNestedGuards(guarded, guarded)).toEqual([]);
  });

  it("alteração que nem aplica não é marcada aqui (o erro vem da aplicação)", () => {
    expect(findProtectedChange(guarded, [{ path: "themes[id=zz].when", op: "add", value: "x" }])).toBeNull();
  });

  it("applyUnprotectedChanges: checa e aplica numa função só, e falha fechada", () => {
    const ok = applyUnprotectedChanges(guarded, [{ path: "themes[id=t1].when", op: "add", value: "entrega" }]);
    expect(ok.themes[0].when).toEqual(["prazo", "entrega"]);
    expect(guarded.themes[0].when).toEqual(["prazo"]); // não muta a original

    expect(() => applyUnprotectedChanges(guarded, [{ path: "actionOptions.stageIds", op: "remove", value: "st-1" }])).toThrow(ProtectedChangeError);
    expect(() => applyUnprotectedChanges(guarded, [{ path: "themes[id=t1]", op: "remove" }])).toThrow(/themes\[id=t1\]\.allowedTools/);
    // Caminho inválido, item inexistente, operação desconhecida, protótipo: lança, nada aplicado.
    expect(() => applyUnprotectedChanges(guarded, [{ path: "themes..when", op: "add", value: "x" }])).toThrow(/Caminho inválido/);
    expect(() => applyUnprotectedChanges(guarded, [{ path: "themes[id=zz].when", op: "add", value: "x" }])).toThrow(/Item não encontrado/);
    expect(() => applyUnprotectedChanges(guarded, [{ path: "themes[id=t1].when", op: "trocar" as never, value: "x" }])).toThrow(/Operação inválida/);
    expect(() => applyUnprotectedChanges(guarded, [{ path: "__proto__.x", op: "set", value: 1 }])).toThrow(/inválid/);
    // Lote misto: uma protegida barra o lote inteiro.
    expect(() => applyUnprotectedChanges(guarded, [
      { path: "themes[id=t1].when", op: "add", value: "entrega" },
      { path: "groundingCheck", op: "set", value: "rules" },
    ])).toThrow(ProtectedChangeError);
  });

  it("protectedChangePaths: todos os campos, sem repetir; pelo caminho mesmo quando não aplica", () => {
    expect(protectedChangePaths(guarded, [
      { path: "groundingCheck", op: "set", value: "rules" },
      { path: "themes[id=t1].when", op: "add", value: "x" },
      { path: "themes[id=t2]", op: "set", value: { id: "t2", name: "Troca", when: ["trocar"], allowedTools: ["move_stage"] } },
      { path: "groundingCheck", op: "set", value: "model" },
    ])).toEqual(["groundingCheck", "themes[id=t2].allowedTools"]);
    expect(protectedChangePaths(guarded, [{ path: "costCap", op: "set", value: 1 }, { path: "themes[id=zz].when", op: "add", value: "x" }])).toEqual(["costCap"]);
    expect(protectedChangePaths(guarded, [{ path: "themes[id=t1].when", op: "add", value: "x" }])).toEqual([]);
  });
});
