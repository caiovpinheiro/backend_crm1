import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Envio de formulário em rascunho (`whatsapp.flows.allowDraftSend`): chave
 * desligada = só publicados, como sempre; ligada = rascunho que já está na
 * Meta sai com `mode: "draft"` e a resposta casa pelo mesmo caminho.
 * Publicação grava o id da Meta antes de publicar; vínculo de rascunho
 * existente. Sem banco nem Meta reais.
 */
const mocks = vi.hoisted(() => ({
  setting: null as string | null,
  flowFindFirst: vi.fn(),
  flowFindMany: vi.fn(),
  flowUpdate: vi.fn(),
  screenFindMany: vi.fn(async (..._a: unknown[]): Promise<unknown[]> => []),
  txFlowUpdate: vi.fn(),
}));

vi.mock("@/lib/org-settings", () => ({
  getOrgSetting: vi.fn(async () => mocks.setting),
  getOrgSettingFor: vi.fn(async () => mocks.setting),
  coerceOrgBool: (value: unknown, def: boolean) =>
    value === "true" ? true : value === "false" ? false : def,
}));

vi.mock("@/lib/meta-whatsapp/ensure-hidden-at", () => ({
  ensureWhatsappFlowHiddenAtColumn: vi.fn(async () => {}),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    whatsappFlowDefinition: {
      findFirst: (...a: unknown[]) => mocks.flowFindFirst(...a),
      findMany: (...a: unknown[]) => mocks.flowFindMany(...a),
      update: (...a: unknown[]) => mocks.flowUpdate(...a),
    },
    message: { findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []) },
    whatsappFlowScreen: { findMany: (...a: unknown[]) => mocks.screenFindMany(...a) },
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
      fn({
        whatsappFlowScreen: { deleteMany: vi.fn(), create: vi.fn(async () => ({ id: "s" })) },
        whatsappFlowField: { create: vi.fn(async () => ({ id: "f" })) },
        whatsappFlowFieldMapping: { create: vi.fn(), upsert: vi.fn(), deleteMany: vi.fn() },
        whatsappFlowDefinition: { update: (...a: unknown[]) => mocks.txFlowUpdate(...a) },
      }),
    ),
  },
}));

import { MetaWhatsAppClient } from "@/lib/meta-whatsapp/client";
import { sendFlowWithWabaFallback } from "@/lib/meta-whatsapp/resolve-flow-for-waba";
import {
  FlowLinkError,
  getPublishedFlowForSend,
  linkFlowDefinitionToMeta,
  listPublishedFlowDefinitions,
  flowStructureSignature,
  publishFlowDefinition,
  replaceFlowDefinitionDraft,
  resolveFlowDefinitionForInbound,
} from "@/services/whatsapp-flow-definitions";

const draftDef = {
  id: "def-1",
  shortId: "abc123",
  name: "Cadastro",
  status: "DRAFT",
  flowCategory: "LEAD_GENERATION",
  metaFlowId: null as string | null,
  screens: [
    {
      title: "Tela 1",
      fields: [
        { fieldKey: "nome", label: "Nome", fieldType: "TEXT", required: true, options: [], mapping: null },
      ],
    },
  ],
};

function whereAllowsDraft(where: unknown): boolean {
  return JSON.stringify(where).includes('"DRAFT"');
}

beforeEach(() => {
  mocks.setting = null;
  mocks.flowFindFirst.mockReset();
  mocks.flowFindMany.mockReset();
  mocks.flowUpdate.mockReset();
  mocks.flowUpdate.mockResolvedValue({});
  mocks.txFlowUpdate.mockReset();
});

