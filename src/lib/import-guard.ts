import { NextResponse } from "next/server";

import type { AppUserRole } from "@/lib/auth-types";
import { prisma } from "@/lib/prisma";

type SessionLike = { user?: { id?: string; role?: AppUserRole } } | null;

/** Importação em massa: apenas ADMIN e MANAGER. */
export function assertImportPermission(session: SessionLike): NextResponse | null {
  if (!session?.user?.id) {
    return NextResponse.json({ message: "Não autorizado." }, { status: 401 });
  }
  const role = session.user.role;
  if (role !== "ADMIN" && role !== "MANAGER") {
    return NextResponse.json(
      { message: "Apenas administradores e gerentes podem importar dados." },
      { status: 403 },
    );
  }
  return null;
}

/**
 * Tipos de BulkOperation considerados "import de arquivo" para o rate limit
 * de 1 import ativo por org (M6). Estenda com DEAL_IMPORT quando o import de
 * deals migrar para o fluxo assíncrono.
 */
const ACTIVE_IMPORT_TYPES = [
  "CONTACT_IMPORT",
  "DEAL_IMPORT",
  "ACADEMIC_IMPORT",
  "COMPANY_IMPORT",
] as const;

/** Teto padrão de inatividade (sem progresso) antes de um import ser dado como morto. */
const DEFAULT_STALE_AFTER_MINUTES = 60;

function staleAfterMs(): number {
  const n = Number(process.env.IMPORT_STALE_AFTER_MINUTES);
  const minutes = Number.isFinite(n) && n > 0 ? n : DEFAULT_STALE_AFTER_MINUTES;
  return minutes * 60_000;
}

/**
 * M6 — permite apenas 1 importação de arquivo ATIVA (PENDING/PROCESSING) por
 * org por vez. Evita que múltiplas cargas concorrentes (ex.: várias fatias de
 * CSV disparadas em sequência) multipliquem a pressão no Postgres compartilhado.
 *
 * Import "zumbi": se o job morrer sem finalizar o BulkOperation (worker
 * reiniciado, job perdido no Redis, deploy no meio), a operação ficaria
 * PENDING/PROCESSING para sempre e bloquearia a org indefinidamente. Toda
 * fatia/chunk processado atualiza `updatedAt`; operação sem progresso há mais
 * que `IMPORT_STALE_AFTER_MINUTES` (padrão 60) é marcada FAILED aqui e deixa
 * de bloquear.
 *
 * DEVE rodar DEPOIS de `enterRequestContext` (usa o `prisma` scoped, que filtra
 * por organizationId automaticamente). Retorna 409 se já houver import ativo.
 */
export async function assertNoActiveImport(): Promise<NextResponse | null> {
  const activeStatuses = ["PENDING", "PROCESSING"] as const;
  const actives = await prisma.bulkOperation.findMany({
    where: {
      type: { in: [...ACTIVE_IMPORT_TYPES] },
      status: { in: [...activeStatuses] },
    },
    select: { id: true, type: true, createdAt: true, updatedAt: true },
    orderBy: { createdAt: "asc" },
  });

  const cutoff = new Date(Date.now() - staleAfterMs());
  const stale = actives.filter((op) => op.updatedAt < cutoff);
  const live = actives.filter((op) => op.updatedAt >= cutoff);

  if (stale.length > 0) {
    const now = new Date();
    await prisma.bulkOperation.updateMany({
      where: {
        id: { in: stale.map((op) => op.id) },
        status: { in: [...activeStatuses] },
        // Corrida: se o worker registrou progresso desde a leitura, não mata.
        updatedAt: { lt: cutoff },
      },
      data: {
        status: "FAILED",
        finishedAt: now,
        errors: [
          {
            itemId: "__operation__",
            message:
              "Importação interrompida: sem progresso por tempo excessivo (job perdido ou worker reiniciado).",
            attempt: 0,
            at: now.toISOString(),
          },
        ],
      },
    });
  }

  const active = live[0];
  if (active) {
    return NextResponse.json(
      {
        message:
          "Já existe uma importação em andamento nesta organização. Aguarde a atual concluir antes de iniciar outra.",
        operationId: active.id,
      },
      { status: 409 },
    );
  }
  return null;
}
