import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Kill switch de envio proativo (E0.1) no ponto de estrangulamento da Meta:
 * `graphFetch` relê a chave antes de cada tentativa de POST /messages, só
 * dentro de escopo proativo. Nenhuma chamada real: `fetch` simulado.
 */
const mocks = vi.hoisted(() => ({ value: null as string | null, reads: 0 }));

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    organizationSetting: {
      findFirst: vi.fn(async () => {
        mocks.reads++;
        return mocks.value === null ? null : { value: mocks.value };
      }),
    },
  },
}));

import { isGraphMessageSend, MetaWhatsAppClient } from "./client";
import { withProactiveSendScope } from "@/lib/proactive-send-guard";
import { runWithContext } from "@/lib/request-context";

const okResponse = () =>
  new Response(JSON.stringify({ messages: [{ id: "wamid.ok" }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const inOrg = <T>(fn: () => Promise<T>) =>
  runWithContext({ organizationId: "org-1", userId: "system", isSuperAdmin: false }, fn) as Promise<T>;

describe("MetaWhatsAppClient — kill switch de envio proativo", () => {
  const fetchMock = vi.fn();
  const client = new MetaWhatsAppClient("token", "phone-1", "waba-1");

  beforeEach(() => {
    mocks.value = null;
    mocks.reads = 0;
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => okResponse());
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("reativo (sem escopo): sai mesmo acionado, sem ler a chave", async () => {
    mocks.value = "true";
    await inOrg(() => client.sendText("5511999999999", "oi"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mocks.reads).toBe(0);
  });

  it("proativo acionado: nenhuma chamada à Meta (texto, modelo, mídia, interativo, fluxo)", async () => {
    mocks.value = "true";
    const calls: Array<() => Promise<unknown>> = [
      () => client.sendText("5511999999999", "oi"),
      () => client.sendTemplate("5511999999999", "tpl", "pt_BR"),
      () => client.sendMediaById("5511999999999", "media-1", "image"),
      () => client.sendInteractiveButtons("5511999999999", "corpo", [{ id: "a", title: "A" }]),
      () => client.sendInteractiveFlow("5511999999999", "corpo", { flowId: "f", flowCta: "Abrir", flowToken: "t", flowAction: "navigate" }),
    ];
    for (const call of calls) {
      const err = await inOrg(() => withProactiveSendScope("campaign", call)).catch((e) => e);
      expect(err).toMatchObject({ code: "PROACTIVE_SENDS_STOPPED", origin: "campaign" });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("proativo liberado: sai normalmente", async () => {
    const res = await inOrg(() => withProactiveSendScope("campaign", () => client.sendText("5511999999999", "oi")));
    expect(res).toMatchObject({ messages: [{ id: "wamid.ok" }] });
    expect(mocks.reads).toBe(1);
  });

  it("confirmação de leitura e \"digitando…\" não são mensagem: não passam pela guarda", async () => {
    mocks.value = "true";
    await inOrg(() => withProactiveSendScope("agenda", () => client.markAsRead("wamid.in")));
    await inOrg(() => withProactiveSendScope("agenda", () => client.sendTypingIndicator("wamid.in")));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mocks.reads).toBe(0);
  });

  it("retentativa: acionado entre a 1ª tentativa (503) e a 2ª, a 2ª não sai", async () => {
    fetchMock.mockImplementationOnce(async () => {
      mocks.value = "true"; // operador aciona enquanto a Meta devolve erro transitório
      return new Response(JSON.stringify({ error: { message: "unavailable", code: 2 } }), {
        status: 503,
        headers: { "content-type": "application/json" },
      });
    });
    const err = await inOrg(() => withProactiveSendScope("automation", () => client.sendText("5511999999999", "oi"))).catch((e) => e);
    expect(err).toMatchObject({ code: "PROACTIVE_SENDS_STOPPED" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // 1ª tentativa liberada; antes da 2ª, chave acionada (+2 leituras: validade em horas e teto de atraso opcional).
    expect(mocks.reads).toBe(4);
  });
});

describe("MetaWhatsAppClient — sem organização no último passo", () => {
  const fetchMock = vi.fn(async () => okResponse());
  beforeEach(() => {
    mocks.reads = 0;
    mocks.value = null;
    fetchMock.mockClear();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("escopo proativo sem org (nem no escopo nem no contexto): retido como no_org, sem chamar a Meta", async () => {
    const client = new MetaWhatsAppClient("token", "phone-1", "waba-1");
    const err = await withProactiveSendScope("automation", () => client.sendText("5511999999999", "oi")).catch((e) => e);
    expect(err).toMatchObject({ code: "PROACTIVE_SENDS_STOPPED", reason: "no_org" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("org explícita no escopo vale sem contexto de requisição (consumidor de fila)", async () => {
    const client = new MetaWhatsAppClient("token", "phone-1", "waba-1");
    await withProactiveSendScope("campaign", () => client.sendText("5511999999999", "oi"), "org-1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("isGraphMessageSend", () => {
  it("POST em /messages com conteúdo; GET, outra rota ou status=read não", () => {
    expect(isGraphMessageSend("p1/messages", { method: "POST", body: '{"type":"text"}' })).toBe(true);
    expect(isGraphMessageSend("p1/messages", { method: "GET" })).toBe(false);
    expect(isGraphMessageSend("p1/calls", { method: "POST", body: "{}" })).toBe(false);
    expect(isGraphMessageSend("p1/message_templates", { method: "POST", body: "{}" })).toBe(false);
    expect(isGraphMessageSend("p1/messages", { method: "POST", body: '{"messaging_product":"whatsapp","status":"read"}' })).toBe(false);
  });
});
