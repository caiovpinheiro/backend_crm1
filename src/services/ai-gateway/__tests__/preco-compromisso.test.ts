import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ prisma: { product: { findMany: vi.fn(), findFirst: vi.fn(), findUnique: vi.fn() }, productMessageTemplate: { findMany: vi.fn() }, dealProduct: { findMany: vi.fn() } } }));
vi.mock("@/lib/prisma", () => ({ prisma: h.prisma }));
vi.mock("@/lib/request-context", () => ({ getOrgIdOrThrow: () => "org-1", getOrgIdOrNull: () => "org-1" }));
vi.mock("@/services/ai/retrieval", () => ({ retrieveAgentKnowledge: vi.fn() }));
vi.mock("@/services/ai/message-models-retrieval", () => ({ retrieveRelevantMessageModels: vi.fn() }));
vi.mock("@/lib/money", () => ({ orgMoney: async () => ({ currency: "BRL", locale: "pt-BR" }), moneyFormat: () => ({ format: (n: number) => `R$ ${n.toFixed(2).replace(".", ",")}` }) }));

import { listV2ProductsByPrice, requestNextPriceOption, searchV2Products } from "@/services/ai-v2/tools";
import { buildV2ProductCard } from "@/services/ai-v2/product-card";
import { revealedThisTurn, runWithGatewayPrices, gatewayPriceFacts, resolveGatewayPrice, type Commitment, type NegotiationState } from "../price";

const cota = (channel: string, d: number) => ({ channel, price: 1000, discountPercent: d });
const COTAS = [cota("Alfa", 30), cota("Beta", 20), cota("Gama", 10), cota("Delta", 0)];
const setCotas = (cotas: any[]) => {
  const course = { level: null, grau: null, mode: null, semester: null, pricingOptions: cotas };
  const row = { id: "a", name: "Item a", sku: null, type: "SERVICE", unit: null, price: 1000, description: null, customValues: [], imageUrl: null, imageMime: null, imageName: null, courseConfig: course };
  h.prisma.product.findMany.mockResolvedValue([row]); h.prisma.product.findFirst.mockResolvedValue(row);
  h.prisma.product.findUnique.mockResolvedValue({ ...row, kind: "SERVICE", courseConfig: null });
};
const C = (option: string | null, finalPrice: number, d = 0): Commitment => ({ option, finalPrice, listPrice: 1000, discountPercent: d, at: "2026-12-19T00:00:00.000Z" });
const turn = <T,>(fn: () => Promise<T>, strategy: object = {}, negotiation: NegotiationState = {}, individual = new Map<string, any>()) => runWithGatewayPrices(individual, fn, strategy, negotiation);
/** Os três caminhos que o cliente/modelo veem: consulta, cartão e "a partir de quanto". */
const trio = async (channel = "Delta") => {
  const s = await searchV2Products({ query: "Item a", priceChannel: channel });
  const c = await buildV2ProductCard({ organizationId: "org-1", productId: "a", priceChannel: channel });
  const l = await listV2ProductsByPrice({ order: "lowest", priceChannel: channel });
  return { facts: s.products[0].priceFacts, price: s.products[0].price, card: c?.text ?? null, list: l.products[0]?.price ?? null };
};

beforeEach(() => {
  vi.clearAllMocks(); setCotas(COTAS);
  h.prisma.productMessageTemplate.findMany.mockResolvedValue([{ id: "t", name: "T", courseLevel: null, content: "{{nome}}\nDe R$ {{preco}} por R$ {{preco_promocional}}" }]);
});

describe("C1: consulta, cartão e 'a partir de quanto' leem a mesma condição vigente", () => {
  it("turno seguinte à apresentação da Gama (900): os três dão 900 (antes o cartão saía com 1000)", async () => {
    const r = await turn(() => trio(), { alternatives: ["Gama"] }, { presented: { a: [C("Gama", 900, 10)] } });
    expect(r.facts).toMatchObject({ finalPrice: 900, source: "presented", option: "Gama" });
    expect(r.price).toBe(900); expect(r.list).toBe(900);
    expect(r.card).toBe("Item a\nDe R$ 1000,00 por R$ 900,00"); // o valor a pagar é o do compromisso
  });
  it("mesmo turno: pede a próxima (Gama) e envia o cartão: o cartão sai com 900 (antes, 1000)", async () => {
    const out = await turn(async () => {
      const n = (await requestNextPriceOption({ productId: "a", priceChannel: "Delta" })) as any;
      return { next: n.priceFacts.next, ...(await trio()) };
    }, { alternatives: ["Gama"] });
    expect(out.next.finalPrice).toBe(900);
    expect([out.price, out.list]).toEqual([900, 900]); expect(out.card).toContain("900,00");
  });
});

