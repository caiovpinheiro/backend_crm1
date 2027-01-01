/**
 * Unidades do estado do gateway na conversa, do contrato de decisão e da régua do agendamento (retomada) com a marca de despedida.
 * Sem banco e sem modelo.
 */
import { describe, expect, it } from "vitest";
import { exitMarkActive, readGatewayState, withGatewayState, EXIT_MARK_TOLERANCE_MS } from "../conv-state";
import { ESTRATEGIA, MOMENTO, SAIDA, engineInstructions, parseDecision, parseTextReply } from "../decision";
import { decideAgendaSend, type AgendaSnapshot } from "@/services/ai-v2/agenda";

const L = { momento: "avaliando", mudou: { houve: false, texto: "" }, criterio: "", objecao: "nenhuma", sinal_compra: "nenhum", saida: "nenhuma", inconsistencia: { houve: false, texto: "" }, falta_saber: "", confianca: "alta" };

describe("estado do gateway (collectedVariables.gateway)", () => {
  it("ida e volta; preserva o resto de collectedVariables; forma estranha = sem estado", () => {
    const cv = withGatewayState({ nome: "x", outra: { a: 1 } }, { presented: { p: ["Gama"] }, noPriceNoted: ["z"], requests: ["r"], inconsistencyNoted: true });
    expect(cv.nome).toBe("x"); expect(cv.outra).toEqual({ a: 1 });
    expect(readGatewayState(cv)).toMatchObject({ presented: { p: ["Gama"] }, noPriceNoted: ["z"], requests: ["r"], inconsistencyNoted: true });
    for (const bad of [null, undefined, 3, "x", [], { gateway: 5 }, { gateway: { presented: "x" } }]) expect(readGatewayState(bad)).toEqual({});
  });
  it("a marca vale até o cliente escrever depois (com a folga), e nunca sem marca", () => {
    const exit = { kind: "farewell" as const, at: "2026-12-01T10:00:00.000Z", inboundAt: "2026-12-01T09:59:00.000Z" };
    const t = Date.parse(exit.inboundAt);
    expect(exitMarkActive(exit, new Date(t))).toBe(true);
    expect(exitMarkActive(exit, new Date(t + EXIT_MARK_TOLERANCE_MS))).toBe(true);
    expect(exitMarkActive(exit, new Date(t + EXIT_MARK_TOLERANCE_MS + 1))).toBe(false);
    expect(exitMarkActive(exit, null)).toBe(true);
    expect(exitMarkActive(null, new Date())).toBe(false);
    expect(exitMarkActive(undefined, null)).toBe(false);
    const space = { ...exit, kind: "space" as const };
    expect(readGatewayState(withGatewayState({}, { exit: space })).exit).toEqual(space);
    expect(exitMarkActive(space, new Date(t))).toBe(true);
    expect(exitMarkActive(space, new Date(t + EXIT_MARK_TOLERANCE_MS + 1))).toBe(false);
    expect(readGatewayState({ gateway: { exit: { ...exit, kind: "outro" } } }).exit).toBeUndefined();
  });
  it("cada turno regrava a marca: sem despedida a marca some", () => {
    const a = withGatewayState({}, { exit: { kind: "farewell", at: "2026-12-01T10:00:00.000Z", inboundAt: "2026-12-01T10:00:00.000Z" } });
    expect(readGatewayState(a).exit).toBeDefined();
    expect(readGatewayState(withGatewayState(a, { ...readGatewayState(a), exit: null })).exit).toBeUndefined();
  });
});

describe("contrato de decisão: leitura e validação", () => {
  const ok = { leitura: L, estrategia: "informar", mensagem: "Olá" };
  it("válido; enumerações cobrem o desenho", () => {
    expect(parseDecision(ok)).toMatchObject({ contract: "ok", message: "Olá" });
    expect(SAIDA).toEqual(["nenhuma", "despedida", "adiamento", "consentiu_retorno", "pediu_parar"]);
    expect(MOMENTO).toContain("saindo"); expect(ESTRATEGIA).toContain("apresentar_alternativa");
  });
  it("quebrado: mensagem sai se existir, falha listada, leitura/estratégia nunca viram texto", () => {
    const p = parseDecision({ leitura: { ...L, momento: "x" }, estrategia: "y", mensagem: "Oi" });
    expect(p.contract).toBe("broken"); expect(p.message).toBe("Oi"); expect(p.problems.length).toBeGreaterThan(0);
    expect(parseDecision({ leitura: L, estrategia: "informar" }).message).toBe("");
    expect(parseDecision(null).message).toBe("");
  });
  it("texto: JSON com mensagem usa a mensagem; JSON sem mensagem não sai; texto simples é a mensagem", () => {
    expect(parseTextReply(JSON.stringify(ok)).message).toBe("Olá");
    expect(parseTextReply(JSON.stringify({ leitura: L, estrategia: "informar" })).message).toBe("");
    expect(parseTextReply("Tudo bem?")).toMatchObject({ contract: "missing", message: "Tudo bem?" });
  });
  it("instruções do motor: sem frase de nicho, objetivo entra, nada de 'melhor condição'", () => {
    const t = engineInstructions("ajudar a decidir").join("\n");
    expect(t).toContain("ajudar a decidir");
    expect(t).not.toContain("proponha um próximo passo");
    expect(t).toMatch(/melhor|maior/);
  });
});

