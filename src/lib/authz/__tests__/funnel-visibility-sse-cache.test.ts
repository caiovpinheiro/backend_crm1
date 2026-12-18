import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AuthzContext } from "@/lib/authz";

/**
 * Conferência de funil do SSE (`conversationBlockedByFunnel`): os dados da
 * conversa são lidos uma vez por processo e compartilhados entre as
 * conexões; a decisão continua por usuário. Motivo: numa ação em massa, cada
 * conexão restrita consultava o banco por evento e o pool da API esgotava.
 */

const mocks = vi.hoisted(() => ({
  findFirst: vi.fn(),
}));

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: { conversation: { findFirst: mocks.findFirst } },
}));

import {
  conversationBlockedByFunnel,
  resetConversationFunnelFactsCacheForTest,
} from "@/lib/authz/funnel-visibility";

function ctx(partial: Partial<AuthzContext> = {}): AuthzContext {
  return {
    userId: "u1",
    organizationId: "org1",
    isSuperAdmin: false,
    isAdmin: false,
    permissions: new Set(),
    stageView: null,
    stageDeny: new Set(),
    pipelineDeny: new Set(),
    stageEdit: null,
    fieldDenyView: new Set(),
    fieldDenyEdit: new Set(),
    sharedInbox: true,
    mediaAccess: true,
    seeTeam: false,
    seeUnassigned: false,
    ...partial,
  };
}

const conv = (assignedToId: string | null, deals: Array<[string, string]>) => ({
  assignedToId,
  contact: { deals: deals.map(([stageId, pipelineId]) => ({ stageId, stage: { pipelineId } })) },
});

// Acadêmico: vê só a etapa "aceite".
const academico = (userId: string) => ctx({ userId, stageView: new Set(["aceite"]) });

describe("conversationBlockedByFunnel — dados da conversa compartilhados no processo", () => {
  beforeEach(() => {
    resetConversationFunnelFactsCacheForTest();
    mocks.findFirst.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("várias conexões restritas, mesmo evento ao mesmo tempo: uma consulta só", async () => {
    let release: (v: unknown) => void = () => {};
    mocks.findFirst.mockReturnValueOnce(new Promise((r) => { release = r; }));
    const pending = Array.from({ length: 30 }, (_, i) =>
      conversationBlockedByFunnel("org1", "conv-1", academico(`u${i}`)),
    );
    release(conv(null, [["negociacao", "pipe-1"]]));
    const results = await Promise.all(pending);
    expect(results.every((b) => b === true)).toBe(true);
    expect(mocks.findFirst).toHaveBeenCalledTimes(1);
  });

  it("a decisão é por usuário: o responsável vê a conversa em etapa bloqueada, os outros não", async () => {
    mocks.findFirst.mockResolvedValue(conv("u-dono", [["negociacao", "pipe-1"]]));
    expect(await conversationBlockedByFunnel("org1", "conv-1", academico("u-dono"))).toBe(false);
    expect(await conversationBlockedByFunnel("org1", "conv-1", academico("u-outro"))).toBe(true);
    expect(mocks.findFirst).toHaveBeenCalledTimes(1);
  });

  it("usuário sem restrição de funil não consulta nada", async () => {
    expect(await conversationBlockedByFunnel("org1", "conv-1", ctx())).toBe(false);
    expect(await conversationBlockedByFunnel("org1", "conv-1", ctx({ isAdmin: true, stageView: new Set(["aceite"]) }))).toBe(false);
    expect(mocks.findFirst).not.toHaveBeenCalled();
  });

  it("vale por 15 s; depois relê (a conversa pode ter mudado de dono ou de etapa)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-18T14:00:00Z"));
    mocks.findFirst.mockResolvedValueOnce(conv(null, [["negociacao", "pipe-1"]]));
    expect(await conversationBlockedByFunnel("org1", "conv-1", academico("u1"))).toBe(true);
    vi.setSystemTime(new Date("2026-12-18T14:00:14Z"));
    expect(await conversationBlockedByFunnel("org1", "conv-1", academico("u1"))).toBe(true);
    expect(mocks.findFirst).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date("2026-12-18T14:00:16Z"));
    mocks.findFirst.mockResolvedValueOnce(conv(null, [["aceite", "pipe-1"]]));
    expect(await conversationBlockedByFunnel("org1", "conv-1", academico("u1"))).toBe(false);
    expect(mocks.findFirst).toHaveBeenCalledTimes(2);
  });

  it("erro na consulta não fica guardado: o próximo evento consulta de novo", async () => {
    mocks.findFirst.mockRejectedValueOnce(new Error("pool timeout"));
    await expect(conversationBlockedByFunnel("org1", "conv-1", academico("u1"))).rejects.toThrow("pool timeout");
    mocks.findFirst.mockResolvedValueOnce(conv(null, [["aceite", "pipe-1"]]));
    expect(await conversationBlockedByFunnel("org1", "conv-1", academico("u1"))).toBe(false);
    expect(mocks.findFirst).toHaveBeenCalledTimes(2);
  });

  it("a chave inclui a org: mesma conversa em outra org não reaproveita", async () => {
    mocks.findFirst.mockResolvedValue(conv(null, [["negociacao", "pipe-1"]]));
    await conversationBlockedByFunnel("org1", "conv-1", academico("u1"));
    await conversationBlockedByFunnel("org2", "conv-1", academico("u1"));
    expect(mocks.findFirst).toHaveBeenCalledTimes(2);
    expect(mocks.findFirst.mock.calls[1][0]).toMatchObject({ where: { id: "conv-1", organizationId: "org2" } });
  });

  it("contato sem negócio: visível", async () => {
    mocks.findFirst.mockResolvedValue(conv(null, []));
    expect(await conversationBlockedByFunnel("org1", "conv-1", academico("u1"))).toBe(false);
  });

  it("funil inteiro bloqueado esconde até do responsável", async () => {
    mocks.findFirst.mockResolvedValue(conv("u1", [["aceite", "pipe-x"]]));
    expect(await conversationBlockedByFunnel("org1", "conv-1", ctx({ userId: "u1", pipelineDeny: new Set(["pipe-x"]) }))).toBe(true);
  });
});
