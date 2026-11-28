import { beforeEach, describe, expect, it, vi } from "vitest";

import { prisma } from "@/lib/prisma";
import {
  findV2ProductsNamedIn,
  searchV2Products,
  searchV2CrmRecords,
  searchV2Knowledge,
  listV2MessageModels,
} from "../tools";
import { retrieveAgentKnowledge } from "@/services/ai/retrieval";
import { retrieveRelevantMessageModels } from "@/services/ai/message-models-retrieval";

vi.mock("@/lib/request-context", () => ({
  getOrgIdOrThrow: vi.fn().mockReturnValue("org-1"),
  getOrgIdOrNull: vi.fn().mockReturnValue("org-1"),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    product: { findMany: vi.fn() },
    contact: { findMany: vi.fn() },
    deal: { findMany: vi.fn() },
    note: { create: vi.fn() },
  },
}));

vi.mock("@/services/ai/retrieval", () => ({
  retrieveAgentKnowledge: vi.fn(),
}));

vi.mock("@/services/ai/message-models-retrieval", () => ({
  retrieveRelevantMessageModels: vi.fn(),
}));

describe("searchV2Products", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("retorna produtos ativos que casam com o termo", async () => {
    (prisma.product.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "p1",
        name: "Plano Empresarial",
        sku: "ADM-001",
        type: "PRODUCT",
        unit: "un",
        price: 199.9,
        description: "Plano mensal",
        customValues: [{ value: "Mensal", customField: { name: "periodicidade", label: "Periodicidade" } }],
      },
      {
        id: "p2",
        name: "Plano Pessoal",
        sku: "DIR-001",
        type: "PRODUCT",
        unit: "un",
        price: 299.9,
        description: "Presencial",
        customValues: [],
      },
    ]);

    const result = await searchV2Products({ query: "administracao" });
    expect(result.total).toBe(1);
    expect(result.products[0].id).toBe("p1");
    expect(result.products[0].priceFormatted).toMatch(/R\$/);
  });

  it("produto com cadastro de curso traz nível, grau, modalidade e duração; sem cadastro, não traz o bloco", async () => {
    (prisma.product.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "c1", name: "Curso Alfa", sku: null, type: "SERVICE", unit: "mês", price: 200, description: null, customValues: [],
        courseConfig: { level: "GRADUATION", grau: "Licenciatura", mode: "HYBRID", semester: 8, pricingOptions: [{ price: 200, channel: "Loja", discountPercent: 25 }] },
      },
      { id: "c2", name: "Curso Beta", sku: null, type: "SERVICE", unit: "mês", price: 100, description: null, customValues: [], courseConfig: { level: null, grau: null, mode: "EAD", semester: null, pricingOptions: [] } },
      { id: "p3", name: "Curso Gama avulso", sku: null, type: "PRODUCT", unit: "un", price: 50, description: null, customValues: [], courseConfig: null },
    ]);
    const result = await searchV2Products({ query: "curso", priceChannel: "loja" });
    const byId = Object.fromEntries(result.products.map((p) => [p.id, p]));
    expect(byId.c1.course).toEqual({ level: "Graduação", degree: "Licenciatura", mode: "Semi-Presencial", duration: "8 semestres" });
    expect(byId.c1).toMatchObject({ price: 150, listPrice: 200, discountPercent: 25 });
    expect(byId.c2.course).toEqual({ mode: "EAD" });
    expect("course" in byId.p3).toBe(false);
  });

  it("respeita filtro por tipo", async () => {
    (prisma.product.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    await searchV2Products({ query: "x", type: "SERVICE", limit: 3 });
    const where = (prisma.product.findMany as ReturnType<typeof vi.fn>).mock.calls[0][0].where;
    expect(where.type).toBe("SERVICE");
  });
});

