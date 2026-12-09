import { describe, expect, it } from "vitest";

import { normalizeV2Config } from "@/lib/ai-v2/config";
import type { V2AgentConfig } from "@/lib/ai-v2/types";
import {
  buildRoutingMap,
  firstAttendanceAgentIds,
  monthsInTitle,
  validateAgentConfig,
  variableRefs,
  type ConfigValidationData,
  type ValidationAgent,
} from "../config-validators";

const NOW = new Date("2026-10-09T12:00:00.000Z");
const DEPT = "dep-vendas";

function cfg(over: Record<string, unknown> = {}): V2AgentConfig {
  return normalizeV2Config({
    name: "Agente",
    tone: "cordial",
    handoff: { defaultDestination: { type: "department", id: DEPT } },
    ...over,
  });
}

function agent(id: string, over: Partial<Omit<ValidationAgent, "config">> & { config?: Record<string, unknown> } = {}): ValidationAgent {
  const { config, ...rest } = over;
  return { id, name: id, active: true, engine: "simple", createdAt: new Date("2026-01-01T00:00:00.000Z"), ...rest, config: cfg(config) };
}

function data(over: Partial<ConfigValidationData> = {}): ConfigValidationData {
  return {
    agents: [],
    departments: [{ id: DEPT, name: "Vendas", memberCount: 3 }, { id: "dep-vazio", name: "Entregas", memberCount: 0 }],
    users: [{ id: "u-1", name: "Ana" }],
    distributionRules: [{ id: "dr-1", name: "Rodízio" }],
    tabulations: [{ id: "tab-1", name: "Vendas › Resolvido" }],
    automations: [],
    runOnAiClose: false,
    now: NOW,
    ...over,
  };
}

const codes = (d: ConfigValidationData, id = "a") => validateAgentConfig(id, d).map((f) => f.code);
const find = (d: ConfigValidationData, code: string, id = "a") => validateAgentConfig(id, d).filter((f) => f.code === code);

