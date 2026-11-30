import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  executeRaw: vi.fn(),
  missing: new Set<string>(),
  timeout: new Set<string>(),
  denied: new Set<string>(),
  deniedAtQuery: new Set<string>(),
  txFails: new Set<string>(),
  txOptions: [] as unknown[],
  current: "",
}));

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    $transaction: async (fn: (tx: unknown) => unknown, opts?: unknown) => {
      h.txOptions.push(opts);
      // Falha de conexão/abertura da transação (antes de qualquer SQL).
      const next = h.txFails.values().next();
      if (!next.done && h.current === "") {
        h.txFails.delete(next.value);
        throw new Error("Can't reach database server");
      }
      return fn({ $queryRawUnsafe: h.queryRaw, $executeRawUnsafe: h.executeRaw });
    },
  },
}));

import {
  backlogReportSql,
  backlogTargets,
  countRetentionBacklog,
  isTimeoutError,
  overdueSql,
  transactionOptions,
} from "@/services/privacy/retention-backlog";

beforeEach(() => {
  h.queryRaw.mockReset();
  h.executeRaw.mockReset().mockResolvedValue(0);
  h.missing.clear();
  h.timeout.clear();
  h.denied.clear();
  h.deniedAtQuery.clear();
  h.txFails.clear();
  h.txOptions.length = 0;
  h.current = "";
  h.queryRaw.mockImplementation(async (sql: string, arg: unknown) => {
    if (sql.includes("to_regclass")) {
      const table = String(arg).replace(/"/g, "");
      return [{ exists: !h.missing.has(table), est: 1000n, estAt: new Date("2026-11-29T03:00:00Z"), role: "crm_app", canRead: !h.denied.has(table) }];
    }
    const table = sql.match(/FROM "([^"]+)"/)?.[1] ?? "";
    if (h.timeout.has(table)) throw new Error("canceling statement due to statement timeout");
    if (h.deniedAtQuery.has(table)) throw new Error("permission denied for table x (42501)");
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
    expect(by.get("ai_v2_scheduled_sends")).toMatchObject({
      overdue: 7,
      estRows: 1000,
      estAt: "2026-11-29T03:00:00.000Z",
      role: "crm_app",
      days: 120,
      status: "provisorio",
    });
    expect(typeof by.get("ai_v2_scheduled_sends")?.durationMs).toBe("number");
    expect(by.get("ai_v2_scheduled_sends")?.cutoff).toBe("2026-08-02T06:00:00.000Z");
    expect(by.get("ai_simple_voice_usage")).toMatchObject({ overdue: null, skipped: "ausente" });
    expect(by.get("automation_logs")).toMatchObject({ overdue: null, skipped: "timeout" });
    expect(rows).toHaveLength(backlogTargets().length);
  });

  it("toda transação abre READ ONLY e só emite SELECT ou SET", async () => {
    await countRetentionBacklog({ timeoutMs: 5_000 });
    const exec = h.executeRaw.mock.calls.map(([sql]) => String(sql));
    expect(exec.filter((s) => s === "SET TRANSACTION READ ONLY")).toHaveLength(backlogTargets().length);
    expect(exec.every((s) => s === "SET TRANSACTION READ ONLY" || s === "SET LOCAL statement_timeout = 5000")).toBe(true);
    expect(h.queryRaw.mock.calls.every(([sql]) => /^\s*SELECT\b/.test(String(sql)))).toBe(true);
  });

  it("sem permissão (catálogo ou erro 42501): marca sem_acesso e segue", async () => {
    h.denied.add("meta_webhook_events");
    h.deniedAtQuery.add("ai_agent_runs");
    const rows = await countRetentionBacklog();
    const by = new Map(rows.map((r) => [r.table, r]));
    expect(by.get("meta_webhook_events")).toMatchObject({ overdue: null, skipped: "sem_acesso", role: "crm_app" });
    expect(by.get("ai_agent_runs")).toMatchObject({ overdue: null, skipped: "sem_acesso" });
    expect(by.get("automation_logs")?.overdue).toBe(7);
  });

  it("falha ao abrir a transação numa tabela não interrompe as seguintes", async () => {
    h.txFails.add("primeira");
    const rows = await countRetentionBacklog();
    expect(rows[0]).toMatchObject({ overdue: null, skipped: "erro" });
    expect(rows.slice(1).every((r) => r.overdue === 7)).toBe(true);
  });

  it("a transação vive o teto declarado + margem (o padrão do Prisma, 5 s, cortaria a contagem)", async () => {
    await countRetentionBacklog({ only: ["automation_logs"], timeoutMs: 20_000 });
    expect(h.txOptions).toEqual([{ timeout: 25_000, maxWait: 10_000 }]);
    expect(transactionOptions(120_000)).toEqual({ timeout: 125_000, maxWait: 10_000 });
  });

  it("expiração da transação do Prisma (P2028) conta como timeout, não como erro", async () => {
    const prismaErr = Object.assign(new Error("Transaction API error: Transaction already closed: A query cannot be executed on an expired transaction."), { code: "P2028" });
    expect(isTimeoutError(prismaErr, prismaErr.message)).toBe(true);
    expect(isTimeoutError(new Error("x"), "Unable to start a transaction in the given time.")).toBe(true);
    expect(isTimeoutError(new Error("x"), "relation does not exist")).toBe(false);
    h.queryRaw.mockImplementation(async (sql: string) => {
      if (sql.includes("to_regclass")) return [{ exists: true, est: 1n, estAt: null, role: "crm_app", canRead: true }];
      throw prismaErr;
    });
    const [row] = await countRetentionBacklog({ only: ["automation_logs"] });
    expect(row).toMatchObject({ overdue: null, skipped: "timeout" });
  });

  it("canário: `only` restringe às tabelas pedidas", async () => {
    const rows = await countRetentionBacklog({ only: ["automation_logs"] });
    expect(rows.map((r) => r.table)).toEqual(["automation_logs"]);
  });
});
