/**
 * Equivalência do ranking do quadro por "última interação" em Postgres real:
 * a consulta em conjunto (`buildLastInteractionRankedSql`,
 * `buildLastInteractionColumnPageSql`) devolve EXATAMENTE o mesmo que a forma
 * anterior, que buscava conversa e nota por candidato. A forma anterior fica
 * congelada aqui como referência.
 *
 * Roda com `INTEGRATION_PG=1` e `DATABASE_URL` local terminado em `_test`.
 */
import { randomBytes } from "node:crypto";

import { Prisma } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { isIntegrationPgSafeUrl } from "@/test-setup/integration-pg-env";

const ENABLED =
  process.env.INTEGRATION_PG === "1" && isIntegrationPgSafeUrl(process.env.DATABASE_URL);

const P = `bli${randomBytes(4).toString("hex")}`;
const ORG = `${P}-org`;
const ALIEN = `${P}-alheia`;
const STAGES = ["s1", "s2", "s3", "vazia"].map((s) => `${P}-${s}`);
type Direction = "asc" | "desc";
type RankedRow = {
  id: string;
  stageId: string;
  rn: number;
  last_at: Date | null;
  total: number;
  total_value: Prisma.Decimal;
};
type PageRow = { id: string; last_at: Date | null };

/** Última interação por candidato, como era antes da busca em conjunto. */
const oldJoins = (orgId: string) => Prisma.sql`
  LEFT JOIN contacts ct ON ct.id = c."contactId" AND ct."organizationId" = ${orgId}
  LEFT JOIN LATERAL (
    SELECT MAX(COALESCE(cv."lastMessageAt", cv."updatedAt")) AS last_at
    FROM conversations cv
    WHERE ct.id IS NOT NULL AND ct."lastMessageAt" IS NULL
      AND cv."organizationId" = ${orgId} AND cv."contactId" = c."contactId"
  ) fb ON TRUE
  LEFT JOIN LATERAL (
    SELECT GREATEST(
      (SELECT MAX(n."createdAt") FROM notes n
        WHERE n."organizationId" = ${orgId} AND n."dealId" = c.id),
      (SELECT MAX(n."createdAt") FROM notes n
        WHERE c."contactId" IS NOT NULL AND n."organizationId" = ${orgId}
          AND n."contactId" = c."contactId")
    ) AS last_at
  ) nt ON TRUE`;
const OLD_LAST_AT = Prisma.sql`GREATEST(COALESCE(ct."lastMessageAt", fb.last_at), nt.last_at)`;
const dirSql = (d: Direction) => Prisma.raw(d === "desc" ? "DESC" : "ASC");

function oldRankedSql(a: {
  orgId: string;
  stageIds: string[];
  whereSql: Prisma.Sql;
  direction: Direction;
  scanCap: number;
  maxPerStage: number;
}) {
  return Prisma.sql`
    WITH candidates AS (
      SELECT d.id, d."stageId", d."contactId", d."position",
        ROW_NUMBER() OVER (PARTITION BY d."stageId" ORDER BY d."updatedAt" DESC, d.id DESC)::int AS scan_rn,
        COUNT(*) OVER (PARTITION BY d."stageId")::int AS total,
        SUM(d.value) OVER (PARTITION BY d."stageId") AS total_value
      FROM deals d
      WHERE d."organizationId" = ${a.orgId} AND d."stageId" = ANY(${a.stageIds}) AND (${a.whereSql})
    ),
    scored AS (
      SELECT c.id, c."stageId", c."position", c.total, c.total_value, ${OLD_LAST_AT} AS last_at
      FROM candidates c ${oldJoins(a.orgId)}
      WHERE c.scan_rn <= ${a.scanCap}
    ),
    ranked AS (
      SELECT s.id, s."stageId", s.last_at, s.total, s.total_value,
        ROW_NUMBER() OVER (
          PARTITION BY s."stageId"
          ORDER BY s.last_at ${dirSql(a.direction)} NULLS LAST, s."position" ASC, s.id ASC
        )::int AS rn
      FROM scored s
    )
    SELECT r.id, r."stageId", r.rn, r.last_at, r.total, r.total_value
    FROM ranked r WHERE r.rn <= ${a.maxPerStage} ORDER BY r."stageId", r.rn`;
}

