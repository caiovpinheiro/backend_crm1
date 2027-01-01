import { describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ prisma: { dealProduct: { findMany: vi.fn() } } }));
vi.mock("@/lib/prisma", () => ({ prisma: h.prisma }));
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: <T,>(d: T) => d }));
vi.mock("@/services/deals", () => ({ createDealEventsMany: vi.fn() }));

import { buildIndividualPrices, classifyDealItem, effectiveDiscountLimit, gatewayPriceFacts, inGatewayPriceScope, loadIndividualPrices, markPriceMissing, missingPrices, revealNext, revealedThisTurn, strategyFromPolicy, resolveGatewayPrice, runWithGatewayPrices, unconfirmedPrices } from "../price";
import * as sync from "@/services/deal-product-price-sync";

// Produto sintético: tabela 1000, três cotas.
const COTAS = [{ channel: "Alfa", price: 1000, discountPercent: 30 }, { channel: "Beta", price: 1000, discountPercent: 20 }, { channel: "Gama", price: 1000, discountPercent: 10 }, { channel: "Delta", price: 1000, discountPercent: 0 }];
const PRODUTO = { price: 1000, pricingOptions: COTAS };
const item = (unitPrice: number, discount: number, extra: object = {}) => ({ productId: "p", unitPrice, discount, product: PRODUTO, ...extra });
const map = (items: ReturnType<typeof item>[]) => buildIndividualPrices(items, sync);
const run = <T,>(m: Map<string, any>, fn: () => T, strategy = {}) => runWithGatewayPrices(m, async () => fn(), strategy);

describe("classificação do item do negócio", () => {
  it("padrão (tabela, desconto 0) é valor registrado: ignorado, mesmo existindo cota de desconto 0", () => {
    expect(classifyDealItem({ unitPrice: 1000, discount: 0 }, PRODUTO, sync)).toBeNull();
    expect(classifyDealItem({ unitPrice: 1000, discount: 0 }, { price: 1000, pricingOptions: [] }, sync)).toBeNull();
  });
  it("par que bate com uma cota = team_option; fora das cotas = adjusted; aprovado = approved", () => {
    expect(classifyDealItem({ unitPrice: 1000, discount: 20 }, PRODUTO, sync)).toBe("team_option");
    expect(classifyDealItem({ unitPrice: 1000, discount: 25 }, PRODUTO, sync)).toBe("adjusted");
    expect(classifyDealItem({ unitPrice: 900, discount: 0 }, PRODUTO, sync)).toBe("adjusted");
    expect(classifyDealItem({ unitPrice: 1000, discount: 20, approved: true }, PRODUTO, sync)).toBe("approved");
    // produto sem cotas: qualquer desconto é ajuste
    expect(classifyDealItem({ unitPrice: 1000, discount: 5 }, { price: 1000, pricingOptions: null }, sync)).toBe("adjusted");
  });
  it("mesma tolerância da rota de itens (centavos)", () => {
    expect(classifyDealItem({ unitPrice: 1000.004, discount: 20.004 }, PRODUTO, sync)).toBe("team_option");
  });
});

