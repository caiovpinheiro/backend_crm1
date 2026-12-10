import { describe, expect, it, vi } from "vitest";

vi.mock("@/services/ai/provider", () => ({ generateWithTools: vi.fn() }));

import { buildClaimCheckInput, claimBackedByAllowedDomain, claimFoundInSources, fitClaimSources } from "../claim-check";
import { runWithV2Trace, takeV2Facts, takeV2TraceForLog } from "../trace";

const MAX = 45000;
const rule = (n: number, size: number) => `REGRA ${n}. ${"x".repeat(size)}`;

describe("P1: fatia do limite para a evidência do turno", () => {
  it("cabendo tudo, a entrada é idêntica ao corte sequencial de sempre", () => {
    const sources = [rule(1, 3000), "Cartão: matrícula isenta", rule(2, 3000), "Trecho RAG: duração de 4 anos"];
    const legacy = buildClaimCheckInput({ reply: "r", sources, clientTexts: ["oi"] });
    const withEvidence = buildClaimCheckInput({ reply: "r", sources, clientTexts: ["oi"], evidenceSources: ["Cartão: matrícula isenta", "Trecho RAG: duração de 4 anos"], evidenceShare: 0.3 });
    expect(withEvidence).toBe(legacy);
    const fit = fitClaimSources(sources, { evidence: ["Cartão: matrícula isenta"] });
    expect(fit.constrained).toBe(false);
    expect(fit.kept).toEqual(sources);
  });

  it("sem evidência marcada, o corte é o de sempre mesmo passando do limite", () => {
    const sources = [rule(1, 44000), rule(2, 4000)];
    const fit = fitClaimSources(sources, {});
    expect(fit.constrained).toBe(false);
    expect(fit.kept.join("").length).toBe(MAX + 1);
  });

  it("regras globais de ~45 mil caracteres não tiram o trecho RAG nem o catálogo", () => {
    const rules = Array.from({ length: 10 }, (_, i) => rule(i + 1, 4490));
    const rag = "Material: o curso Exemplo dura 4 semestres e a matrícula é isenta.";
    const catalog = "Produto: Curso Exemplo — mensalidade R$ 100";
    const domains = "Endereços liberados pela empresa (podem ser citados): https://portal.exemplo.test";
    const contact = '[{"nome":"Contato Exemplo"}]';
    const sources = ["Instruções do assunto: ver a matrícula", ...rules, contact, domains, catalog, rag];
    const input = buildClaimCheckInput({ reply: "r", sources, clientTexts: [], evidenceSources: [contact, domains, catalog, rag] });
    for (const needle of [rag, catalog, domains, contact, "Instruções do assunto"]) expect(input).toContain(needle);
    expect(input).toContain("fonte cortada por tamanho");
    // Sem a fatia reservada (comportamento antigo), a evidência ficava de fora.
    expect(buildClaimCheckInput({ reply: "r", sources, clientTexts: [] })).not.toContain(rag);
  });

  it("respeita o limite total e a fatia configurada", () => {
    const rules = Array.from({ length: 12 }, (_, i) => rule(i + 1, 4000));
    const chunks = Array.from({ length: 6 }, (_, i) => `TRECHO ${i + 1} ${"y".repeat(4000)}`);
    const sources = [...rules, ...chunks];
    const small = fitClaimSources(sources, { evidence: chunks, evidenceShare: 0.1 });
    const big = fitClaimSources(sources, { evidence: chunks, evidenceShare: 0.9 });
    const evidenceChars = (kept: string[]) => kept.filter((k) => k.startsWith("TRECHO")).reduce((n, k) => n + k.length, 0);
    // Sobra de um lado vai ao outro: com 6 trechos de ~4 mil, a fatia pequena ainda os leva por inteiro
    // só quando sobra espaço; o limite total nunca passa.
    for (const f of [small, big]) expect(f.kept.reduce((n, k) => n + k.length, 0)).toBeLessThanOrEqual(MAX + 12 * 100);
    expect(evidenceChars(big.kept)).toBeGreaterThanOrEqual(evidenceChars(small.kept));
    expect(big.constrained).toBe(true);
  });

  it("uma fatia pequena ainda segura a evidência quando as regras querem tudo", () => {
    const rules = [rule(1, 60000)];
    const rag = "Material: prazo de 5 dias úteis.";
    const fit = fitClaimSources([...rules, rag], { evidence: [rag], evidenceShare: 0.1 });
    expect(fit.kept).toContain(rag);
    expect(fit.kept[0].endsWith("não foi enviado à conferência]")).toBe(true);
  });

  it("registra o corte uma vez por turno, sem texto de fonte", async () => {
    const sources = [rule(1, 60000), "Material: prazo de 5 dias úteis."];
    await runWithV2Trace(async () => {
      for (let i = 0; i < 3; i += 1) buildClaimCheckInput({ reply: "r", sources, clientTexts: [], evidenceSources: [sources[1]] });
      expect(takeV2Facts()?.claimSourcesCut).toMatchObject({ sources: 1 });
      expect((takeV2TraceForLog() ?? []).filter((s) => /acima do limite/.test(s.detail))).toHaveLength(1);
    });
  });
});

