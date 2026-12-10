import { describe, expect, it } from "vitest";

import {
  DEFAULT_LIMITS,
  DEFAULT_NOTIFY_TEXT,
  HUMAN_WAIT_COVERAGE_SETTING_KEY,
  disabledCoverageConfig,
  notifyTextProblems,
  parseCoverageConfigOrDisabled,
  parseHumanWaitCoverageConfig,
} from "./config";

const base = (over: Record<string, unknown> = {}) => ({
  version: 1,
  enabled: true,
  mode: "shadow",
  rules: [{ id: "r1", notifyCustomer: { enabled: true } }],
  ...over,
});

function ok(raw: unknown) {
  const r = parseHumanWaitCoverageConfig(raw);
  if (!r.ok) throw new Error(r.errors.join(" | "));
  return r.config;
}
function errs(raw: unknown): string[] {
  const r = parseHumanWaitCoverageConfig(raw);
  if (r.ok) throw new Error("esperava erro");
  return r.errors;
}

describe("chave", () => {
  it("nome da chave de org", () => {
    expect(HUMAN_WAIT_COVERAGE_SETTING_KEY).toBe("conversation.humanWaitCoverage");
  });
});

describe("sem configuração = desligada", () => {
  it.each([undefined, null, "", "   "])("%j", (raw) => {
    const c = ok(raw);
    expect(c).toEqual(disabledCoverageConfig());
    expect(c.enabled).toBe(false);
    expect(c.rules).toEqual([]);
  });
  it("objeto sem versão é inválido, e a leitura segura cai em desligada", () => {
    expect(errs({})).toContain("$.version: esperado 1");
    const s = parseCoverageConfigOrDisabled({ lixo: 1 });
    expect(s.config.enabled).toBe(false);
    expect(s.errors.length).toBeGreaterThan(0);
  });
  it("JSON quebrado: erro e leitura segura desligada", () => {
    expect(errs("{oi")).toEqual(["JSON inválido"]);
    expect(parseCoverageConfigOrDisabled("{oi").config.enabled).toBe(false);
  });
  it("não objeto", () => {
    expect(errs([])).toEqual(["esperado objeto"]);
    expect(errs(5)).toEqual(["esperado objeto"]);
  });
  it("leitura segura devolve a configuração quando válida", () => {
    const s = parseCoverageConfigOrDisabled(base());
    expect(s.errors).toEqual([]);
    expect(s.config.enabled).toBe(true);
  });
});

describe("padrões", () => {
  it("regra mínima recebe os padrões do desenho", () => {
    const c = ok(base());
    const r = c.rules[0]!;
    expect(c.mode).toBe("shadow");
    expect(c.holdoutPercent).toBe(15);
    expect(c.returnToHumanTickets).toBe("notifyAndAlertOnly");
    expect(c.limits).toEqual(DEFAULT_LIMITS);
    expect(c.limits.maxEpisodesPerConversationPerDay).toBe(2);
    expect(c.limits.dailyCapPerOrg).toBe(200);
    expect(r.waitMinutes).toBe(30);
    expect(r.when).toBe("business");
    expect(r.owners).toEqual(["person"]);
    expect(r.departmentIds).toEqual([]);
    expect(r.channelIds).toEqual([]);
    expect(r.notifyCustomer.text).toBe(DEFAULT_NOTIFY_TEXT);
    expect(r.alert).toEqual({ owner: true, supervisor: false, supervisorAfterMinutes: 60, supervisorUserIds: [] });
  });
  it("X2 padrão acompanha o X da regra", () => {
    const c = ok(base({ rules: [{ id: "a", waitMinutes: 15 }, { id: "b", waitMinutes: 60 }] }));
    expect(c.rules.map((r) => r.alert.supervisorAfterMinutes)).toEqual([30, 120]);
  });
  it("padrões do topo são herdados e a regra sobrescreve", () => {
    const c = ok(
      base({
        waitMinutes: 60,
        when: "always",
        owners: ["person", "queueAfterTransfer"],
        rules: [{ id: "a" }, { id: "b", waitMinutes: 15, when: "outside", owners: ["person"] }],
      }),
    );
    expect(c.rules[0]).toMatchObject({ waitMinutes: 60, when: "always", owners: ["person", "queueAfterTransfer"] });
    expect(c.rules[1]).toMatchObject({ waitMinutes: 15, when: "outside", owners: ["person"] });
  });
  it("X2 explícito do topo é herdado", () => {
    const c = ok(base({ alert: { supervisor: true, supervisorAfterMinutes: 90 }, rules: [{ id: "a" }] }));
    expect(c.rules[0]!.alert.supervisorAfterMinutes).toBe(90);
    expect(c.rules[0]!.alert.supervisor).toBe(true);
  });
  it("revisão é guardada", () => {
    expect(ok(base({ revision: 7 })).revision).toBe(7);
  });
  it("aceita texto JSON", () => {
    expect(ok(JSON.stringify(base())).rules).toHaveLength(1);
  });
  it("modo off ou desligada não exige regra", () => {
    expect(ok({ version: 1, enabled: true, mode: "off" }).mode).toBe("off");
    expect(ok({ version: 1, enabled: false }).rules).toEqual([]);
  });
});