describe("prioridade e conflito", () => {
  it("item no padrão não vira condição: cai na oferta inicial (strategy)", async () => {
    const m = map([item(1000, 0)]);
    expect(m.size).toBe(0);
    await run(m, () => expect(resolveGatewayPrice("p", "P", 1000, COTAS, "Beta")).toMatchObject({ discount: 20, source: "strategy" }));
  });
  it("item no padrão e várias cotas sem oferta inicial = sem valor, com registro da falta", async () => {
    await run(map([item(1000, 0)]), () => { expect(resolveGatewayPrice("p", "Prod", 1000, COTAS, "")).toBeNull(); expect([...missingPrices().values()]).toEqual(["Prod"]); });
  });
  it("team_option vence a oferta inicial; adjusted idem; approved idem; cada um com sua origem", async () => {
    await run(map([item(1000, 10)]), () => expect(resolveGatewayPrice("p", "P", 1000, COTAS, "Alfa")).toMatchObject({ discount: 10, source: "team_option" }));
    await run(map([item(1000, 15)]), () => expect(resolveGatewayPrice("p", "P", 1000, COTAS, "Alfa")).toMatchObject({ discount: 15, source: "adjusted" }));
    await run(map([item(1000, 10, { approved: true })]), () => expect(resolveGatewayPrice("p", "P", 1000, COTAS, "Alfa")).toMatchObject({ discount: 10, source: "approved" }));
  });
  it("dois itens do mesmo produto com o mesmo valor final: vale a origem de maior prioridade", async () => {
    const m = map([item(1000, 10), item(1000, 10, { approved: true })]);
    expect(m.get("p")).toMatchObject({ source: "approved" });
    const m2 = map([item(1000, 15), item(1000, 15)]);
    expect(m2.get("p")).toMatchObject({ source: "adjusted" });
  });
  it("valores finais diferentes para o mesmo produto = conflito = sem valor", async () => {
    const m = map([item(1000, 10), item(1000, 15)]);
    expect(m.get("p")).toBe("conflict");
    await run(m, () => expect(resolveGatewayPrice("p", "P", 1000, COTAS, "Alfa")).toBeNull());
  });
  it("item padrão ao lado de uma condição não gera conflito", () => {
    expect(map([item(1000, 0), item(1000, 10)]).get("p")).toMatchObject({ discount: 10, source: "team_option" });
  });
  it("valor inválido no item = conflito", () => { expect(map([item(0, 0)]).get("p")).toBe("conflict"); expect(map([item(NaN, 0)]).get("p")).toBe("conflict"); });
  it("produto sem cotas: single/table; uma cota sem oferta inicial = single", async () => {
    await run(new Map(), () => {
      expect(resolveGatewayPrice("a", "A", 500, [], "")).toMatchObject({ unitPrice: 500, discount: 0, source: "table" });
      expect(resolveGatewayPrice("b", "B", 500, [COTAS[1]], "")).toMatchObject({ discount: 20, source: "single" });
      expect(resolveGatewayPrice("c", "C", 500, [COTAS[1]], "Beta")).toMatchObject({ discount: 20, source: "strategy" });
    });
  });
  it("fora do gateway não há escopo", () => { expect(inGatewayPriceScope()).toBe(false); expect(resolveGatewayPrice("p", "P", 1000, COTAS, "Alfa")).toBeUndefined(); expect(gatewayPriceFacts({ productId: "p", name: "P", base: 1000, options: COTAS, channel: "Alfa" })).toBeUndefined(); });
});