describe("getPublishedFlowForSend / listPublishedFlowDefinitions", () => {
  it("chave desligada: só publicados, sem `mode`", async () => {
    mocks.flowFindFirst.mockResolvedValue({ id: "def-1", name: "Cadastro", metaFlowId: "m-1", status: "PUBLISHED" });
    const flow = await getPublishedFlowForSend("def-1");
    expect(flow).toEqual({ id: "def-1", name: "Cadastro", metaFlowId: "m-1" });
    expect(whereAllowsDraft(mocks.flowFindFirst.mock.calls[0][0])).toBe(false);

    mocks.flowFindMany.mockResolvedValue([]);
    await listPublishedFlowDefinitions();
    expect(whereAllowsDraft(mocks.flowFindMany.mock.calls[0][0])).toBe(false);
  });

  it("chave ligada: rascunho com id da Meta sai com mode draft; publicado continua sem", async () => {
    mocks.setting = "true";
    mocks.flowFindFirst.mockResolvedValueOnce({ id: "def-1", name: "Cadastro", metaFlowId: "m-1", status: "DRAFT" });
    expect(await getPublishedFlowForSend("def-1")).toEqual({
      id: "def-1",
      name: "Cadastro",
      metaFlowId: "m-1",
      mode: "draft",
    });
    const where = mocks.flowFindFirst.mock.calls[0][0].where;
    expect(JSON.stringify(where)).toContain('"metaFlowId":{"not":null}');

    mocks.flowFindFirst.mockResolvedValueOnce({ id: "def-2", name: "Outro", metaFlowId: "m-2", status: "PUBLISHED" });
    expect(await getPublishedFlowForSend("def-2")).not.toHaveProperty("mode");
  });

  it("rascunho sem id da Meta não é enviável", async () => {
    mocks.setting = "true";
    mocks.flowFindFirst.mockResolvedValue({ id: "def-1", name: "Cadastro", metaFlowId: null, status: "DRAFT" });
    expect(await getPublishedFlowForSend("def-1")).toBeNull();
  });
});

describe("resolveFlowDefinitionForInbound", () => {
  const params = { organizationId: "org-1", conversationId: "conv-1", responseKeys: ["nome"] };

  it("chave desligada: só publicados no conjunto", async () => {
    mocks.flowFindMany.mockResolvedValue([]);
    expect(await resolveFlowDefinitionForInbound(params)).toBeNull();
    expect(whereAllowsDraft(mocks.flowFindMany.mock.calls[0][0])).toBe(false);
  });

  it("chave ligada: a resposta do rascunho casa pelos campos, como a do publicado", async () => {
    mocks.setting = "true";
    mocks.flowFindMany.mockImplementation(async (args: unknown) =>
      whereAllowsDraft(args) ? [{ ...draftDef, metaFlowId: "m-1" }] : [],
    );
    const found = await resolveFlowDefinitionForInbound(params);
    expect(found?.id).toBe("def-1");
  });
});