describe("1. grafo de roteamento", () => {
  it("configuração limpa não tem achado", () => {
    expect(codes(data({ agents: [agent("a", { config: { channelIds: ["ch-1"] } })] }))).toEqual([]);
  });

  it("destino inexistente, desligado e sem id bloqueiam; departamento sem gente avisa", () => {
    const d = data({
      agents: [
        agent("a", {
          config: {
            channelIds: ["ch-1"],
            themes: [
              { id: "t1", name: "Troca", instructions: "x", handoffDestination: { type: "department", id: "dep-sumiu" } },
              { id: "t2", name: "Prazo", instructions: "x", handoffDestination: { type: "ai_agent", id: "b" } },
              { id: "t3", name: "Pedido", instructions: "x", handoffDestination: { type: "user" } },
              { id: "t4", name: "Entrega", instructions: "x", handoffDestination: { type: "department", id: "dep-vazio" } },
            ],
          },
        }),
        agent("b", { active: false, config: {} }),
      ],
    });
    const out = validateAgentConfig("a", d);
    expect(out.find((f) => f.path === "themes[0].handoffDestination")).toMatchObject({ code: "destino_inexistente", severity: "bloqueia" });
    expect(out.find((f) => f.path === "themes[1].handoffDestination")).toMatchObject({ code: "destino_desligado", severity: "bloqueia" });
    expect(out.find((f) => f.path === "themes[2].handoffDestination")).toMatchObject({ code: "destino_sem_id", severity: "bloqueia" });
    expect(out.find((f) => f.path === "themes[3].handoffDestination")).toMatchObject({ code: "departamento_sem_usuario", severity: "avisa" });
  });

  it("destino padrão sem departamento bloqueia", () => {
    const d = data({ agents: [agent("a", { config: { channelIds: ["ch-1"], handoff: { defaultDestination: { type: "department" } } } })] });
    expect(find(d, "destino_sem_id")[0]).toMatchObject({ severity: "bloqueia", path: "handoff.defaultDestination" });
  });

  it("autotransferência: assunto ou atalho apontando para o próprio agente", () => {
    const d = data({
      agents: [
        agent("a", {
          config: {
            channelIds: ["ch-1"],
            themes: [{ id: "t1", name: "Troca", instructions: "x", directHandoff: true, handoffDestination: { type: "ai_agent", id: "a" } }],
            rules: [{ id: "r1", name: "Atalho", actions: [{ type: "handoff", destination: { type: "ai_agent", id: "a" } }] }],
          },
        }),
      ],
    });
    const out = find(d, "autotransferencia");
    expect(out.map((f) => f.path)).toEqual(["themes[0].handoffDestination", "rules[0].actions[0].destination"]);
    expect(out.every((f) => f.severity === "bloqueia")).toBe(true);
  });

  it("ping-pong A → B → A: bloqueia só quando é direto e um gatilho está nos dois assuntos; senão avisa", () => {
    const bounce = data({
      agents: [
        agent("a", { config: { channelIds: ["ch-1"], themes: [{ id: "t1", name: "Pagamento", instructions: "x", when: ["pagamento atrasado"], directHandoff: true, handoffDestination: { type: "ai_agent", id: "b" } }] } }),
        agent("b", { config: { themes: [{ id: "t9", name: "Outro assunto", instructions: "x", when: ["pagamento"], directHandoff: true, handoffDestination: { type: "ai_agent", id: "a" } }] } }),
      ],
    });
    const f = find(bounce, "ciclo_entre_agentes")[0];
    expect(f).toMatchObject({ severity: "bloqueia", path: "themes[0].handoffDestination", evidence: "a → b → a" });
    expect(f.message).toContain("Outro assunto");
    expect(f.message).toContain("“pagamento atrasado”");
    // O mesmo ciclo aparece para B, no campo de B.
    expect(find(bounce, "ciclo_entre_agentes", "b")[0]).toMatchObject({ severity: "bloqueia", path: "themes[0].handoffDestination" });

    // Malha de especialistas: cada um devolve o que não é dele, sem gatilho em comum → avisa.
    const mesh = data({
      agents: [
        agent("a", { config: { channelIds: ["ch-1"], themes: [{ id: "t1", name: "Pagamento", instructions: "x", when: ["pagamento"], directHandoff: true, handoffDestination: { type: "ai_agent", id: "b" } }] } }),
        agent("b", { config: { themes: [{ id: "t9", name: "Entrega", instructions: "x", when: ["entrega"], directHandoff: true, handoffDestination: { type: "ai_agent", id: "a" } }] } }),
      ],
    });
    expect(find(mesh, "ciclo_entre_agentes")[0].severity).toBe("avisa");

    const soft = data({
      agents: [
        agent("a", { config: { channelIds: ["ch-1"], themes: [{ id: "t1", name: "Pagamento", instructions: "x", when: ["pagamento"], handoffDestination: { type: "ai_agent", id: "b" } }] } }),
        agent("b", { config: { themes: [{ id: "t9", name: "Outro assunto", instructions: "x", when: ["pagamento"], handoffDestination: { type: "ai_agent", id: "a" } }] } }),
      ],
    });
    expect(find(soft, "ciclo_entre_agentes")[0].severity).toBe("avisa");

    // Uma palavra solta em comum ("não") não faz a mesma mensagem quicar: o
    // motor só casa o gatilho com a frase inteira. Avisa, não bloqueia.
    const solta = data({
      agents: [
        agent("a", { config: { channelIds: ["ch-1"], themes: [{ id: "t1", name: "Saída", instructions: "x", when: ["não quero mais", "quero cancelar"], directHandoff: true, handoffDestination: { type: "ai_agent", id: "b" } }] } }),
        agent("b", { config: { themes: [{ id: "t9", name: "Outro assunto", instructions: "x", when: ["não consigo acessar", "segunda via"], directHandoff: true, handoffDestination: { type: "ai_agent", id: "a" } }] } }),
      ],
    });
    const fs = find(solta, "ciclo_entre_agentes")[0];
    expect(fs.severity).toBe("avisa");
    expect(fs.message).not.toContain("quica");

    // Frase inteira contida na outra ("cancelar" ⊂ "quero cancelar"): quica → bloqueia.
    const phrase = data({
      agents: [
        agent("a", { config: { channelIds: ["ch-1"], themes: [{ id: "t1", name: "Saída", instructions: "x", when: ["quero cancelar"], directHandoff: true, handoffDestination: { type: "ai_agent", id: "b" } }] } }),
        agent("b", { config: { themes: [{ id: "t9", name: "Outro assunto", instructions: "x", when: ["cancelar"], directHandoff: true, handoffDestination: { type: "ai_agent", id: "a" } }] } }),
      ],
    });
    expect(find(phrase, "ciclo_entre_agentes")[0]).toMatchObject({ severity: "bloqueia" });
    expect(find(phrase, "ciclo_entre_agentes")[0].message).toContain("“quero cancelar”");
  });

  it("ciclo de três agentes é avisado uma vez para cada participante", () => {
    const d = data({
      agents: [
        agent("a", { config: { channelIds: ["ch-1"], themes: [{ id: "t1", name: "X", instructions: "x", handoffDestination: { type: "ai_agent", id: "b" } }] } }),
        agent("b", { config: { themes: [{ id: "t2", name: "Y", instructions: "x", handoffDestination: { type: "ai_agent", id: "c" } }] } }),
        agent("c", { config: { themes: [{ id: "t3", name: "Z", instructions: "x", handoffDestination: { type: "ai_agent", id: "a" } }] } }),
      ],
    });
    expect(find(d, "ciclo_entre_agentes")).toHaveLength(1);
    expect(find(d, "ciclo_entre_agentes")[0].evidence).toBe("a → b → c → a");
  });

  it("agente órfão: ligado, sem número, sem ninguém transferindo para ele", () => {
    const d = data({
      agents: [
        agent("a", { createdAt: new Date("2026-01-01T00:00:00.000Z"), config: {} }),
        agent("b", { createdAt: new Date("2026-02-01T00:00:00.000Z"), config: {} }),
      ],
    });
    // "a" é o mais antigo sem número: recebe conversa nova. "b" não.
    expect(codes(d, "a")).not.toContain("agente_orfao");
    expect(find(d, "agente_orfao", "b")[0]).toMatchObject({ severity: "avisa", path: "channelIds" });
    // Com alguém transferindo para "b", deixa de ser órfão.
    const routed = data({ agents: [agent("a", { config: { themes: [{ id: "t1", name: "Troca", instructions: "x", handoffDestination: { type: "ai_agent", id: "b" } }] } }), d.agents[1]] });
    expect(codes(routed, "b")).not.toContain("agente_orfao");
    // Ou um fluxo de automação que o chama.
    const flow = data({ agents: d.agents, automations: [{ id: "f1", name: "Boas-vindas", triggerType: "conversation_created", active: true, steps: [{ type: "transfer_to_ai_agent", config: { agentId: "b" } }] }] });
    expect(codes(flow, "b")).not.toContain("agente_orfao");
  });

  it("firstAttendanceAgentIds: vence quem está no canal; o mais antigo sem número atende o resto", () => {
    const ids = firstAttendanceAgentIds([
      agent("velho", { createdAt: new Date("2026-01-01"), config: {} }),
      agent("novo", { createdAt: new Date("2026-03-01"), config: {} }),
      agent("canal", { createdAt: new Date("2026-02-01"), config: { channelIds: ["ch-1"] } }),
      agent("canal-repetido", { createdAt: new Date("2026-04-01"), config: { channelIds: ["ch-1"] } }),
      agent("desligado", { active: false, config: { channelIds: ["ch-2"] } }),
    ]);
    expect([...ids].sort()).toEqual(["canal", "velho"]);
  });
});