describe("estratégia configurável e negociação progressiva", () => {
  const facts = (strategy: object, extra: object = {}, channel = "Beta", m = new Map<string, any>(), presented: string[] = []) =>
    runWithGatewayPrices(m, async () => gatewayPriceFacts({ productId: "p", name: "P", base: 1000, options: COTAS, channel, ...extra }), strategy, presented.length ? { presented: { p: presented } } : {});
  const ALTS = { alternatives: ["Gama", "Alfa"] };
  it("por padrão só a condição vigente: nenhuma alternativa vem, só se existe mais", async () => {
    const f = (await facts(ALTS))!;
    expect(f).toMatchObject({ finalPrice: 800, listPrice: 1000, discountPercent: 20, source: "strategy", hasMore: true, needsTeam: false, alreadyPresented: [] });
    expect(f).not.toHaveProperty("next");
    expect(JSON.stringify(f)).not.toMatch(/Gama|Alfa/);
  });
  it("Gama (900) é pior que a vigente (800) e é pulada; Alfa (700) é a próxima; nunca duas na mesma consulta", async () => {
    const f = (await facts(ALTS, { next: true }))!;
    expect(f.next).toMatchObject({ option: "Alfa", finalPrice: 700 });
    expect(Object.keys(f).filter((k) => k === "next")).toHaveLength(1);
  });
  it("a melhor condição não aparece antes das anteriores, na ordem configurada", async () => {
    const strat = { alternatives: ["Gama", "Beta", "Alfa"] };
    const seq: string[] = [];
    await runWithGatewayPrices(new Map(), async () => {
      for (let i = 0; i < 4; i++) {
        const f = gatewayPriceFacts({ productId: "p", name: "P", base: 1000, options: COTAS, channel: "Delta", next: true })!;
        if (f.next) { seq.push(f.next.option); revealNext("p", f.next); } else seq.push(f.needsTeam ? "EQUIPE" : "?");
      }
    }, strat);
    expect(seq).toEqual(["Gama", "Beta", "Alfa", "EQUIPE"]);
  });
  it("sem repetir: a recém-apresentada vira a vigente e sai das candidatas; esgotado = precisa de equipe", async () => {
    const f = (await facts({ alternatives: ["Gama"] }, { next: true }, "Delta", new Map(), ["Gama"]))!;
    expect(f).toMatchObject({ source: "presented", option: "Gama", finalPrice: 900, hasMore: false, needsTeam: true });
    expect(f).not.toHaveProperty("next");
    expect(f.alreadyPresented.map((a) => a.option)).toEqual(["Gama"]);
  });
  it("sem alternativas configuradas: consulta comum NÃO pede equipe (M5); só o pedido explícito de melhor condição sem o que oferecer pede", async () => {
    expect(await facts({})).toMatchObject({ hasMore: false, needsTeam: false });
    expect(await facts({}, { next: true })).toMatchObject({ hasMore: false, needsTeam: true });
    expect(await facts({ alternatives: ["Gama"] }, { next: true }, "Delta")).toMatchObject({ hasMore: true, needsTeam: false });
  });
  it("condição já apresentada continua válida depois que a configuração muda (saiu das autorizadas ou do limite) e avisa a equipe", async () => {
    const f = (await facts({ alternatives: ["Gama"], maxDiscountPercent: 5 }, { next: true }, "Delta", new Map(), ["Alfa"]))!;
    expect(f).toMatchObject({ source: "presented", option: "Alfa", finalPrice: 700, notifyTeam: true, needsTeam: true });
    expect(f.alreadyPresented[0]).toMatchObject({ option: "Alfa", stillAuthorized: false });
  });
  it("opção apresentada que o produto não tem mais: não inventa preço; avisa a equipe", async () => {
    const f = (await facts({ alternatives: ["Gama"] }, {}, "Delta", new Map(), ["Removida"]))!;
    expect(f.alreadyPresented).toEqual([]); expect(f.notifyTeam).toBe(true); expect(f.source).toBe("strategy");
  });
  it("alternativa pior ou igual à vigente é pulada", async () => {
    expect((await facts({ alternatives: ["Delta", "Gama"] }, { next: true }, "Beta"))!.hasMore).toBe(false);
    const f = (await facts({ alternatives: ["Gama", "Delta", "Alfa"] }, { next: true }, "Gama"))!;
    expect(f.next?.option).toBe("Alfa");
  });
  it("limite de desconto vale em todas as saídas novas; pedido acima do limite = equipe", async () => {
    const f = (await facts({ alternatives: ["Alfa", "Gama"], maxDiscountPercent: 25 }, { next: true }, "Delta"))!;
    expect(f.next?.option).toBe("Gama");
    const g = (await facts({ alternatives: ["Alfa"], maxDiscountPercent: 25 }, { next: true }, "Delta"))!;
    expect(g).toMatchObject({ hasMore: false, needsTeam: true }); expect(g).not.toHaveProperty("next");
    expect(JSON.stringify(g)).not.toMatch(/Alfa/);
  });
  it("limite do produto prevalece quando mais restritivo", async () => {
    expect((await facts({ alternatives: ["Alfa", "Gama"], maxDiscountPercent: 30 }, { productMaxDiscountPercent: 10, next: true }, "Delta"))!.next?.option).toBe("Gama");
    expect(effectiveDiscountLimit(30, 10)).toBe(10); expect(effectiveDiscountLimit(null, undefined)).toBeNull(); expect(effectiveDiscountLimit(30, null)).toBe(30);
  });
  it("oferta inicial acima do limite = sem valor confirmado", async () => {
    expect(await facts({ maxDiscountPercent: 10 }, {}, "Alfa")).toBeNull();
  });
  it("condição do negócio prevalece sobre a estratégia e sobre o 'apresentado'; não abre alternativa sozinha; alternativa mais cara que ela é pulada", async () => {
    const m = map([item(1000, 20)]); // team_option 800
    const f = (await facts({ alternatives: ["Gama", "Alfa"], maxDiscountPercent: 25 }, {}, "Delta", m, ["Gama"]))!;
    expect(f).toMatchObject({ source: "team_option", finalPrice: 800, hasMore: false, needsTeam: false }); // Alfa 30% acima do limite, Gama pior
    expect(f.notifyTeam).toBeUndefined(); // compromisso pior que a condição do negócio não gera aviso
    expect(f).not.toHaveProperty("next");
    const g = (await facts({ alternatives: ["Alfa"] }, { next: true }, "Delta", m))!;
    expect(g).toMatchObject({ source: "team_option", finalPrice: 800 }); expect(g.next?.option).toBe("Alfa");
  });
  it("sem limite configurado nada é filtrado por limite; limite 0 só deixa sem desconto", async () => {
    expect((await facts({ alternatives: ["Alfa"], maxDiscountPercent: null }, { next: true }, "Delta"))!.next?.option).toBe("Alfa");
    expect((await facts({ alternatives: ["Alfa", "Gama"], maxDiscountPercent: 0 }, { next: true }, "Delta"))!.hasMore).toBe(false);
  });
  it("strategyFromPolicy lê os campos da configuração", () => {
    expect(strategyFromPolicy({ priceAlternatives: ["A"], priceMaxDiscountPercent: 5 })).toEqual({ alternatives: ["A"], maxDiscountPercent: 5 });
    expect(strategyFromPolicy(undefined)).toEqual({ alternatives: undefined, maxDiscountPercent: undefined });
  });
});

