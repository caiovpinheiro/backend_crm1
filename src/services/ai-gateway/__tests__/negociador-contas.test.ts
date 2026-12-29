/** Verificador de valores: citação da pessoa, contas conferidas e preço já apresentado. Sem modelo. Valores sintéticos. */
import { describe, expect, it } from "vitest";
import { deriveRevealed } from "../commitments";
import { judgeFigures } from "../turn";

const money = { currency: "BRL", locale: "pt-BR" } as never;
const used = [{ toolName: "search_products", result: { products: [{ id: "a", priceFacts: { finalPrice: 164.84, listPrice: 193.93, discountPercent: 15 } }] } }];
const notices = "- Segundo período: 10% sobre o preço cheio.";
const presented = { a: [{ option: "Gama", finalPrice: 164.84, listPrice: 193.93, discountPercent: 15, at: "2026-01-01T00:00:00.000Z" }] };
const judge = (reply: string, o: Partial<Parameters<typeof judgeFigures>[1]> = {}) => { const { bases: _, accounts: __, ...lists } = judgeFigures(reply, { used, notices, clientText: "vi por 159", money, ...o }); return lists; };
const none = { invented: [], quoted: [], differences: [], byNotice: [] };
const OK = none;

describe("judgeFigures", () => {
  it("valor que a pessoa escreveu não é inventado: vai para a conferência de citação (com ou sem símbolo na fala dela)", () => {
    expect(judge("Você viu por R$ 159")).toEqual({ ...none, quoted: ["R$ 159,00"] });
    expect(judge("Você viu por R$ 159", { clientText: "vi por R$ 159,00." })).toEqual({ ...none, quoted: ["R$ 159,00"] });
    expect(judge("Faço por R$ 159 pra você")).toEqual({ ...none, quoted: ["R$ 159,00"] });
    // Com marcador de moeda conta sempre, mesmo longe de qualquer preço.
    expect(judge("Você citou R$ 10", { clientText: "tenho só R$ 10" }).quoted).toEqual(["R$ 10,00"]);
  });
  it("diferença entre preço com fonte e valor da pessoa, exata ou no inteiro arredondado: conta para conferência", () => {
    expect(judge("A diferença é de R$ 5,84 por mês")).toEqual({ ...none, differences: ["R$ 5,84"] });
    expect(judge("São menos de R$ 6 de diferença")).toEqual({ ...none, differences: ["R$ 6,00"] });
    expect(judge("A diferença é de R$ 5,84", { used: [], notices: "", presented })).toEqual({ ...none, differences: ["R$ 5,84"] });
    expect(judge("A diferença é de R$ 5,83").invented).toEqual(["R$ 5,83"]);
    expect(judge("A diferença é de R$ 5,84", { clientText: "quero saber" }).invented).toEqual(["R$ 5,84"]);
  });
  it("cada diferença leva a conta que a justifica, com o sentido; casando com dois preços, leva as duas", () => {
    const accounts = (reply: string, result: Parameters<typeof judgeFigures>[1]["used"] = used) => judgeFigures(reply, { used: result, notices, clientText: "vi por 159", money }).accounts;
    const two = [{ toolName: "search_products", result: { products: [{ id: "a", priceFacts: { finalPrice: 164.84 } }, { id: "b", priceFacts: { finalPrice: 155.14 } }] } }];
    // price > client = acima; price < client = abaixo.
    expect(accounts("Diferença de R$ 5,84 e de R$ 3,86", two)).toEqual([{ figure: "R$ 5,84", price: 164.84, client: 159 }, { figure: "R$ 3,86", price: 155.14, client: 159 }]);
    const both = [{ toolName: "search_products", result: { products: [{ id: "a", priceFacts: { finalPrice: 164.84 } }, { id: "b", priceFacts: { finalPrice: 153.16 } }] } }];
    expect(accounts("A diferença é de R$ 5,84", both)).toEqual([{ figure: "R$ 5,84", price: 164.84, client: 159 }, { figure: "R$ 5,84", price: 153.16, client: 159 }]);
    expect(accounts("A diferença é de R$ 5,83")).toEqual([]);
  });
  it("preço cheio menos percentual de aviso: só acima do preço vigente, e para conferência", () => {
    expect(judge("Do segundo período em diante fica R$ 174,54")).toEqual({ ...none, byNotice: ["R$ 174,54"] });
    expect(judge("Do segundo período em diante fica R$ 174,54", { notices: "" }).invented).toEqual(["R$ 174,54"]);
    expect(judge("Fica R$ 183,07", { notices: "- Reajuste de 5,6% na faixa." })).toEqual({ ...none, byNotice: ["R$ 183,07"] });
    expect(judge("Fica R$ 155,14", { notices: "- Ex-alunos: 20%." }).invented).toEqual(["R$ 155,14"]);
    expect(judge("Fica R$ 96,97", { notices: "- Restam 50% das vagas." }).invented).toEqual(["R$ 96,97"]);
  });
  it("conta de aviso não vale com preços cheios diferentes no turno, nem abaixo do vigente de algum deles", () => {
    const two = (listPrice: number, finalPrice: number) => [{ toolName: "search_products", result: { products: [{ id: "a", priceFacts: { listPrice: 193.93, finalPrice: 164.84 } }, { id: "b", priceFacts: { listPrice, finalPrice } }] } }];
    expect(judge("O A fica R$ 139,50", { used: two(155, 130) }).invented).toEqual(["R$ 139,50"]);
    expect(judge("Fica R$ 174,54", { used: two(193.93, 180) }).invented).toEqual(["R$ 174,54"]);
    expect(judge("Fica R$ 174,54", { used: two(193.93, 150) }).byNotice).toEqual(["R$ 174,54"]);
  });
  it("já apresentado: a conta vale por produto apresentado, entre o vigente e o cheio dele, mesmo com outros cheios na busca", () => {
    const many = [{ toolName: "search_products", result: { products: [{ id: "a", priceFacts: { listPrice: 193.93, finalPrice: 164.84 } }, { id: "b", priceFacts: { listPrice: 250, finalPrice: 212.5 } }, { id: "c", priceFacts: { listPrice: 310, finalPrice: 263.5 } }] } }];
    expect(judge("Depois fica R$ 174,54", { used: many, presented }).byNotice).toEqual(["R$ 174,54"]);
    // Conta sobre o cheio de produto não apresentado não vale.
    expect(judge("Depois fica R$ 225", { used: many, presented }).invented).toEqual(["R$ 225,00"]);
    expect(judge("Depois fica R$ 174,54", { used: [], presented }).byNotice).toEqual(["R$ 174,54"]);
  });
  it("cartão do turno: os itens dos cartões contam como apresentados, junto com os de antes; sem preço cheio conhecido, nada muda", () => {
    const many = [{ toolName: "search_products", result: { products: [{ id: "a", priceFacts: { listPrice: 193.93, finalPrice: 164.84 } }, { id: "b", priceFacts: { listPrice: 250, finalPrice: 212.5 } }, { id: "c", priceFacts: { listPrice: 310, finalPrice: 263.5 } }] } }];
    const two = { used: many, presented, cards: new Set(["b", "c"]) };
    expect(judge("Depois fica R$ 225", two).byNotice).toEqual(["R$ 225,00"]);
    expect(judge("Depois fica R$ 279", two).byNotice).toEqual(["R$ 279,00"]);
    expect(judge("Depois fica R$ 174,54", two).byNotice).toEqual(["R$ 174,54"]);
    expect(judge("Depois fica R$ 174,54", { used: many, presented, cards: new Set(["x"]) }).byNotice).toEqual(["R$ 174,54"]);
  });
  it("apresentado fora dos consultados: vale o cheio único do consultado; a conta leva produto e cheio", () => {
    const other = [{ toolName: "search_products", result: { products: [{ id: "c", priceFacts: { listPrice: 310, finalPrice: 263.5 } }] } }];
    expect(judge("C depois fica R$ 279", { used: other, presented }).byNotice).toEqual(["R$ 279,00"]);
    expect(judgeFigures("C depois fica R$ 279", { used: other, notices, presented, clientText: "", money }).bases).toEqual([{ figure: "R$ 279,00", id: "c", list: 310 }]);
  });
  it("número solto que não é valor, percentual e diferença impossível não liberam nada", () => {
    const blocked = (clientText: string, reply: string, figures: string[]) => expect(judge(reply, { clientText })).toEqual({ ...none, invented: figures });
    blocked("tenho 10 anos de experiência", "Fica R$ 154,84", ["R$ 154,84"]);
    blocked("tenho 2 filhos", "Fica R$ 162,84", ["R$ 162,84"]);
    blocked("fiz 25 questões", "Fica R$ 139,84. Paga R$ 25.", ["R$ 139,84", "R$ 25,00"]);
    blocked("formei em 2023", "São R$ 2.023", ["R$ 2023,00"]);
    blocked("faz 20%?", "R$ 20 de desconto", ["R$ 20,00"]);
    blocked("faz 50 %?", "R$ 50 de desconto", ["R$ 50,00"]);
    blocked("vi por 165", "Matrícula R$ 0,00", ["R$ 0,00"]);
  });
  it("preço apresentado: só o dos produtos consultados no turno; sem consulta, todos", () => {
    const two = { ...presented, b: [{ option: null, finalPrice: 321, listPrice: 321, discountPercent: 0, at: "2026-01-01T00:00:00.000Z" }] };
    expect(judge("R$ 321", { presented: two }).invented).toEqual(["R$ 321,00"]);
    expect(judge("R$ 321", { used: [], presented: two })).toEqual(OK);
  });
  it("percentual sobre preço já com desconto, valor sem request_next_price_option e valor que ninguém disse: barrados", () => {
    expect(judge("Fica R$ 148,36").invented).toEqual(["R$ 148,36"]);
    expect(judge("Consigo R$ 155,14").invented).toEqual(["R$ 155,14"]);
    expect(judge("R$ 120").invented).toEqual(["R$ 120,00"]);
    expect(judge("Tem 30% de desconto", { clientText: "faz 30%?" }).invented).toEqual(["30%"]);
  });
  it("preço já apresentado é fonte sem consulta no turno", () => {
    expect(judge("R$ 164,84", { used: [], notices: "", presented })).toEqual(OK);
    expect(judge("De R$ 193,93 com 15%: R$ 164,84", { used: [], notices: "", presented })).toEqual(OK);
    expect(judge("R$ 164,84", { used: [], notices: "" }).invented).toEqual(["R$ 164,84"]);
  });
});

