/**
 * Invalidação do board: escrita automática agrupa em 15 s, ação de pessoa é
 * imediata — inclusive nas funções que servem aos dois casos
 * (`assignDealOwner`, `syncBoardsAfterDealChanges`).
 *
 * O cache e as versões são os de verdade (em memória); só o banco é falso.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  delete process.env.REDIS_URL;
  process.env.CRM_SKIP_BACKGROUND_SERVERS = "1";
  const deal = {
    findUnique: vi.fn().mockResolvedValue({ ownerId: "u-antes", contactId: null }),
    update: vi.fn().mockResolvedValue({
      id: "d1",
      contactId: null,
      ownerId: "u1",
      stage: { pipelineId: "p1" },
    }),
    findMany: vi.fn().mockResolvedValue([]),
  };
  return {
    deal,
    published: vi.fn(),
    /** Primeira consulta do motor: registra o escopo e interrompe. */
    probe: vi.fn(),
  };
});

vi.mock("@/lib/prisma", () => ({
  prisma: { deal: h.deal, $transaction: async (fn: (tx: unknown) => unknown) => fn({ deal: h.deal }) },
}));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: {} }));
vi.mock("@/lib/sse-bus", () => ({ sseBus: { publish: h.published } }));
vi.mock("@/services/automation-triggers", () => ({ fireTrigger: vi.fn() }));
vi.mock("@/services/organization-widgets", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  hasOrganizationWidget: async () => h.probe(),
}));

import {
  noteBoardCardWrite,
  resetBoardCardWritesForTests,
} from "@/lib/board-card-writes";
import { isGroupedBoardWrite, withGroupedBoardWrites } from "@/lib/board-write-grouping";
import { resetCoalesceForTests } from "@/lib/cache/coalesce";
import { readBoardVersions } from "@/lib/cache/keys";
import { resetCacheVersionsForTests } from "@/lib/cache/versions";
import { runWithActor, runWithContext, type ContextActorType } from "@/lib/request-context";
import { assignDealOwner, syncBoardsAfterDealChanges } from "@/services/deals";
import { executeDistribution } from "@/services/distribution/engine";

const ORG = "org-1";

function as<T>(type: ContextActorType, fn: () => T | Promise<T>): Promise<T> {
  return Promise.resolve(
    runWithContext(
      { organizationId: ORG, userId: "u1", isSuperAdmin: false, actor: { type, label: "x" } },
      fn,
    ),
  );
}

/** Quantas vezes a versão de card do funil `p1` (org + funil) subiu. */
async function cardBumps(): Promise<number> {
  const { card } = await readBoardVersions(ORG, "p1");
  return card.reduce((n, v) => n + Number.parseInt(v, 36), 0);
}

const MANY = 10;
const writers: Record<string, () => Promise<unknown>> = {
  assignDealOwner: () => assignDealOwner("d1", "u1"),
  syncBoardsAfterDealChanges: () =>
    syncBoardsAfterDealChanges({ changes: [], extraPipelineIds: ["p1"] }),
};

let base = 0;
beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-28T12:00:00.000Z"));
  resetCacheVersionsForTests();
  resetCoalesceForTests();
  resetBoardCardWritesForTests();
  delete process.env.BOARD_AUTO_GROUPING;
  h.probe.mockReset();
  h.probe.mockReturnValue(false);
  base = await cardBumps();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe.each(Object.entries(writers))("%s", (_name, write) => {
  it("pessoa: cada ação já vale quando a função termina", async () => {
    for (let i = 1; i <= 3; i++) {
      await as("HUMAN", write);
      expect((await cardBumps()) - base).toBe(i);
    }
  });

  it("automação: a 1ª na hora e as demais da janela em uma só, aos 15 s", async () => {
    for (let i = 0; i < MANY; i++) await as("AUTOMATION", write);
    await vi.advanceTimersByTimeAsync(0);
    expect((await cardBumps()) - base).toBe(1);
    await vi.advanceTimersByTimeAsync(14_999);
    expect((await cardBumps()) - base).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await cardBumps()) - base).toBe(2);
  });

  it("pessoa no meio da janela da automação não espera", async () => {
    await as("AUTOMATION", write);
    await as("AUTOMATION", write);
    await vi.advanceTimersByTimeAsync(0);
    const before = await cardBumps();
    await as("HUMAN", write);
    expect((await cardBumps()) - before).toBe(1);
  });

  it("BOARD_AUTO_GROUPING=0 volta a invalidar a cada escrita", async () => {
    process.env.BOARD_AUTO_GROUPING = "0";
    for (let i = 0; i < 3; i++) await as("AUTOMATION", write);
    expect((await cardBumps()) - base).toBe(3);
  });
});

describe("quem é automático", () => {
  it("ator AUTOMATION/AI ou escopo de distribuição; integração, sistema e sem contexto são imediatos", async () => {
    expect(await as("AUTOMATION", isGroupedBoardWrite)).toBe(true);
    expect(await as("AI", isGroupedBoardWrite)).toBe(true);
    expect(await as("HUMAN", isGroupedBoardWrite)).toBe(false);
    expect(await as("INTEGRATION", isGroupedBoardWrite)).toBe(false);
    expect(await as("SYSTEM", isGroupedBoardWrite)).toBe(false);
    expect(isGroupedBoardWrite()).toBe(false);
    expect(await as("SYSTEM", () => withGroupedBoardWrites(isGroupedBoardWrite))).toBe(true);
    // Automação disparada dentro do pedido de uma pessoa.
    expect(
      await as("HUMAN", () =>
        runWithActor({ type: "AUTOMATION", label: "fluxo" }, isGroupedBoardWrite),
      ),
    ).toBe(true);
  });

  it.each([
    ["AUTOMATION", true],
    ["SYSTEM", true],
    ["AI_AGENT", true],
    ["MANUAL", false],
  ] as const)("distribuição com origem %s → agrupa: %s", async (triggerSource, grouped) => {
    let seen: boolean | null = null;
    h.probe.mockImplementation(() => {
      seen = isGroupedBoardWrite();
      throw new Error("basta");
    });
    await expect(
      as("HUMAN", () => executeDistribution({ triggerSource, contactId: "c1" })),
    ).rejects.toThrow("basta");
    expect(seen).toBe(grouped);
  });
});

describe("rede de segurança das escritas do Prisma", () => {
  const write = () => noteBoardCardWrite("Deal", "update", { data: { ownerId: "u1" } });

  it("automação em rajada por 60 s: no máximo uma troca por janela de 15 s", async () => {
    for (let s = 0; s < 60; s++) {
      await as("AUTOMATION", write);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    const bumps = (await cardBumps()) - base;
    expect(bumps).toBeGreaterThanOrEqual(3);
    expect(bumps).toBeLessThanOrEqual(5);
  });

  it("automação: a última escrita aparece em até 17 s (2 s do commit + janela)", async () => {
    await as("AUTOMATION", write);
    await vi.advanceTimersByTimeAsync(2_001);
    const afterLeading = await cardBumps();
    await as("AUTOMATION", write);
    await vi.advanceTimersByTimeAsync(17_000);
    expect(await cardBumps()).toBeGreaterThan(afterLeading);
  });

  it("escrita de pessoa não fica presa atrás da automática", async () => {
    await as("AUTOMATION", write);
    await as("HUMAN", write);
    await vi.advanceTimersByTimeAsync(0);
    await vi.dynamicImportSettled();
    expect((await cardBumps()) - base).toBe(1);
  });
});
