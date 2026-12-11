/**
 * Trava de última milha no ponto de estrangulamento da Meta (`graphFetch`):
 * rajada de envios idênticos de bot chega ao provedor UMA vez; humano passa;
 * o retry interno de erro transiente não conta como segundo envio; envio que
 * falha de vez libera a chave. `fetch` simulado, nenhuma chamada real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ setting: null as string | null, breaker: vi.fn(async () => "below") }));
vi.mock("@/lib/prisma-base", () => ({
  prismaBase: { organizationSetting: { findFirst: vi.fn(async () => (h.setting === null ? null : { value: h.setting })) } },
}));
vi.mock("@/lib/outbound-guard-breaker", () => ({ registerOutboundBlock: h.breaker }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));

import { MetaWhatsAppClient } from "./client";
import { __resetOutboundGuardForTests, __setOutboundGuardStoreForTests, createMemoryGuardStore, isOutboundGuardBlockedError } from "@/lib/outbound-guard";
import { runWithContext } from "@/lib/request-context";
import { withOutboundGuardScope } from "@/lib/outbound-guard-scope";

const ok = () => new Response(JSON.stringify({ messages: [{ id: "wamid.ok" }] }), { status: 200, headers: { "content-type": "application/json" } });
const as = <T>(actor: "HUMAN" | "AI", fn: () => Promise<T>) =>
  runWithContext({ organizationId: "org-1", userId: "u", isSuperAdmin: false, actor: { type: actor } }, fn) as Promise<T>;

describe("MetaWhatsAppClient — trava de última milha", () => {
  const fetchMock = vi.fn();
  const client = new MetaWhatsAppClient("token", "phone-1", "waba-1");

  beforeEach(() => {
    vi.stubEnv("OUTBOUND_GUARD_DISABLED", "");
    h.setting = null;
    h.breaker.mockClear();
    __resetOutboundGuardForTests();
    __setOutboundGuardStoreForTests(createMemoryGuardStore());
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => ok());
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    __resetOutboundGuardForTests();
  });

  it("10 sendText idênticos em paralelo (bot): 1 chamada à Meta, 9 retidos", async () => {
    const rs = await Promise.allSettled(Array.from({ length: 10 }, () => as("AI", () => client.sendText("5511999999999", "Lembrete: seu horário é amanhã"))));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(rs.filter((r) => r.status === "rejected" && isOutboundGuardBlockedError(r.reason))).toHaveLength(9);
  });

  it("atendente humano: mesma mensagem 3x, 3 chamadas", async () => {
    for (let i = 0; i < 3; i++) await as("HUMAN", () => client.sendText("5511999999999", "ok"));
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("erro transiente com retry interno conta como UM envio", async () => {
    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ error: { message: "indisponível", code: 2 } }), { status: 503 }));
    await as("AI", () => client.sendText("5511999999999", "oi"));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("falha de vez libera a chave: a nova tentativa sai", async () => {
    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ error: { message: "número inválido", code: 131026 } }), { status: 400 }));
    await expect(as("AI", () => client.sendText("5511999999999", "oi"))).rejects.toBeDefined();
    await as("AI", () => client.sendText("5511999999999", "oi"));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("reação, leitura e \"digitando\" não passam pela trava", async () => {
    for (let i = 0; i < 8; i++) {
      await as("AI", () => client.markAsRead("wamid.in"));
      await as("AI", () => client.sendReaction("5511999999999", "wamid.in", "👍"));
    }
    expect(fetchMock).toHaveBeenCalledTimes(16);
  });

  describe("erro ambíguo da Meta (timeout/5xx/conexão caída)", () => {
    const timeout = () => Object.assign(new Error("timeout"), { name: "TimeoutError" });
    const send = () => as("AI", () => client.sendText("5511999999999", "oi"));

    it("timeout: a 2ª tentativa idêntica (retry da fila) é retida como duplicata, sem 2ª chamada à Meta", async () => {
      fetchMock.mockImplementationOnce(async () => { throw timeout(); });
      await expect(send()).rejects.toMatchObject({ name: "MetaGraphTimeoutError" });
      const second = await send().catch((e) => e);
      expect(isOutboundGuardBlockedError(second)).toBe(true);
      expect(second.reason).toBe("duplicate_unconfirmed");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("conexão caída e 5xx esgotado (retries internos) também mantêm a chave", async () => {
      fetchMock.mockImplementationOnce(async () => { throw new Error("ECONNRESET"); });
      await expect(send()).rejects.toBeDefined();
      expect(isOutboundGuardBlockedError(await send().catch((e) => e))).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    const fetchFailed = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code }) });

    it.each(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT", "CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID"])(
      "falha de conexão ANTES do envio (%s): libera a chave e a nova tentativa sai",
      async (code) => {
        fetchMock.mockImplementationOnce(async () => { throw fetchFailed(code); });
        await expect(send()).rejects.toMatchObject({ name: "MetaGraphNetworkError", causeCode: code });
        await send();
        expect(fetchMock).toHaveBeenCalledTimes(2);
      },
    );

    it.each(["ECONNRESET", "UND_ERR_SOCKET", "EPIPE"])("conexão caída DEPOIS do envio (%s): mantém a chave", async (code) => {
      fetchMock.mockImplementationOnce(async () => { throw fetchFailed(code); });
      await expect(send()).rejects.toMatchObject({ name: "MetaGraphNetworkError" });
      expect(isOutboundGuardBlockedError(await send().catch((e) => e))).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("rejeição crua sem cause.code (socket hang up): mantém a chave", async () => {
      fetchMock.mockImplementationOnce(async () => { throw new Error("socket hang up"); });
      await expect(send()).rejects.toBeDefined();
      expect(isOutboundGuardBlockedError(await send().catch((e) => e))).toBe(true);
    });

    it("500 sem confirmação mantém a chave", async () => {
      fetchMock.mockImplementationOnce(async () => new Response("{}", { status: 500 }));
      await expect(as("AI", () => client.sendText("5511888888888", "x"))).rejects.toBeDefined();
      await expect(as("AI", () => client.sendText("5511888888888", "x"))).rejects.toBeDefined();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("4xx definitivo com código claro: chave liberada, a nova tentativa sai", async () => {
      fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ error: { message: "número inválido", code: 131026 } }), { status: 400 }));
      await expect(send()).rejects.toBeDefined();
      await send();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("sucesso: igual a hoje (a repetição é retida como duplicata comum)", async () => {
      await send();
      const second = await send().catch((e) => e);
      expect(second.reason).toBe("duplicate");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("releaseOnAmbiguousError=true na org: comportamento antigo, timeout libera a chave", async () => {
      h.setting = JSON.stringify({ releaseOnAmbiguousError: true });
      fetchMock.mockImplementationOnce(async () => { throw timeout(); });
      await expect(send()).rejects.toBeDefined();
      await send();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    const tr = (status: number) => async () => new Response(JSON.stringify({ error: { message: "indisponível", code: 2 } }), { status });
    const definitive = async () => new Response(JSON.stringify({ error: { message: "número inválido", code: 131026 } }), { status: 400 });
    const mixedKey = () => as("AI", () => client.sendText("5511666666666", "misto"));

    it("erro misto: 502 e depois ENOTFOUND (pré-envio) mantém a chave", async () => {
      fetchMock.mockImplementationOnce(tr(502)).mockImplementationOnce(async () => { throw fetchFailed("ENOTFOUND"); });
      await expect(mixedKey()).rejects.toMatchObject({ name: "MetaGraphNetworkError" });
      expect((await mixedKey().catch((e) => e)).reason).toBe("duplicate_unconfirmed");
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("erro misto: 503 e depois 4xx definitivo mantém a chave", async () => {
      fetchMock.mockImplementationOnce(tr(503)).mockImplementationOnce(definitive);
      await expect(mixedKey()).rejects.toBeDefined();
      expect((await mixedKey().catch((e) => e)).reason).toBe("duplicate_unconfirmed");
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("campanha: erro ambíguo libera a chave por padrão (comportamento antigo)", async () => {
      const camp = () => withOutboundGuardScope({ origin: "campaign" }, () => send());
      fetchMock.mockImplementationOnce(async () => { throw timeout(); });
      await expect(camp()).rejects.toBeDefined();
      await camp();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("campanha com holdCampaignOnAmbiguousError=true: mantém a chave", async () => {
      h.setting = JSON.stringify({ holdCampaignOnAmbiguousError: true });
      const camp = () => withOutboundGuardScope({ origin: "campaign" }, () => send());
      fetchMock.mockImplementationOnce(async () => { throw timeout(); });
      await expect(camp()).rejects.toBeDefined();
      expect((await camp().catch((e) => e)).reason).toBe("duplicate_unconfirmed");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("fila meta-outbound (não campanha) segue retendo com a chave de campanha ligada ou desligada", async () => {
      fetchMock.mockImplementationOnce(async () => { throw timeout(); });
      await expect(withOutboundGuardScope({ origin: "ai" }, () => send())).rejects.toBeDefined();
      expect((await send().catch((e) => e)).reason).toBe("duplicate_unconfirmed");
    });

    it("disjuntor: retentativas de envio sem confirmação não contam como bloqueio", async () => {
      fetchMock.mockImplementationOnce(async () => { throw timeout(); });
      await expect(send()).rejects.toBeDefined();
      for (let i = 0; i < 30; i++) await send().catch(() => undefined);
      expect(h.breaker).not.toHaveBeenCalled();
      // duplicata comum (sucesso + repetição) continua contando
      await as("AI", () => client.sendText("5511777777777", "y"));
      await as("AI", () => client.sendText("5511777777777", "y")).catch(() => undefined);
      expect(h.breaker).toHaveBeenCalledTimes(1);
    });
  });
});
