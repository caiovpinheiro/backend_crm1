import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  agentFindFirst: vi.fn(),
  versionFindFirst: vi.fn(),
  versionCreate: vi.fn(),
  agentUpdate: vi.fn(),
  userUpdate: vi.fn(),
  lockedRows: vi.fn(),
  auditCreate: vi.fn(),
  auditFindMany: vi.fn(),
  draftUpdate: vi.fn(),
  rawQuery: vi.fn(),
}));

vi.mock("@/lib/prisma", () => {
  const tx = {
    $queryRawUnsafe: mocks.lockedRows,
    aIAgentConfigVersion: { findFirst: mocks.versionFindFirst, create: mocks.versionCreate },
    aIAgentConfig: { update: mocks.agentUpdate },
    aIAgentConfigAudit: { create: mocks.auditCreate, findMany: mocks.auditFindMany },
    user: { update: mocks.userUpdate },
  };
  return {
    prisma: {
      aIAgentConfig: { findFirst: mocks.agentFindFirst },
      aIAgentConfigVersion: { findFirst: mocks.versionFindFirst },
      aIAgentConfigAudit: { create: mocks.auditCreate, findMany: mocks.auditFindMany },
      $executeRawUnsafe: mocks.draftUpdate,
      $queryRawUnsafe: mocks.rawQuery,
      $transaction: async (cb: (t: unknown) => unknown) => cb(tx),
    },
  };
});

import {
  ActivationNeedsChannelError,
  ActivationNeedsPublishedVersionError,
  BreakGlassRequiredError,
  ConfigViaPutRefusedError,
  DraftChangedSinceValidationError,
  loadV2AgentPublishSnapshot,
  publishV2AgentVersion,
  restoreV2AgentVersionToDraft,
  updateV2Agent,
} from "../agents";

const audits = () => mocks.auditCreate.mock.calls.map((c) => c[0].data as { source: string; userId: string | null; diff: Array<{ field: string; before?: unknown; after?: unknown }> });