describe("evidência com lookups e catálogo grandes", () => {
  it("os trechos RAG entram inteiros mesmo com lookups e catálogo grandes", () => {
    const rules = Array.from({ length: 10 }, (_, i) => rule(i + 1, 4490));
    const cards = [`CARTAO1 ${"c".repeat(700)}`, `CARTAO2 ${"d".repeat(700)}`];
    const ctx = `CTX ${"e".repeat(2500)}`;
    const lookups = [`LOOKUP1 ${"l".repeat(6000)}`, `LOOKUP2 ${"m".repeat(6000)}`];
    const catalog = `CATALOGO ${"k".repeat(6000)}`;
    const rag = Array.from({ length: 5 }, (_, i) => `RAG${i + 1} ${"r".repeat(1500)}`);
    const evidence = [...cards, ctx, ...lookups, catalog, ...rag];
    const input = buildClaimCheckInput({ reply: "r", sources: [...rules, ...evidence], clientTexts: [], evidenceSources: evidence });
    for (const r of rag) expect(input).toContain(r);
  });
});

describe("regras do fim com teto por item", () => {
  it("cada regra fica com o começo; regra do fim ainda sustenta afirmação", () => {
    const rules = Array.from({ length: 10 }, (_, i) => `REGRA ${i + 1}. Fato${i + 1}: o prazo da regra ${i + 1} é de ${i + 3} dias. ${"x".repeat(4490)}`);
    const rag = Array.from({ length: 5 }, (_, i) => `Trecho ${i}. ${"y".repeat(4400)}`);
    const sources = [...rules, ...rag];
    const fit = fitClaimSources(sources, { evidence: rag, evidenceShare: 0.5 });
    expect(fit.constrained).toBe(true);
    for (let i = 1; i <= 10; i += 1) expect(fit.kept.some((k) => k.includes(`Fato${i}: o prazo da regra ${i}`))).toBe(true);
    expect(fit.kept.join("").length).toBeLessThanOrEqual(MAX + 1000);
  });
});

