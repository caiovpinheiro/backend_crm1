/**
 * Cobertura do provisionamento Meta Cloud (Embedded Signup + manual).
 * Mocka o `fetch` da Graph API e o repositorio `@/services/channels`
 * para validar: subscribed_apps ok/falha, register non-fatal e o config
 * persistido (embeddedSignup flag, businessAccountId).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  createChannel,
  updateChannel,
  getChannelById,
  findMetaCloudChannelByPhoneNumberId,
  assertMetaPhoneNumberIdAvailable,
  ChannelIdentityConflictError,
} = vi.hoisted(() => {
  class ChannelIdentityConflictError extends Error {
    readonly status = 409;
  }
  return {
    createChannel: vi.fn(),
    updateChannel: vi.fn(),
    getChannelById: vi.fn(),
    findMetaCloudChannelByPhoneNumberId: vi.fn(),
    assertMetaPhoneNumberIdAvailable: vi.fn(),
    ChannelIdentityConflictError,
  };
});

vi.mock("@/services/channels", () => ({
  createChannel,
  updateChannel,
  getChannelById,
  findMetaCloudChannelByPhoneNumberId,
  assertMetaPhoneNumberIdAvailable,
  ChannelIdentityConflictError,
}));

type FetchResp = { ok: boolean; json: () => Promise<unknown> };

/** Roteador de fetch por trecho de URL para simular a Graph API. */
function routeFetch(map: Record<string, FetchResp>) {
  return vi.fn(async (input: unknown) => {
    const url = String(input);
    for (const [needle, resp] of Object.entries(map)) {
      if (url.includes(needle)) return resp as unknown as Response;
    }
    // Padrão: a WABA autorizada contém o número dos testes (pn-1).
    if (url.includes("/phone_numbers")) {
      return { ok: true, json: async () => ({ data: [{ id: "pn-1" }] }) } as unknown as Response;
    }
    return { ok: true, json: async () => ({}) } as unknown as Response;
  });
}

const ok = (body: unknown = { success: true }): FetchResp => ({
  ok: true,
  json: async () => body,
});
const fail = (body: unknown = { error: { message: "boom" } }): FetchResp => ({
  ok: false,
  json: async () => body,
});

