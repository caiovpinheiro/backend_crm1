/** Chave `ai.gateway` mal preenchida nunca derruba o agente: vale "sem gateway" e nenhum erro sobe. */
import { beforeEach, describe, expect, it, vi } from "vitest";
const h = vi.hoisted(() => ({ raw: null as string | null, throwRead: false, calls: 0, count: async (): Promise<number> => 0 }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: { tagOnContact: { count: () => { h.calls++; return h.count(); } } } }));
vi.mock("@/lib/org-settings", () => ({ getOrgSettingFor: async () => { if (h.throwRead) throw new Error("leitura"); return h.raw; } }));
import { contactStopState, contactStopped, gatewayFor, samePhone } from "../switch";

const PH = "5500900001234";
const agents = (a: unknown) => JSON.stringify({ enabled: true, agents: { a1: a } });
beforeEach(() => { process.env.AI_GATEWAY_ORG_IDS = "o"; h.raw = null; h.throwRead = false; h.calls = 0; h.count = async () => 0; });

describe("gatewayFor com configuração inválida", () => {
  const bad: Array<[string, string]> = [
    ["phones numéricos", agents({ stopTag: "x", phones: [5500900001234] })],
    ["phones é texto", agents({ stopTag: "x", phones: "5500900001234" })],
    ["phones [null, {}]", agents({ stopTag: "x", phones: [null, {}] })],
    ["stopTag numérico", agents({ stopTag: 123, allPhones: true })],
    ["stopTag objeto", agents({ stopTag: {}, allPhones: true })],
    ["stopTag só espaços", agents({ stopTag: "  ", allPhones: true })],
    ["agents não é objeto", JSON.stringify({ enabled: true, agents: "x" })],
    ["agents é lista", JSON.stringify({ enabled: true, agents: [1] })],
    ["agente não é objeto", agents(7)],
    ["agente nulo", agents(null)],
    ["raiz é lista", "[]"],
    ["raiz é número", "5"],
    ["JSON inválido", "{não é json"],
  ];
  for (const [nome, raw] of bad) it(`${nome}: sem gateway e sem erro`, async () => { h.raw = raw; await expect(gatewayFor("o", "a1", PH)).resolves.toBeNull(); });
  it("telefone de entrada que não é texto não casa; lista válida segue valendo", async () => {
    h.raw = agents({ stopTag: "x", phones: ["+55 (00) 90000-1234"] });
    await expect(gatewayFor("o", "a1", PH)).resolves.not.toBeNull();
    await expect(gatewayFor("o", "a1", 5500900001234 as never)).resolves.toBeNull();
    await expect(gatewayFor("o", "a1", null)).resolves.toBeNull();
  });
  it("lista com um item inválido e um válido: o válido ainda vale, o inválido não casa com ninguém", async () => {
    h.raw = agents({ stopTag: "x", phones: [5500900001234, PH] });
    await expect(gatewayFor("o", "a1", PH)).resolves.not.toBeNull();
    await expect(gatewayFor("o", "a1", "5500900005678")).resolves.toBeNull();
  });
  it("samePhone não lança com valor que não é texto", () => { expect(samePhone(5500900001234 as never, PH)).toBe(false); expect(samePhone(PH, null as never)).toBe(false); });
  it("leitura da configuração falha: sem gateway, sem erro", async () => { h.throwRead = true; await expect(gatewayFor("o", "a1", PH)).resolves.toBeNull(); });
});

describe("(1f) `fallbackMessage` não liga nem desliga o gateway nem muda quem é atendido", () => {
  it("qualquer valor: o resultado de `gatewayFor` é o mesmo de sem o campo", async () => {
    const base = { stopTag: "x", phones: ["+55 (00) 90000-1234"] };
    for (const extra of [{}, { fallbackMessage: "texto" }, { fallbackMessage: "" }, { fallbackMessage: 5 }, { fallbackMessage: null }]) {
      h.raw = agents({ ...base, ...extra });
      await expect(gatewayFor("o", "a1", "5500900001234")).resolves.not.toBeNull();
      await expect(gatewayFor("o", "a1", "5500900005678")).resolves.toBeNull();
      h.raw = agents({ stopTag: "x", ...extra });
      await expect(gatewayFor("o", "a1", "5500900001234")).resolves.toBeNull();
    }
  });
});

