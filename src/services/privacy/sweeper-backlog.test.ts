/** E0.5a — o job diário de retenção conta as linhas além do prazo depois do expurgo. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  runDbRetention: vi.fn(),
  countRetentionBacklog: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));

const claim = vi.hoisted(() => ({ ok: true }));
vi.mock("@/lib/cache", () => ({ cache: { tryClaim: vi.fn(async () => claim.ok) } }));
vi.mock("@/lib/logger", () => ({
  getLogger: () => ({ info: h.info, warn: h.warn, error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("@/services/db-retention", () => ({ runDbRetention: h.runDbRetention }));
vi.mock("@/services/privacy/retention-backlog", () => ({ countRetentionBacklog: h.countRetentionBacklog }));

import { runDbRetentionTick } from "@/services/db-retention-sweeper";

const NIGHT = new Date("2026-11-30T06:30:00.000Z");
const RUN = { apply: true, targets: [] };
const ROW = {
  table: "automation_logs",
  status: "declarado",
  days: 120,
  cutoff: "x",
  overdue: 437_446,
  estRows: 5_068_507,
  estAt: "2026-11-29T03:00:00.000Z",
  role: "crm_app",
  durationMs: 812,
};

beforeEach(() => {
  h.runDbRetention.mockReset().mockResolvedValue(RUN);
  h.countRetentionBacklog.mockReset().mockResolvedValue([ROW]);
  h.info.mockReset();
  h.warn.mockReset();
  claim.ok = true;
  process.env.DB_RETENTION_BACKLOG_COUNT = "1";
});
afterEach(() => {
  delete process.env.DB_RETENTION_BACKLOG_COUNT;
  delete process.env.DB_RETENTION_BACKLOG_TABLES;
});

describe("job diário + contagem além do prazo", () => {
  it("conta depois do expurgo e loga por tabela", async () => {
    const out = await runDbRetentionTick(NIGHT);
    expect(out).toEqual({ ran: true, run: RUN, backlog: [ROW] });
    expect(h.runDbRetention.mock.invocationCallOrder[0]).toBeLessThan(h.countRetentionBacklog.mock.invocationCallOrder[0]);
    expect(h.info).toHaveBeenCalledWith(
      expect.objectContaining({ table: "automation_logs", overdue: 437_446, estRows: 5_068_507, durationMs: 812, role: "crm_app" }),
      "[db-retention] fora do prazo automation_logs: 437446",
    );
    expect(h.info).toHaveBeenCalledWith(
      expect.objectContaining({ tables: 1, counted: 1, skipped: 0 }),
      "[db-retention] contagem fora do prazo concluída",
    );
  });

  it("sem a env, a contagem fica DESLIGADA (chave de ativação)", async () => {
    delete process.env.DB_RETENTION_BACKLOG_COUNT;
    expect(await runDbRetentionTick(NIGHT)).toEqual({ ran: true, run: RUN });
    expect(h.countRetentionBacklog).not.toHaveBeenCalled();
    expect(h.runDbRetention).toHaveBeenCalled();
  });

  it("canário: DB_RETENTION_BACKLOG_TABLES restringe as tabelas", async () => {
    process.env.DB_RETENTION_BACKLOG_TABLES = "automation_logs, distribution_pending";
    await runDbRetentionTick(NIGHT);
    expect(h.countRetentionBacklog).toHaveBeenCalledWith(
      expect.objectContaining({ only: ["automation_logs", "distribution_pending"] }),
    );
  });

  it("concorrência: a réplica que não ganhou a trava do dia não conta", async () => {
    claim.ok = false;
    expect(await runDbRetentionTick(NIGHT)).toEqual({ ran: false, reason: "claimed-elsewhere" });
    expect(h.countRetentionBacklog).not.toHaveBeenCalled();
  });

  it("falha no expurgo não chega à contagem e não é engolida por ela", async () => {
    h.runDbRetention.mockRejectedValue(new Error("expurgo falhou"));
    await expect(runDbRetentionTick(NIGHT)).rejects.toThrow("expurgo falhou");
    expect(h.countRetentionBacklog).not.toHaveBeenCalled();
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