describe("2. gatilhos de assunto", () => {
  it("mesma palavra em dois assuntos (igual ou mesma raiz) avisa, com o campo do primeiro em evidence", () => {
    const d = data({
      agents: [agent("a", { config: { channelIds: ["ch-1"], themes: [
        { id: "t1", name: "Troca", instructions: "x", when: ["troca", "devolução"] },
        { id: "t2", name: "Devolução", instructions: "x", when: ["devolução", "devolver"] },
        { id: "t3", name: "Trocas", instructions: "x", when: ["trocas"] },
      ] } })],
    });
    const out = find(d, "gatilho_repetido");
    expect(out.map((f) => f.path).sort()).toEqual(["themes[1].when[0]", "themes[2].when[0]"]);
    expect(out.find((f) => f.path === "themes[1].when[0]")?.evidence).toBe("themes[0].when[1]");
    expect(out.find((f) => f.path === "themes[2].when[0]")?.evidence).toBe("themes[0].when[0]");
    expect(out.every((f) => f.severity === "avisa")).toBe(true);
    // Repetição dentro do mesmo assunto não é achado.
    expect(codes(data({ agents: [agent("a", { config: { channelIds: ["ch-1"], themes: [{ id: "t1", name: "Troca", instructions: "x", when: ["troca", "troca"] }] } })] }))).not.toContain("gatilho_repetido");
  });

  it("palavra solta no infinitivo não avisa: o motor ignora o gatilho quando a palavra só aparece negada", () => {
    const d = data({
      agents: [agent("a", { config: { channelIds: ["ch-1"], themes: [
        { id: "t1", name: "Cancelamento", instructions: "x", when: ["cancelar", "quero cancelar", "cancelamento"] },
      ] } })],
    });
    expect(codes(d)).not.toContain("gatilho_palavra_solta");
  });

  it("gatilho que é cumprimento comum avisa", () => {
    const d = data({
      agents: [agent("a", { config: { channelIds: ["ch-1"], themes: [
        { id: "t1", name: "Saudação", instructions: "x", when: ["Bom dia", "oi, tudo bem?", "preço"] },
      ] } })],
    });
    expect(find(d, "gatilho_cumprimento").map((f) => f.path)).toEqual(["themes[0].when[0]", "themes[0].when[1]"]);
  });

  it("assunto sem instruções, material e destino avisa; com qualquer um deles, não", () => {
    const d = data({
      agents: [agent("a", { config: { channelIds: ["ch-1"], themes: [
        { id: "t1", name: "Vazio", instructions: "", when: ["prazo"] },
        { id: "t2", name: "Com destino", instructions: "", when: ["troca"], handoffDestination: { type: "department", id: DEPT } },
        { id: "t3", name: "Com material", instructions: "", when: ["entrega"], knowledgeDocIds: ["doc-1"] },
        { id: "t4", name: "Direto", instructions: "", when: ["humano"], directHandoff: true },
      ] } })],
    });
    expect(find(d, "assunto_vazio").map((f) => f.path)).toEqual(["themes[0].instructions"]);
  });
});