describe("provisionMetaCloudChannel", () => {
  beforeEach(() => {
    createChannel.mockReset();
    updateChannel.mockReset();
    getChannelById.mockReset();
    findMetaCloudChannelByPhoneNumberId.mockReset();
    findMetaCloudChannelByPhoneNumberId.mockResolvedValue(null);
    assertMetaPhoneNumberIdAvailable.mockReset();
    assertMetaPhoneNumberIdAvailable.mockResolvedValue(undefined);
    createChannel.mockResolvedValue({ id: "ch-1", provider: "META_CLOUD_API" });
    updateChannel.mockResolvedValue({
      id: "ch-1",
      provider: "META_CLOUD_API",
      status: "CONNECTED",
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("cria canal com subscribed_apps ok, register ok e config correto", async () => {
    vi.stubGlobal(
      "fetch",
      routeFetch({
        "/subscribed_apps": ok(),
        "/register": ok(),
        "?fields=display_phone_number": ok({
          display_phone_number: "+55 11 90000-0000",
          verified_name: "Empresa X",
        }),
      }),
    );

    const { provisionMetaCloudChannel } = await import(
      "@/services/channels-meta-provision"
    );
    const result = await provisionMetaCloudChannel({
      accessToken: "tok",
      phoneNumberId: "pn-1",
      wabaId: "waba-1",
      name: "Meu WhatsApp",
      embeddedSignup: true,
    });

    expect(result.created).toBe(true);
    expect(result.webhookSubscribed).toBe(true);
    expect(result.phoneRegistered).toBe(true);
    expect(result.displayPhone).toBe("+55 11 90000-0000");
    expect(result.verifiedName).toBe("Empresa X");

    expect(createChannel).toHaveBeenCalledTimes(1);
    const createArg = createChannel.mock.calls[0][0] as {
      provider: string;
      config: Record<string, unknown>;
    };
    expect(createArg.provider).toBe("META_CLOUD_API");
    expect(createArg.config.businessAccountId).toBe("waba-1");
    expect(createArg.config.phoneNumberId).toBe("pn-1");
    expect(createArg.config.embeddedSignup).toBe(true);
    // Canais ES nao gravam appSecret proprio.
    expect(createArg.config.appSecret).toBeUndefined();
  });

  it("lanca erro quando subscribed_apps falha (webhook nao assinado)", async () => {
    vi.stubGlobal(
      "fetch",
      routeFetch({ "/subscribed_apps": fail() }),
    );

    const { provisionMetaCloudChannel, MetaProvisionError } = await import(
      "@/services/channels-meta-provision"
    );
    await expect(
      provisionMetaCloudChannel({
        accessToken: "tok",
        phoneNumberId: "pn-1",
        wabaId: "waba-1",
      }),
    ).rejects.toBeInstanceOf(MetaProvisionError);
    expect(createChannel).not.toHaveBeenCalled();
  });

  it("register non-fatal: canal criado mesmo com /register falhando", async () => {
    vi.stubGlobal(
      "fetch",
      routeFetch({
        "/subscribed_apps": ok(),
        "/register": fail({ error: { message: "already registered" } }),
        "?fields=display_phone_number": ok({ display_phone_number: "+1" }),
      }),
    );

    const { provisionMetaCloudChannel } = await import(
      "@/services/channels-meta-provision"
    );
    const result = await provisionMetaCloudChannel({
      accessToken: "tok",
      phoneNumberId: "pn-1",
      wabaId: "waba-1",
    });

    expect(result.created).toBe(true);
    expect(result.webhookSubscribed).toBe(true);
    expect(result.phoneRegistered).toBe(false);
  });

  it("não altera o canal quando o número já está conectado", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    findMetaCloudChannelByPhoneNumberId.mockResolvedValue({ id: "ch-existing" });

    const { provisionMetaCloudChannel, MetaProvisionError } = await import(
      "@/services/channels-meta-provision"
    );
    await expect(
      provisionMetaCloudChannel({
        accessToken: "tok",
        phoneNumberId: "pn-1",
        wabaId: "waba-1",
        embeddedSignup: true,
      }),
    ).rejects.toBeInstanceOf(MetaProvisionError);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(createChannel).not.toHaveBeenCalled();
    expect(updateChannel).not.toHaveBeenCalled();
  });

  it("reconecta só o canal pedido quando o número é dele", async () => {
    vi.stubGlobal(
      "fetch",
      routeFetch({
        "/subscribed_apps": ok(),
        "/register": ok(),
        "?fields=display_phone_number": ok({ display_phone_number: "+55" }),
      }),
    );
    findMetaCloudChannelByPhoneNumberId.mockResolvedValue({ id: "ch-existing" });
    getChannelById.mockResolvedValue({ id: "ch-existing" });
    updateChannel.mockResolvedValue({ id: "ch-existing", status: "CONNECTED" });

    const { provisionMetaCloudChannel } = await import(
      "@/services/channels-meta-provision"
    );
    const result = await provisionMetaCloudChannel({
      accessToken: "tok",
      phoneNumberId: "pn-1",
      wabaId: "waba-1",
      channelId: "ch-existing",
      embeddedSignup: true,
    });

    expect(result.created).toBe(false);
    expect(createChannel).not.toHaveBeenCalled();
    expect(updateChannel).toHaveBeenCalledWith(
      "ch-existing",
      expect.objectContaining({ status: "CONNECTED" }),
    );
  });

  it("recusa gravar o mesmo número em outro canal sem chamar a Meta", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    findMetaCloudChannelByPhoneNumberId.mockResolvedValue({ id: "ch-other" });
    getChannelById.mockResolvedValue({ id: "ch-pre" });

    const { provisionMetaCloudChannel, MetaProvisionError } = await import(
      "@/services/channels-meta-provision"
    );
    await expect(
      provisionMetaCloudChannel({
        accessToken: "tok",
        phoneNumberId: "pn-1",
        wabaId: "waba-1",
        channelId: "ch-pre",
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(createChannel).not.toHaveBeenCalled();
    expect(updateChannel).not.toHaveBeenCalled();
    expect(MetaProvisionError).toBeTruthy();
  });

  it("rejeita quando faltam credenciais obrigatorias", async () => {
    const { provisionMetaCloudChannel, MetaProvisionError } = await import(
      "@/services/channels-meta-provision"
    );
    await expect(
      provisionMetaCloudChannel({
        accessToken: "",
        phoneNumberId: "pn",
        wabaId: "waba",
      }),
    ).rejects.toBeInstanceOf(MetaProvisionError);
  });
});

describe("provisionMetaCloudChannel — isolamento do número (Etapa 1 / B1)", () => {
  beforeEach(() => {
    createChannel.mockReset();
    updateChannel.mockReset();
    getChannelById.mockReset();
    findMetaCloudChannelByPhoneNumberId.mockReset();
    findMetaCloudChannelByPhoneNumberId.mockResolvedValue(null);
    assertMetaPhoneNumberIdAvailable.mockReset();
    assertMetaPhoneNumberIdAvailable.mockResolvedValue(undefined);
    createChannel.mockResolvedValue({ id: "ch-1", provider: "META_CLOUD_API" });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("recusa número que não está na WABA autorizada (id trocado no navegador)", async () => {
    const fetchMock = routeFetch({
      "/phone_numbers": ok({ data: [{ id: "pn-do-atacante" }] }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const { provisionMetaCloudChannel, MetaProvisionError } = await import(
      "@/services/channels-meta-provision"
    );
    const err = await provisionMetaCloudChannel({
      accessToken: "tok-atacante",
      phoneNumberId: "pn-da-vitima",
      wabaId: "waba-atacante",
    }).catch((e) => e);
    expect(err).toBeInstanceOf(MetaProvisionError);
    expect(err.status).toBe(400);
    expect(createChannel).not.toHaveBeenCalled();
    // Nenhum efeito na Meta antes da recusa.
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes("/subscribed_apps"))).toBe(false);
    expect(urls.some((u) => u.includes("/register"))).toBe(false);
  });

  it("falha fechado quando o token não enxerga a WABA", async () => {
    vi.stubGlobal("fetch", routeFetch({ "/phone_numbers": fail() }));
    const { provisionMetaCloudChannel, MetaProvisionError } = await import(
      "@/services/channels-meta-provision"
    );
    const err = await provisionMetaCloudChannel({
      accessToken: "tok",
      phoneNumberId: "pn-1",
      wabaId: "waba-alheia",
    }).catch((e) => e);
    expect(err).toBeInstanceOf(MetaProvisionError);
    expect(createChannel).not.toHaveBeenCalled();
  });

  it("segue a paginação da Graph até achar o número", async () => {
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.includes("/phone_numbers") || url.includes("page=2")) {
          calls++;
          return (calls === 1
            ? ok({ data: [{ id: "outro" }], paging: { next: "https://graph.facebook.com/v21.0/next?page=2" } })
            : ok({ data: [{ id: "pn-1" }] })) as unknown as Response;
        }
        return ok() as unknown as Response;
      }),
    );
    const { provisionMetaCloudChannel } = await import("@/services/channels-meta-provision");
    const res = await provisionMetaCloudChannel({ accessToken: "tok", phoneNumberId: "pn-1", wabaId: "w" });
    expect(res.created).toBe(true);
    expect(calls).toBe(2);
  });

  it("número já usado por outra organização → 409, sem efeito na Meta", async () => {
    assertMetaPhoneNumberIdAvailable.mockRejectedValue(new ChannelIdentityConflictError("em uso"));
    const fetchMock = routeFetch({});
    vi.stubGlobal("fetch", fetchMock);
    const { provisionMetaCloudChannel, MetaProvisionError } = await import(
      "@/services/channels-meta-provision"
    );
    const err = await provisionMetaCloudChannel({
      accessToken: "tok",
      phoneNumberId: "pn-1",
      wabaId: "waba-1",
    }).catch((e) => e);
    expect(err).toBeInstanceOf(MetaProvisionError);
    expect(err.status).toBe(409);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(createChannel).not.toHaveBeenCalled();
  });
});
