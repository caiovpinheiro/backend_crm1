/**
 * Etapa 1 / B1 — o `phoneNumberId` da Meta identifica a org no webhook
 * global. Canal de uma org não pode reivindicar o número de outra, nem na
 * criação nem trocando o `config` pelo PUT. Canal existente que NÃO troca de
 * número segue editável (compatibilidade com dados legados).
 */
import type { Channel } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Empresas destes testes não são "só credenciais próprias" (piloto).
vi.mock("@/lib/platform/platform-resources", async (orig) => ({
  ...(await orig<typeof import("@/lib/platform/platform-resources")>()),
  isOwnCredentialsOnly: vi.fn(async () => false),
  platformFallbackAllowed: vi.fn(async () => true),
}));

const h = vi.hoisted(() => ({
  orgId: "org-b",
  otherOrgChannel: null as null | { id: string },
  before: null as null | Record<string, unknown>,
  baseFindFirst: vi.fn(),
  baseCount: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  findUnique: vi.fn(),
}));

vi.mock("@/lib/request-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/request-context")>()),
  getOrgIdOrThrow: () => h.orgId,
}));
vi.mock("@/lib/prisma-base", () => ({
  prismaBase: { channel: { findFirst: h.baseFindFirst, count: h.baseCount } },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: { channel: { create: h.create, update: h.update, findUnique: h.findUnique } },
}));
vi.mock("@/lib/prisma-helpers", () => ({
  withOrgFromCtx: <T extends object>(d: T) => ({ ...d, organizationId: h.orgId }),
}));
vi.mock("@/lib/audit/log", () => ({ logAudit: vi.fn() }));
vi.mock("@/lib/cache", () => ({ cache: { del: vi.fn(), get: vi.fn(), set: vi.fn() } }));
vi.mock("@/lib/cache/keys", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cache/keys")>()),
  invalidateChannelLookups: vi.fn(),
}));
vi.mock("@/lib/cache/response-cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cache/response-cache")>()),
  bumpResponseFamilies: vi.fn(),
}));
vi.mock("@/lib/channels/config", () => ({
  encryptChannelConfig: (_p: unknown, c: unknown) => c,
  decryptChannelConfig: (_p: unknown, c: unknown) => c,
}));

import {
  assertMetaPhoneNumberIdAvailable,
  ChannelIdentityConflictError,
  ChannelQuotaError,
  createChannel,
  redactWebchatChannel,
  updateChannel,
  withWebchatDefaults,
} from "@/services/channels";

beforeEach(() => {
  vi.clearAllMocks();
  h.orgId = "org-b";
  h.otherOrgChannel = null;
  h.baseFindFirst.mockImplementation(async () => h.otherOrgChannel);
  h.baseCount.mockResolvedValue(0);
  h.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: "ch-new",
    ...data,
  }));
  h.findUnique.mockImplementation(async () => h.before);
  h.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: "ch-b",
    organizationId: h.orgId,
    status: "CONNECTED",
    ...data,
  }));
});

describe("assertMetaPhoneNumberIdAvailable", () => {
  it("consulta TODAS as outras orgs (prismaBase), excluindo a própria", async () => {
    await assertMetaPhoneNumberIdAvailable("pn-a");
    expect(h.baseFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId: { not: "org-b" },
          config: { path: ["phoneNumberId"], equals: "pn-a" },
        },
      }),
    );
  });

  it("lança conflito quando outra org já tem o número", async () => {
    h.otherOrgChannel = { id: "ch-a" };
    await expect(assertMetaPhoneNumberIdAvailable("pn-a")).rejects.toBeInstanceOf(
      ChannelIdentityConflictError,
    );
  });
});

describe("createChannel — número de outra org", () => {
  it("recusa e não grava", async () => {
    h.otherOrgChannel = { id: "ch-a" };
    await expect(
      createChannel({
        name: "Sequestro",
        type: "WHATSAPP",
        provider: "META_CLOUD_API",
        config: { phoneNumberId: "pn-a", accessToken: "x" },
      }),
    ).rejects.toBeInstanceOf(ChannelIdentityConflictError);
    expect(h.create).not.toHaveBeenCalled();
  });

  it("número livre: cria normalmente", async () => {
    const ch = await createChannel({
      name: "Meu",
      type: "WHATSAPP",
      provider: "META_CLOUD_API",
      config: { phoneNumberId: "pn-b", accessToken: "x" },
    });
    expect(ch.id).toBe("ch-new");
  });
});