describe("3. calendário", () => {
  it("monthsInTitle lê nome do mês e dd/mm, ignora fração e abreviação solta", () => {
    expect(monthsInTitle("Entrega de setembro")).toEqual([9]);
    expect(monthsInTitle("Entrega até 15/11")).toEqual([11]);
    expect(monthsInTitle("Prazo 05/03/2027")).toEqual([3]);
    expect(monthsInTitle("Parcela 2/12")).toEqual([]);
    expect(monthsInTitle("Festa à beira-mar")).toEqual([]);
    expect(monthsInTitle("Reunião 15 set")).toEqual([9]);
    expect(monthsInTitle("Início das aulas de MARÇO")).toEqual([3]);
    // Mês de referência, não do evento.
    expect(monthsInTitle("Entrega do lote A1 - Ref. Pedidos De Fevereiro")).toEqual([]);
    expect(monthsInTitle("Divulgação do resultado da campanha de Março")).toEqual([]);
    expect(monthsInTitle("Início do período de inscrição, ingresso em Abril")).toEqual([]);
  });

  it("mês do título diferente do mês da data avisa; período que inclui o mês não", () => {
    const d = data({
      agents: [agent("a", { config: { channelIds: ["ch-1"], calendar: { events: [
        { id: "e1", start: "2026-10-30", title: "Prazo final de setembro" },
        { id: "e2", start: "2026-10-15", title: "Prazo final de outubro" },
        { id: "e3", start: "2026-11-25", end: "2027-01-10", title: "Recesso de dezembro" },
        { id: "e4", start: "2026-12-01", title: "Resultado da seleção" },
      ] } } })],
    });
    const out = find(d, "calendario_mes_divergente");
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ path: "calendar.events[0]", severity: "avisa", evidence: "2026-10-30" });
    expect(out[0].message).toContain("setembro");
    expect(out[0].message).toContain("outubro");
  });

  it("evento duplicado (mesmo título e data) avisa no segundo", () => {
    const d = data({
      agents: [agent("a", { config: { channelIds: ["ch-1"], calendar: { events: [
        { id: "e1", start: "2026-11-10", title: "Entrega do relatório" },
        { id: "e2", start: "2026-11-10", title: "entrega do relatório" },
        { id: "e3", start: "2026-11-11", title: "Entrega do relatório" },
      ] } } })],
    });
    expect(find(d, "calendario_evento_duplicado")).toEqual([expect.objectContaining({ path: "calendar.events[1]", evidence: "calendar.events[0]" })]);
  });

  it("avisos temporários: vencido, sem fim, longo demais, sem início e assunto inexistente", () => {
    const iso = (days: number) => new Date(NOW.getTime() + days * 86_400_000).toISOString();
    const d = data({
      agents: [agent("a", { config: { channelIds: ["ch-1"], themes: [{ id: "t1", name: "Pagamento", instructions: "x", when: ["pagamento"] }], notices: [
        { id: "n-old", title: "Antigo", message: "x", startsAt: iso(-5), endsAt: iso(-4) },
        { id: "n-open", title: "Sem fim", message: "x", startsAt: iso(-0.1) },
        { id: "n-long", title: "Longo", message: "x", startsAt: iso(-1), endsAt: iso(20) },
        { id: "n-bad", title: "Sem início", message: "x", startsAt: "amanhã" },
        { id: "n-theme", title: "Assunto", message: "x", startsAt: iso(-1), endsAt: iso(1), themeIds: ["t1", "t-apagado"] },
        { id: "n-ok", title: "Certo", message: "x", startsAt: iso(-1), endsAt: iso(1) },
      ] } })],
    });
    expect(find(d, "aviso_vencido")).toEqual([expect.objectContaining({ severity: "avisa", path: "notices[0]" })]);
    expect(find(d, "aviso_sem_fim")).toEqual([expect.objectContaining({ path: "notices[1]" })]);
    expect(find(d, "aviso_longo")).toEqual([expect.objectContaining({ path: "notices[2]" })]);
    expect(find(d, "aviso_sem_inicio")).toEqual([expect.objectContaining({ severity: "bloqueia", path: "notices[3]" })]);
    expect(find(d, "aviso_assunto_inexistente")).toEqual([expect.objectContaining({ path: "notices[4].themeIds" })]);
    expect(validateAgentConfig("a", d).filter((f) => f.path?.startsWith("notices[5]"))).toEqual([]);
  });

  it("pausas da equipe: fim antes do início bloqueia; vencida, longa e sem horário ligado avisam", () => {
    const iso = (days: number) => new Date(NOW.getTime() + days * 86_400_000).toISOString();
    const bh = (enabled: boolean, closures: unknown[]) => ({ enabled, timezone: "America/Sao_Paulo", weekdays: [{ day: 1, start: "08:00", end: "18:00" }], closures });
    const d = data({
      agents: [agent("a", { config: { channelIds: ["ch-1"], businessHours: bh(true, [
        { id: "p-inv", label: "Invertida", startsAt: iso(2), endsAt: iso(1) },
        { id: "p-old", label: "Antiga", startsAt: iso(-3), endsAt: iso(-2) },
        { id: "p-long", label: "Longa", startsAt: iso(1), endsAt: iso(40) },
        { id: "p-ok", label: "Treinamento", startsAt: iso(1), endsAt: iso(1.2) },
      ]) } })],
    });
    expect(find(d, "pausa_invalida")).toEqual([expect.objectContaining({ severity: "bloqueia", path: "businessHours.closures[0]" })]);
    expect(find(d, "pausa_vencida")).toEqual([expect.objectContaining({ severity: "avisa", path: "businessHours.closures[1]" })]);
    expect(find(d, "pausa_longa")).toEqual([expect.objectContaining({ path: "businessHours.closures[2]" })]);
    expect(validateAgentConfig("a", d).filter((f) => f.path?.startsWith("businessHours.closures[3]"))).toEqual([]);
    const off = data({ agents: [agent("a", { config: { channelIds: ["ch-1"], businessHours: bh(false, [{ id: "p", label: "x", startsAt: iso(1), endsAt: iso(2) }]) } })] });
    expect(find(off, "pausa_sem_horario")).toHaveLength(1);
  });

  it("lembrete depois do encerramento avisa", () => {
    const d = data({ agents: [agent("a", { config: { channelIds: ["ch-1"], inactivity: { enabled: true, closeAfter: 30, followUps: [{ after: 10 }, { after: 45 }] } } })] });
    expect(find(d, "lembrete_depois_do_encerramento")).toEqual([expect.objectContaining({ path: "inactivity.followUps[1]", severity: "avisa" })]);
  });

  it("calendário só com datas passadas avisa; com uma futura, não", () => {
    const past = data({ agents: [agent("a", { config: { channelIds: ["ch-1"], calendar: { events: [{ id: "e1", start: "2026-09-01", end: "2026-09-10", title: "Inscrições" }] } } })] });
    expect(find(past, "calendario_so_passado")[0]).toMatchObject({ path: "calendar.events", severity: "avisa" });
    const future = data({ agents: [agent("a", { config: { channelIds: ["ch-1"], calendar: { events: [{ id: "e1", start: "2026-09-01", title: "Inscrições" }, { id: "e2", start: "2026-10-09", title: "Hoje" }] } } })] });
    expect(codes(future)).not.toContain("calendario_so_passado");
  });
});