describe("searchV2CrmRecords", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("retorna contato e negócio atuais que casam com o termo", async () => {
    (prisma.contact.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "c1", name: "Ana Silva", phone: "119999", email: "ana@x.com", customFields: [] },
    ]);
    (prisma.deal.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "d1",
        title: "Venda de Notebook",
        status: "OPEN",
        value: 5000,
        stage: { id: "s1", name: "Proposta" },
        customFields: [],
      },
    ]);

    const result = await searchV2CrmRecords({ query: "notebook", contactId: "c1", dealId: "d1" });
    expect(result.contacts.length).toBe(1);
    expect(result.deals.length).toBe(1);
    expect(result.deals[0].title).toBe("Venda de Notebook");
  });

  it("usa a relação customFields (a única que existe em Contact/Deal)", async () => {
    (prisma.contact.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (prisma.deal.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    await searchV2CrmRecords({ query: "x", contactId: "c1" });

    const contactArgs = (prisma.contact.findMany as ReturnType<typeof vi.fn>).mock.calls[0][0];
    const dealArgs = (prisma.deal.findMany as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(Object.keys(contactArgs.include)).toEqual(["customFields"]);
    expect(Object.keys(dealArgs.include)).toContain("customFields");
    expect(dealArgs.include).not.toHaveProperty("customValues");
  });

  it("nunca busca fora do contato da conversa", async () => {
    (prisma.contact.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (prisma.deal.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    const withoutContact = await searchV2CrmRecords({ query: "Maria Souza" });
    expect(withoutContact).toEqual({ query: "Maria Souza", contacts: [], deals: [] });
    expect(prisma.contact.findMany).not.toHaveBeenCalled();

    await searchV2CrmRecords({ query: "Maria Souza", contactId: "c1", scope: "organization" } as any);
    const contactArgs = (prisma.contact.findMany as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(contactArgs.where).toMatchObject({ id: "c1" });
    const dealArgs = (prisma.deal.findMany as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(dealArgs.where).toMatchObject({ contactId: "c1" });
  });

  it("só devolve campos liberados pela config do agente", async () => {
    (prisma.contact.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "c1",
        name: "Ana",
        phone: "119999",
        email: "ana@x.com",
        customFields: [
          { customFieldId: "cf-plano", value: "Básico", customField: { name: "plano", label: "Plano" } },
          { customFieldId: "cf-cpf", value: "123.456.789-00", customField: { name: "cpf", label: "CPF" } },
        ],
      },
    ]);
    (prisma.deal.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    const r = await searchV2CrmRecords({ query: "plano", contactId: "c1", readableKeys: ["contact.cf-plano", "contact.email"] });

    const c = r.contacts[0] as Record<string, unknown>;
    expect(c.customFields).toEqual([{ label: "Plano", value: "Básico" }]);
    expect(c.email).toBe("ana@x.com");
    expect(c).not.toHaveProperty("phone");
  });

  it("campo liberado pelo nome (não pelo id) também volta no negócio; o não liberado continua fora", async () => {
    (prisma.contact.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([{ id: "c1", name: "Ana", phone: null, email: null, customFields: [] }]);
    (prisma.deal.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "d1",
        title: "Cliente",
        status: "OPEN",
        value: null,
        stage: { id: "s1", name: "Qualificado" },
        customFields: [
          { customFieldId: "cf-111", value: "ana@empresa.com", customField: { name: "email_corporativo", label: "Email corporativo" } },
          { customFieldId: "cf-cpf", value: "123.456.789-00", customField: { name: "cpf", label: "CPF" } },
        ],
      },
    ]);
    const r = await searchV2CrmRecords({ query: "email", contactId: "c1", readableKeys: ["deal.email_corporativo"] });
    expect(r.deals[0].customFields).toEqual([{ label: "Email corporativo", value: "ana@empresa.com" }]);
  });
});

describe("searchV2Knowledge", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("passa a lista de documentos permitidos para a recuperação", async () => {
    (retrieveAgentKnowledge as ReturnType<typeof vi.fn>).mockResolvedValue({
      chunks: [{ docId: "doc-a", docTitle: "A", content: "trecho A", distance: 0.2 }],
      expired: [],
    });

    await searchV2Knowledge({
      agentId: "agent-1",
      apiKey: "key",
      query: "pergunta",
      allowedDocIds: ["doc-a"],
    });
    expect(retrieveAgentKnowledge).toHaveBeenCalledWith(
      "agent-1",
      "pergunta",
      "key",
      4,
      expect.any(Date),
      ["doc-a"],
    );
  });

  it("retorna vazio quando a lista permitida é explicitamente vazia", async () => {
    const result = await searchV2Knowledge({
      agentId: "agent-1",
      apiKey: "key",
      query: "pergunta",
      allowedDocIds: [],
    });
    expect(retrieveAgentKnowledge).toHaveBeenCalledWith(
      "agent-1",
      "pergunta",
      "key",
      4,
      expect.any(Date),
      [],
    );
    expect(result.chunks.length).toBe(0);
  });
});

describe("listV2MessageModels", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("filtra modelos pelos ids permitidos do tema", async () => {
    (retrieveRelevantMessageModels as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "m1", name: "Tutorial A", content: "conteúdo A", score: 5, media: [] },
      { id: "m2", name: "Tutorial B", content: "conteúdo B", score: 4, media: [] },
    ]);

    const result = await listV2MessageModels({ query: "tutorial", allowedIds: ["m2"], limit: 3 });
    expect(result.models.length).toBe(1);
    expect(result.models[0].id).toBe("m2");
  });
});