describe("C2: vigente = menor valor entre a condição do negócio e os compromissos", () => {
  const team = new Map<string, any>([["a", { unitPrice: 1000, discount: 10, source: "team_option" }]]); // 900
  it("cota da equipe 900 + Beta (800) apresentada: no turno seguinte vale 800, com aviso à equipe (antes voltava a 900)", async () => {
    const r = await turn(() => trio(), { alternatives: ["Beta"] }, { presented: { a: [C("Beta", 800, 20)] } }, team);
    expect(r.facts).toMatchObject({ finalPrice: 800, source: "presented", notifyTeam: true });
    expect([r.price, r.list]).toEqual([800, 800]); expect(r.card).toContain("800,00");
  });
  it("condição do negócio melhor ou igual ao compromisso: vale a do negócio, sem aviso", async () => {
    const t = new Map<string, any>([["a", { unitPrice: 1000, discount: 20, source: "adjusted" }]]);
    expect((await turn(() => trio(), {}, { presented: { a: [C("Gama", 900, 10)] } }, t)).facts).toMatchObject({ finalPrice: 800, source: "adjusted" });
    const eq = (await turn(() => trio(), {}, { presented: { a: [C(null, 900, 10)] } }, team)).facts!;
    expect(eq).toMatchObject({ finalPrice: 900, source: "team_option" }); expect(eq.notifyTeam).toBeUndefined();
  });
  it("conflito entre itens do negócio + compromisso: vale o compromisso e avisa; sem compromisso: sem valor", async () => {
    const conflict = new Map<string, any>([["a", "conflict"]]);
    expect((await turn(() => trio(), {}, { presented: { a: [C("Gama", 900, 10)] } }, conflict)).facts).toMatchObject({ finalPrice: 900, notifyTeam: true });
    expect((await turn(() => trio(), {}, {}, conflict)).facts).toBeUndefined();
  });
});

describe("C3c: compromisso vale pelo valor gravado (config muda depois)", () => {
  const facts = (cotas: any[], presented: Array<Commitment | string>, strategy: object = { alternatives: ["Gama"] }, channel = "Delta") => { setCotas(cotas); return turn(async () => (await searchV2Products({ query: "Item a", priceChannel: channel })).products[0].priceFacts!, strategy, { presented: { a: presented } }); };
  it("Gama passou de 10% para 5%: continua 900 e avisa (antes virava 950 em silêncio)", async () => {
    const f = await facts([cota("Gama", 5), cota("Delta", 0)], [C("Gama", 900, 10)]);
    expect(f).toMatchObject({ finalPrice: 900, notifyTeam: true });
    expect(f.alreadyPresented[0]).toMatchObject({ option: "Gama", finalPrice: 900 });
  });
  it("Gama renomeada ou removida: o dito continua valendo e avisa (antes sumia e voltava a 1000)", async () => {
    for (const cotas of [[cota("Gama2", 10), cota("Delta", 0)], [cota("Delta", 0)]]) {
      const f = await facts(cotas, [C("Gama", 900, 10)], { alternatives: ["Gama2"] });
      expect(f).toMatchObject({ finalPrice: 900, source: "presented", option: "Gama", notifyTeam: true });
    }
  });
  it("oferta inicial dita (Beta 800) e o administrador troca a oferta inicial para Delta: o cliente continua com 800 e a equipe é avisada", async () => {
    const f = await facts([cota("Beta", 20), cota("Delta", 0)], [C("Beta", 800, 20)], {}, "Delta");
    expect(f).toMatchObject({ finalPrice: 800, source: "presented", notifyTeam: true });
    expect(f.alreadyPresented[0].stillAuthorized).toBe(false);
  });
  it("cadastro passou a dar valor MELHOR (Gama 15% = 850): vale o melhor, sem aviso", async () => {
    const f = await facts([cota("Gama", 15), cota("Delta", 0)], [C("Gama", 900, 10)]);
    expect(f).toMatchObject({ finalPrice: 850, source: "presented" }); expect(f.notifyTeam).toBeUndefined();
  });
  it("cadastro melhor, mas a opção saiu das autorizadas ou passou do limite: vale o gravado e avisa", async () => {
    expect(await facts([cota("Gama", 15), cota("Delta", 0)], [C("Gama", 900, 10)], { alternatives: [] })).toMatchObject({ finalPrice: 900, notifyTeam: true });
    expect(await facts([cota("Gama", 15), cota("Delta", 0)], [C("Gama", 900, 10)], { alternatives: ["Gama"], maxDiscountPercent: 12 })).toMatchObject({ finalPrice: 900, notifyTeam: true });
  });
  it("formato antigo (só o nome) ainda é lido: o valor vem do cadastro atual", async () => {
    expect(await facts(COTAS, ["Gama"])).toMatchObject({ finalPrice: 900, source: "presented", option: "Gama" });
    expect((await facts([cota("Delta", 0)], ["Removida"])).notifyTeam).toBe(true);
  });
  it("compromisso corrompido é ignorado com aviso (nunca inventa preço)", async () => {
    const f = await facts(COTAS, [{ option: "Gama", finalPrice: NaN, listPrice: 1000, discountPercent: 10, at: "" } as any]);
    expect(f).toMatchObject({ finalPrice: 1000, source: "strategy", notifyTeam: true });
  });
});