describe("4. campos mesclados", () => {
  it("variableRefs lê @Chave e @Chave.sub, ignora e-mail", () => {
    expect(variableRefs("Olá @Nome, fale com contato@empresa.com ou @contact.phone.")).toEqual(["Nome", "contact.phone"]);
    expect(variableRefs("@Link{ acesse @Link }")).toEqual(["Link", "Link"]);
  });

  it("campo inexistente nas mensagens bloqueia; informação da empresa, campo liberado, builtin e montada passam", () => {
    const d = data({
      agents: [agent("a", { config: {
        channelIds: ["ch-1"],
        variables: [{ key: "NomeEmpresa", value: "Loja" }],
        contextFields: { contact: [{ key: "cf1", label: "Código" }], deal: [] },
        derivedFields: [{ id: "d1", label: "Senha", parts: [] }],
        entry: { openingMessage: "Olá @name, aqui é a @NomeEmpresa. Seu código: @cf1 / @Código. Senha: @Senha. E-mail: suporte@loja.com" },
        handoff: { defaultDestination: { type: "department", id: DEPT }, message: "Vou passar para @Atendente agora." },
        themes: [{ id: "t1", name: "Troca", instructions: "Use @Protocolo ao responder.", handoffDestination: { type: "department", id: DEPT, message: "Passando para @Setor" } }],
        rules: [{ id: "r1", name: "Atalho", actions: [{ type: "send_message", message: "Seu negócio: @deal.title, @contact.name, @Numero" }] }],
      } })],
    });
    const out = find(d, "campo_inexistente");
    expect(out.map((f) => [f.path, f.evidence])).toEqual([
      ["handoff.message", "Atendente"],
      ["themes[0].handoffDestination.message", "Setor"],
      ["themes[0].instructions", "Protocolo"],
      ["rules[0].actions[0].message", "Numero"],
    ]);
    expect(out.every((f) => f.severity === "bloqueia")).toBe(true);
  });

  it("variante com/sem acento: na mensagem bloqueia e cita o nome certo; entre chaves avisa", () => {
    const d = data({
      agents: [agent("a", { config: {
        channelIds: ["ch-1"],
        variables: [{ key: "Endereço", value: "Rua A" }, { key: "Endereco", value: "Rua B" }, { key: "Horário", value: "9h" }],
        entry: { openingMessage: "Estamos na @Endereço das @Horario." },
      } })],
    });
    const out = find(d, "campo_variante_acento");
    expect(out.find((f) => f.path === "entry.openingMessage")).toMatchObject({ severity: "bloqueia", evidence: "Horario" });
    expect(out.find((f) => f.path === "entry.openingMessage")?.message).toContain("“Horário”");
    expect(out.find((f) => f.path === "variables[1].key")).toMatchObject({ severity: "avisa", evidence: "variables[0].key" });
    expect(codes(d)).not.toContain("campo_inexistente");
  });
});

