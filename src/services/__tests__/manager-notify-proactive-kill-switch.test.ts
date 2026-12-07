import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Kill switch (E0.1) no aviso aos gestores por template (#338). A rota só
 * aceita Bearer: o envio roda no escopo `api_external` e o cliente Meta real
 * relê a chave antes do POST /messages. Acionado → nenhum fetch; o resultado
 * marca `PROACTIVE_SENDS_STOPPED`. Sem chamada real (`fetch` simulado).
 */
const mocks = vi.hoisted(() => ({ value: null as string | null }));

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    organizationSetting: {
      findFirst: vi.fn(async () => (mocks.value === null ? null : { value: mocks.value, updatedAt: new Date() })),
    },
  },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    channel: {
      findFirst: vi.fn(async () => ({
        id: "ch-1",
        name: "Canal",
        status: "CONNECTED",
        config: { accessToken: "token", phoneNumberId: "phone-1", wabaId: "waba-1" },
      })),
    },
    user: {
      findMany: vi.fn(async () => [{ id: "u-1", name: "Gestor", role: "ADMIN", phone: "+5511999990001" }]),
    },
  },
}));
vi.mock("@/lib/logger", () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));

import { withProactiveSendScope } from "@/lib/proactive-send-guard";
import { runWithContext } from "@/lib/request-context";
import { notifyManagersByTemplate } from "@/services/manager-whatsapp-notify";

const input = {
  organizationId: "org-1",
  templateName: "aviso_gestor",
  languageCode: "pt_BR",
  variables: ["x"],
};

const viaBearer = <T>(fn: () => Promise<T>) =>
  runWithContext({ organizationId: "org-1", userId: "u-tech", isSuperAdmin: false }, () =>
    withProactiveSendScope("api_external", fn, "org-1"),
  ) as Promise<T>;

describe("notifyManagersByTemplate — kill switch de envio proativo", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    mocks.value = null;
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

  it("acionado: nenhuma chamada à Meta, destinatário failed com PROACTIVE_SENDS_STOPPED", async () => {
    mocks.value = "true";
    const res = await viaBearer(() => notifyManagersByTemplate(input));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(res.ok).toBe(false);
    expect(res.summary).toMatchObject({ sent: 0, failed: 1 });
    expect(res.results[0]).toMatchObject({ status: "failed", error: { code: "PROACTIVE_SENDS_STOPPED" } });
  });

  it("liberado: sai normalmente", async () => {
    const res = await viaBearer(() => notifyManagersByTemplate(input));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res.summary).toMatchObject({ sent: 1, failed: 0 });
  });
});