function oldColumnPageSql(a: {
  orgId: string;
  stageId: string;
  whereSql: Prisma.Sql;
  direction: Direction;
  scanCap: number;
  cursor: { position: number; id: string; lastAt?: Date | null };
  take: number;
}) {
  const after = Prisma.sql`(r."position", r.id) > (${a.cursor.position}::double precision, ${a.cursor.id})`;
  const at = a.cursor.lastAt ?? null;
  const worse = Prisma.raw(a.direction === "desc" ? "<" : ">");
  const keyset =
    at === null
      ? Prisma.sql`(r.last_at IS NULL AND ${after})`
      : Prisma.sql`(r.last_at ${worse} ${at} OR (r.last_at = ${at} AND ${after}) OR r.last_at IS NULL)`;
  return Prisma.sql`
    WITH candidates AS (
      SELECT d.id, d."contactId", d."position" FROM deals d
      WHERE d."organizationId" = ${a.orgId} AND d."stageId" = ${a.stageId} AND (${a.whereSql})
      ORDER BY d."updatedAt" DESC, d.id DESC LIMIT ${a.scanCap}
    ),
    ranked AS (
      SELECT c.id, c."position", ${OLD_LAST_AT} AS last_at FROM candidates c ${oldJoins(a.orgId)}
    )
    SELECT r.id, r.last_at FROM ranked r WHERE ${keyset}
    ORDER BY r.last_at ${dirSql(a.direction)} NULLS LAST, r."position" ASC, r.id ASC
    LIMIT ${a.take}`;
}

