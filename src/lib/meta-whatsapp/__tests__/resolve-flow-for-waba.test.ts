import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MetaWhatsAppClient } from "../client";
import { MetaGraphError } from "../client";
import {
  __clearFlowForWabaCache,
  resolveFlowIdForClient,
  sendFlowWithWabaFallback,
} from "../resolve-flow-for-waba";

vi.mock("../resolve-templates-client", () => ({
  listMetaTemplatesClients: vi.fn(async () => ({ ok: true, sources: [] })),
}));

type Flow = { id: string; name: string; status: string; categories?: string[] };

function fakeClient(wabaId: string, flows: Flow[]) {
  const c = {
    wabaId,
    templatesConfigured: true,
    listAllFlows: vi.fn(async () => ({ data: flows })),
    getFlowById: vi.fn(async (id: string) => flows.find((f) => f.id === id) ?? {}),
    downloadFlowJson: vi.fn(async () => ({ version: "6.0", screens: [] })),
    createFlow: vi.fn(async () => ({ id: "new-flow" })),
    publishFlow: vi.fn(async () => ({ success: true })),
  };
  return c as unknown as MetaWhatsAppClient & typeof c;
}

describe("resolveFlowIdForClient", () => {
  beforeEach(() => __clearFlowForWabaCache());

  it("mantém o ID quando o flow já existe na WABA do canal", async () => {
    const target = fakeClient("waba-a", [{ id: "f1", name: "inscricao", status: "PUBLISHED" }]);
    const listSources = vi.fn();
    await expect(
      resolveFlowIdForClient({ organizationId: "org", metaFlowId: "f1", target }, { listSources }),
    ).resolves.toBe("f1");
    expect(listSources).not.toHaveBeenCalled();
  });

  it("usa a cópia publicada com o mesmo nome na outra WABA", async () => {
    const source = fakeClient("waba-a", [{ id: "f1", name: "inscricao", status: "PUBLISHED" }]);
    const target = fakeClient("waba-b", [{ id: "f2", name: "inscricao", status: "PUBLISHED" }]);
    const id = await resolveFlowIdForClient(
      { organizationId: "org", metaFlowId: "f1", target },
      { listSources: async () => [target, source] },
    );
    expect(id).toBe("f2");
    expect(target.createFlow).not.toHaveBeenCalled();
  });

  it("copia e publica o flow quando a WABA do canal não tem", async () => {
    const source = fakeClient("waba-a", [{ id: "f1", name: "inscricao", status: "PUBLISHED" }]);
    const target = fakeClient("waba-b", []);
    const id = await resolveFlowIdForClient(
      { organizationId: "org", metaFlowId: "f1", target },
      { listSources: async () => [source] },
    );
    expect(id).toBe("new-flow");
    expect(target.createFlow).toHaveBeenCalledWith(
      expect.objectContaining({ name: "inscricao", publish: true }),
    );
    // cache: segunda chamada não consulta a Meta de novo
    const calls = target.listAllFlows.mock.calls.length;
    await resolveFlowIdForClient(
      { organizationId: "org", metaFlowId: "f1", target },
      { listSources: async () => [source] },
    );
    expect(target.listAllFlows).toHaveBeenCalledTimes(calls);
  });

  it("devolve o ID original quando nenhuma WABA da org tem o flow", async () => {
    const target = fakeClient("waba-b", []);
    await expect(
      resolveFlowIdForClient(
        { organizationId: "org", metaFlowId: "f1", target },
        { listSources: async () => [fakeClient("waba-c", [])] },
      ),
    ).resolves.toBe("f1");
  });
});

function metaError(code: number) {
  return new MetaGraphError({
    httpStatus: 400,
    path: "123/messages",
    payload: { message: `erro ${code}`, code },
  });
}

describe("sendFlowWithWabaFallback", () => {
  beforeEach(() => __clearFlowForWabaCache());

  it("envia com o ID salvo e não consulta a lista de flows quando a Meta aceita", async () => {
    // Flow importado do Meta não aparece em /{waba}/flows: não pode ser trocado.
    const target = fakeClient("waba-a", [{ id: "outro", name: "flow", status: "PUBLISHED" }]);
    const send = vi.fn(async (id: string) => ({ id }));
    const out = await sendFlowWithWabaFallback(
      { organizationId: "org", metaFlowId: "f1", target },
      send,
      { listSources: vi.fn() },
    );
    expect(out).toEqual({ result: { id: "f1" }, flowId: "f1" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(target.listAllFlows).not.toHaveBeenCalled();
  });

  it("com 131009 usa a cópia do flow na WABA do canal", async () => {
    const source = fakeClient("waba-a", [{ id: "f1", name: "inscricao", status: "PUBLISHED" }]);
    const target = fakeClient("waba-b", [{ id: "f2", name: "inscricao", status: "PUBLISHED" }]);
    const send = vi.fn(async (id: string) => {
      if (id === "f1") throw metaError(131009);
      return { id };
    });
    const out = await sendFlowWithWabaFallback(
      { organizationId: "org", metaFlowId: "f1", target },
      send,
      { listSources: async () => [source] },
    );
    expect(out.flowId).toBe("f2");
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("outros erros da Meta sobem sem tentar trocar o flow", async () => {
    const target = fakeClient("waba-b", []);
    const send = vi.fn(async () => {
      throw metaError(131047);
    });
    await expect(
      sendFlowWithWabaFallback({ organizationId: "org", metaFlowId: "f1", target }, send),
    ).rejects.toThrow("erro 131047");
    expect(target.listAllFlows).not.toHaveBeenCalled();
  });
});
