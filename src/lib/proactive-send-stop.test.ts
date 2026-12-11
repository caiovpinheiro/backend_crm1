import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/audit/log", () => ({ logAudit: vi.fn(async () => undefined) }));
vi.mock("@/lib/cache/versions", () => ({
  bumpCacheVersion: vi.fn(async () => undefined),
  cacheVersionName: (n: string, o: string) => `${n}:${o}`,
}));
vi.mock("@/lib/proactive-send-guard", async (orig) => ({
  ...(await orig<typeof import("@/lib/proactive-send-guard")>()),
  readProactiveHoldMaxMs: vi.fn(async () => 24 * 3_600_000),
}));

import { PROACTIVE_RELEASE_NEXT_SLOT_KEY } from "./proactive-release";
import { PROACTIVE_SENDS_STOPPED_KEY } from "./proactive-send-guard";
import { applyProactiveSendsStop } from "./proactive-send-stop";

function makeDb(stoppedValue: string | null) {
  const deleteMany = vi.fn(async () => undefined);
  const db = {
    organizationSetting: {
      findFirst: vi.fn(async (a: { where: { key: string } }) =>
        a.where.key === PROACTIVE_SENDS_STOPPED_KEY && stoppedValue !== null ? { value: stoppedValue } : null,
      ),
      upsert: vi.fn(async () => undefined),
      deleteMany,
    },
  };
  return { db, deleteMany };
}

const base = { organizationId: "org-1", actorId: null, actorEmail: null };
const slotCall = { where: { organizationId: "org-1", key: PROACTIVE_RELEASE_NEXT_SLOT_KEY } };

describe("applyProactiveSendsStop: contador de horários", () => {
  beforeEach(() => vi.clearAllMocks());

  it("apaga o contador ao ligar o freio (estava solto)", async () => {
    const { db, deleteMany } = makeDb("false");
    await applyProactiveSendsStop({ ...base, db, stopped: true });
    expect(deleteMany).toHaveBeenCalledWith(slotCall);
  });

  it("apaga o contador ao retirar o freio", async () => {
    const { db, deleteMany } = makeDb("true");
    await applyProactiveSendsStop({ ...base, db, stopped: false });
    expect(deleteMany).toHaveBeenCalledWith(slotCall);
  });

  it("não apaga quando o estado não muda", async () => {
    const { db, deleteMany } = makeDb("true");
    await applyProactiveSendsStop({ ...base, db, stopped: true });
    expect(deleteMany).not.toHaveBeenCalled();
  });
});
