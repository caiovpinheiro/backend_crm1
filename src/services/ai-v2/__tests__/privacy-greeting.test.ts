import { beforeEach, describe, expect, it, vi } from "vitest";
import type { V2AgentConfig } from "@/lib/ai-v2/types";
import { buildVariableMap, confirmationIdentityValues, applyConfirmationIdentity } from "@/lib/ai-v2/message-render";
import { firstNameOf } from "@/lib/ai-v2/contact-privacy";
import { guardV2Output } from "../output-guard";
import { CUSTOM_VALUES } from "../custom-values";
import { contactPiiOf, maskContactEcho } from "../pii-echo";

const mocks = vi.hoisted(() => ({
  contactFindUnique: vi.fn(),
  dealFindMany: vi.fn(),
  dealFindUnique: vi.fn(),
  conversationFindUnique: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    contact: { findUnique: mocks.contactFindUnique },
    deal: { findMany: mocks.dealFindMany, findUnique: mocks.dealFindUnique },
    conversation: { findUnique: mocks.conversationFindUnique },
  },
}));

vi.mock("@/services/ai/crm-field-policy", () => ({
  loadCrmFieldCatalog: vi.fn().mockResolvedValue({ fields: [] }),
  partitionFieldValues: vi.fn().mockImplementation((items: any[]) => {
    const visible = items
      .filter((i) => i.value && String(i.value).trim())
      .map((i) => ({ label: i.field.label, value: String(i.value).trim() }));
    return { visible, citable: visible, hiddenLabels: [] };
  }),
  crmFieldKey: vi.fn().mockImplementation((entity: string, key: string) => `${entity}.${key}`),
}));

const contactRow = (name: string) => ({
  id: "c1",
  name,
  phone: "+5511987654321",
  email: "maria.silva@example.com",
  tags: [],
  customFields: [{ customFieldId: "cf-cpf", value: "529.982.247-25", customField: { name: "cpf", label: "CPF" } }],
});

function config(overrides: Partial<V2AgentConfig> = {}): V2AgentConfig {
  return {
    name: "Agente",
    model: "gpt-4o-mini",
    responseBehavior: "balanced",
    tone: "Objetivo",
    globalRules: [],
    allowedDomains: [],
    contextFields: {
      contact: [
        { key: "name", label: "Nome", permissions: ["read", "cite"] },
        { key: "email", label: "E-mail", permissions: ["read", "cite"] },
      ],
      deal: [],
    },
    variables: [],
    entry: { confirmContact: false, onDealNotFound: "handoff" },
    handoff: { defaultDestination: { type: "department" }, message: "Vou transferir.", humanRequestKeywords: [] },
    closure: {},
    limits: {},
    media: {},
    sentiment: {},
    survey: {},
    themes: [],
    rules: [],
    autonomyMode: "auto",
    ...overrides,
  } as unknown as V2AgentConfig;
}

describe("primeiro nome", () => {
  it("usa só a primeira palavra e arruma caixa alta", () => {
    expect(firstNameOf("Maria da Silva Souza")).toBe("Maria");
    expect(firstNameOf("MARIA DA SILVA")).toBe("Maria");
    expect(firstNameOf("  ")).toBe("");
  });
  it("e-mail ou número no campo de nome não vira primeiro nome", () => {
    expect(firstNameOf("maria@x.com")).toBe("");
    expect(firstNameOf("maria@x.com Silva")).toBe("");
    expect(firstNameOf("11999998888")).toBe("");
  });
  it("e-mail digitado no nome entra nos dados do contato e sai mascarado", () => {
    const pii = contactPiiOf({ name: "maria@x.com", email: null });
    expect(pii.emails).toEqual(["maria@x.com"]);
    expect(maskContactEcho("Oi maria@x.com", pii, []).counts.email).toBe(1);
  });
});