describe("contactStopped nunca propaga erro", () => {
  it("configuração inválida: false (sem gateway, o motor de antes decide), sem erro", async () => {
    for (const raw of [agents({ stopTag: 123 }), "{não é json", JSON.stringify({ enabled: true, agents: "x" })]) { h.raw = raw; await expect(contactStopped("o", "a1", "c")).resolves.toBe(false); }
  });
  it("erro ao ler a etiqueta no banco: NÃO é pedido de parar (false); o estado é \"unknown\"", async () => {
    h.raw = agents({ stopTag: "parar", allPhones: true });
    h.count = async () => { throw new Error("banco"); };
    await expect(contactStopped("o", "a1", "c")).resolves.toBe(false);
    await expect(contactStopState("o", "a1", "c")).resolves.toBe("unknown");
  });
  it("estados: etiqueta gravada = stopped; ausente = free; sem contato = free", async () => {
    h.raw = agents({ stopTag: "parar", allPhones: true });
    h.count = async () => 1; await expect(contactStopState("o", "a1", "c")).resolves.toBe("stopped");
    h.count = async () => 0; await expect(contactStopState("o", "a1", "c")).resolves.toBe("free");
    await expect(contactStopState("o", "a1", null)).resolves.toBe("free");
  });
  it("(2d) chave ausente ou inválida: nenhuma consulta de etiqueta e estado free", async () => {
    for (const raw of [null, "{não é json", agents({ stopTag: 123 }), JSON.stringify({ enabled: false, agents: { a1: { stopTag: "x" } } })]) {
      h.raw = raw; h.calls = 0; h.count = async () => { throw new Error("não devia ser consultada"); };
      await expect(contactStopState("o", "a1", "c")).resolves.toBe("free");
      expect(h.calls).toBe(0);
    }
  });
  it("etiqueta presente: true; ausente: false; sem contato: false", async () => {
    h.raw = agents({ stopTag: "parar", allPhones: true });
    h.count = async () => 1; await expect(contactStopped("o", "a1", "c")).resolves.toBe(true);
    h.count = async () => 0; await expect(contactStopped("o", "a1", "c")).resolves.toBe(false);
    await expect(contactStopped("o", "a1", null)).resolves.toBe(false);
  });
});

describe("quem pode ligar o gateway: lista de organizações do ambiente", () => {
  const ON = JSON.stringify({ enabled: true, agents: { a1: { stopTag: "parar", allPhones: true } } });
  it("chave válida e ligada, mas a organização NÃO está na lista do ambiente: sem gateway (qualquer telefone)", async () => {
    h.raw = ON;
    for (const env of [undefined, "", "   ", "outra", "o2,o3", "oo", "O"]) {
      if (env === undefined) delete process.env.AI_GATEWAY_ORG_IDS; else process.env.AI_GATEWAY_ORG_IDS = env;
      await expect(gatewayFor("o", "a1", PH)).resolves.toBeNull();
    }
  });
  it("organização na lista (igualdade exata, vários ids, separadores): o gateway assume", async () => {
    h.raw = ON;
    for (const env of ["o", "x,o", "x, o ,y", "x o", "x;o"]) {
      process.env.AI_GATEWAY_ORG_IDS = env;
      await expect(gatewayFor("o", "a1", PH)).resolves.not.toBeNull();
    }
  });
  it("chave ausente: o resultado e a leitura da chave são os de antes (a lista não muda nada)", async () => {
    h.raw = null; h.calls = 0;
    delete process.env.AI_GATEWAY_ORG_IDS;
    await expect(gatewayFor("o", "a1", PH)).resolves.toBeNull();
  });
  it("o pedido de parar NÃO depende da lista: continua valendo para organização fora dela", async () => {
    h.raw = ON; delete process.env.AI_GATEWAY_ORG_IDS;
    h.count = async () => 1; await expect(contactStopState("o", "a1", "c")).resolves.toBe("stopped");
    h.count = async () => 0; await expect(contactStopState("o", "a1", "c")).resolves.toBe("free");
    h.count = async () => { throw new Error("banco"); }; await expect(contactStopState("o", "a1", "c")).resolves.toBe("unknown");
  });
});