describe("sequência de 3 turnos: compromisso + mudança de cadastro", () => {
  it("T1 oferece e apresenta a Gama; T2 cadastro muda (Gama 5%); T3 opção removida: o cliente sempre vê 900 e a equipe é avisada", async () => {
    // T1: consulta (revela a inicial), pede a próxima (revela Gama), P3 grava só o que foi dito (900).
    const t1 = await turn(async () => {
      await searchV2Products({ query: "Item a", priceChannel: "Delta" });
      await requestNextPriceOption({ productId: "a", priceChannel: "Delta" });
      return revealedThisTurn();
    }, { alternatives: ["Gama", "Beta"] });
    expect(t1.map((r) => [r.via, r.commitment.option, r.commitment.finalPrice])).toEqual([["facts", "Delta", 1000], ["next", "Gama", 900]]);
    const dito = t1.find((r) => r.commitment.finalPrice === 900)!.commitment;
    const presented = { a: [dito] };
    // T2: Gama passou a 5%.
    setCotas([cota("Gama", 5), cota("Delta", 0), cota("Beta", 20)]);
    const t2 = await turn(() => trio(), { alternatives: ["Gama", "Beta"] }, { presented });
    expect(t2).toMatchObject({ price: 900, list: 900 }); expect(t2.facts).toMatchObject({ finalPrice: 900, notifyTeam: true, hasMore: true });
    // T3: Gama removida e a estratégia mudou.
    setCotas([cota("Delta", 0), cota("Beta", 20)]);
    const t3 = await turn(() => trio(), { alternatives: ["Beta"] }, { presented });
    expect(t3).toMatchObject({ price: 900, list: 900 }); expect(t3.card).toContain("900,00"); expect(t3.facts).toMatchObject({ finalPrice: 900, source: "presented", notifyTeam: true });
  });
});

