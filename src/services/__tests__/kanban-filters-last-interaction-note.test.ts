/** Filtro "Última interação" por período: nota interna conta, como na ordenação. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const queryRaw = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({ prisma: { $queryRaw: queryRaw } }));
vi.mock("@/lib/request-context", () => ({
  getRequestContext: () => ({ organizationId: "org_1" }),
}));

import { buildDealWhereFromFilters } from "../kanban-filters";

const FROM = "2026-12-20T03:00:00.000Z";
const TO = "2026-12-21T02:59:59.000Z";

async function where(lastInteractionAt: { from?: string; to?: string }) {
  return JSON.stringify(await buildDealWhereFromFilters({ lastInteractionAt }));
}
/** Texto do SQL enviado, com os fragmentos aninhados. */
function sentSql(): string {
  const [strings, ...values] = queryRaw.mock.calls[0]! as [TemplateStringsArray, ...unknown[]];
  return Array.from(strings)
    .map((part, i) => part + String((values[i] as { sql?: string } | undefined)?.sql ?? "$"))
    .join("");
}

beforeEach(() => queryRaw.mockReset());

describe("filtro lastInteractionAt", () => {
  it("casa pela mensagem do cliente OU pelos negócios com nota no período", async () => {
    queryRaw.mockResolvedValue([{ id: "d1" }, { id: "d2" }]);
    const json = await where({ from: FROM });
    expect(json).toContain(`"lastInboundAt":{"gte":"${FROM}"}`);
    expect(json).toContain('{"id":{"in":["d1","d2"]}}');
    expect(sentSql()).not.toContain("NOT EXISTS");
  });

  it("com data final, exclui quem teve nota ou mensagem depois", async () => {
    queryRaw.mockResolvedValue([]);
    await where({ from: FROM, to: TO });
    const sql = sentSql();
    expect(sql).toContain('ct."lastMessageAt" <=');
    expect(sql.match(/NOT EXISTS/g)).toHaveLength(2);
  });

  it("acima do teto de ids, usa a relação", async () => {
    queryRaw.mockResolvedValue(Array.from({ length: 10_001 }, (_, i) => ({ id: `d${i}` })));
    const json = await where({ from: FROM, to: TO });
    expect(json).not.toContain('"d0"');
    expect(json).toContain(`{"notes":{"some":{"createdAt":{"gte":"${FROM}","lte":"${TO}"}}}}`);
    expect(json).toContain(`{"notes":{"none":{"createdAt":{"gt":"${TO}"}}}}`);
  });

  it("sem o filtro, não consulta notas", async () => {
    await buildDealWhereFromFilters({});
    expect(queryRaw).not.toHaveBeenCalled();
  });
});
