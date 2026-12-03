/**
 * Importação de flows da Meta: paginação da Graph, várias WABAs e ID de
 * template (com botão de Flow) no lugar do ID do flow.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({
  prisma: {
    whatsappFlowDefinition: {
      findMany: vi.fn(async () => [{ id: "cuid1", shortId: "abc12345", metaFlowId: "F2" }]),
    },
  },
}));

import type { MetaWhatsAppClient } from "@/lib/meta-whatsapp/client";
import {
  extractFlowIdFromTemplateDefinition,
  listMetaFlowsForImport,
  resolveMetaFlowIdFromInput,
} from "@/services/whatsapp-flow-definitions";

function fakeClient(over: Partial<Record<string, unknown>>): MetaWhatsAppClient {
  return { configured: true, wabaId: "W1", ...over } as unknown as MetaWhatsAppClient;
}

describe("listMetaFlowsForImport", () => {
  beforeEach(() => vi.clearAllMocks());

  it("junta flows de WABAs diferentes, ignora WABA repetida e marca importados", async () => {
    const a = fakeClient({
      wabaId: "W1",
      listAllFlows: vi.fn(async () => ({ data: [{ id: "F1", name: "A", status: "PUBLISHED" }] })),
    });
    const dup = fakeClient({ wabaId: "W1", listAllFlows: vi.fn() });
    const b = fakeClient({
      wabaId: "W2",
      listAllFlows: vi.fn(async () => ({ data: [{ id: "F2", name: "B", status: "PUBLISHED" }] })),
    });
    const items = await listMetaFlowsForImport("org", [
      { channelId: "c1", channelName: "Num 1", client: a },
      { channelId: "c2", channelName: "Num 1 bis", client: dup },
      { channelId: "c3", channelName: "Num 2", client: b },
    ]);
    expect(items.map((i) => i.id)).toEqual(["F1", "F2"]);
    expect(dup.listAllFlows).not.toHaveBeenCalled();
    expect(items[1]).toMatchObject({ channelId: "c3", alreadyImported: true, crmFlowDefinitionId: "abc12345" });
  });

  it("uma WABA com erro não esconde as outras", async () => {
    const bad = fakeClient({ wabaId: "W1", listAllFlows: vi.fn(async () => { throw new Error("token"); }) });
    const ok = fakeClient({ wabaId: "W2", listAllFlows: vi.fn(async () => ({ data: [{ id: "F9", name: "X" }] })) });
    const items = await listMetaFlowsForImport("org", [
      { channelId: "c1", channelName: null, client: bad },
      { channelId: "c2", channelName: null, client: ok },
    ]);
    expect(items.map((i) => i.id)).toEqual(["F9"]);
  });
});

describe("resolveMetaFlowIdFromInput", () => {
  const template = {
    name: "flow1_grad",
    components: [
      { type: "BODY", text: "Preencha o formulário abaixo" },
      { type: "BUTTONS", buttons: [{ type: "FLOW", text: "Clique aqui", flow_id: "777" }] },
    ],
  };

  it("extrai flow_id do botão do template", () => {
    expect(extractFlowIdFromTemplateDefinition(template)).toBe("777");
    expect(extractFlowIdFromTemplateDefinition({ components: [] })).toBeNull();
  });

  it("aceita ID de flow direto", async () => {
    const c = fakeClient({ getFlowById: vi.fn(async () => ({ id: "5", status: "PUBLISHED" })) });
    await expect(resolveMetaFlowIdFromInput(c, "5")).resolves.toEqual({ flowId: "5", viaTemplate: false });
  });

  it("aceita ID de template e devolve o flow do botão", async () => {
    const c = fakeClient({
      getFlowById: vi.fn(async () => { throw new Error("(#100) nonexisting field"); }),
      getMessageTemplateByGraphId: vi.fn(async () => template),
    });
    await expect(resolveMetaFlowIdFromInput(c, "1033802062390246")).resolves.toEqual({
      flowId: "777",
      viaTemplate: true,
    });
  });

  it("template sem botão de Flow dá erro claro; ID desconhecido dá null", async () => {
    const noFlow = fakeClient({
      getFlowById: vi.fn(async () => { throw new Error("x"); }),
      getMessageTemplateByGraphId: vi.fn(async () => ({ name: "promo", components: [] })),
    });
    await expect(resolveMetaFlowIdFromInput(noFlow, "1")).rejects.toThrow(/promo.*botão de Flow/);
    const unknown = fakeClient({
      getFlowById: vi.fn(async () => { throw new Error("x"); }),
      getMessageTemplateByGraphId: vi.fn(async () => { throw new Error("y"); }),
    });
    await expect(resolveMetaFlowIdFromInput(unknown, "1")).resolves.toBeNull();
  });
});