describe("updateChannel (PUT) — troca de número", () => {
  it("trocar para o número de outra org é recusado", async () => {
    h.before = {
      id: "ch-b",
      organizationId: "org-b",
      provider: "META_CLOUD_API",
      status: "CONNECTED",
      config: { phoneNumberId: "pn-b" },
    };
    h.otherOrgChannel = { id: "ch-a" };
    await expect(
      updateChannel("ch-b", { config: { phoneNumberId: "pn-a" } }),
    ).rejects.toBeInstanceOf(ChannelIdentityConflictError);
    expect(h.update).not.toHaveBeenCalled();
  });

  it("sem trocar o número, edição segue mesmo com duplicata legada", async () => {
    h.before = {
      id: "ch-b",
      organizationId: "org-b",
      provider: "META_CLOUD_API",
      status: "CONNECTED",
      config: { phoneNumberId: "pn-dup", accessToken: "x" },
    };
    h.otherOrgChannel = { id: "ch-legado-outra-org" };
    await updateChannel("ch-b", { config: { phoneNumberId: "pn-dup", accessToken: "y" } });
    expect(h.baseFindFirst).not.toHaveBeenCalled();
    expect(h.update).toHaveBeenCalledTimes(1);
  });
});

describe("PIN de 2 etapas (twoStepPin) — Etapa 1", () => {
  const meta = {
    id: "ch-b",
    organizationId: "org-b",
    provider: "META_CLOUD_API" as const,
    config: { phoneNumberId: "pn-b", twoStepPin: "123456" },
  };

  it("não sai na resposta do canal (lista, POST/PUT)", async () => {
    expect(redactWebchatChannel(meta).config).toEqual({ phoneNumberId: "pn-b" });
    expect((await withWebchatDefaults(meta as unknown as Channel)).config).toEqual({ phoneNumberId: "pn-b" });
    // Não muta o registro original.
    expect(meta.config.twoStepPin).toBe("123456");
  });

  it("PUT com o config sem o PIN (como o painel o vê) preserva o gravado", async () => {
    h.before = { ...meta, status: "CONNECTED" };
    await updateChannel("ch-b", { config: { phoneNumberId: "pn-b", accessToken: "novo" } });
    const data = h.update.mock.calls[0][0].data as { config: Record<string, unknown> };
    expect(data.config).toMatchObject({ twoStepPin: "123456", accessToken: "novo" });
  });

  it("PUT que envia um PIN novo grava o novo", async () => {
    h.before = { ...meta, status: "CONNECTED" };
    await updateChannel("ch-b", { config: { phoneNumberId: "pn-b", twoStepPin: "654321" } });
    const data = h.update.mock.calls[0][0].data as { config: Record<string, unknown> };
    expect(data.config.twoStepPin).toBe("654321");
  });
});

describe("Instagram/Página — ids da Meta únicos entre orgs (Etapa 1.1)", () => {
  it("criar canal com pageId de outra org é recusado", async () => {
    h.otherOrgChannel = { id: "ch-a" };
    await expect(
      createChannel({
        name: "IG",
        type: "INSTAGRAM",
        provider: "META_CLOUD_API",
        config: { pageId: "page-a", instagramAccountId: "ig-a", accessToken: "x" },
      }),
    ).rejects.toBeInstanceOf(ChannelIdentityConflictError);
    expect(h.create).not.toHaveBeenCalled();
    const where = h.baseFindFirst.mock.calls[0][0].where;
    expect(where.organizationId).toEqual({ not: "org-b" });
    expect(where.type).toEqual({ in: ["INSTAGRAM", "FACEBOOK"] });
    expect(where.OR).toContainEqual({ config: { path: ["pageId"], equals: "page-a" } });
    expect(where.OR).toContainEqual({ config: { path: ["instagramUserId"], equals: "ig-a" } });
  });

  it("ids livres: cria normalmente", async () => {
    const ch = await createChannel({
      name: "IG",
      type: "INSTAGRAM",
      provider: "META_INSTAGRAM_LOGIN",
      config: { instagramUserId: "ig-b", accessToken: "x" },
    });
    expect(ch.id).toBe("ch-new");
  });

  it("editar sem trocar os ids não consulta (duplicata legada segue editável)", async () => {
    h.before = {
      id: "ch-b",
      organizationId: "org-b",
      provider: "META_CLOUD_API",
      type: "INSTAGRAM",
      status: "CONNECTED",
      config: { pageId: "page-dup" },
    };
    h.otherOrgChannel = { id: "ch-legado" };
    await updateChannel("ch-b", { config: { pageId: "page-dup", accessToken: "novo" } });
    expect(h.baseFindFirst).not.toHaveBeenCalled();
    expect(h.update).toHaveBeenCalledTimes(1);
  });

  it("editar para um id de outra org é recusado", async () => {
    h.before = {
      id: "ch-b",
      organizationId: "org-b",
      provider: "META_CLOUD_API",
      type: "INSTAGRAM",
      status: "CONNECTED",
      config: { pageId: "page-b" },
    };
    h.otherOrgChannel = { id: "ch-a" };
    await expect(updateChannel("ch-b", { config: { pageId: "page-a" } })).rejects.toBeInstanceOf(
      ChannelIdentityConflictError,
    );
    expect(h.update).not.toHaveBeenCalled();
  });
});