describe("publishFlowDefinition", () => {
  type MetaFns = "createFlow" | "publishFlow" | "getFlowById" | "updateFlowJson";
  const client = (over: Partial<Record<MetaFns, ReturnType<typeof vi.fn>>>) => {
    const c = {
      createFlow: vi.fn(async () => ({ id: "m-new", success: true })),
      publishFlow: vi.fn(async () => ({ success: true })),
      getFlowById: vi.fn(async () => ({ id: "m-old", status: "DRAFT", validation_errors: [] })),
      updateFlowJson: vi.fn(async () => ({ success: true, validation_errors: [] })),
      ...over,
    };
    return c as unknown as MetaWhatsAppClient & typeof c;
  };
  const statuses = () => mocks.flowUpdate.mock.calls.map((c) => c[0].data?.status).filter(Boolean);

  it("cria sem publicar, grava o id e depois publica", async () => {
    mocks.flowFindFirst.mockResolvedValue(draftDef);
    const c = client({});
    const out = await publishFlowDefinition("def-1", c);
    expect(out.metaFlowId).toBe("m-new");
    expect(c.createFlow).toHaveBeenCalledWith(
      expect.objectContaining({ publish: false }),
      expect.objectContaining({ timeoutMs: expect.any(Number) }),
    );
    expect(mocks.flowUpdate.mock.calls[0][0].data).toMatchObject({ metaFlowId: "m-new" });
    expect(mocks.flowUpdate.mock.calls[0][0].data).not.toHaveProperty("status");
    expect(mocks.flowUpdate.mock.calls[1][0].data).toMatchObject({ status: "PUBLISHED" });
  });

  it("prazo total: create + publish nunca passam de 50 s somados", async () => {
    mocks.flowFindFirst.mockResolvedValue(draftDef);
    const c = client({});
    await publishFlowDefinition("def-1", c);
    const createMs = c.createFlow.mock.calls[0][1].timeoutMs as number;
    const publishMs = c.publishFlow.mock.calls[0][1].timeoutMs as number;
    expect(createMs + publishMs).toBeLessThanOrEqual(50_000);
  });

  it("publicação recusada: id fica gravado, definição continua rascunho", async () => {
    mocks.flowFindFirst.mockResolvedValue(draftDef);
    const c = client({ publishFlow: vi.fn(async () => { throw new Error("não publica"); }) });
    await expect(publishFlowDefinition("def-1", c)).rejects.toMatchObject({
      message: "não publica",
      metaFlowId: "m-new",
    });
    expect(c.getFlowById).toHaveBeenCalled(); // conferiu antes de desistir
    expect(statuses()).toEqual([]);
    expect(mocks.flowUpdate.mock.calls[0][0].data).toMatchObject({ metaFlowId: "m-new" });
  });

  it("publicação sem resposta (tempo esgotado), mas a Meta já publicou: marca PUBLISHED", async () => {
    mocks.flowFindFirst.mockResolvedValue(draftDef);
    const c = client({
      publishFlow: vi.fn(async () => { throw new Error("timeout"); }),
      getFlowById: vi.fn(async () => ({ id: "m-new", status: "PUBLISHED" })),
    });
    await expect(publishFlowDefinition("def-1", c)).resolves.toMatchObject({ metaFlowId: "m-new" });
    expect(statuses()).toEqual(["PUBLISHED"]);
  });

  it("Flow JSON com erro na criação: id gravado, sem tentar publicar", async () => {
    mocks.flowFindFirst.mockResolvedValue(draftDef);
    const c = client({ createFlow: vi.fn(async () => ({ id: "m-new", validation_errors: [{ error: "x" }] })) });
    await expect(publishFlowDefinition("def-1", c)).rejects.toMatchObject({ metaFlowId: "m-new" });
    expect(c.publishFlow).not.toHaveBeenCalled();
    expect(mocks.flowUpdate.mock.calls[0][0].data).toMatchObject({ metaFlowId: "m-new" });
  });

  it("sem tempo para publicar: para com o id gravado e pede nova tentativa", async () => {
    mocks.flowFindFirst.mockResolvedValue(draftDef);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // A criação leva 47 s dos 50 s: não sobra o mínimo para publicar.
      const c = client({
        createFlow: vi.fn(async () => {
          vi.setSystemTime(Date.now() + 47_000);
          return { id: "m-new", success: true };
        }),
      });
      await expect(publishFlowDefinition("def-1", c)).rejects.toMatchObject({ metaFlowId: "m-new" });
      expect(c.publishFlow).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
    expect(mocks.flowUpdate.mock.calls[0][0].data).toMatchObject({ metaFlowId: "m-new" });
  });

  describe("nova tentativa (rascunho com id na Meta)", () => {
    const savedDraft = { ...draftDef, metaFlowId: "m-old", metaJsonVersion: "7.0" };

    it("já publicado na Meta: só marca, sem criar, subir nem publicar", async () => {
      mocks.flowFindFirst.mockResolvedValue(savedDraft);
      const c = client({ getFlowById: vi.fn(async () => ({ id: "m-old", status: "PUBLISHED" })) });
      expect((await publishFlowDefinition("def-1", c)).metaFlowId).toBe("m-old");
      expect(c.createFlow).not.toHaveBeenCalled();
      expect(c.updateFlowJson).not.toHaveBeenCalled();
      expect(c.publishFlow).not.toHaveBeenCalled();
      expect(statuses()).toEqual(["PUBLISHED"]);
    });

    it("Meta acusa erro no JSON: sobe as telas atuais do CRM e publica o mesmo flow", async () => {
      mocks.flowFindFirst.mockResolvedValue(savedDraft);
      const c = client({
        getFlowById: vi.fn(async () => ({ id: "m-old", status: "DRAFT", validation_errors: [{ error: "x" }] })),
      });
      await publishFlowDefinition("def-1", c);
      expect(c.createFlow).not.toHaveBeenCalled();
      expect(c.updateFlowJson).toHaveBeenCalledWith("m-old", expect.stringContaining('"screens"'), expect.anything());
      expect(String(c.updateFlowJson.mock.calls[0][1])).toContain("Nome");
      expect(c.publishFlow).toHaveBeenCalledWith("m-old", expect.anything());
      expect(statuses()).toEqual(["PUBLISHED"]);
    });

    it("estrutura mudada no CRM (metaJsonVersion nulo): sobe antes de publicar", async () => {
      mocks.flowFindFirst.mockResolvedValue({ ...savedDraft, metaJsonVersion: null });
      const c = client({});
      await publishFlowDefinition("def-1", c);
      expect(c.updateFlowJson).toHaveBeenCalledTimes(1);
      expect(mocks.flowUpdate.mock.calls[0][0].data).toMatchObject({ metaJsonVersion: expect.any(String) });
      expect(c.publishFlow.mock.invocationCallOrder[0]).toBeGreaterThan(c.updateFlowJson.mock.invocationCallOrder[0]);
    });

    it("telas novas ainda com erro: não publica, continua rascunho", async () => {
      mocks.flowFindFirst.mockResolvedValue({ ...savedDraft, metaJsonVersion: null });
      const c = client({ updateFlowJson: vi.fn(async () => ({ success: true, validation_errors: [{ error: "y" }] })) });
      await expect(publishFlowDefinition("def-1", c)).rejects.toMatchObject({
        metaFlowId: "m-old",
        validationErrors: [{ error: "y" }],
      });
      expect(c.publishFlow).not.toHaveBeenCalled();
      expect(statuses()).toEqual([]);
    });

    it("sem erro e sem mudança no CRM: publica como está, sem sobrescrever o JSON da Meta", async () => {
      mocks.flowFindFirst.mockResolvedValue(savedDraft);
      const c = client({});
      await publishFlowDefinition("def-1", c);
      expect(c.updateFlowJson).not.toHaveBeenCalled();
      expect(c.publishFlow).toHaveBeenCalledWith("m-old", expect.anything());
    });
  });
});