describe("contexto da saudação de retorno (nome completo e e-mail no cadastro)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.conversationFindUnique.mockResolvedValue({ contactId: "c1" });
    mocks.dealFindMany.mockResolvedValue([]);
  });

  it("padrão: o modelo recebe só o primeiro nome; o cadastro cru continua para o que é configurado", async () => {
    mocks.contactFindUnique.mockResolvedValue(contactRow("Maria da Silva Souza"));
    const { loadV2Context } = await import("../context");
    const ctx = await loadV2Context({ organizationId: "org-1", conversationId: "conv-1", config: config() });
    expect(ctx.contact).toMatchObject({ Nome: "Maria" });
    expect(JSON.stringify(ctx.contact)).not.toContain("da Silva");
    expect(JSON.stringify(ctx.citableContact)).not.toContain("da Silva");
    expect((ctx.contactRaw as { name?: string }).name).toBe("Maria da Silva Souza");
  });

  it("a org pode desligar só o primeiro nome", async () => {
    mocks.contactFindUnique.mockResolvedValue(contactRow("Maria da Silva Souza"));
    const { loadV2Context } = await import("../context");
    const ctx = await loadV2Context({
      organizationId: "org-1",
      conversationId: "conv-1",
      config: config({ privacy: { greetingFirstNameOnly: false } }),
    });
    expect(ctx.contact).toMatchObject({ Nome: "Maria da Silva Souza" });
  });

  it("cross-org: a opção de uma org não vaza para a outra", async () => {
    mocks.contactFindUnique.mockResolvedValue(contactRow("Maria da Silva Souza"));
    const { loadV2Context } = await import("../context");
    const off = await loadV2Context({
      organizationId: "org-A",
      conversationId: "conv-A",
      config: config({ privacy: { greetingFirstNameOnly: false } }),
    });
    const on = await loadV2Context({ organizationId: "org-B", conversationId: "conv-B", config: config() });
    expect(off.contact).toMatchObject({ Nome: "Maria da Silva Souza" });
    expect(on.contact).toMatchObject({ Nome: "Maria" });
  });

  it("nome de cadastro que a org marca como rótulo vira sem nome (R3: 'Indicação')", async () => {
    mocks.contactFindUnique.mockResolvedValue(contactRow("Indicação"));
    const { loadV2Context } = await import("../context");
    const semLista = await loadV2Context({ organizationId: "org-1", conversationId: "conv-1", config: config() });
    expect(semLista.contact).toMatchObject({ Nome: "Indicação" });
    mocks.contactFindUnique.mockResolvedValue(contactRow("Indicação"));
    const comLista = await loadV2Context({
      organizationId: "org-1",
      conversationId: "conv-1",
      config: config({ privacy: { contactPlaceholderNames: ["indicacao"] } }),
    });
    expect(comLista.contact).not.toHaveProperty("Nome");
    expect((comLista.contactRaw as { name?: unknown }).name).toBeNull();
  });
});

describe("variáveis de mensagem (@nome)", () => {
  const raw = { id: "c1", name: "Maria da Silva Souza", email: "maria.silva@example.com" };
  it("padrão: @name e @contact.name saem com o primeiro nome", () => {
    const map = buildVariableMap([], null, null, raw, null, config());
    expect(map.name).toBe("Maria");
    expect((map.contact as { name: string }).name).toBe("Maria");
  });
  it("opt-out por org mantém o nome completo", () => {
    const map = buildVariableMap([], null, null, raw, null, config({ privacy: { greetingFirstNameOnly: false } }));
    expect(map.name).toBe("Maria da Silva Souza");
  });
  it("mensagem proativa sem policy: privacidade vem do sétimo parâmetro", () => {
    expect(buildVariableMap([], null, null, raw).name).toBe("Maria");
    expect(buildVariableMap([], null, null, raw, undefined, undefined, { greetingFirstNameOnly: false }).name).toBe("Maria da Silva Souza");
  });
});