/** Palavras do nome que não distinguem produto (vocabulário de um tenant de cursos). */
const CRUZEIRO_IGNORE = [
  "curso", "cursos", "bacharelado", "licenciatura", "tecnologo", "tecnologico", "graduacao", "superior",
  "semipresencial", "presencial", "digital", "online", "semestres", "semestre", "plano", "planos", "basico",
  "completo", "especializacao", "segunda", "licenciado", "matricula", "inscricao",
];

describe("findV2ProductsNamedIn — produto citado pelo nome na mensagem", () => {
  beforeEach(() => vi.clearAllMocks());
  const catalog = [
    { id: "ped", name: "Pedagogia, Licenciatura", sku: null, type: "SERVICE", unit: "mês", price: 303.5, description: null, customValues: [], courseConfig: null },
    { id: "adm", name: "Administração, Bacharelado", sku: null, type: "SERVICE", unit: "mês", price: 173.5, description: null, customValues: [], courseConfig: null },
    { id: "let", name: "Letras, Licenciatura", sku: null, type: "SERVICE", unit: "mês", price: 200, description: null, customValues: [], courseConfig: null },
  ];
  const mockCatalog = () =>
    (prisma.product.findMany as ReturnType<typeof vi.fn>).mockImplementation(async (a: { where?: { id?: { in?: string[] } } }) =>
      a?.where?.id?.in ? catalog.filter((p) => a.where!.id!.in!.includes(p.id)) : catalog,
    );

  it("acha pela palavra distintiva do nome; grau e modalidade sozinhos não contam", async () => {
    mockCatalog();
    expect((await findV2ProductsNamedIn({ message: "quero Pedagogia", ignoreWords: CRUZEIRO_IGNORE })).map((p) => p.id)).toEqual(["ped"]);
    expect((await findV2ProductsNamedIn({ message: "quero Administração mas agora tô dirigindo", ignoreWords: CRUZEIRO_IGNORE })).map((p) => p.id)).toEqual(["adm"]);
    expect(await findV2ProductsNamedIn({ message: "quero uma licenciatura", ignoreWords: CRUZEIRO_IGNORE })).toEqual([]);
    expect(await findV2ProductsNamedIn({ message: "quanto fica?" })).toEqual([]);
  });

  it("sem vocabulário, toda palavra de 5+ letras do nome distingue: \"Bacharelado em X\" exige \"bacharelado\" na mensagem", async () => {
    const rows = [
      { id: "plano", name: "Plano Básico", sku: null, type: "SERVICE", unit: "mês", price: 50, description: null, customValues: [], courseConfig: null },
      { id: "bach", name: "Bacharelado em Física", sku: null, type: "SERVICE", unit: "mês", price: 90, description: null, customValues: [], courseConfig: null },
    ];
    (prisma.product.findMany as ReturnType<typeof vi.fn>).mockImplementation(async (a: { where?: { id?: { in?: string[] } } }) =>
      a?.where?.id?.in ? rows.filter((p) => a.where!.id!.in!.includes(p.id)) : rows,
    );
    expect((await findV2ProductsNamedIn({ message: "quero o plano básico" })).map((p) => p.id)).toEqual(["plano"]);
    expect(await findV2ProductsNamedIn({ message: "quero física" })).toEqual([]);
    expect((await findV2ProductsNamedIn({ message: "quero bacharelado em física" })).map((p) => p.id)).toEqual(["bach"]);
    // Com a palavra no vocabulário, "física" basta.
    expect((await findV2ProductsNamedIn({ message: "quero física", ignoreWords: ["bacharelado"] })).map((p) => p.id)).toEqual(["bach"]);
  });

  it("palavra ignorada com \"*\" casa o prefixo", async () => {
    const rows = [{ id: "x", name: "Direito Semestral", sku: null, type: "SERVICE", unit: "mês", price: 90, description: null, customValues: [], courseConfig: null }];
    (prisma.product.findMany as ReturnType<typeof vi.fn>).mockResolvedValue(rows);
    expect((await findV2ProductsNamedIn({ message: "quero direito", ignoreWords: ["semest*"] })).map((p) => p.id)).toEqual(["x"]);
    expect(await findV2ProductsNamedIn({ message: "quero direito" })).toEqual([]);
  });

  it("nome com mais palavras precisa de todas; o mais específico vence o contido nele", async () => {
    const more = [
      ...catalog,
      { id: "admp", name: "Administração Pública, Tecnólogo", sku: null, type: "SERVICE", unit: "mês", price: 150, description: null, customValues: [], courseConfig: null },
    ];
    (prisma.product.findMany as ReturnType<typeof vi.fn>).mockImplementation(async (a: { where?: { id?: { in?: string[] } } }) =>
      a?.where?.id?.in ? more.filter((p) => a.where!.id!.in!.includes(p.id)) : more,
    );
    expect((await findV2ProductsNamedIn({ message: "quero Administração", ignoreWords: CRUZEIRO_IGNORE })).map((p) => p.id)).toEqual(["adm"]);
    expect((await findV2ProductsNamedIn({ message: "quero Administração Pública", ignoreWords: CRUZEIRO_IGNORE })).map((p) => p.id)).toEqual(["admp"]);
  });

  it("vários produtos citados voltam todos; acima do teto é ambíguo e não volta nenhum", async () => {
    mockCatalog();
    expect((await findV2ProductsNamedIn({ message: "pedagogia ou letras?", ignoreWords: CRUZEIRO_IGNORE })).map((p) => p.id).sort()).toEqual(["let", "ped"]);
    expect(await findV2ProductsNamedIn({ message: "pedagogia, letras ou administração?", max: 2, ignoreWords: CRUZEIRO_IGNORE })).toEqual([]);
  });
});

