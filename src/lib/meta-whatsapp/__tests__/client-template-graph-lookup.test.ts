/**
 * `getMessageTemplateByGraphId`: opções de tentativas/timeout (caminho
 * síncrono de envio) e default preservado para os demais chamadores.
 * `fetch` é substituído; o único atraso real é o `timeoutMs` curto.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MetaGraphError, MetaGraphTimeoutError, MetaWhatsAppClient } from "@/lib/meta-whatsapp/client";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const ERR_503 = { error: { message: "Service unavailable", code: 2, type: "OAuthException" } };

describe("MetaWhatsAppClient.getMessageTemplateByGraphId", () => {
  const client = new MetaWhatsAppClient("tok", "pn1", "waba1");
  let savedEnv: string | undefined;

  beforeEach(() => {
    savedEnv = process.env.META_GRAPH_MAX_ATTEMPTS;
    delete process.env.META_GRAPH_MAX_ATTEMPTS;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    if (savedEnv === undefined) delete process.env.META_GRAPH_MAX_ATTEMPTS;
    else process.env.META_GRAPH_MAX_ATTEMPTS = savedEnv;
  });

  it("com timeoutMs, a Graph pendurada rejeita rápido com MetaGraphTimeoutError e faz 1 fetch", async () => {
    const fetchMock = vi.fn((_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init!.signal!;
        const abort = () => reject(signal.reason);
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort);
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const t0 = Date.now();
    await expect(client.getMessageTemplateByGraphId("123", { maxAttempts: 1, timeoutMs: 50 })).rejects.toBeInstanceOf(
      MetaGraphTimeoutError,
    );
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("503 com maxAttempts:1: um único fetch, sem retry", async () => {
    const fetchMock = vi.fn(async () => json(503, ERR_503));
    vi.stubGlobal("fetch", fetchMock);

    await expect(client.getMessageTemplateByGraphId("123", { maxAttempts: 1, timeoutMs: 4_000 })).rejects.toBeInstanceOf(
      MetaGraphError,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("sem opts o default é preservado: 503 é retentado e a 2ª tentativa vale", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(503, ERR_503))
      .mockResolvedValueOnce(json(200, { name: "t", components: [] }));
    vi.stubGlobal("fetch", fetchMock);

    const pending = client.getMessageTemplateByGraphId("123");
    await vi.advanceTimersByTimeAsync(2_000); // cobre o backoff (≤ 1 s)
    await expect(pending).resolves.toEqual({ name: "t", components: [] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("sem opts o fetch recebe um signal (timeout padrão da Graph)", async () => {
    const fetchMock = vi.fn(async () => json(200, { components: [] }));
    vi.stubGlobal("fetch", fetchMock);

    await client.getMessageTemplateByGraphId("123");
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });
});
