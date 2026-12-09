/**
 * Job do import-etl que esgota as tentativas deve fechar o BulkOperation
 * como FAILED — senão a operação fica PROCESSING para sempre e o guard M6
 * bloqueia novos imports da org ("Já existe uma importação em andamento").
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ markOperationFailed: vi.fn(async () => {}) }));

vi.mock("bullmq", () => ({ Worker: vi.fn() }));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: {} }));
vi.mock("@/lib/queue", () => ({
  IMPORT_ETL_QUEUE_NAME: "import-etl",
  IMPORT_ETL_JOB_NAMES: {},
}));
vi.mock("@/lib/queue-connection", () => ({
  duplicateBullConnection: vi.fn(),
  getBullConnection: vi.fn(),
}));
vi.mock("@/lib/webhook-context", () => ({ withSystemContext: vi.fn() }));
vi.mock("@/jobs/import/contact-import.job", () => ({ processContactImport: vi.fn() }));
vi.mock("@/jobs/import/deals-import.job", () => ({ processDealsImport: vi.fn() }));
vi.mock("@/jobs/import/academic-import.job", () => ({ processAcademicImport: vi.fn() }));
vi.mock("@/jobs/import/company-import.job", () => ({ processCompanyImport: vi.fn() }));
vi.mock("@/jobs/leads/_update-progress", () => ({
  markOperationFailed: h.markOperationFailed,
  truncateErrorMessage: (e: unknown) => String(e),
}));
vi.mock("@/lib/logger", () => {
  const l = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...l, child: () => l }) };
});
vi.mock("@/workers/graceful-shutdown", () => ({
  installGracefulShutdown: vi.fn(),
  LONG_JOB_SHUTDOWN_TIMEOUT_MS: 1,
}));

import { finalizeOperationOnFinalFailure } from "@/workers/etl-worker";

const data = { operationId: "op1", organizationId: "org1" } as never;

describe("finalizeOperationOnFinalFailure", () => {
  beforeEach(() => h.markOperationFailed.mockClear());

  it("não mexe na operação se ainda há retry", async () => {
    await finalizeOperationOnFinalFailure(
      { data, attemptsMade: 1, opts: { attempts: 3 } },
      new Error("timeout"),
    );
    expect(h.markOperationFailed).not.toHaveBeenCalled();
  });

  it("marca FAILED na última tentativa", async () => {
    await finalizeOperationOnFinalFailure(
      { data, attemptsMade: 3, opts: { attempts: 3 } },
      new Error("timeout"),
    );
    expect(h.markOperationFailed).toHaveBeenCalledWith(
      "op1",
      "org1",
      expect.stringContaining("timeout"),
    );
  });

  it("ignora job indefinido", async () => {
    await finalizeOperationOnFinalFailure(undefined, new Error("x"));
    expect(h.markOperationFailed).not.toHaveBeenCalled();
  });
});