describe("publishV2AgentVersion", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.lockedRows.mockResolvedValue([{ simpleConfig: null, draftConfig: { name: "A", tone: "t" }, draftVersion: 7 }]);
    mocks.versionCreate.mockResolvedValue({});
    mocks.agentUpdate.mockResolvedValue({});
    mocks.auditCreate.mockResolvedValue({ id: "audit-1" });
    mocks.auditFindMany.mockResolvedValue([]);
  });

  it("a primeira publicação não liga o agente: ligar é decisão separada", async () => {
    mocks.versionFindFirst.mockResolvedValue(null);
    const r = await publishV2AgentVersion("ag", "org", "u");
    expect(r.versionNumber).toBe(1);
    expect("active" in mocks.agentUpdate.mock.calls[0][0].data).toBe(false);
  });

  it("publicar de novo não religa um agente desligado", async () => {
    mocks.versionFindFirst.mockResolvedValue({ versionNumber: 3 });
    const r = await publishV2AgentVersion("ag", "org", "u");
    expect(r.versionNumber).toBe(4);
    expect("active" in mocks.agentUpdate.mock.calls[0][0].data).toBe(false);
  });

  it("trava a linha do agente, da organização, antes de ler o rascunho", async () => {
    mocks.versionFindFirst.mockResolvedValue(null);
    await publishV2AgentVersion("ag", "org", "u");
    const [sql, id, org] = mocks.lockedRows.mock.calls[0];
    expect(sql).toMatch(/FOR UPDATE/);
    expect(sql).toMatch(/"organizationId" = \$2/);
    expect([id, org]).toEqual(["ag", "org"]);
  });

  it("toda publicação grava versão com autor e linha de trilha com autor, na mesma transação", async () => {
    mocks.versionFindFirst.mockResolvedValue({ versionNumber: 3 });
    await publishV2AgentVersion("ag", "org", "u-1", { comment: "ajuste" });
    expect(mocks.versionCreate.mock.calls[0][0].data).toMatchObject({ createdById: "u-1", versionNumber: 4, comment: "ajuste", organizationId: "org" });
    const rows = audits();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: "publish", userId: "u-1" });
    expect(rows[0].diff).toEqual(expect.arrayContaining([{ field: "versionNumber", before: 3, after: 4 }, { field: "draftVersion", after: 7 }]));
  });

  it("aceita o comentário como string (assinatura antiga)", async () => {
    mocks.versionFindFirst.mockResolvedValue(null);
    await publishV2AgentVersion("ag", "org", "u", "só comentário");
    expect(mocks.versionCreate.mock.calls[0][0].data.comment).toBe("só comentário");
  });

  it("rascunho que mudou depois da validação não é publicado", async () => {
    mocks.versionFindFirst.mockResolvedValue(null);
    await expect(publishV2AgentVersion("ag", "org", "u", { expectedDraftVersion: 6 })).rejects.toBeInstanceOf(DraftChangedSinceValidationError);
    expect(mocks.versionCreate).not.toHaveBeenCalled();
    expect(mocks.agentUpdate).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it("rascunho igual ao validado publica", async () => {
    mocks.versionFindFirst.mockResolvedValue(null);
    const r = await publishV2AgentVersion("ag", "org", "u", { expectedDraftVersion: 7 });
    expect(r.versionNumber).toBe(1);
  });

  it("agente de outra organização (linha não volta) não publica", async () => {
    mocks.lockedRows.mockResolvedValue([]);
    await expect(publishV2AgentVersion("ag", "org", "u")).rejects.toThrow("Agente não encontrado.");
    expect(mocks.versionCreate).not.toHaveBeenCalled();
  });

  it("quebra de vidro sem autorização vigente não publica", async () => {
    mocks.versionFindFirst.mockResolvedValue(null);
    await expect(publishV2AgentVersion("ag", "org", "u", { breakGlass: { flexibleCodes: ["destino_desligado"] } })).rejects.toBeInstanceOf(BreakGlassRequiredError);
    expect(mocks.versionCreate).not.toHaveBeenCalled();
  });

  it("quebra de vidro sem usuário não publica", async () => {
    await expect(publishV2AgentVersion("ag", "org", undefined, { breakGlass: { flexibleCodes: ["x"] } })).rejects.toBeInstanceOf(BreakGlassRequiredError);
    expect(mocks.versionCreate).not.toHaveBeenCalled();
  });

  it("quebra de vidro vigente: publica, grava o uso (consome) e a publicação com o id da autorização", async () => {
    const now = Date.now();
    mocks.auditFindMany.mockResolvedValue([
      { id: "grant-1", userId: "u", source: "break_glass_open", changedAt: new Date(now - 60_000), diff: [{ field: "expiresAt", after: new Date(now + 10 * 60_000).toISOString() }, { field: "reason", after: "cliente parado" }] },
    ]);
    mocks.versionFindFirst.mockResolvedValue({ versionNumber: 1 });
    const r = await publishV2AgentVersion("ag", "org", "u", { breakGlass: { flexibleCodes: ["destino_desligado"] } });
    expect(r.breakGlassGrantId).toBe("grant-1");
    const rows = audits();
    expect(rows.map((a) => a.source)).toEqual(["break_glass_used", "publish"]);
    expect(rows[0].diff).toEqual(expect.arrayContaining([{ field: "grantId", after: "grant-1" }, { field: "flexibleCodes", after: ["destino_desligado"] }]));
    expect(rows[1].diff).toEqual(expect.arrayContaining([{ field: "breakGlassGrantId", after: "grant-1" }]));
  });

  it("autorização já usada não vale para a segunda publicação", async () => {
    const now = Date.now();
    mocks.auditFindMany.mockResolvedValue([
      { id: "use-1", userId: "u", source: "break_glass_used", changedAt: new Date(now - 30_000), diff: [{ field: "grantId", after: "grant-1" }] },
      { id: "grant-1", userId: "u", source: "break_glass_open", changedAt: new Date(now - 60_000), diff: [{ field: "expiresAt", after: new Date(now + 10 * 60_000).toISOString() }] },
    ]);
    mocks.versionFindFirst.mockResolvedValue(null);
    await expect(publishV2AgentVersion("ag", "org", "u", { breakGlass: { flexibleCodes: ["x"] } })).rejects.toBeInstanceOf(BreakGlassRequiredError);
  });
});

describe("loadV2AgentPublishSnapshot", () => {
  beforeEach(() => vi.clearAllMocks());

  it("lê rascunho e contador juntos, filtrando pela organização", async () => {
    mocks.rawQuery.mockResolvedValue([{ draftConfig: { name: "R" }, simpleConfig: { name: "P" }, draftVersion: 4 }]);
    const s = await loadV2AgentPublishSnapshot("ag", "org");
    expect(s).toEqual({ raw: { name: "R" }, draftVersion: 4 });
    expect(mocks.rawQuery.mock.calls[0][1]).toBe("ag");
    expect(mocks.rawQuery.mock.calls[0][2]).toBe("org");
  });

  it("sem rascunho usa a publicada; sem linha devolve null", async () => {
    mocks.rawQuery.mockResolvedValueOnce([{ draftConfig: null, simpleConfig: { name: "P" }, draftVersion: null }]);
    expect(await loadV2AgentPublishSnapshot("ag", "org")).toEqual({ raw: { name: "P" }, draftVersion: 0 });
    mocks.rawQuery.mockResolvedValueOnce([]);
    expect(await loadV2AgentPublishSnapshot("ag", "org")).toBeNull();
  });
});