describe("searchV2Products — nome igual primeiro", () => {
  beforeEach(() => vi.clearAllMocks());
  it("\"pedagogia\": o curso Pedagogia vem antes dos que só contêm a palavra (antes ficava fora do limite)", async () => {
    const mk = (id: string, name: string) => ({ id, name, sku: null, type: "SERVICE", unit: "mês", price: 100, description: null, customValues: [], courseConfig: null });
    (prisma.product.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      mk("d1", "DESIGN INSTRUCIONAL E PEDAGOGIA DO E-LEARNING"),
      mk("n1", "NEUROPSICOPEDAGOGIA"),
      mk("n2", "NEUROPSICOPEDAGOGIA"),
      mk("e1", "PEDAGOGIA EMPRESARIAL E EDUCACAO CORPORATIVA"),
      mk("e2", "PEDAGOGIA EMPRESARIAL E EDUCACAO CORPORATIVA"),
      mk("ps", "PSICOPEDAGOGIA"),
      mk("ped", "Pedagogia"),
    ]);
    const r = await searchV2Products({ query: "pedagogia", limit: 5 });
    expect(r.products[0].id).toBe("ped");
    // Palavra inteira no nome antes de quem só a contém.
    expect(r.products.slice(1, 4).map((p) => p.id)).toEqual(expect.arrayContaining(["d1", "e1", "e2"]));
  });
});