describe("eco de e-mail, telefone e CPF do contato na resposta", () => {
  const rec = { email: "Maria.Silva@example.com", phone: "+5511987654321" };
  CUSTOM_VALUES.set(rec, [{ id: "cf-cpf", name: "cpf", label: "CPF", value: "529.982.247-25" }]);
  const pii = contactPiiOf(rec);

  it("e-mail do cadastro que o cliente não escreveu sai mascarado", () => {
    const r = maskContactEcho("Oi, Maria! Seu cadastro: maria.silva@example.com.", pii, ["oi"]);
    expect(r.text).not.toContain("maria.silva@example.com");
    expect(r.counts).toEqual({ email: 1, phone: 0, cpf: 0, total: 1 });
  });

  it("e-mail que o cliente escreveu no turno pode ser repetido", () => {
    const r = maskContactEcho("Anotei: maria.silva@example.com", pii, ["meu e-mail é Maria.Silva@example.com"]);
    expect(r.text).toContain("maria.silva@example.com");
    expect(r.counts.total).toBe(0);
  });

  it("telefone e CPF do cadastro saem mascarados; em outro formato também", () => {
    const r = maskContactEcho("Telefone (11) 98765-4321 e CPF 52998224725.", pii, []);
    expect(r.text).not.toMatch(/98765-4321|52998224725/);
    expect(r.counts).toMatchObject({ phone: 1, cpf: 1, total: 2 });
  });

  it("número que o cliente digitou fica; número de outra pessoa não é do contato", () => {
    expect(maskContactEcho("Seu telefone 11987654321", pii, ["liga no 11 98765-4321"]).counts.total).toBe(0);
    const other = maskContactEcho("Fale com a central: maria@outraorg.com ou 11 4004-1234", pii, []);
    expect(other.text).toContain("maria@outraorg.com");
    expect(other.text).toContain("4004-1234");
  });

  it("guardV2Output mascara, avisa por contagem e não grava conteúdo", () => {
    const g = guardV2Output(
      "Boa tarde, Maria! Vi seu e-mail maria.silva@example.com no cadastro.",
      [],
      { contact: null, citableContact: null, selectedDeal: null, citableDeal: null, contactPii: pii, customerTexts: ["oi"] },
    );
    expect(g.text).not.toContain("maria.silva@example.com");
    expect(g.piiEchoBlocked).toMatchObject({ email: 1, total: 1 });
    expect(g.warnings.join(" ")).not.toContain("example.com");
  });

  it("cross-org: dado de contato de outra org não conta como do contato desta conversa", () => {
    const orgB = contactPiiOf({ email: "aluno.b@orgb.com", phone: "+5521911112222" });
    const g = guardV2Output(
      "Escrevemos para maria.silva@example.com",
      [],
      { contact: null, citableContact: null, selectedDeal: null, citableDeal: null, contactPii: orgB, customerTexts: [] },
    );
    expect(g.text).toContain("maria.silva@example.com");
    expect(g.piiEchoBlocked).toBeUndefined();
  });
});

describe("lembrete escrito pelo modelo", () => {
  it("rejeita texto com e-mail (cai no texto fixo)", async () => {
    const { acceptableGeneratedFollowUp } = await import("../inactivity");
    expect(acceptableGeneratedFollowUp("Oi, conseguiu? Falei com maria@x.com")).toBeNull();
    expect(acceptableGeneratedFollowUp("Oi, conseguiu abrir?")).toBe("Oi, conseguiu abrir?");
  });
});

describe("confirmação de cadastro (volta da fila com nome e e-mail)", () => {
  const sources = [{ name: "Maria da Silva Souza", email: "maria.silva@example.com", phone: "+5511987654321" }];
  const fieldLabels = [{ key: "name", label: "Nome" }, { key: "email", label: "E-mail" }];
  it("padrão: só o primeiro nome e e-mail mascarado", () => {
    const values = confirmationIdentityValues({ fieldKeys: ["name", "email"], fieldLabels, sources });
    expect(values[0]).toBe("Maria");
    expect(values.join(" ")).not.toContain("da Silva");
    expect(values.join(" ")).not.toContain("maria.silva@example.com");
    expect(values[1]).toMatch(/^ma\*\*\*@example\.com$/);
    expect(applyConfirmationIdentity("Confirmo que estou falando com você.", values)).toBe("Confirmo que estou falando com Maria, ma***@example.com.");
  });
  it("telefone sai parcial", () => {
    const values = confirmationIdentityValues({ fieldKeys: ["phone"], fieldLabels: [], sources });
    expect(values[0]).not.toContain("987654321");
  });
  it("e-mail no campo de nome não aparece", () => {
    const values = confirmationIdentityValues({ fieldKeys: ["name"], fieldLabels, sources: [{ name: "maria@x.com Silva" }] });
    expect(values).toEqual([]);
  });
  it("opt-out por org mantém os valores inteiros; máscara própria do campo vale", () => {
    const off = confirmationIdentityValues({ fieldKeys: ["name", "email"], fieldLabels, sources, privacy: { greetingFirstNameOnly: false } });
    expect(off).toEqual(["Maria da Silva Souza", "maria.silva@example.com"]);
    const own = confirmationIdentityValues({ fieldKeys: ["email"], fieldLabels, sources, masks: { email: "partial" } });
    expect(own[0]).toContain("x");
  });
});