describe("PUT do agente (updateV2Agent)", () => {
  const stored = (over: Record<string, unknown>) => ({ userId: "u-ai", simpleConfig: { name: "A", tone: "t", channelIds: [] }, active: false, openaiApiKeyEnc: null, anthropicApiKeyEnc: null, user: { name: "A" }, ...over });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.agentUpdate.mockResolvedValue({ id: "ag", simpleConfig: { name: "A", tone: "t" } });
    mocks.auditCreate.mockResolvedValue({ id: "a" });
    mocks.versionFindFirst.mockResolvedValue({ versionNumber: 1 });
  });

  it("ligar agente nunca publicado é recusado, mesmo com confirmação: a configuração dele não tem versão", async () => {
    mocks.versionFindFirst.mockResolvedValue(null);
    mocks.agentFindFirst.mockResolvedValue(stored({ simpleConfig: { name: "A", tone: "t", channelIds: ["ch-1"] } }));
    await expect(updateV2Agent("ag", "org", { active: true, confirmAnyChannel: true })).rejects.toBeInstanceOf(ActivationNeedsPublishedVersionError);
    expect(mocks.agentUpdate).not.toHaveBeenCalled();
    expect(mocks.versionFindFirst.mock.calls[0][0].where).toEqual({ agentId: "ag", organizationId: "org" });
  });

  it("desligar ou renomear agente nunca publicado continua livre", async () => {
    mocks.versionFindFirst.mockResolvedValue(null);
    mocks.agentFindFirst.mockResolvedValue(stored({ active: true }));
    await updateV2Agent("ag", "org", { active: false, name: "Novo" });
    expect(mocks.agentUpdate).toHaveBeenCalledTimes(1);
  });

  it("recusa `config`: a publicada não muda por aqui", async () => {
    mocks.agentFindFirst.mockResolvedValue(stored({}));
    await expect(updateV2Agent("ag", "org", { config: { name: "X", tone: "t" } })).rejects.toBeInstanceOf(ConfigViaPutRefusedError);
    expect(mocks.agentUpdate).not.toHaveBeenCalled();
    expect(mocks.agentFindFirst).not.toHaveBeenCalled();
  });

  it("sem número na versão publicada, só liga com confirmação", async () => {
    mocks.agentFindFirst.mockResolvedValue(stored({}));
    await expect(updateV2Agent("ag", "org", { active: true })).rejects.toBeInstanceOf(ActivationNeedsChannelError);
    expect(mocks.agentUpdate).not.toHaveBeenCalled();

    await updateV2Agent("ag", "org", { active: true, confirmAnyChannel: true }, "u-1");
    expect(mocks.agentUpdate.mock.calls[0][0].data.active).toBe(true);
    const row = audits()[0];
    expect(row).toMatchObject({ source: "put", userId: "u-1" });
    expect(row.diff).toEqual([{ field: "active", before: false, after: true }, { field: "confirmAnyChannel", after: true }]);
  });

  it("com número escolhido liga direto; quem já está ligado, ou está desligando, não é barrado", async () => {
    mocks.agentFindFirst.mockResolvedValue(stored({ simpleConfig: { name: "A", tone: "t", channelIds: ["ch-1"] } }));
    await updateV2Agent("ag", "org", { active: true });
    mocks.agentFindFirst.mockResolvedValue(stored({ active: true }));
    await updateV2Agent("ag", "org", { active: true });
    mocks.agentFindFirst.mockResolvedValue(stored({ active: true }));
    await updateV2Agent("ag", "org", { active: false });
    expect(mocks.agentUpdate.mock.calls.map((c) => c[0].data.active)).toEqual([true, true, false]);
  });

  it("troca de nome grava a trilha com antes e depois; reenvio sem mudança não grava", async () => {
    mocks.agentFindFirst.mockResolvedValue(stored({ active: true }));
    await updateV2Agent("ag", "org", { name: "Bia", active: true }, "u-1");
    expect(audits()).toHaveLength(1);
    expect(audits()[0].diff).toEqual([{ field: "name", before: "A", after: "Bia" }]);

    mocks.auditCreate.mockClear();
    await updateV2Agent("ag", "org", { name: "A", active: true }, "u-1");
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it("chave trocada entra na trilha só como fato, nunca o valor", async () => {
    vi.stubEnv("ENCRYPTION_KEY", "teste-chave-de-criptografia-32-bytes!!");
    mocks.agentFindFirst.mockResolvedValue(stored({ active: true }));
    const key = `sk-${"a".repeat(48)}`;
    await updateV2Agent("ag", "org", { openaiApiKey: key }, "u-1");
    const row = audits()[0];
    expect(row.diff).toEqual([{ field: "openaiApiKey", after: "trocada" }]);
    expect(JSON.stringify(row)).not.toContain(key);
    vi.unstubAllEnvs();
  });
});

describe("restaurar versão", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auditCreate.mockResolvedValue({ id: "a" });
  });

  it("traz para o rascunho e grava a trilha com autor", async () => {
    mocks.versionFindFirst.mockResolvedValue({ config: { name: "A", tone: "t" } });
    mocks.agentFindFirst.mockResolvedValue({ id: "ag", draftConfig: null, simpleConfig: { name: "A", tone: "t" } });
    mocks.draftUpdate.mockResolvedValue(1);
    mocks.rawQuery.mockResolvedValue([{ draftVersion: 9 }]);
    await restoreV2AgentVersionToDraft("ag", "org", 2, "u-1");
    const row = audits()[0];
    expect(row).toMatchObject({ source: "restore", userId: "u-1" });
    expect(row.diff).toEqual([{ field: "restoredVersion", after: 2 }, { field: "draftVersion", after: 9 }]);
  });
});
