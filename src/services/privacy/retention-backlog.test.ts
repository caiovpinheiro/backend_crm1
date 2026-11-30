import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  executeRaw: vi.fn(),
  missing: new Set<string>(),
  timeout: new Set<string>(),
}));

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    $transaction: (fn: (tx: unknown) => unknown) =>
      fn({ $queryRawUnsafe: h.queryRaw, $executeRawUnsafe: h.executeRaw }),
  },
}));

import {
  backlogReportSql,
  backlogTargets,
  countRetentionBacklog,
  overdueSql,
} from "@/services/privacy/retention-backlog";

beforeEach(() => {
  h.queryRaw.mockReset();
  h.executeRaw.mockReset().mockResolvedValue(0);
  h.missing.clear();
  h.timeout.clear();
  h.queryRaw.mockImplementation(async (sql: string, arg: unknown) => {
    if (sql.includes("to_regclass")) {
      const table = String(arg).replace(/"/g, "");
      return [{ exists: !h.missing.has(table), est: 1000n }];
    }
    const table = sql.match(/FROM "([^"]+)"/)?.[1] ?? "";
    if (h.timeout.has(table)) throw new Error("canceling statement due to statement timeout");
    return [{ n: 7n }];
  });
});

describe("retention-backlog (E0.5a, só contagem)", () => {
  it("alvos: declarados e provisórios do registro", () => {
    const t = backlogTargets().map((x) => `${x.table}:${x.retention.status}`);
    expect(t).toContain("meta_webhook_events:declarado");
    expect(t).toContain("automation_logs:declarado");
    expect(t).toContain("ai_simple_turn_logs:provisorio");
    expect(t).toContain("ai_v2_scheduled_sends:provisorio");
    expect(t.some((x) => x.startsWith("contacts:"))).toBe(false);
  });

  it("todo SQL gerado é SELECT count; nenhum apaga ou altera", () => {
    const all = [...backlogTargets().map(overdueSql), backlogReportSql()].join("\n");
    expect(all).not.toMatch(/\b(DELETE|UPDATE|INSERT|TRUNCATE|DROP|ALTER)\b/i);
    expect(overdueSql(backlogTargets().find((x) => x.table === "meta_webhook_events")!)).toBe(
      `SELECT count(*)::bigint AS n FROM "meta_webhook_events" WHERE "receivedAt" < $1 AND "processed" = true`,
    );
  });

  it("conta por tabela, pula ausente e marca timeout sem lançar", async () => {
    h.missing.add("ai_simple_voice_usage");
    h.timeout.add("automation_logs");
    const now = new Date("2026-11-30T06:00:00.000Z");
    const rows = await countRetentionBacklog({ now, timeoutMs: 5_000 });
    const by = new Map(rows.map((r) => [r.table, r]));
    expect(by.get("ai_v2_scheduled_sends")).toMatchObject({ overdue: 7, estRows: 1000, days: 120, status: "provisorio" });
    expect(by.get("ai_v2_scheduled_sends")?.cutoff).toBe("2026-08-02T06:00:00.000Z");
    expect(by.get("ai_simple_voice_usage")).toMatchObject({ overdue: null, skipped: "ausente" });
    expect(by.get("automation_logs")).toMatchObject({ overdue: null, skipped: "timeout" });
    expect(h.executeRaw.mock.calls.every(([sql]) => String(sql) === "SET LOCAL statement_timeout = 5000")).toBe(true);
    expect(rows).toHaveLength(backlogTargets().length);
  });
});
