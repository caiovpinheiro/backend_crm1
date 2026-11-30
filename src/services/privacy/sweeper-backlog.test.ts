/** E0.5a — o job diário de retenção conta as linhas além do prazo depois do expurgo. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  runDbRetention: vi.fn(),
  countRetentionBacklog: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("@/lib/cache", () => ({ cache: { tryClaim: vi.fn().mockResolvedValue(true) } }));
vi.mock("@/lib/logger", () => ({
  getLogger: () => ({ info: h.info, warn: h.warn, error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("@/services/db-retention", () => ({ runDbRetention: h.runDbRetention }));
vi.mock("@/services/privacy/retention-backlog", () => ({ countRetentionBacklog: h.countRetentionBacklog }));

import { runDbRetentionTick } from "@/services/db-retention-sweeper";

const NIGHT = new Date("2026-11-30T06:30:00.000Z");
const RUN = { apply: true, targets: [] };
const ROW = { table: "automation_logs", status: "declarado", days: 120, cutoff: "x", overdue: 437_446, estRows: 5_068_507 };

beforeEach(() => {
  h.runDbRetention.mockReset().mockResolvedValue(RUN);
  h.countRetentionBacklog.mockReset().mockResolvedValue([ROW]);
  h.info.mockReset();
  h.warn.mockReset();
});
afterEach(() => {
  delete process.env.DB_RETENTION_BACKLOG_COUNT;
});

describe("job diário + contagem além do prazo", () => {
  it("conta depois do expurgo e loga por tabela", async () => {
    const out = await runDbRetentionTick(NIGHT);
    expect(out).toEqual({ ran: true, run: RUN, backlog: [ROW] });
    expect(h.runDbRetention.mock.invocationCallOrder[0]).toBeLessThan(h.countRetentionBacklog.mock.invocationCallOrder[0]);
    expect(h.info).toHaveBeenCalledWith(
      expect.objectContaining({ table: "automation_logs", overdue: 437_446 }),
      "[db-retention] fora do prazo automation_logs: 437446",
    );
  });

  it("o expurgo continua só com os alvos de sempre (meta_webhook_events)", async () => {
    await runDbRetentionTick(NIGHT);
    expect(h.runDbRetention).toHaveBeenCalledWith(expect.objectContaining({ apply: true, only: ["meta_webhook_events"] }));
  });

  it("falha na contagem não derruba a rodada", async () => {
    h.countRetentionBacklog.mockRejectedValue(new Error("boom"));
    const out = await runDbRetentionTick(NIGHT);
    expect(out).toEqual({ ran: true, run: RUN });
    expect(h.warn).toHaveBeenCalledWith({ err: "boom" }, "[db-retention] contagem fora do prazo falhou");
  });

  it("DB_RETENTION_BACKLOG_COUNT=0 desliga só a contagem", async () => {
    process.env.DB_RETENTION_BACKLOG_COUNT = "0";
    const out = await runDbRetentionTick(NIGHT);
    expect(out).toEqual({ ran: true, run: RUN });
    expect(h.countRetentionBacklog).not.toHaveBeenCalled();
  });
});