describe("5. tabulação", () => {
  it("assunto, padrão e byTheme apontando para folha inexistente bloqueiam; permitida inexistente avisa", () => {
    const d = data({
      agents: [agent("a", { config: {
        channelIds: ["ch-1"],
        themes: [{ id: "t1", name: "Troca", instructions: "x", tabulationId: "tab-sumiu" }, { id: "t2", name: "Prazo", instructions: "x", tabulationId: "tab-1" }],
        tabulation: { enabled: true, fallbackId: "tab-x", byTheme: { t2: "tab-y" }, allowedIds: ["tab-1", "tab-z"] },
      } })],
    });
    const out = find(d, "tabulacao_inexistente");
    expect(out.map((f) => [f.path, f.severity])).toEqual([
      ["themes[0].tabulationId", "bloqueia"],
      ["tabulation.fallbackId", "bloqueia"],
      ["tabulation.byTheme.t2", "bloqueia"],
      ["tabulation.allowedIds[1]", "avisa"],
    ]);
    expect(out[2].message).toContain("Prazo");
  });

  it("tabulação desligada não valida padrão nem byTheme (só o assunto)", () => {
    const d = data({ agents: [agent("a", { config: { channelIds: ["ch-1"], tabulation: { enabled: false, fallbackId: "tab-x" } } })] });
    expect(codes(d)).not.toContain("tabulacao_inexistente");
  });
});

describe("6. fluxos de automação no encerramento", () => {
  const talking = { id: "f1", name: "Pesquisa pós-atendimento", triggerType: "conversation_tabulated", active: true, steps: [{ type: "send_whatsapp_message", config: {} }] };
  const crmOnly = { id: "f2", name: "Mover etapa", triggerType: "conversation_tabulated", active: true, steps: [{ type: "move_stage", config: {} }] };

  it("chave desligada: fluxo que fala com o cliente não roda pelo agente → aviso", () => {
    const d = data({ agents: [agent("a", { config: { channelIds: ["ch-1"] } })], automations: [talking, crmOnly], runOnAiClose: false });
    const out = find(d, "fluxo_encerramento_nao_roda_pelo_agente");
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ severity: "avisa", path: "closure", evidence: "f1" });
    expect(out[0].message).toContain("Pesquisa pós-atendimento");
    expect(codes(d)).not.toContain("fluxo_fala_com_cliente_no_encerramento");
  });

  it("chave ligada: fluxo fala em cima do pós-encerramento do agente → aviso", () => {
    const d = data({ agents: [agent("a", { config: { channelIds: ["ch-1"] } })], automations: [talking], runOnAiClose: true });
    expect(find(d, "fluxo_fala_com_cliente_no_encerramento")[0]).toMatchObject({ severity: "avisa", evidence: "f1" });
  });

  it("chave desligada, mas o fluxo marca “Também quando a IA encerrar” → roda pelo agente", () => {
    const optedIn = { ...talking, id: "f5", triggerConfig: { includeAiCloses: true } };
    const d = data({ agents: [agent("a", { config: { channelIds: ["ch-1"] } })], automations: [optedIn, talking], runOnAiClose: false });
    expect(find(d, "fluxo_fala_com_cliente_no_encerramento")[0]).toMatchObject({ evidence: "f5" });
    expect(find(d, "fluxo_encerramento_nao_roda_pelo_agente")[0]).toMatchObject({ evidence: "f1" });
  });

  it("fluxo só de CRM, desligado ou de outro gatilho não gera aviso", () => {
    const d = data({
      agents: [agent("a", { config: { channelIds: ["ch-1"] } })],
      automations: [crmOnly, { ...talking, id: "f3", active: false }, { ...talking, id: "f4", triggerType: "deal_created" }],
    });
    expect(codes(d).filter((c) => c.startsWith("fluxo_"))).toEqual([]);
  });
});

describe("ordem e mapa de roteamento", () => {
  it("achados que bloqueiam vêm antes dos avisos", () => {
    const d = data({
      agents: [agent("a", { config: { channelIds: ["ch-1"], themes: [
        { id: "t1", name: "Saudação", instructions: "x", when: ["bom dia"] },
        { id: "t2", name: "Troca", instructions: "x", handoffDestination: { type: "department", id: "dep-sumiu" } },
      ] } })],
    });
    expect(validateAgentConfig("a", d).map((f) => f.severity)).toEqual(["bloqueia", "avisa"]);
  });

  it("mapa: nós de agentes e destinos, arestas assunto → destino, destino sumido marcado", () => {
    const d = data({
      agents: [
        agent("a", { config: { channelIds: ["ch-1"], themes: [
          { id: "t1", name: "Troca", instructions: "x", directHandoff: true, handoffDestination: { type: "ai_agent", id: "b" } },
          { id: "t2", name: "Prazo", instructions: "x", handoffDestination: { type: "user", id: "u-1" } },
          { id: "t3", name: "Entrega", instructions: "x", handoffDestination: { type: "department", id: "dep-sumiu" } },
        ], rules: [{ id: "r1", name: "Pessoa", actions: [{ type: "handoff", destination: { type: "distribution_rule", id: "dr-1" } }] }] } }),
        agent("b", { config: {} }),
      ],
    });
    const map = buildRoutingMap(d);
    const byKey = Object.fromEntries(map.nodes.map((n) => [`${n.kind}:${n.id}`, n]));
    expect(byKey["ai_agent:a"]).toMatchObject({ name: "a", firstAttendance: true, channelCount: 1 });
    expect(byKey["ai_agent:b"]).toMatchObject({ firstAttendance: true });
    expect(byKey["department:dep-vendas"]).toMatchObject({ name: "Vendas" });
    expect(byKey["department:dep-sumiu"]).toMatchObject({ missing: true });
    expect(byKey["user:u-1"]).toMatchObject({ name: "Ana" });
    expect(byKey["distribution_rule:dr-1"]).toMatchObject({ name: "Rodízio" });
    const edges = map.edges.filter((e) => e.from === "ai_agent:a").map((e) => [e.kind, e.label, e.to, e.direct]);
    expect(edges).toEqual([
      ["default", "Destino padrão", "department:dep-vendas", true],
      ["theme", "Troca", "ai_agent:b", true],
      ["theme", "Prazo", "user:u-1", false],
      ["theme", "Entrega", "department:dep-sumiu", false],
      ["rule", "Pessoa", "distribution_rule:dr-1", true],
    ]);
  });
});