describe("nota 'sem valor confirmado' só do item pedido ou enviado", () => {
  it("consulta (record=false) guarda a falta sem registrar; markPriceMissing registra só o alvo", async () => {
    await run(new Map(), () => {
      for (const id of ["x", "y", "z"]) expect(gatewayPriceFacts({ productId: id, name: `N${id}`, base: 1000, options: COTAS, channel: "", record: false })).toBeNull();
      expect(missingPrices().size).toBe(0);
      expect(unconfirmedPrices().size).toBe(3);
      markPriceMissing(["y", "nao-listado"]);
      expect([...missingPrices().entries()]).toEqual([["y", "Ny"]]);
      expect([...unconfirmedPrices().keys()]).toEqual(["x", "z"]);
    });
  });
  it("envio (record padrão) registra direto", async () => { await run(new Map(), () => { resolveGatewayPrice("s", "Enviado", 1000, COTAS, ""); expect([...missingPrices().keys()]).toEqual(["s"]); }); });
  it("fora do gateway, markPriceMissing não faz nada", () => { markPriceMissing(["x"]); expect(missingPrices().size).toBe(0); });
});

describe("carregador dos itens do negócio", () => {
  const rows = (...r: Array<[string, number, number]>) => r.map(([productId, unitPrice, discount]) => ({ productId, unitPrice, discount, product: { price: 1000, courseConfig: { pricingOptions: COTAS } } }));
  it("lê as cotas do produto e classifica; não lê colunas de aprovação (não existem no modelo)", async () => {
    h.prisma.dealProduct.findMany.mockResolvedValueOnce(rows(["a", 1000, 0], ["b", 1000, 30], ["c", 1000, 12]));
    const m = await loadIndividualPrices("org", "ct");
    expect(m.has("a")).toBe(false);
    expect(m.get("b")).toMatchObject({ source: "team_option" });
    expect(m.get("c")).toMatchObject({ source: "adjusted" });
    const sel = h.prisma.dealProduct.findMany.mock.calls.at(-1)![0].select;
    expect(Object.keys(sel).sort()).toEqual(["discount", "product", "productId", "unitPrice"]);
    expect(JSON.stringify(sel)).not.toMatch(/discount_status|approved/i);
  });
  it("falha de leitura = nenhum produto tem preço confirmado", async () => {
    h.prisma.dealProduct.findMany.mockRejectedValueOnce(new Error("x"));
    const m = await loadIndividualPrices("org", "ct");
    await run(m, () => expect(resolveGatewayPrice("p", "P", 1000, COTAS, "Alfa")).toBeNull());
  });
});

describe("compatibilidade do mapa montado à mão (testes antigos)", () => {
  it("entrada com source 'individual' continua valendo", async () => {
    await run(new Map<string, any>([["p", { unitPrice: 1000, discount: 15, source: "individual" }]]), () => expect(resolveGatewayPrice("p", "P", 1000, COTAS, "Alfa")).toMatchObject({ discount: 15, source: "individual" }));
  });
});