describe("P2: domínio liberado sustenta o link", () => {
  const domains = ["portal.exemplo.test"];
  it("link na raiz de um domínio liberado não é cortado", () => {
    expect(claimBackedByAllowedDomain("Acesse https://portal.exemplo.test", domains, [])).toBe(true);
    expect(claimBackedByAllowedDomain("Acesse https://portal.exemplo.test/.", domains, [])).toBe(true);
  });
  it("domínio fora da lista, ou lista vazia, continua sem fonte", () => {
    expect(claimBackedByAllowedDomain("Acesse https://outro.test/x", domains, [])).toBe(false);
    expect(claimBackedByAllowedDomain("Acesse https://portal.exemplo.test/x", [], [])).toBe(false);
    expect(claimBackedByAllowedDomain("Acesse https://portal.exemplo.test/x e https://outro.test/y", domains, [])).toBe(false);
  });
  it("o resto da afirmação continua conferido", () => {
    const claim = "A segunda via custa trinta reais pelo endereço https://portal.exemplo.test/segunda-via";
    expect(claimBackedByAllowedDomain(claim, domains, ["Outra regra qualquer"])).toBe(false);
    expect(claimBackedByAllowedDomain(claim, domains, ["A segunda via custa trinta reais para quem pede. Link: https://portal.exemplo.test/segunda-via"])).toBe(true);
  });
  it("resto sustentado com caminho inventado não passa", () => {
    const claim = "A segunda via sai pelo portal do aluno https://portal.exemplo.test/rota-inventada-404";
    const src = ["A segunda via sai pelo portal do aluno, na área de documentos."];
    expect(claimBackedByAllowedDomain(claim, domains, src)).toBe(false);
    expect(claimBackedByAllowedDomain("A segunda via custa trinta reais https://portal.exemplo.test/segunda-via", domains, ["A segunda via custa trinta reais para quem pede."])).toBe(false);
  });
  it("resto curto com negação, isenção ou número continua conferido", () => {
    for (const c of ["Não tem taxa, emita em https://portal.exemplo.test/x", "Sem multa: https://portal.exemplo.test/cancelar", "A matrícula é isenta: https://portal.exemplo.test/promo"]) {
      expect(claimBackedByAllowedDomain(c, domains, ["Outra regra qualquer"])).toBe(false);
    }
  });
  it("caminho inventado não passa; raiz do domínio ou caminho presente numa fonte passa", () => {
    expect(claimBackedByAllowedDomain("Acesse https://portal.exemplo.test/rota-inventada-404", domains, ["Outra regra"])).toBe(false);
    expect(claimBackedByAllowedDomain("Acesse https://portal.exemplo.test", domains, [])).toBe(true);
    expect(claimBackedByAllowedDomain("Acesse https://portal.exemplo.test/segunda-via", domains, ["Passo: abra o portal, em https://portal.exemplo.test/segunda-via/"])).toBe(true);
  });
  it("N1: caminho só vale em URL das fontes com o mesmo host e pathname", () => {
    const src = ["Prazo até 10/12/2026", "Endereços liberados pela empresa (podem ser citados): https://portal.exemplo.test", "https://portal.exemplo.test/area-do-aluno/financeiro/login"];
    for (const p of ["/login", "/financeiro", "/area", "/portal", "/2026"]) expect(claimBackedByAllowedDomain(`Acesse https://portal.exemplo.test${p}`, domains, src)).toBe(false);
    expect(claimBackedByAllowedDomain("Acesse https://portal.exemplo.test/area-do-aluno/financeiro/login", domains, src)).toBe(true);
    expect(claimBackedByAllowedDomain("Acesse HTTPS://Portal.Exemplo.Test/area-do-aluno/financeiro/login/", domains, src)).toBe(true);
    expect(claimBackedByAllowedDomain("Acesse https://app.portal.exemplo.test/area-do-aluno/financeiro/login", domains, src)).toBe(false);
  });
  it("N1: raiz só vale em domínio liberado exato ou host de URL das fontes", () => {
    expect(claimBackedByAllowedDomain("Acesse https://inventado.portal.exemplo.test", domains, [])).toBe(false);
    expect(claimBackedByAllowedDomain("Acesse https://Portal.Exemplo.Test/", domains, [])).toBe(true);
    expect(claimBackedByAllowedDomain("Acesse https://app.portal.exemplo.test", domains, ["Veja https://app.portal.exemplo.test/ajuda"])).toBe(true);
  });
  it("afirmação sem link não é afetada", () => {
    expect(claimBackedByAllowedDomain("A taxa é R$ 30", domains, [])).toBe(false);
  });
});