describe("revealedThisTurn: o que foi revelado, com valor e via", () => {
  it("consulta revela a oferta inicial (com o nome da opção), cartão revela, próxima revela; sem repetir; compromisso existente não é revelado de novo", async () => {
    const r = await turn(async () => {
      await searchV2Products({ query: "Item a", priceChannel: "Beta" });
      await searchV2Products({ query: "Item a", priceChannel: "Beta" });
      await buildV2ProductCard({ organizationId: "org-1", productId: "a", priceChannel: "Beta" });
      await requestNextPriceOption({ productId: "a", priceChannel: "Beta" });
      return revealedThisTurn();
    }, { alternatives: ["Alfa"] });
    expect(r.map((x) => [x.via, x.commitment.option, x.commitment.finalPrice, x.commitment.discountPercent])).toEqual([["facts", "Beta", 800, 20], ["card", "Beta", 800, 20], ["next", "Alfa", 700, 30]]);
    expect(r.every((x) => x.productId === "a" && !Number.isNaN(Date.parse(x.commitment.at)))).toBe(true);
    const again = await turn(async () => { await searchV2Products({ query: "Item a", priceChannel: "Delta" }); return revealedThisTurn(); }, {}, { presented: { a: [C("Gama", 900, 10)] } });
    expect(again).toEqual([]);
  });
  it("'a partir de quanto' revela só os itens devolvidos; condição do negócio revelada sem nome", async () => {
    const r = await turn(async () => { await listV2ProductsByPrice({ order: "lowest", priceChannel: "Delta" }); return revealedThisTurn(); }, {}, {}, new Map<string, any>([["a", { unitPrice: 1000, discount: 15, source: "adjusted" }]]));
    expect(r).toHaveLength(1); expect(r[0]).toMatchObject({ via: "facts", commitment: { option: null, finalPrice: 850 } });
  });
  it("fora do gateway não há nada", () => { expect(revealedThisTurn()).toEqual([]); });
  it("'a partir de quanto' (offers_by_price): revela cada produto devolvido com o MESMO valor que devolveu (R4)", async () => {
    const out = await turn(async () => {
      const l = await listV2ProductsByPrice({ order: "lowest", priceChannel: "Beta" });
      return { l, rev: revealedThisTurn() };
    }, {});
    expect(out.l.products).toHaveLength(1);
    expect(out.rev).toHaveLength(1);
    expect(out.rev[0]).toMatchObject({ productId: out.l.products[0].id, via: "facts", commitment: { option: "Beta", finalPrice: out.l.products[0].price } });
  });
  it("'a partir de quanto' não revela o que não devolveu (fora do limite de itens ou sem valor)", async () => {
    const rev = await turn(async () => { await listV2ProductsByPrice({ order: "lowest", priceChannel: "" }); return revealedThisTurn(); }, {});
    expect(rev).toEqual([]); // várias cotas e nenhuma oferta inicial: sem valor, nada revelado
  });
});

describe("M2/M5: limite e 'precisa de equipe'", () => {
  const f = (strategy: object, opts: object = {}, channel = "Delta") => turn(async () => gatewayPriceFacts({ productId: "a", name: "A", base: 1000, options: COTAS, channel, ...opts }), strategy);
  it("limite 0: nenhum desconto novo; oferta inicial SEM desconto ainda é apresentada", async () => {
    expect(await f({ alternatives: ["Gama"], maxDiscountPercent: 0 }, { next: true })).toMatchObject({ finalPrice: 1000, hasMore: false, needsTeam: true });
  });
  it("limite 0 com a própria oferta inicial COM desconto: sem valor confirmado (nada é apresentado) e a falta fica registrada para a equipe", async () => {
    let miss = 0;
    const r = await turn(async () => { const x = gatewayPriceFacts({ productId: "a", name: "A", base: 1000, options: COTAS, channel: "Beta" }); miss = (await import("../price")).missingPrices().size; return x; }, { maxDiscountPercent: 0 });
    expect(r).toBeNull(); expect(miss).toBe(1);
  });
  it("limite ilegível entregue ao runtime (texto/NaN/negativo) falha fechado como 0; ausente/nulo = sem limite", async () => {
    for (const bad of ["abc", NaN, -5, {}]) expect(await f({ alternatives: ["Alfa"], maxDiscountPercent: bad as any }, { next: true })).toMatchObject({ hasMore: false });
    for (const ok of [null, undefined]) expect(await f({ alternatives: ["Alfa"], maxDiscountPercent: ok }, { next: true })).toMatchObject({ hasMore: true });
  });
  it("o limite não derruba o que o cliente já ouviu", async () => {
    const r = await turn(async () => gatewayPriceFacts({ productId: "a", name: "A", base: 1000, options: COTAS, channel: "Beta" }), { alternatives: ["Gama"], maxDiscountPercent: 0 }, { presented: { a: [C("Gama", 900, 10)] } });
    expect(r).toMatchObject({ finalPrice: 900, source: "presented", notifyTeam: true });
  });
  it("sem alternativas configuradas a consulta comum não pede equipe", async () => {
    expect(await f({})).toMatchObject({ hasMore: false, needsTeam: false });
    expect(await f({}, { next: true })).toMatchObject({ needsTeam: true });
  });
  it("resolveGatewayPrice e gatewayPriceFacts concordam (um ponto de verdade)", async () => {
    await turn(async () => {
      const a = resolveGatewayPrice("a", "A", 1000, COTAS, "Delta")!, b = gatewayPriceFacts({ productId: "a", name: "A", base: 1000, options: COTAS, channel: "Delta" })!;
      expect([a.unitPrice, a.discount, a.source]).toEqual([b.listPrice, b.discountPercent, b.source]);
    }, {}, { presented: { a: [C("Gama", 900, 10)] } });
  });
});