describe("oferta inicial parametrizável (qualquer produto): por nome com lista, ou menor valor", () => {
  // Dois produtos sintéticos com nomes de opção diferentes, como acontece em catálogos com mais de uma linha de produto.
  const LINHA_A = [{ channel: "Alfa", price: 1000, discountPercent: 15 }, { channel: "Alfa mais", price: 1000, discountPercent: 20 }, { channel: "Especial", price: 1000, discountPercent: 25 }, { channel: "Cheio", price: 1000, discountPercent: 0 }];
  const LINHA_B = [{ channel: "Beta dez", price: 500, discountPercent: 10 }, { channel: "Beta quinze", price: 500, discountPercent: 15 }, { channel: "Especial", price: 500, discountPercent: 25 }, { channel: "Cheio", price: 500, discountPercent: 0 }];
  const fatos = (id: string, base: number, cotas: unknown, next = false) => gatewayPriceFacts({ productId: id, name: id, base, options: cotas, channel: "Alfa", next });

  it("sem o parâmetro nada muda: produto sem a opção configurada segue sem valor", async () => {
    await run(new Map(), () => {
      expect(resolveGatewayPrice("a", "A", 1000, LINHA_A, "Alfa")).toMatchObject({ discount: 15, source: "strategy" });
      expect(resolveGatewayPrice("b", "B", 500, LINHA_B, "Alfa")).toBeNull();
    }, strategyFromPolicy({ priceAlternatives: ["Alfa mais"], priceMaxDiscountPercent: 20 }));
  });

  it("por nome com lista: cada produto parte do primeiro nome configurado que existe nele; a negociação segue as alternativas", async () => {
    const strategy = strategyFromPolicy({ priceStartOptions: ["Beta dez"], priceAlternatives: ["Alfa mais", "Beta quinze"], priceMaxDiscountPercent: 20 });
    await run(new Map(), () => {
      expect(fatos("a", 1000, LINHA_A)).toMatchObject({ finalPrice: 850, source: "strategy", hasMore: true });
      const b = fatos("b", 500, LINHA_B, true)!;
      expect(b).toMatchObject({ finalPrice: 450, source: "strategy", needsTeam: false });
      expect(b.next).toMatchObject({ option: "Beta quinze", finalPrice: 425 });
      expect(missingPrices().size).toBe(0);
    }, strategy);
  });

  it("menor valor: parte da opção mais barata entre as que o agente pode usar, dentro do limite; opção fora da lista nunca entra", async () => {
    const strategy = strategyFromPolicy({ priceStart: "lowest", priceStartOptions: ["Beta dez"], priceAlternatives: ["Alfa mais", "Beta quinze", "Especial"], priceMaxDiscountPercent: 20 });
    await run(new Map(), () => {
      // "Especial" (25%) está na lista mas passa do limite de 20%: fica fora.
      const a = fatos("a", 1000, LINHA_A, true)!;
      expect(a).toMatchObject({ finalPrice: 800, discountPercent: 20, source: "strategy", hasMore: false, needsTeam: true });
      expect(fatos("b", 500, LINHA_B)).toMatchObject({ finalPrice: 425, discountPercent: 15, source: "strategy", hasMore: false });
    }, strategy);
    // Sem limite, "Especial" só entra porque está na lista do agente; "Cheio" e qualquer outra opção do cadastro não entram.
    await run(new Map(), () => expect(fatos("a", 1000, LINHA_A)).toMatchObject({ finalPrice: 750, source: "strategy" }),
      strategyFromPolicy({ priceStart: "lowest", priceAlternatives: ["Especial"] }));
    await run(new Map(), () => expect(fatos("a", 1000, LINHA_A)).toMatchObject({ finalPrice: 850, source: "strategy" }),
      strategyFromPolicy({ priceStart: "lowest" }));
  });

  it("o valor revelado leva o nome da opção de fato usada no produto (vira compromisso com o nome certo)", async () => {
    await run(new Map(), () => {
      resolveGatewayPrice("b", "B", 500, LINHA_B, "Alfa", true, undefined, "card");
      expect(revealedThisTurn()).toEqual([expect.objectContaining({ productId: "b", via: "card", commitment: expect.objectContaining({ option: "Beta dez", finalPrice: 450 }) })]);
    }, strategyFromPolicy({ priceStartOptions: ["Beta dez"] }));
  });

  it("compromisso assumido numa opção de partida da lista continua autorizado", async () => {
    await runWithGatewayPrices(new Map(), async () => {
      expect(fatos("b", 500, LINHA_B)).toMatchObject({ finalPrice: 450, source: "presented", alreadyPresented: [expect.objectContaining({ option: "Beta dez", stillAuthorized: true })] });
    }, strategyFromPolicy({ priceStartOptions: ["Beta dez"] }), { presented: { b: [{ option: "Beta dez", finalPrice: 450, listPrice: 500, discountPercent: 10, at: "" }] } });
  });
});
