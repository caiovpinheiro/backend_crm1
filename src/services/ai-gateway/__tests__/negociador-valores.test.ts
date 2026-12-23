/**
 * Leitor de valores na mensagem (R1) e declaração das condições ditas. Sem banco e sem modelo. Valores sintéticos.
 * Os casos são os da contra-auditoria (b-valores) com a expectativa invertida onde o leitor errava.
 */
import { describe, expect, it } from "vitest";
import { amountsIn, spokenCommitments, spokenDetail, textKey, type Revealed } from "../commitments";
import { parseDecision, CONDICOES_DITAS, decisionSchema } from "../decision";

const BRL = { currency: "BRL", locale: "pt-BR" } as never;
const USD = { currency: "USD", locale: "en-US" } as never;
const rev = (finalPrice: number, via: "facts" | "next" | "card" = "next", option: string | null = "Gama", productId = "a"): Revealed => ({ productId, via, commitment: { option, finalPrice, listPrice: 1000, discountPercent: 10, at: "2026-01-01T00:00:00.000Z" } });
const hit = (text: string, price: number, m = BRL) => spokenCommitments([rev(price)], text, m, new Set()).length > 0;

describe("R1 leitor de valores: só em contexto de dinheiro", () => {
  it("reconhece os formatos de dinheiro (inclui o milhar com espaço, que antes falhava)", () => {
    expect(hit("Consigo R$ 900,00.", 900)).toBe(true);
    expect(hit("Fica R$ 1.900,00", 1900)).toBe(true);
    expect(hit("900 reais", 900)).toBe(true);
    expect(hit("R$900", 900)).toBe(true);
    expect(hit("I can do $1,900.00", 1900, USD)).toBe(true);
    expect(hit("Fica R$ 1 900,00", 1900)).toBe(true);
    expect(hit("Fica R$ 1\u00a0900,00", 1900)).toBe(true);
  });
  it("parcelas: 'N x valor' vale como o total (e a parcela sozinha não conta como valor final)", () => {
    expect(hit("10x de R$ 90,00", 900)).toBe(true);
    expect(hit("em 10 x R$ 90,00 no cartão", 900)).toBe(true);
    expect(hit("10x de R$ 90,00", 90)).toBe(false);
    expect(amountsIn("12x de R$ 100,00", BRL)).toEqual([1200]);
  });
  it("antes falso positivo, agora não: ano, quantidade, prazo, número de parcelas e percentual", () => {
    expect(hit("Turma de 2027 começa logo", 2027)).toBe(false);
    expect(hit("São 900 vagas", 900)).toBe(false);
    expect(hit("acesso por 12 meses", 12)).toBe(false);
    expect(hit("em até 12x", 12)).toBe(false);
    expect(hit("10% de desconto", 10)).toBe(false);
    expect(hit("Fica 900 no total", 900)).toBe(false); // sem moeda junto: só pela declaração do modelo
  });
  it("por extenso e 'mil' não são lidos: a declaração sozinha NÃO concede (vai para a equipe)", () => {
    const r = [rev(900)];
    expect(spokenCommitments(r, "novecentos reais", BRL, new Set())).toEqual([]);
    expect(spokenCommitments(r, "novecentos reais", BRL, new Set(), [{ produto: "a", opcao: "Gama" }])).toEqual([]);
    expect(spokenDetail(r, "novecentos reais", BRL, new Set(), [{ produto: "a", opcao: "Gama" }]).declaredUnread).toEqual(["a"]);
    expect(hit("1,9 mil", 1900)).toBe(false);
    expect(spokenDetail([rev(1900)], "1,9 mil", BRL, new Set(), [{ produto: "a", opcao: "gama " }]).declaredUnread).toEqual(["a"]); // opção: sem diferença de caixa e espaço
  });
  it("todos os casos da contra-auditoria (b-valores) com asserção de comportamento", () => {
    const got = {
      brl_simbolo: hit("Consigo R$ 900,00.", 900), brl_milhar: hit("Fica R$ 1.900,00", 1900), reais: hit("900 reais", 900), sem_centavos: hit("R$900", 900),
      usd: hit("I can do $1,900.00", 1900, USD), espaco_milhar: hit("R$ 1 900,00", 1900), parcelas_total: hit("10x de R$ 90,00", 900),
      extenso: hit("novecentos reais", 900), mil: hit("1,9 mil", 1900),
      fp_ano: hit("Turma de 2027 começa logo", 2027), fp_quantidade: hit("São 900 vagas", 900), fp_prazo: hit("acesso por 12 meses", 12), fp_parcelas_num: hit("em até 12x", 12), fp_percent: hit("10% de desconto", 10),
    };
    expect(got).toEqual({ brl_simbolo: true, brl_milhar: true, reais: true, sem_centavos: true, usd: true, espaco_milhar: true, parcelas_total: true, extenso: false, mil: false, fp_ano: false, fp_quantidade: false, fp_prazo: false, fp_parcelas_num: false, fp_percent: false });
    expect(amountsIn("x", BRL)).toEqual([]);
  });
});