describe.skipIf(!ENABLED)("quadro por última interação: consulta em conjunto = por candidato", () => {
  let db: any;
  let deals: typeof import("@/services/deals");

  // Poucos instantes distintos de propósito: força empate de `last_at`.
  const at = (n: number) => new Date(Date.UTC(2026, 11, 1, n % 7));
  // Tudo da organização alheia é bem mais novo: se vazar, muda a ordem.
  const alienAt = new Date(Date.UTC(2027, 5, 1));

  beforeAll(async () => {
    db = (await import("@/lib/prisma-base")).prismaBase;
    deals = await import("@/services/deals");
    for (const id of [ORG, ALIEN]) {
      await db.organization.create({ data: { id, name: id, slug: id } });
      await db.pipeline.create({
        data: { id: `${id}-p`, organizationId: id, name: "p", slug: "p", number: 1 },
      });
      await db.user.create({
        data: { id: `${id}-u`, name: "u", email: `${id}@t.local`, organizationId: id },
      });
    }
    await db.stage.createMany({
      data: STAGES.map((id, i) => ({
        id, organizationId: ORG, pipelineId: `${ORG}-p`, name: id, slug: id, number: i + 1, position: i,
      })),
    });
    // k0..k39: um terço com a coluna preenchida; k40 é de OUTRA organização.
    await db.contact.createMany({
      data: Array.from({ length: 41 }, (_, i) => ({
        id: `${P}-k${i}`,
        organizationId: i === 40 ? ALIEN : ORG,
        number: i + 1,
        name: `k${i}`,
        lastMessageAt: i === 40 ? alienAt : i % 3 === 0 ? at(i) : null,
      })),
    });
    // 240 negócios: contato nulo, contato repetido, contato alheio, posição e
    // `updatedAt` empatados, e valores com centavos.
    await db.deal.createMany({
      data: Array.from({ length: 240 }, (_, i) => ({
        id: `${P}-d${String((i * 97) % 240).padStart(3, "0")}`,
        organizationId: ORG,
        number: i + 1,
        title: `d${i}`,
        value: (i * 1.37).toFixed(2),
        status: i % 10 === 0 ? "LOST" : "OPEN",
        stageId: STAGES[i % 7 < 4 ? 0 : i % 7 < 6 ? 1 : 2],
        contactId: i % 11 === 0 ? null : i % 29 === 0 ? `${P}-k40` : `${P}-k${i % 40}`,
        position: i % 5,
        updatedAt: at(i * 3),
      })),
    });
    // Negócio da organização alheia preso numa etapa desta: não pode aparecer.
    await db.deal.create({
      data: {
        id: `${P}-dx`, organizationId: ALIEN, number: 1, title: "x", value: 999,
        stageId: STAGES[0], updatedAt: alienAt,
      },
    });
    // Conversa: com e sem `lastMessageAt`, mais de uma por contato, e uma da
    // organização alheia num contato desta (não pode contar).
    await db.conversation.createMany({
      data: Array.from({ length: 40 }, (_, i) => ({
        id: `${P}-v${i}`,
        organizationId: i % 8 === 7 ? ALIEN : ORG,
        number: i + 1,
        channel: "whatsapp",
        status: "RESOLVED",
        contactId: `${P}-k${i % 25}`,
        lastMessageAt: i % 8 === 7 ? alienAt : i % 2 === 0 ? at(i * 5) : null,
        updatedAt: at(i * 2 + 1),
      })),
    });
    // Nota: só no negócio, só no contato, nos dois, em negócio de um contato e
    // contato de outro, solta, e da organização alheia com data bem mais nova.
    await db.note.createMany({
      data: Array.from({ length: 120 }, (_, i) => ({
        id: `${P}-n${i}`,
        organizationId: i % 9 === 8 ? ALIEN : ORG,
        userId: `${i % 9 === 8 ? ALIEN : ORG}-u`,
        content: "x",
        dealId: i % 4 === 1 || i % 4 === 3 ? null : `${P}-d${String((i * 7) % 240).padStart(3, "0")}`,
        contactId: i % 4 === 0 || i % 4 === 3 ? null : `${P}-k${(i * 3) % 41}`,
        createdAt: i % 9 === 8 ? alienAt : at(i * 11),
      })),
    });
  }, 60_000);

  afterAll(async () => {
    if (!db) return;
    const where = { organizationId: { in: [ORG, ALIEN] } };
    for (const m of ["note", "conversation", "deal", "contact", "stage", "pipeline", "user"]) {
      await db[m].deleteMany({ where });
    }
    await db.organization.deleteMany({ where: { id: { in: [ORG, ALIEN] } } });
  });

  const wheres: [string, Prisma.Sql][] = [
    ["todos", Prisma.sql`TRUE`],
    ["abertos", Prisma.sql`d.status = 'OPEN'::"DealStatus"`],
    ["nenhum", Prisma.sql`FALSE`],
    // Estimativa baixa: o planejador acha que vem ~1 linha.
    ["estimativa baixa", Prisma.sql`length(d.title) + 0 = length(d.title || '') AND (d.number + 0) > 0 AND md5(d.id) || 'a' <> 'x'`],
  ];
  const json = (v: unknown) => JSON.parse(JSON.stringify(v));

  for (const direction of ["asc", "desc"] as const) {
    for (const [name, whereSql] of wheres) {
      it(`quadro: ${direction}, ${name}`, async () => {
        for (const scanCap of [1, 15, 2_500]) {
          for (const maxPerStage of [1, 10, 2_500]) {
            const args = { orgId: ORG, stageIds: STAGES, whereSql, direction, scanCap, maxPerStage };
            const before: RankedRow[] = await db.$queryRaw(oldRankedSql(args));
            const after: RankedRow[] = await db.$queryRaw(deals.buildLastInteractionRankedSql(args));
            expect(json(after)).toEqual(json(before));
            if (name === "nenhum") expect(after).toEqual([]);
            else expect(after.length).toBeGreaterThan(0);
          }
        }
      });
    }

    it(`"Carregar mais": ${direction}, do primeiro ao último card da etapa`, async () => {
      for (const stageId of STAGES) {
        for (const scanCap of [20, 2_500]) {
          const base = { orgId: ORG, stageId, whereSql: Prisma.sql`TRUE`, direction, scanCap };
          const all: RankedRow[] = await db.$queryRaw(
            oldRankedSql({ ...base, stageIds: [stageId], maxPerStage: 2_500 }),
          );
          if (stageId !== STAGES[3]) expect(all.length).toBeGreaterThan(5);
          const pos = new Map<string, number>(
            (await db.deal.findMany({ where: { stageId }, select: { id: true, position: true } })).map(
              (d: { id: string; position: number }) => [d.id, d.position],
            ),
          );
          // Cursor em CADA card: cobre empate, virada para `last_at` nulo e fim.
          for (const [i, row] of all.entries()) {
            const cursor = {
              sort: "lastInteraction" as const,
              direction,
              position: pos.get(row.id)!,
              id: row.id,
              lastAt: row.last_at,
            };
            const args = { ...base, cursor, take: 7 };
            const before: PageRow[] = await db.$queryRaw(oldColumnPageSql(args));
            const after: PageRow[] = await db.$queryRaw(
              deals.buildLastInteractionColumnPageSql(args as never),
            );
            expect(json(after)).toEqual(json(before));
            expect(after.map((r) => r.id)).toEqual(all.slice(i + 1, i + 8).map((r) => r.id));
          }
        }
      }
    }, 60_000);
  }

  it("os dados cobrem os casos de borda", async () => {
    const rows: RankedRow[] = await db.$queryRaw(
      deals.buildLastInteractionRankedSql({
        orgId: ORG, stageIds: STAGES, whereSql: Prisma.sql`TRUE`,
        direction: "desc", scanCap: 2_500, maxPerStage: 2_500,
      }),
    );
    expect(rows).toHaveLength(240);
    const keys = rows.map((r) => `${r.stageId}|${r.last_at?.toISOString() ?? "nulo"}`);
    expect(new Set(keys).size).toBeLessThan(rows.length); // empates
    expect(rows.some((r) => r.last_at === null)).toBe(true);
    // Nada da organização alheia entra (tudo dela é de 2027).
    expect(rows.every((r) => !r.last_at || r.last_at < new Date(Date.UTC(2027, 0, 1)))).toBe(true);
  });
});
