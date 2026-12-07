/**
 * Resposta de WhatsApp Flow com DocumentPicker: baixa as mídias e grava no
 * custom field de negócio (DOCUMENT = JSON com url/nome/mime para o preview).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { upsert, resolveDef } = vi.hoisted(() => ({
  upsert: vi.fn(async (_args: unknown) => ({})),
  resolveDef: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    deal: { findFirst: vi.fn(async () => ({ id: "d1" })) },
    dealCustomFieldValue: { findUnique: vi.fn(async () => null), upsert },
  },
}));
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: (d: unknown) => d }));
vi.mock("@/services/custom-field-filled-trigger", () => ({ notifyCustomFieldsFilled: vi.fn() }));
vi.mock("@/services/auto-deals", () => ({ ensureOpenDealForContact: vi.fn() }));
vi.mock("@/services/deals", () => ({ createDealEvent: vi.fn(), reopenDeal: vi.fn() }));

const field = (fieldType: string, cfType: string) => ({
  id: "f1",
  fieldKey: "notas_enem",
  label: "Anexar notas do ENEM",
  fieldType,
  required: true,
  mapping: {
    targetKind: "CUSTOM_FIELD" as const,
    nativeKey: null,
    customFieldId: "cf1",
    customField: { id: "cf1", name: "enem_foto", type: cfType, entity: "deal" },
  },
});
vi.mock("@/services/whatsapp-flow-definitions", () => ({
  resolveFlowDefinitionForInbound: (...a: unknown[]) => resolveDef(...a),
}));

import {
  applyWhatsappFlowResponseToContact,
  extractFlowMediaItems,
} from "@/services/whatsapp-flow-response";

const payload = {
  notas_enem: [
    { id: "m1", file_name: "boletim.pdf", mime_type: "application/pdf", sha256: "x" },
    { id: "m2", file_name: "print.jpg", mime_type: "image/jpeg", sha256: "y" },
  ],
};

const run = (resolveMedia?: (m: { id: string }) => Promise<string | null>) =>
  applyWhatsappFlowResponseToContact({
    contactId: "c1",
    conversationId: "conv1",
    organizationId: "o1",
    flowPayload: payload,
    resolveMedia,
  });

describe("extractFlowMediaItems", () => {
  it("lê lista de mídias (objeto ou JSON string) e ignora texto", () => {
    expect(extractFlowMediaItems(payload.notas_enem)).toEqual([
      { id: "m1", mimeType: "application/pdf", fileName: "boletim.pdf" },
      { id: "m2", mimeType: "image/jpeg", fileName: "print.jpg" },
    ]);
    expect(extractFlowMediaItems(JSON.stringify(payload.notas_enem))).toHaveLength(2);
    expect(extractFlowMediaItems("João")).toBeNull();
    expect(extractFlowMediaItems([{ id: "1" }])).toBeNull();
  });
});

describe("applyWhatsappFlowResponseToContact com arquivo", () => {
  beforeEach(() => vi.clearAllMocks());

  it("custom field DOCUMENT recebe [{url,name,mimeType}]", async () => {
    resolveDef.mockResolvedValue({ id: "flow1", screens: [{ fields: [field("DOCUMENT", "DOCUMENT")] }] });
    const r = await run(async (m) => `/uploads/o1/${m.id}`);
    expect(r.invalid).toEqual([]);
    const value = (upsert.mock.calls[0] as unknown as [{ update: { value: string } }])[0].update.value;
    expect(JSON.parse(value)).toEqual([
      { url: "/uploads/o1/m1", name: "boletim.pdf", mimeType: "application/pdf" },
      { url: "/uploads/o1/m2", name: "print.jpg", mimeType: "image/jpeg" },
    ]);
  });

  it("custom field de texto/URL recebe só as URLs", async () => {
    resolveDef.mockResolvedValue({ id: "flow1", screens: [{ fields: [field("DOCUMENT", "URL")] }] });
    await run(async (m) => `/u/${m.id}`);
    const value = (upsert.mock.calls[0] as unknown as [{ update: { value: string } }])[0].update.value;
    expect(value).toBe("/u/m1, /u/m2");
  });

  it("falha no download vira `invalid` e não grava", async () => {
    resolveDef.mockResolvedValue({ id: "flow1", screens: [{ fields: [field("DOCUMENT", "DOCUMENT")] }] });
    const r = await run(async () => null);
    expect(upsert).not.toHaveBeenCalled();
    expect(r.invalid[0]?.fieldKey).toBe("notas_enem");
  });
});
