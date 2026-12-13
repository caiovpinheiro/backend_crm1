/**
 * Suspensão efetiva de empresa (Etapa 2.1).
 *
 * A sessão e o token de API já recusam empresa fora de ACTIVE. Faltavam os
 * caminhos sem sessão: filas (BullMQ), sweepers, webhooks e o worker do
 * WhatsApp por QR. Todos consultam `isOrgBlocked` antes de trabalhar.
 *
 * Bloqueada = SUSPENDED ou ARCHIVED. Empresa inexistente não é tratada aqui
 * (o próprio processamento falha como antes).
 *
 * Cache em memória por processo (`ORG_STATUS_CACHE_MS`, padrão 30 s): a
 * suspensão chega a todos os processos em até esse tempo; no processo que
 * mudou o status, na hora (`invalidateOrgStatus`). Falha ao ler o banco =
 * libera (fail-open): banco instável não pode parar todas as empresas.
 */
import type { Job } from "bullmq";

import { getLogger } from "@/lib/logger";
import { prismaBase } from "@/lib/prisma-base";

const log = getLogger("org-status");

type CachedStatus = { at: number; status: string | null };
const statusCache = new Map<string, CachedStatus>();

function cacheMs(): number {
  const n = Number(process.env.ORG_STATUS_CACHE_MS);
  return Number.isFinite(n) && n >= 0 ? n : 30_000;
}

export const ORG_BLOCKED_STATUSES: ReadonlySet<string> = new Set(["SUSPENDED", "ARCHIVED"]);

export class OrgSuspendedError extends Error {
  readonly organizationId: string;
  constructor(organizationId: string) {
    super("Empresa suspensa: operação não executada.");
    this.name = "OrgSuspendedError";
    this.organizationId = organizationId;
  }
}

async function readStatus(organizationId: string): Promise<string | null> {
  const hit = statusCache.get(organizationId);
  if (hit && Date.now() - hit.at < cacheMs()) return hit.status;
  const row = await prismaBase.organization.findUnique({
    where: { id: organizationId },
    select: { status: true },
  });
  const status = row?.status ?? null;
  statusCache.set(organizationId, { at: Date.now(), status });
  return status;
}

/** true quando a empresa está suspensa ou arquivada. */
export async function isOrgBlocked(organizationId: string | null | undefined): Promise<boolean> {
  if (!organizationId) return false;
  try {
    const status = await readStatus(organizationId);
    return status !== null && ORG_BLOCKED_STATUSES.has(status);
  } catch (err) {
    log.warn({ err, organizationId }, "falha ao ler o status da empresa — liberado (fail-open)");
    return false;
  }
}

export async function assertOrgActive(organizationId: string | null | undefined): Promise<void> {
  if (organizationId && (await isOrgBlocked(organizationId))) {
    throw new OrgSuspendedError(organizationId);
  }
}

/** Descarta o status em cache (chamar ao mudar o status da empresa). */
export function invalidateOrgStatus(organizationId?: string): void {
  if (organizationId) statusCache.delete(organizationId);
  else statusCache.clear();
}

type OrgJobData = { organizationId?: string | null };

/**
 * Envolve o processador de uma fila: job de empresa bloqueada não roda, é
 * concluído sem erro (sem novas tentativas) e registrado no log. `onBlocked`
 * deixa a fila marcar o item como não feito (ex.: mensagem com falha).
 */
export function guardOrgJob<T extends OrgJobData, R>(
  queue: string,
  processor: (job: Job<T>) => Promise<R>,
  onBlocked?: (job: Job<T>) => Promise<void>,
): (job: Job<T>) => Promise<R | undefined> {
  return async (job: Job<T>) => {
    const organizationId = job.data?.organizationId ?? null;
    if (organizationId && (await isOrgBlocked(organizationId))) {
      log.warn({ queue, jobId: job.id, organizationId }, "job de empresa suspensa descartado");
      if (onBlocked) {
        try {
          await onBlocked(job);
        } catch (err) {
          log.warn({ err, queue, jobId: job.id }, "falha ao registrar job descartado por suspensão");
        }
      }
      return undefined;
    }
    return processor(job);
  };
}

/** Só testes. */
export function resetOrgStatusCacheForTests(): void {
  statusCache.clear();
}