describe("Etapa 2.1 — teto técnico de canais por empresa", () => {
  afterEach(() => {
    delete process.env.MAX_CHANNELS_PER_ORG;
    delete process.env.MAX_BAILEYS_CHANNELS_PER_ORG;
  });

  it("abaixo do teto cria normalmente e conta só a própria empresa", async () => {
    h.baseCount.mockResolvedValue(99);
    await createChannel({ name: "W", type: "WHATSAPP", provider: "META_CLOUD_API", config: {} } as never);
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.baseCount).toHaveBeenCalledWith({ where: { organizationId: "org-b" } });
  });

  it("no teto total recusa e não grava", async () => {
    h.baseCount.mockResolvedValue(100);
    await expect(
      createChannel({ name: "W", type: "WHATSAPP", provider: "META_CLOUD_API", config: {} } as never),
    ).rejects.toBeInstanceOf(ChannelQuotaError);
    expect(h.create).not.toHaveBeenCalled();
  });

  it("Baileys tem teto próprio (padrão 20); 0 desliga", async () => {
    h.baseCount.mockImplementation(async ({ where }: { where: { provider?: string } }) =>
      where.provider === "BAILEYS_MD" ? 20 : 25,
    );
    const baileys = { name: "Q", type: "WHATSAPP", provider: "BAILEYS_MD", config: {} } as never;
    await expect(createChannel(baileys)).rejects.toBeInstanceOf(ChannelQuotaError);
    process.env.MAX_BAILEYS_CHANNELS_PER_ORG = "0";
    await createChannel(baileys);
    expect(h.create).toHaveBeenCalledTimes(1);
  });

  it("piloto (só credenciais próprias): Baileys recusado ao criar e ao trocar o provider", async () => {
    const { isOwnCredentialsOnly } = await import("@/lib/platform/platform-resources");
    vi.mocked(isOwnCredentialsOnly).mockResolvedValue(true);
    try {
      await expect(
        createChannel({ name: "Q", type: "WHATSAPP", provider: "BAILEYS_MD", config: {} } as never),
      ).rejects.toThrow(/QR não está disponível/);
      h.before = { id: "ch-b", organizationId: "org-b", provider: "META_CLOUD_API", type: "WHATSAPP", status: "CONNECTED", config: {} };
      await expect(updateChannel("ch-b", { provider: "BAILEYS_MD" })).rejects.toBeInstanceOf(ChannelQuotaError);
      expect(h.create).not.toHaveBeenCalled();
      expect(h.update).not.toHaveBeenCalled();
      // Cloud API segue liberada para o piloto.
      await createChannel({ name: "W", type: "WHATSAPP", provider: "META_CLOUD_API", config: {} } as never);
      expect(h.create).toHaveBeenCalledTimes(1);
    } finally {
      vi.mocked(isOwnCredentialsOnly).mockResolvedValue(false);
    }
  });

  it("erro de teto é tratado pelas rotas como os de identidade (status 409)", () => {
    const e = new ChannelQuotaError("x");
    expect(e).toBeInstanceOf(ChannelIdentityConflictError);
    expect(e.status).toBe(409);
  });
});