describe("7. mensagens x configuração", () => {
  it("atalho com mensagem própria e sem destino avisa (vai para o destino padrão)", () => {
    const d = data({ agents: [agent("a", { config: { channelIds: ["ch-1"], rules: [
      { id: "r1", name: "Saída", when: ["sair"], actions: [{ type: "handoff", message: "Vou te passar para o setor de Entregas." }] },
    ] } })] });
    const out = find(d, "transferencia_mensagem_sem_destino");
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ path: "rules[0].actions[0].destination", severity: "avisa" });
    expect(out[0].message).toContain("Vendas");
  });

  it("mensagem de transferência cita outro lugar que não o destino avisa; mesmo nome (ou parte dele) não", () => {
    const d = data({ agents: [
      agent("a", { config: { channelIds: ["ch-1"],
        handoff: { defaultDestination: { type: "department", id: DEPT }, message: "Vou te passar para o time de Entregas." },
        themes: [{ id: "t1", name: "Entrega", instructions: "x", handoffDestination: { type: "ai_agent", id: "b", message: "Vou te passar para o Entregas, que cuida disso." } }],
      } }),
      agent("b", { name: "Entregas" }),
    ] });
    const out = find(d, "mensagem_cita_outro_lugar");
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ path: "handoff.message", severity: "avisa" });
    expect(out[0].message).toContain("“Entregas”");
    expect(out[0].message).toContain("“Vendas”");
  });

  it("texto que promete encerrar em N minutos avisa quando a inatividade está desligada ou em outro valor", () => {
    const off = data({ agents: [agent("a", { config: { channelIds: ["ch-1"], closure: { goodbyeMessage: "Se eu não receber resposta em 30 minutos, vou encerrar por aqui." } } })] });
    expect(find(off, "fecho_promete_minutos")[0].message).toContain("desligado");
    const other = data({ agents: [agent("a", { config: { channelIds: ["ch-1"], inactivity: { enabled: true, closeAfter: 1440 }, closure: { goodbyeMessage: "Se eu não receber resposta em 30 minutos, vou encerrar por aqui." } } })] });
    expect(find(other, "fecho_promete_minutos")[0].message).toContain("1440 min");
    const ok = data({ agents: [agent("a", { config: { channelIds: ["ch-1"], inactivity: { enabled: true, closeAfter: 30 }, closure: { goodbyeMessage: "Se eu não receber resposta em 30 minutos, vou encerrar por aqui." } } })] });
    expect(find(ok, "fecho_promete_minutos")).toHaveLength(0);
  });

  it("rascunho que muda transferências sem publicar avisa; sem mudança, não", () => {
    const published = cfg({ themes: [{ id: "t1", name: "X", instructions: "x", when: ["pagamento"], handoffDestination: { type: "department", id: DEPT } }] });
    const changed = data({ agents: [agent("a", { publishedConfig: published, config: { channelIds: ["ch-1"], themes: [{ id: "t1", name: "X", instructions: "x", when: ["pagamento"], handoffDestination: { type: "ai_agent", id: "b" } }] } }), agent("b")] });
    expect(find(changed, "rascunho_nao_publicado")[0].message).toContain("assuntos");
    const same = data({ agents: [agent("a", { publishedConfig: cfg({ channelIds: ["ch-1"] }), config: { channelIds: ["ch-1"] } })] });
    expect(find(same, "rascunho_nao_publicado")).toHaveLength(0);
  });

  it("checagem por modelo desligada avisa", () => {
    const d = data({ agents: [agent("a", { config: { channelIds: ["ch-1"], groundingCheck: "rules" } })] });
    expect(find(d, "checagem_modelo_desligada")).toHaveLength(1);
    expect(find(data({ agents: [agent("a", { config: { channelIds: ["ch-1"] } })] }), "checagem_modelo_desligada")).toHaveLength(0);
  });
});

