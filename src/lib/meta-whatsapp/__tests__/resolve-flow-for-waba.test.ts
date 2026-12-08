import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MetaWhatsAppClient } from "../client";
import { __clearFlowForWabaCache, resolveFlowIdForClient } from "../resolve-flow-for-waba";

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