describe("replaceFlowDefinitionDraft — rascunho já na Meta", () => {
  const input = (label: string) => ({
    name: "Cadastro",
    screens: [{ title: "Tela 1", fields: [{ fieldKey: "nome", label, fieldType: "TEXT", required: true, options: [] }] }],
  });

  it("estrutura mudada é gravada e marcada para subir; só mapeamento não marca", async () => {
    mocks.flowFindFirst.mockResolvedValue({ id: "def-1", status: "DRAFT", metaFlowId: "m-1", flowCategory: "LEAD_GENERATION" });
    mocks.screenFindMany.mockResolvedValue([
      { title: "Tela 1", fields: [{ fieldKey: "nome", label: "Nome", fieldType: "TEXT", required: true, options: [] }] },
    ]);

    await replaceFlowDefinitionDraft("def-1", input("Nome completo"));
    expect(mocks.txFlowUpdate.mock.calls[0][0].data).toMatchObject({ metaJsonVersion: null, name: "Cadastro" });

    mocks.txFlowUpdate.mockClear();
    await replaceFlowDefinitionDraft("def-1", input("Nome"));
    expect(mocks.txFlowUpdate.mock.calls[0][0].data).not.toHaveProperty("metaJsonVersion");
  });

  it("assinatura ignora espaços e formato das opções", () => {
    expect(
      flowStructureSignature([{ title: " T ", fields: [{ fieldKey: "a", label: "A ", options: "x\ny" }] }]),
    ).toBe(flowStructureSignature([{ title: "T", fields: [{ fieldKey: "a", label: "A", fieldType: "TEXT", required: false, options: ["x", "y"] }] }]));
  });
});