describe("O1: fonte fixa cortada mantém os trechos da resposta", () => {
  const long = `REGRA LONGA. ${Array.from({ length: 250 }, (_, i) => `Item ${i} descreve algo comum sobre atendimento geral.`).join(" ")} Fato final: a taxa de reembolso parcelado é de quarenta e dois reais. ${Array.from({ length: 30 }, () => "Texto de enchimento qualquer sem relação.").join(" ")}`;
  const rag = Array.from({ length: 5 }, (_, i) => `Trecho ${i}. ${"y".repeat(4400)}`);
  const sources = [long, ...Array.from({ length: 9 }, (_, i) => rule(i + 2, 4490)), ...rag];
  it("o fato do fim aparece quando a resposta fala dele; sem relação, vale o começo", () => {
    const withReply = fitClaimSources(sources, { evidence: rag, reply: "A taxa de reembolso parcelado é de quarenta e dois reais." });
    expect(withReply.kept[0]).toContain("Fato final: a taxa de reembolso parcelado");
    expect(withReply.kept[0]).toContain("fonte cortada por tamanho");
    const base = fitClaimSources(sources, { evidence: rag });
    expect(base.kept[0]).not.toContain("Fato final");
    expect(withReply.kept.join("").length).toBeLessThanOrEqual(base.kept.join("").length);
    const unrelated = fitClaimSources(sources, { evidence: rag, reply: "Zzzz qqqq wwww." });
    expect(unrelated.kept).toEqual(base.kept);
    expect(fitClaimSources(sources, { evidence: rag, reply: "A taxa de reembolso parcelado é de quarenta e dois reais." })).toEqual(withReply);
  });
  it("cabendo tudo, a saída é idêntica com ou sem resposta", () => {
    const small = [rule(1, 3000), "Cartão: x"];
    expect(fitClaimSources(small, { evidence: ["Cartão: x"], reply: "taxa" })).toEqual(fitClaimSources(small, { evidence: ["Cartão: x"] }));
  });
});

describe("O1: mesmo total de caracteres", () => {
  const long = `Aceitamos PIX e cartão em até 12x. ${Array.from({ length: 250 }, (_, i) => `Item ${i} descreve algo comum sobre atendimento geral.`).join(" ")} Fato final: a taxa de reembolso parcelado é de quarenta e dois reais.`;
  const rag = Array.from({ length: 5 }, (_, i) => `Trecho ${i}. ${"y".repeat(4400)}`);
  const sources = [long, ...Array.from({ length: 9 }, (_, i) => rule(i + 2, 4490)), ...rag];
  it("completa o orçamento e mantém o fato do começo quando a resposta também fala dele", () => {
    const reply = "Aceitamos PIX e cartão em até 12x. A taxa de reembolso parcelado é de quarenta e dois reais.";
    const withReply = fitClaimSources(sources, { evidence: rag, reply });
    const base = fitClaimSources(sources, { evidence: rag });
    const strip = (t: string) => t.replace(/\n\[… fonte cortada[^\]]*\]$/, "");
    expect(strip(withReply.kept[0]).length).toBe(strip(base.kept[0]).length);
    expect(withReply.kept.join("").length).toBe(base.kept.join("").length);
    expect(withReply.kept[0]).toContain("Aceitamos PIX");
    expect(withReply.kept[0]).toContain("Fato final: a taxa de reembolso parcelado");
  });
});

describe("N1: URL que é prefixo de URL das fontes não vale", () => {
  const src = ["Acesse https://portal.exemplo.test/area-do-aluno/financeiro/login para pagar a fatura."];
  it.each(["/area", "/area-do-aluno", "/area-do-aluno/financeiro"])("%s barrado", (path) => {
    expect(claimFoundInSources(`Acesse https://portal.exemplo.test${path} para pagar a fatura.`, src)).toBe(false);
  });
  it.each(["/area", "/area-do-aluno", "/area-do-aluno/financeiro"])("afirmação terminando em %s barrada", (path) => {
    for (const claim of [`Acesse https://portal.exemplo.test${path}`, `https://portal.exemplo.test${path}`, `Acesse https://portal.exemplo.test${path}.`]) {
      expect(claimFoundInSources(claim, src)).toBe(false);
      expect(claimFoundInSources(claim, [src[0].replace(" para pagar a fatura.", "")])).toBe(false);
    }
  });
  it("afirmação terminando na URL inteira passa", () => {
    expect(claimFoundInSources("Acesse https://portal.exemplo.test/area-do-aluno/financeiro/login", src)).toBe(true);
  });
  it("URL inteira passa, com ponto final", () => {
    expect(claimFoundInSources("Acesse https://portal.exemplo.test/area-do-aluno/financeiro/login para pagar a fatura.", src)).toBe(true);
  });
});