const baseSnap = (over: Partial<AgendaSnapshot> = {}): AgendaSnapshot => ({
  kind: "followup", now: new Date("2026-11-25T18:00:00.000Z"), createdAt: new Date("2026-11-25T00:00:00.000Z"),
  conversation: { status: "OPEN", assignedToId: "ai-1", channelKind: "meta", lastInboundAt: new Date("2026-11-24T20:00:00.000Z") }, agentUserId: "ai-1", agentActive: true, configured: true,
  state: { owner: "agente", stage: "active", closeReason: null }, inboundSinceCreated: [], humanOutboundAfterAgent: false, deal: { status: "OPEN", stageId: "s" }, dealStageIdAtCreate: "s",
  stopOnStageChange: false, phoneAllowed: true, optedOut: false, sentLast24h: 0, maxPerDay: 2, window: undefined, timeZone: "America/Sao_Paulo", ...over,
});
describe("régua de follow-up e retorno combinado × despedida", () => {
  it("passo da régua é cancelado com despedida; retorno que o cliente pediu (scheduled) não é", () => {
    expect(decideAgendaSend(baseSnap({ departed: true }))).toEqual({ action: "cancel", outcome: "client_departed" });
    expect(decideAgendaSend(baseSnap({ departed: true, kind: "scheduled" })).action).toBe("send");
  });
  it("sem a marca: igual a antes", () => {
    expect(decideAgendaSend(baseSnap()).action).toBe("send");
    expect(decideAgendaSend(baseSnap({ departed: false })).action).toBe("send");
  });
});

import { extractMessage } from "../decision";
import { sameCommitment } from "../conv-state";

describe("C4: extrator único da mensagem (casos da contra-auditoria, expectativa invertida)", () => {
  const obj = (m: string) => JSON.stringify({ leitura: { momento: "negociando" }, estrategia: "mostrar_valor", mensagem: m });
  it("texto antes do contrato: sai só a mensagem", () => {
    const r = parseTextReply(`Claro, segue:\n${obj("Consigo R$ 900,00.")}`).message;
    expect(r).not.toMatch(/leitura|estrategia|momento/);
    expect(r).toBe("Consigo R$ 900,00.");
  });
  it("contrato seguido de comentário: sai só a mensagem", () => {
    expect(parseTextReply(`${obj("Posso ajudar?")}\n// resposta acima`).message).toBe("Posso ajudar?");
  });
  it("bloco de código com o contrato e texto depois: sai só a mensagem", () => {
    expect(parseTextReply("```json\n" + obj("Fechado, R$ 900,00.") + "\n```\nEspero ter ajudado.").message).toBe("Fechado, R$ 900,00.");
  });
  it("contrato puro e contrato aninhado em mensagem", () => {
    expect(extractMessage(obj("Oi!")).message).toBe("Oi!");
    // Quebra de linha escapada duas vezes pelo modelo: vira quebra de verdade, tanto no texto solto quanto dentro do contrato.
    expect(extractMessage("Fica com a gente.\\n\\nEnquanto isso, me manda o documento?").message).toBe("Fica com a gente.\n\nEnquanto isso, me manda o documento?");
    expect(extractMessage(obj("Linha um.\\nLinha dois.")).message).toBe("Linha um.\nLinha dois.");
    expect(extractMessage(JSON.stringify({ mensagem: obj("Oi de novo!") })).message).toBe("Oi de novo!");
  });
  it("estrutura que não dá para extrair com segurança é descartada (resposta vazia), nunca enviada", () => {
    for (const raw of ['{"leitura":{"momento":"avaliando"}, "estrategia":"informar"', '{"leitura":{"momento":"avaliando"},"estrategia":"informar"}', 'ok {"estrategia":"x" cortado']) {
      const r = extractMessage(raw);
      expect(r.discarded).toBe(true);
      expect(parseTextReply(raw).message).toBe("");
    }
  });
  it("texto comum, inclusive com chaves, passa intacto", () => {
    expect(parseTextReply("Olá! Tudo bem?").message).toBe("Olá! Tudo bem?");
    expect(parseTextReply("Use {nome} no cadastro.").message).toBe("Use {nome} no cadastro.");
  });
  it("a instrução do motor sem ferramentas não manda chamar a ferramenta reply; com ferramentas, manda", () => {
    expect(engineInstructions(undefined, { tools: false }).join("\n")).not.toContain("Termine SEMPRE chamando");
    expect(engineInstructions(undefined, { tools: false }).join("\n")).toContain("Nesta etapa não há ferramentas");
    expect(engineInstructions().join("\n")).toContain("Termine SEMPRE chamando a ferramenta reply");
  });
});

describe("C3: formatos do estado (nome da opção antigo e compromisso novo)", () => {
  const c = { option: "Gama", finalPrice: 900, listPrice: 1000, discountPercent: 10, at: "2026-12-01T10:00:00.000Z" };
  it("lê o formato antigo (só nomes) e o novo (objetos) e o pendente", () => {
    expect(readGatewayState({ gateway: { presented: { a: ["Gama"] } } }).presented).toEqual({ a: ["Gama"] });
    const st = readGatewayState(withGatewayState({}, { presented: { a: [c] }, pending: { turnId: "t1", at: c.at, commitments: [{ productId: "a", commitment: c }] }, termsRequested: ["a"] }));
    expect(st.presented).toEqual({ a: [c] });
    expect(st.pending?.turnId).toBe("t1");
    expect(st.pending?.commitments[0].commitment.finalPrice).toBe(900);
    expect(st.termsRequested).toEqual(["a"]);
  });
  it("pendente malformado é ignorado, não derruba a leitura", () => {
    expect(readGatewayState({ gateway: { pending: { turnId: 5, commitments: "x" } } }).pending ?? null).toBeNull();
  });
  it("mesmo compromisso = mesmo valor final", () => {
    expect(sameCommitment(c, { ...c, option: "Outro" })).toBe(true);
    expect(sameCommitment(c, { ...c, finalPrice: 850 })).toBe(false);
  });
});