describe("linkFlowDefinitionToMeta", () => {
  const metaClient = (status: string) =>
    ({
      getFlowById: vi.fn(async () => ({ id: "m-1", status })),
      downloadFlowJson: vi.fn(async () => ({ version: "6.0", screens: [] })),
    }) as unknown as MetaWhatsAppClient;

  it("liga o rascunho da Meta e mantém DRAFT", async () => {
    mocks.flowFindFirst
      .mockResolvedValueOnce({ id: "def-1", shortId: "abc123", status: "DRAFT", metaFlowId: null }) // definição
      .mockResolvedValueOnce(null) // id da Meta livre
      .mockResolvedValueOnce({ ...draftDef, metaFlowId: "m-1" }); // sync
    const out = await linkFlowDefinitionToMeta("org-1", "abc123", "m-1", metaClient("DRAFT"));
    expect(out).toEqual({ id: "abc123", linked: true });
    expect(mocks.flowUpdate.mock.calls[0][0].data).toMatchObject({ metaFlowId: "m-1" });
    expect(mocks.flowUpdate.mock.calls.some((c) => c[0].data?.status === "PUBLISHED")).toBe(false);
  });

  it("id da Meta já usado por outro formulário → 409", async () => {
    mocks.flowFindFirst
      .mockResolvedValueOnce({ id: "def-1", shortId: "abc123", status: "DRAFT", metaFlowId: null })
      .mockResolvedValueOnce({ id: "def-2" });
    await expect(linkFlowDefinitionToMeta("org-1", "abc123", "m-1", metaClient("DRAFT"))).rejects.toMatchObject({
      status: 409,
    });
    expect(mocks.flowUpdate).not.toHaveBeenCalled();
  });

  it("formulário já ligado a outro id → 409; mesmo id → sem mudança", async () => {
    mocks.flowFindFirst.mockResolvedValueOnce({ id: "def-1", shortId: null, status: "DRAFT", metaFlowId: "m-9" });
    await expect(linkFlowDefinitionToMeta("org-1", "def-1", "m-1", metaClient("DRAFT"))).rejects.toBeInstanceOf(
      FlowLinkError,
    );
    mocks.flowFindFirst.mockResolvedValueOnce({ id: "def-1", shortId: null, status: "DRAFT", metaFlowId: "m-1" });
    expect(await linkFlowDefinitionToMeta("org-1", "def-1", "m-1", metaClient("DRAFT"))).toEqual({
      id: "def-1",
      linked: false,
    });
    expect(mocks.flowUpdate).not.toHaveBeenCalled();
  });

  it("falha ao ler as telas na Meta desfaz o vínculo", async () => {
    mocks.flowFindFirst
      .mockResolvedValueOnce({ id: "def-1", shortId: null, status: "DRAFT", metaFlowId: null })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...draftDef, metaFlowId: "m-1" });
    const c = {
      getFlowById: vi.fn(async () => ({ id: "m-1", status: "DRAFT" })),
      downloadFlowJson: vi.fn(async () => { throw new Error("sem asset"); }),
    } as unknown as MetaWhatsAppClient;
    await expect(linkFlowDefinitionToMeta("org-1", "def-1", "m-1", c)).rejects.toThrow("sem asset");
    expect(mocks.flowUpdate.mock.calls.at(-1)?.[0].data).toEqual({ metaFlowId: null });
  });
});

describe("envio com mode draft", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify({ messages: [{ id: "wamid.ok" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  const sentParameters = () => {
    const body = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    return body.interactive.action.parameters as Record<string, unknown>;
  };

  it("mode draft vai nos parâmetros do flow; publicado não leva mode", async () => {
    const c = new MetaWhatsAppClient("token", "phone-1", "waba-1");
    await c.sendInteractiveFlow("5511999999999", "corpo", { flowId: "m-1", flowCta: "Abrir", flowToken: "t", mode: "draft" });
    expect(sentParameters()).toMatchObject({ mode: "draft", flow_id: "m-1" });
    fetchMock.mockClear();
    await c.sendInteractiveFlow("5511999999999", "corpo", { flowId: "m-1", flowCta: "Abrir", flowToken: "t" });
    expect(sentParameters()).not.toHaveProperty("mode");
  });

  it("rascunho não procura cópia em outra WABA (o clone publicaria)", async () => {
    const target = { listAllFlows: vi.fn(), createFlow: vi.fn() } as unknown as MetaWhatsAppClient;
    const err = Object.assign(new Error("invalid flow"), { code: 131009 });
    const send = vi.fn(async () => { throw err; });
    await expect(
      sendFlowWithWabaFallback({ organizationId: "org-1", metaFlowId: "m-1", target, draft: true }, send),
    ).rejects.toBe(err);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