describe("Ciências Contábeis (conversa cmwwvovx90r98o7013oyk7h0i)", () => {
  beforeEach(() => vi.clearAllMocks());
  const mk = (id: string, name: string) => ({ id, name, sku: null, type: "PRODUCT", unit: "matrícula", price: 189.4, description: null, customValues: [], courseConfig: null });
  const catalog = [
    mk("cc2", "Ciências Contábeis 2.0"),
    mk("ccb", "Ciências Contábeis (P/ Bach Adm, Econ, Atuariais)"),
    mk("cc", "Ciências Contábeis"),
  ];

  it("a busca acha e põe o nome igual primeiro", async () => {
    (prisma.product.findMany as ReturnType<typeof vi.fn>).mockResolvedValue(catalog);
    const r = await searchV2Products({ query: "Ciências Contábeis", limit: 5 });
    expect(r.products[0].id).toBe("cc");
    expect(r.products.map((p) => p.id)).toEqual(expect.arrayContaining(["cc2", "ccb"]));
  });

  it("pelo nome na mensagem: \"2.0\" não atrapalha (as duas versões casam); a de Atuariais exige a palavra", async () => {
    (prisma.product.findMany as ReturnType<typeof vi.fn>).mockImplementation(async (a: { where?: { id?: { in?: string[] } } }) =>
      a?.where?.id?.in ? catalog.filter((p) => a.where!.id!.in!.includes(p.id)) : catalog,
    );
    expect((await findV2ProductsNamedIn({ message: "Ciências contábeis" })).map((p) => p.id).sort()).toEqual(["cc", "cc2"]);
  });
});

describe("searchV2Products — palavra curta do nome não casa dentro do termo", () => {
  beforeEach(() => vi.clearAllMocks());
  it("\"Gestão de Pessoas\" acha o MBA de Gestão Estratégica de Pessoas antes dos nomes com \" E \"", async () => {
    const mk = (id: string, name: string) => ({ id, name, sku: null, type: "PRODUCT", unit: "un", price: 100, description: null, customValues: [], courseConfig: null });
    (prisma.product.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      mk("a1", "ADMINISTRACAO E MARKETING"),
      mk("a2", "ARTE E EDUCACAO"),
      mk("a3", "CIENCIA E TECNOLOGIA"),
      mk("a4", "DIREITO E PROCESSO"),
      mk("a5", "ENGENHARIA E SEGURANCA"),
      mk("a6", "GESTAO DE PROJETOS"),
      mk("mba", "MBA EM GESTAO ESTRATEGICA DE PESSOAS"),
    ]);
    const r = await searchV2Products({ query: "Gestão de Pessoas", limit: 5 });
    expect(r.products[0].id).toBe("mba");
    expect(r.products.map((p) => p.id)).not.toContain("a2");
  });
});

describe("findV2ProductsNamedIn — palavra comum não casa produto", () => {
  beforeEach(() => vi.clearAllMocks());
  it("produto chamado \"teste\" não casa com \"[CPF de teste]\"", async () => {
    const rows = [{ id: "t", name: "teste", sku: null, type: "PRODUCT", unit: "un", price: 150, description: null, customValues: [], courseConfig: null }];
    (prisma.product.findMany as ReturnType<typeof vi.fn>).mockResolvedValue(rows);
    expect(await findV2ProductsNamedIn({ message: "segue meu [CPF de teste] e o formulário" })).toEqual([]);
  });
});