describe("vocabulário do negócio", () => {
  it("sem vocabulário, nenhum achado; categoria sem termo e termo repetido avisam", () => {
    expect(codes(data({ agents: [agent("a", { config: { channelIds: ["ch-1"] } })] }))).toEqual([]);
    const d = data({
      agents: [agent("a", {
        config: {
          channelIds: ["ch-1"],
          vocabulary: { productCategories: [{ name: "Premium", terms: ["vip", "Plus"] }, { name: "Básico", terms: ["plus"] }, { name: "Avulso", terms: [] }] },
        },
      })],
    });
    expect(find(d, "termo_em_duas_categorias")).toHaveLength(1);
    expect(find(d, "categoria_sem_termo")).toHaveLength(1);
    expect(find(d, "categoria_sem_termo")[0].severity).toBe("avisa");
    const d2 = data({ agents: [agent("a", { config: { channelIds: ["ch-1"], vocabulary: { productIgnoreWords: ["plano", "segunda via"] } } })] });
    expect(find(d2, "palavra_ignorada_composta").map((f) => f.evidence)).toEqual(["segunda via"]);
  });
});

describe("modo de propriedade por destino", () => {
  const withDest = (d: Record<string, unknown>) => data({ agents: [agent("a", { config: { channelIds: ["ch-1"], handoff: { defaultDestination: d } } })] });

  it("sem modo: nenhum achado novo", () => {
    expect(codes(withDest({ type: "user", id: "u-1" }))).toEqual([]);
  });

  it("take_over destaca em qualquer destino; mais forte para agente de IA", () => {
    expect(find(withDest({ type: "department", id: DEPT, ownership: "take_over" }), "dono_assume_tudo")).toHaveLength(1);
    expect(find(withDest({ type: "user", id: "u-1", ownership: "take_over" }), "dono_assume_tudo")).toHaveLength(1);
    const ai = find(withDest({ type: "ai_agent", id: "a-2", ownership: "take_over" }), "dono_assume_tudo_para_ia");
    expect(ai).toHaveLength(1);
    expect(ai[0]).toMatchObject({ severity: "avisa", path: "handoff.defaultDestination.ownership" });
    // Nomes da tela e o aviso de que TODAS as conversas do contato também passam.
    expect(ai[0].message).toContain("Assumir tudo");
    expect(ai[0].message).toContain("Assumir só se não houver dono humano");
    expect(ai[0].message).toContain("TODAS as conversas do contato");
    expect(find(withDest({ type: "user", id: "u-1", ownership: "take_over" }), "dono_assume_tudo")[0].message).toContain("inclusive as que outra pessoa está atendendo");
  });

  it("os outros modos não geram aviso de troca de dono humano", () => {
    for (const ownership of ["conversation_only", "take_over_unless_human"]) {
      expect(codes(withDest({ type: "ai_agent", id: "a-2", ownership }))).not.toContain("dono_assume_tudo_para_ia");
    }
  });
});

describe("distribuição do departamento e o que transferir", () => {
  it("padrão e opções coerentes não geram achado", () => {
    const d = data({ agents: [agent("a", { config: { channelIds: ["ch-1"], handoff: { defaultDestination: { type: "department", id: DEPT }, departmentDistribution: "department", transferScope: "conversation_only" } } })] });
    expect(codes(d)).toEqual([]);
  });

  it("por leads ligado: a opção do departamento não vale e avisa", () => {
    const d = data({ agents: [agent("a", { config: { channelIds: ["ch-1"], handoff: { defaultDestination: { type: "department", id: DEPT }, departmentDistribution: "tag_only", leads: { enabled: true } } } })] });
    expect(find(d, "distribuicao_departamento_com_leads")[0]).toMatchObject({ severity: "avisa", path: "handoff.departmentDistribution" });
  });

  it("só marcar o departamento + 'só a conversa': nada para trocar de dono, avisa", () => {
    const d = data({ agents: [agent("a", { config: { channelIds: ["ch-1"], handoff: { defaultDestination: { type: "department", id: DEPT }, departmentDistribution: "tag_only", transferScope: "conversation_only" } } })] });
    expect(find(d, "so_conversa_sem_distribuicao")).toHaveLength(1);
  });

  it("opção do departamento sem nenhum destino departamento: avisa que não vale", () => {
    const d = data({ agents: [agent("a", { config: { channelIds: ["ch-1"], handoff: { defaultDestination: { type: "user", id: "u-1" }, departmentDistribution: "department" } } })] });
    expect(find(d, "distribuicao_departamento_sem_departamento")).toHaveLength(1);
    const ok = data({ agents: [agent("a", { config: { channelIds: ["ch-1"], handoff: { defaultDestination: { type: "user", id: "u-1" }, departmentDistribution: "department" }, themes: [{ id: "t1", name: "Troca", instructions: "x", handoffDestination: { type: "department", id: DEPT } }] } })] });
    expect(find(ok, "distribuicao_departamento_sem_departamento")).toHaveLength(0);
  });
});
