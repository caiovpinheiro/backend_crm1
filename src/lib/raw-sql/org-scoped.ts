/**
 * Invólucro de SQL cru com organização obrigatória (E2.2a).
 *
 * Consulta crua nova passa por aqui ou leva a anotação
 * `// raw-sql-revisado: <motivo>` (ver `raw-sql-gate.test.ts`).
 *
 * O que o invólucro garante: a organização chega não vazia e entra na
 * consulta como PARÂMETRO ligado (`Prisma.sql` com `${organizationId}`).
 * O que ele NÃO garante: que o parâmetro esteja num filtro efetivo (pode
 * estar num `OR`, num `SELECT` ou num ramo que não restringe). Isolamento
 * só se prova com o teste cruzado entre organizações (E2.2b).
 */
import type { Prisma } from "@prisma/client";

export class MissingOrganizationScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MissingOrganizationScopeError";
  }
}

type RawClient = Pick<Prisma.TransactionClient, "$queryRaw" | "$executeRaw">;

/** Lança se a organização está vazia ou não é parâmetro da consulta. */
export function assertOrganizationBound(organizationId: string, query: Prisma.Sql): void {
  if (typeof organizationId !== "string" || organizationId.trim() === "") {
    throw new MissingOrganizationScopeError("SQL cru sem organização: organizationId vazio.");
  }
  if (!query.values.includes(organizationId)) {
    throw new MissingOrganizationScopeError(
      "SQL cru sem organização: a consulta não recebe organizationId como parâmetro.",
    );
  }
}

/** `$queryRaw` com organização obrigatória como parâmetro. */
export async function queryRawForOrg<T>(
  client: RawClient,
  organizationId: string,
  query: Prisma.Sql,
): Promise<T> {
  assertOrganizationBound(organizationId, query);
  return client.$queryRaw<T>(query);
}

/** `$executeRaw` com organização obrigatória como parâmetro. */
export async function executeRawForOrg(
  client: RawClient,
  organizationId: string,
  query: Prisma.Sql,
): Promise<number> {
  assertOrganizationBound(organizationId, query);
  return client.$executeRaw(query);
}