describe("modo e reservas", () => {
  it("active é rejeitado", () => {
    expect(errs(base({ mode: "active" })).join()).toMatch(/'active' ainda não é aceito/);
  });
  it("live (nome antigo) e valores soltos são rejeitados", () => {
    expect(errs(base({ mode: "live" })).join()).toMatch(/\$\.mode/);
    expect(errs(base({ mode: 1 })).join()).toMatch(/\$\.mode/);
  });
  it("IA em cobertura é rejeitada no topo e na regra", () => {
    expect(errs(base({ aiCover: { agentId: "x" } })).join()).toMatch(/reservada/);
    expect(errs(base({ rules: [{ id: "a", aiCover: { agentId: "x" } }] })).join()).toMatch(/reservada/);
  });
  it("returnToHumanTickets só aceita o padrão", () => {
    expect(ok(base({ returnToHumanTickets: "notifyAndAlertOnly" })).returnToHumanTickets).toBe("notifyAndAlertOnly");
    expect(errs(base({ returnToHumanTickets: "ai" })).join()).toMatch(/reservada/);
  });
  it("ligada exige regra", () => {
    expect(errs({ version: 1, enabled: true, mode: "shadow" }).join()).toMatch(/ao menos uma regra/);
  });
});

describe("validação estrita", () => {
  it("campo desconhecido no topo, regra, aviso, alerta e limites", () => {
    expect(errs(base({ extra: 1 })).join()).toMatch(/\$\.extra: campo desconhecido/);
    expect(errs(base({ rules: [{ id: "a", extra: 1 }] })).join()).toMatch(/rules\[0\]\.extra/);
    expect(errs(base({ rules: [{ id: "a", notifyCustomer: { x: 1 } }] })).join()).toMatch(/notifyCustomer\.x/);
    expect(errs(base({ rules: [{ id: "a", alert: { x: 1 } }] })).join()).toMatch(/alert\.x/);
    expect(errs(base({ limits: { x: 1 } })).join()).toMatch(/limits\.x/);
  });
  it("versão errada", () => {
    expect(errs(base({ version: 2 })).join()).toMatch(/version/);
    expect(errs(base({ version: "1" })).join()).toMatch(/version/);
  });
  it.each([
    ["waitMinutes", 9],
    ["waitMinutes", 241],
    ["waitMinutes", 30.5],
    ["waitMinutes", "30"],
    ["holdoutPercent", -1],
    ["holdoutPercent", 51],
    ["holdoutPercent", 1.5],
    ["revision", -1],
  ])("%s=%j é inválido", (campo, valor) => {
    expect(errs(base({ [campo]: valor })).join()).toContain(`$.${campo}`);
  });
  it("limites do X aceitos: 10 e 240", () => {
    expect(ok(base({ waitMinutes: 10 })).rules[0]!.waitMinutes).toBe(10);
    expect(ok(base({ waitMinutes: 240 })).rules[0]!.waitMinutes).toBe(240);
  });
  it("holdout 0 e 50 aceitos", () => {
    expect(ok(base({ holdoutPercent: 0 })).holdoutPercent).toBe(0);
    expect(ok(base({ holdoutPercent: 50 })).holdoutPercent).toBe(50);
  });
  it("limites fora da faixa", () => {
    expect(errs(base({ limits: { maxEpisodesPerConversationPerDay: 0 } })).join()).toMatch(/maxEpisodes/);
    expect(errs(base({ limits: { maxEpisodesPerConversationPerDay: 11 } })).join()).toMatch(/maxEpisodes/);
    expect(errs(base({ limits: { dailyCapPerOrg: 0 } })).join()).toMatch(/dailyCapPerOrg/);
    expect(errs(base({ limits: { dailyCapPerOrg: 10_001 } })).join()).toMatch(/dailyCapPerOrg/);
    expect(errs(base({ limits: { skipCourtesy: "sim" } })).join()).toMatch(/skipCourtesy/);
  });
  it("opt-out não pode ser desligado; demais limites podem", () => {
    expect(errs(base({ limits: { respectOptOut: false } })).join()).toMatch(/não pode ser desligado/);
    const c = ok(
      base({
        limits: { respectOptOut: true, skipCourtesy: false, skipActiveAutomationWait: false, botReplyStopsClock: true },
      }),
    );
    expect(c.limits).toMatchObject({
      respectOptOut: true,
      skipCourtesy: false,
      skipActiveAutomationWait: false,
      botReplyStopsClock: true,
    });
  });
  it("when e owners", () => {
    expect(errs(base({ when: "sempre" })).join()).toMatch(/\$\.when/);
    expect(errs(base({ owners: [] })).join()).toMatch(/\$\.owners/);
    expect(errs(base({ owners: ["ai"] })).join()).toMatch(/\$\.owners/);
    expect(errs(base({ owners: ["person", "person"] })).join()).toMatch(/repetido/);
    expect(errs(base({ owners: "person" })).join()).toMatch(/\$\.owners/);
  });
  it("regras: id obrigatório, único, formato, limite, tipo", () => {
    expect(errs(base({ rules: [{}] })).join()).toMatch(/rules\[0\]\.id/);
    expect(errs(base({ rules: [{ id: "a b" }] })).join()).toMatch(/rules\[0\]\.id/);
    expect(errs(base({ rules: [{ id: "a" }, { id: "a" }] })).join()).toMatch(/id repetido/);
    expect(errs(base({ rules: "x" })).join()).toMatch(/\$\.rules/);
    expect(errs(base({ rules: ["x"] })).join()).toMatch(/rules\[0\]/);
    const many = Array.from({ length: 21 }, (_, i) => ({ id: `r${i}` }));
    expect(errs(base({ rules: many })).join()).toMatch(/no máximo 20/);
  });
  it("escopo: ids válidos, sem repetição, limite", () => {
    expect(ok(base({ rules: [{ id: "a", departmentIds: ["d1"], channelIds: ["c1", "c2"] }] })).rules[0]).toMatchObject({
      departmentIds: ["d1"],
      channelIds: ["c1", "c2"],
    });
    expect(errs(base({ rules: [{ id: "a", departmentIds: ["d1", "d1"] }] })).join()).toMatch(/repetido/);
    expect(errs(base({ rules: [{ id: "a", departmentIds: [""] }] })).join()).toMatch(/id inválido/);
    expect(errs(base({ rules: [{ id: "a", channelIds: "c" }] })).join()).toMatch(/esperada lista/);
    expect(
      errs(base({ rules: [{ id: "a", departmentIds: Array.from({ length: 101 }, (_, i) => `d${i}`) }] })).join(),
    ).toMatch(/no máximo 100/);
  });
  it("regra sem nenhuma ação é erro", () => {
    expect(
      errs(base({ rules: [{ id: "a", notifyCustomer: { enabled: false }, alert: { owner: false, supervisor: false } }] })).join(),
    ).toMatch(/sem nenhuma ação/);
  });
  it("supervisor depois do prazo da regra", () => {
    expect(errs(base({ rules: [{ id: "a", alert: { supervisor: true, supervisorAfterMinutes: 30 } }] })).join()).toMatch(
      /maior que waitMinutes/,
    );
    expect(errs(base({ waitMinutes: 60, alert: { supervisorAfterMinutes: 45 }, rules: [{ id: "a" }] })).join()).toMatch(
      /maior que waitMinutes/,
    );
    expect(
      ok(base({ rules: [{ id: "a", alert: { supervisor: true, supervisorAfterMinutes: 31 } }] })).rules[0]!.alert
        .supervisorAfterMinutes,
    ).toBe(31);
  });
  it("lista de supervisores validada", () => {
    expect(
      ok(base({ rules: [{ id: "a", alert: { supervisorUserIds: ["u1", "u2"] } }] })).rules[0]!.alert.supervisorUserIds,
    ).toEqual(["u1", "u2"]);
    expect(errs(base({ rules: [{ id: "a", alert: { supervisorUserIds: [1] } }] })).join()).toMatch(/id inválido/);
  });
  it("devolve todos os erros de uma vez", () => {
    expect(errs(base({ mode: "active", waitMinutes: 1, holdoutPercent: 99 })).length).toBeGreaterThanOrEqual(3);
  });
});