describe("deriveRevealed: condição do cartão com consulta repetida no turno", () => {
  const search = (finalPrice: number, replay?: boolean) => ({ toolName: "search_products", args: { query: "a" }, result: { products: [{ id: "a", priceFacts: { finalPrice, listPrice: 1000, discountPercent: 0 } }] }, ...(replay ? { replay } : {}) });
  const next = (finalPrice: number) => ({ toolName: "request_next_price_option", args: { productId: "a" }, result: { priceFacts: { next: { option: "Gama", finalPrice, listPrice: 1000, discountPercent: 15 } } } });
  const offer = { toolName: "send_offer", args: { productId: "a" }, result: { ok: true } };
  const card = (used: Parameters<typeof deriveRevealed>[0]) => deriveRevealed(used, "t").filter((r) => r.via === "card").map((r) => r.commitment.finalPrice);

  it("repetição depois da alternativa não passa por consulta mais recente", () => {
    expect(card([next(850), search(950, true), offer])).toEqual([850]);
    expect(card([search(900), next(850), search(950, true), offer])).toEqual([850]);
  });
  it("repetição sozinha não define a condição do cartão: o valor é o que o próprio cartão grava", () => {
    expect(card([search(950, true), offer])).toEqual([]);
    expect(card([search(950, true), next(850), offer])).toEqual([850]);
  });
  it("consulta nova com valor maior continua valendo (cadastro mudou no meio do turno)", () => {
    expect(card([search(950), search(1000), offer])).toEqual([1000]);
  });
});
