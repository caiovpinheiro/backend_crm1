/**
 * Extras do card do Kanban D4 (`services/board-card-extras.ts`): regra da
 * próxima tarefa, contrato das duas consultas (parametrizadas, escopadas à
 * organização, sem N+1) e o comportamento best-effort.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";

const h = vi.hoisted(() => ({ queryRaw: vi.fn() }));

vi.mock("@/lib/prisma", () => ({ prisma: { $queryRaw: h.queryRaw } }));
vi.mock("@/lib/logger", () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));

import {
  automationRunForDeal,
  buildAutomationRunSql,
  buildStageEnteredAtSql,
  loadAutomationRunsByContact,
  loadBoardCardExtras,
  loadStageEnteredAtByDeal,
  pickNextActivity,
} from "@/services/board-card-extras";

const NOW = new Date("2026-12-22T12:00:00.000Z");
const d = (iso: string) => new Date(iso);
const sqlText = (sql: Prisma.Sql) => sql.strings.join("?");

beforeEach(() => {
  h.queryRaw.mockReset();
});

describe("pickNextActivity", () => {
  const act = (id: string, scheduledAt: string | null, createdAt = "2026-12-01T00:00:00Z") => ({
    id,
    type: "TASK",
    title: `Tarefa ${id}`,
    scheduledAt: scheduledAt ? d(scheduledAt) : null,
    createdAt: d(createdAt),
  });

  it("sem tarefa pendente → null", () => {
    expect(pickNextActivity([], NOW)).toBeNull();
    expect(pickNextActivity(undefined, NOW)).toBeNull();
  });

  it("a de data mais próxima vence, mesmo atrasada; overdue = data já passou", () => {
    const next = pickNextActivity(
      [act("b", "2026-12-25T10:00:00Z"), act("a", "2026-12-20T10:00:00Z"), act("c", null)],
      NOW,
    );
    expect(next).toEqual({
      id: "a",
      type: "TASK",
      title: "Tarefa a",
      dueAt: d("2026-12-20T10:00:00Z"),
      overdue: true,
    });
  });

  it("futura não está atrasada", () => {
    expect(pickNextActivity([act("b", "2026-12-25T10:00:00Z")], NOW)?.overdue).toBe(false);
  });

  it("sem data vai para o fim; entre as sem data, a criada antes", () => {
    const next = pickNextActivity(
      [act("x", null, "2026-12-05T00:00:00Z"), act("y", null, "2026-12-02T00:00:00Z")],
      NOW,
    );
    expect(next).toMatchObject({ id: "y", dueAt: null, overdue: false });
  });
});

describe("buildStageEnteredAtSql", () => {
  const sql = buildStageEnteredAtSql({ orgId: "org-x", dealIds: ["d1", "d2"] });
  const text = sqlText(sql);

  it("uma consulta para todos os cards, valores só como parâmetro", () => {
    expect(text).toContain("d.id = ANY(?)");
    expect(sql.values).toEqual(["org-x", "org-x", ["d1", "d2"]]);
    expect(text).not.toContain("org-x");
    expect(text).not.toContain("d1");
  });

  it("escopo de organização nas duas tabelas", () => {
    expect(text).toContain('e."organizationId" = ?');
    expect(text).toContain('d."organizationId" = ?');
  });

  it("último evento de etapa por card (LATERAL … LIMIT 1); destino diferente da etapa atual → NULL", () => {
    expect(text).toContain("LEFT JOIN LATERAL");
    expect(text).toContain("e.type IN ('STAGE_CHANGED', 'CREATED')");
    expect(text).toContain("COALESCE(e.meta->'to'->>'id', e.meta->>'stageId') AS to_id");
    expect(text).toContain('ORDER BY e."createdAt" DESC');
    expect(text).toContain("LIMIT 1");
    expect(text).toContain(`WHEN ev.type IS NULL THEN d."createdAt"`);
    expect(text).toContain(`WHEN ev.type = 'STAGE_CHANGED' AND ev.to_id = d."stageId" THEN ev.at`);
    expect(text).toContain("ELSE NULL");
  });
});

describe("loadStageEnteredAtByDeal", () => {
  it("sem cards não consulta", async () => {
    expect((await loadStageEnteredAtByDeal("org-x", [])).size).toBe(0);
    expect(h.queryRaw).not.toHaveBeenCalled();
  });

  it("mapeia data (texto ou Date) e null", async () => {
    h.queryRaw.mockResolvedValueOnce([
      { id: "d1", entered_at: "2026-12-10T08:00:00.000Z" },
      { id: "d2", entered_at: null },
    ]);
    const m = await loadStageEnteredAtByDeal("org-x", ["d1", "d2"]);
    expect(m.get("d1")).toEqual(d("2026-12-10T08:00:00.000Z"));
    expect(m.get("d2")).toBeNull();
    expect(h.queryRaw).toHaveBeenCalledTimes(1);
  });
});

describe("buildAutomationRunSql", () => {
  const sql = buildAutomationRunSql({ orgId: "org-x", contactIds: ["c1"] });
  const text = sqlText(sql);

  it("um contexto vivo por contato (o mexido por último), escopado à organização", () => {
    expect(text).toContain('SELECT DISTINCT ON (ac."contactId")');
    expect(text).toContain("ac.status IN ('RUNNING', 'PAUSED')");
    expect(text).toContain('ORDER BY ac."contactId", ac."updatedAt" DESC');
    expect(text).toContain('ac."contactId" = ANY(?)');
    expect(text).toContain('a."organizationId" = ?');
    expect(text).toContain('ac."organizationId" = ?');
    expect(text.match(/s\."organizationId" = \?/g)).toHaveLength(2);
    expect(sql.values.filter((v) => v === "org-x")).toHaveLength(4);
    expect(text).not.toContain("org-x");
  });

  it("passo atual = posição na lista de passos; sem passo → NULL", () => {
    expect(text).toContain("CASE WHEN cur.id IS NULL THEN NULL");
    expect(text).toContain("(s.position, s.id) < (cur.position, cur.id)");
  });
});

describe("loadAutomationRunsByContact / automationRunForDeal", () => {
  it("converte contagens do driver e vale para todos os cards do contato", async () => {
    h.queryRaw.mockResolvedValueOnce([
      {
        contactId: "c1",
        automationId: "a1",
        automation_name: "Boas-vindas",
        status: "PAUSED",
        pinned_deal_id: null,
        step_index: BigInt(2),
        step_count: BigInt(5),
      },
    ]);
    const runs = await loadAutomationRunsByContact("org-x", ["c1", "c2"]);
    const expected = {
      automationId: "a1",
      automationName: "Boas-vindas",
      stepIndex: 2,
      stepCount: 5,
      status: "PAUSED",
    };
    expect(automationRunForDeal(runs, { id: "d1", contactId: "c1" })).toEqual(expected);
    expect(automationRunForDeal(runs, { id: "d9", contactId: "c1" })).toEqual(expected);
    expect(automationRunForDeal(runs, { id: "d2", contactId: "c2" })).toBeNull();
    expect(automationRunForDeal(runs, { id: "d3", contactId: null })).toBeNull();
  });

  it("contexto que fixou um negócio (`variables.dealId`) só aparece nele", async () => {
    h.queryRaw.mockResolvedValueOnce([
      {
        contactId: "c1",
        automationId: "a1",
        automation_name: "Cobrança",
        status: "RUNNING",
        pinned_deal_id: "d1",
        step_index: null,
        step_count: 3,
      },
    ]);
    const runs = await loadAutomationRunsByContact("org-x", ["c1"]);
    expect(automationRunForDeal(runs, { id: "d1", contactId: "c1" })).toMatchObject({
      stepIndex: null,
      stepCount: 3,
      status: "RUNNING",
    });
    expect(automationRunForDeal(runs, { id: "d2", contactId: "c1" })).toBeNull();
  });
});

describe("loadBoardCardExtras", () => {
  it("duas consultas em paralelo para o board inteiro", async () => {
    h.queryRaw.mockResolvedValue([]);
    await loadBoardCardExtras("org-x", ["d1", "d2", "d3"], ["c1", "c2"]);
    expect(h.queryRaw).toHaveBeenCalledTimes(2);
  });

  it("falha de uma consulta não derruba a outra nem o board", async () => {
    h.queryRaw.mockImplementation(async (sql: Prisma.Sql) => {
      if (sqlText(sql).includes("FROM deal_events")) throw new Error("timeout");
      return [
        {
          contactId: "c1",
          automationId: "a1",
          automation_name: "Fluxo",
          status: "RUNNING",
          pinned_deal_id: null,
          step_index: 1,
          step_count: 2,
        },
      ];
    });
    const extras = await loadBoardCardExtras("org-x", ["d1"], ["c1"]);
    expect(extras.stageEnteredAt("d1")).toBeNull();
    expect(extras.automationRun({ id: "d1", contactId: "c1" })?.automationName).toBe("Fluxo");
  });
});