describe("texto ao cliente", () => {
  it("o padrão passa na própria validação", () => {
    expect(notifyTextProblems(DEFAULT_NOTIFY_TEXT)).toEqual([]);
  });
  it("aceita texto neutro próprio e guarda sem espaços nas pontas", () => {
    const c = ok(
      base({ rules: [{ id: "a", notifyCustomer: { enabled: true, text: "  Sua mensagem foi recebida pela equipe.  " } }] }),
    );
    expect(c.rules[0]!.notifyCustomer.text).toBe("Sua mensagem foi recebida pela equipe.");
  });
  it("texto vazio, longo, não texto", () => {
    expect(notifyTextProblems("   ")).toContain("texto vazio");
    expect(notifyTextProblems("a".repeat(300))).toEqual([]);
    expect(notifyTextProblems("a".repeat(301)).join()).toMatch(/300/);
    expect(errs(base({ notifyCustomer: { text: 5 } })).join()).toMatch(/esperado texto/);
  });
  it.each([
    "Respondemos em instantes.",
    "Retornamos em breve.",
    "Atendimento imediato.",
    "Falamos agora mesmo.",
    "Já já alguém responde.",
    "Alguém responde logo mais.",
    "Retorno em até 10 minutos.",
    "Dentro de 30 minutos alguém responde.",
    "Resposta em 15 min.",
    "Resposta em 2 horas.",
    "Nos próximos 5 minutos.",
    "Garantimos retorno.",
    "Prazo de resposta curto.",
    "Logo retornaremos.",
    "Daqui a pouco alguém responde.",
    "Em até duas horas respondemos.",
    "Respondemos o quanto antes.",
    "Assim que possível retornamos.",
    "Em seguida falamos com você.",
    "Rapidinho alguém aparece.",
  ])("recusa promessa: %s", (t) => {
    expect(notifyTextProblems(t).join()).toMatch(/promete/);
  });
  it.each([
    "Em cinco minutos retornamos.",
    "Em uma hora alguém responde.",
    "Em meia hora falamos.",
    "Nos próximos minutos você terá retorno.",
    "Ainda hoje resolvemos.",
    "Hoje mesmo respondemos.",
    "Num instante estamos aí.",
    "Em um instante falamos.",
    "Respondemos rapidamente.",
    "Responderemos logo.",
    "Retornamos o mais rápido possível.",
    "Brevemente retornamos.",
    "Em minutos alguém aparece.",
    "Retorno até amanhã.",
    "Retorno até o fim do dia.",
    "Retorno até o final do dia.",
    "Atendemos sem demora.",
    "Em 5 minutos voltamos.",
    "Em 10min voltamos.",
    "Em 2 horas voltamos.",
    "Respondemos em dois dias.",
    "Nas próximas horas retornamos.",
    "EM CINCO MINUTOS retornamos.",
  ])("recusa promessa ampliada: %s", (t) => {
    expect(notifyTextProblems(t).join()).toMatch(/promete/);
  });
  it.each([
    "Em\u00a0instantes retornamos.",
    "Em\u2009breve retornamos.",
    "Em\u202fcinco\u00a0minutos retornamos.",
    "Em\u3000breve retornamos.",
    "Em  \t breve retornamos.",
    "Em\u200b breve retornamos.",
    "Em\ufeff breve retornamos.",
    "Em inst\u200bantes retornamos.",
    "imedi\u2060ato",
    "Em bre\u00adve retornamos.",
    "Em breve retornamos.",
    "Em cinco\u200d minutos retornamos.",
  ])("espaços especiais e invisíveis não escondem a promessa: %j", (t) => {
    expect(notifyTextProblems(t).join()).toMatch(/promete/);
  });
  it("texto neutro com espaço especial continua aceito", () => {
    expect(notifyTextProblems("Recebemos\u00a0sua mensagem.\u200b A pessoa continua com você.")).toEqual([]);
  });
  it.each(["Sobre sua matrícula", "Dúvida do curso", "Olá, aluno", "Sua bolsa", "Seu lead", "Fale com o consultor"])(
    "recusa termo de produto: %s",
    (t) => {
      expect(notifyTextProblems(t).join()).toMatch(/termo de produto/);
    },
  );
  it("recusa caracteres de controle e aceita quebra de linha", () => {
    expect(notifyTextProblems("a\u0000b").join()).toMatch(/controle/);
    expect(notifyTextProblems("a\nb")).toEqual([]);
  });
  it("texto ruim no parser vira erro com o caminho", () => {
    expect(
      errs(base({ rules: [{ id: "a", notifyCustomer: { text: "Respondemos em breve." } }] })).join(),
    ).toMatch(/rules\[0\]\.notifyCustomer\.text/);
  });
});