describe("declaração das condições ditas (R1 a, b)", () => {
  it("declaração de item que a consulta NÃO revelou é ignorada e registrada; o valor nunca vem do modelo", () => {
    const d = spokenDetail([rev(900)], "ok", BRL, new Set(), [{ produto: "a", opcao: "Alfa" }, { produto: "x", opcao: null }]);
    expect(d.commitments).toEqual([]);
    expect(d.ignored).toEqual(["a/Alfa", "x"]);
    expect(d.declaredUnread).toEqual([]);
  });
  it("só o valor lido na mensagem ou o cartão enviado viram compromisso (um por produto: o de menor valor entre os ditos); a declaração sozinha nunca", () => {
    const rs = [rev(1000, "facts", "Delta"), rev(900, "next", "Gama")];
    expect(spokenCommitments(rs, "ok", BRL, new Set(), [{ produto: "a", opcao: "Delta" }, { produto: "a", opcao: "Gama" }])).toEqual([]);
    expect(spokenCommitments(rs, "de R$ 1.000,00 por R$ 900,00", BRL, new Set()).map((x) => x.commitment.finalPrice)).toEqual([900]);
    expect(spokenCommitments([rev(1000, "card", "Delta")], "mandei", BRL, new Set(["a"])).map((x) => x.commitment.finalPrice)).toEqual([1000]);
    expect(spokenCommitments([rev(1000, "card", "Delta")], "mandei", BRL, new Set())).toEqual([]);
  });
  it("declarado e lido na mensagem não gera aviso; opção omitida só casa com item revelado sem opção", () => {
    expect(spokenDetail([rev(900)], "Consigo R$ 900,00", BRL, new Set(), [{ produto: "a", opcao: "Gama" }]).declaredUnread).toEqual([]);
    expect(spokenDetail([rev(900, "facts", null)], "ok", BRL, new Set(), [{ produto: "a", opcao: null }]).declaredUnread).toEqual(["a"]);
    expect(spokenDetail([rev(900, "next", "Gama")], "ok", BRL, new Set(), [{ produto: "a", opcao: null }]).declaredUnread).toEqual([]);
  });
  it("o contrato lê o campo opcional e sem ele nada muda", () => {
    const base = { leitura: { momento: "negociando", mudou: { houve: false, texto: "" }, criterio: "", objecao: "preco", sinal_compra: "nenhum", saida: "nenhuma", inconsistencia: { houve: false, texto: "" }, falta_saber: "", confianca: "alta" }, estrategia: "informar", mensagem: "Consigo novecentos reais." };
    expect(parseDecision(base).declared).toBeUndefined();
    expect(parseDecision({ ...base, condicoes_ditas: [{ produto: "a", opcao: "Gama" }, { produto: "", opcao: "x" }, 7] }).declared).toEqual([{ produto: "a", opcao: "Gama" }]);
    expect(parseDecision({ ...base, condicoes_ditas: [{ produto: "a" }] }).contract).toBe("ok");
    expect(Object.keys(decisionSchema.shape)).toContain("condicoes_ditas");
    expect(CONDICOES_DITAS.split(".").filter(Boolean)).toHaveLength(1); // uma frase
  });
  it("impressão do texto: saudação de período, formatação do canal e pontuação não mudam a impressão", () => {
    expect(textKey("Olá, boa noite! O Item a sai por R$ 1.000,00.")).toBe(textKey("Olá, Bom dia! O Item a sai por R$ 1.000,00."));
    expect(textKey("Tenha uma boa noite")).toBe(textKey("Tenha uma boa tarde"));
    expect(textKey("Boa noite de estudos")).toBe(textKey("Bons estudos"));
    expect(textKey("**Olá**, boa noite! R$ 1.000,00")).toBe(textKey("*Olá*, Boa tarde! R$ 1.000,00"));
    expect(textKey("Olá, bom dia! R$ 1.000,00")).not.toBe(textKey("Olá, bom dia! R$ 900,00")); // valor diferente = mensagem diferente
  });
  it("impressão do texto: ignora caixa, pontuação, acento e espaço; textos diferentes diferem", () => {
    expect(textKey("Consigo R$ 900,00.")).toBe(textKey("consigo  r$ 900,00"));
    expect(textKey("Consigo R$ 900,00.")).not.toBe(textKey("Recebi sua mensagem."));
  });
});
