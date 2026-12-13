/**
 * Limpeza segura de cadastros públicos nunca confirmados (Etapa 2.1).
 *
 * Candidata = empresa que TODAS as condições abaixo descrevem:
 *   - nasceu do cadastro público: `createdById` aponta para o próprio admin
 *     da empresa (empresa criada pelo super-admin aponta para ele, que não é
 *     membro dela);
 *   - mais velha que `UNVERIFIED_SIGNUP_CLEANUP_DAYS` (padrão 14, mínimo 3);
 *   - onboarding nunca concluído;
 *   - um único usuário, o criador, com e-mail nunca confirmado;
 *   - nenhum canal, contato, negócio, conversa, mensagem, empresa (cliente),
 *     produto, automação, token de API ou convite.
 *
 * Padrão = só relatório. Apagar exige `apply: true` explícito (rota do
 * super-admin) ou `UNVERIFIED_SIGNUP_CLEANUP_APPLY=1` no job diário. Cada
 * empresa é reconferida dentro da transação, com trava na linha, antes de
 * apagar; qualquer dado novo faz a empresa ser mantida. Apagar a empresa
 * libera o slug e o e-mail. Cada exclusão vai para `audit_logs`.
 */
import { createHash } from "node:crypto";

import { Prisma } from "@prisma/client";

import { logAudit } from "@/lib/audit/log";
import { cache } from "@/lib/cache";
import { getLogger } from "@/lib/logger";
import { prismaBase } from "@/lib/prisma-base";

const log = getLogger("unverified-signup-cleanup");

export type CleanupCandidate = {
  organizationId: string;
  slug: string;
  createdAt: Date;
  /** Hash curto do e-mail do admin (nunca o e-mail em claro no log). */
  adminEmailHash: string;
};

export type CleanupResult = {
  apply: boolean;
  olderThanDays: number;
  candidates: CleanupCandidate[];
  deleted: string[];
  kept: Array<{ organizationId: string; reason: string }>;
};

export function cleanupMinAgeDays(): number {
  const n = Number(process.env.UNVERIFIED_SIGNUP_CLEANUP_DAYS);
  if (!Number.isFinite(n) || n <= 0) return 14;
  return Math.max(3, Math.floor(n));
}

/** Condições "sem nenhum dado" — mesma lista na busca e na reconferência. */
function noDataSql(orgAlias: string): Prisma.Sql {
  const o = Prisma.raw(orgAlias);
  return Prisma.sql`
    NOT EXISTS (SELECT 1 FROM channels x WHERE x."organizationId" = ${o}.id)
    AND NOT EXISTS (SELECT 1 FROM contacts x WHERE x."organizationId" = ${o}.id)
    AND NOT EXISTS (SELECT 1 FROM deals x WHERE x."organizationId" = ${o}.id)
    AND NOT EXISTS (SELECT 1 FROM conversations x WHERE x."organizationId" = ${o}.id)
    AND NOT EXISTS (SELECT 1 FROM messages x WHERE x."organizationId" = ${o}.id)
    AND NOT EXISTS (SELECT 1 FROM companies x WHERE x."organizationId" = ${o}.id)
    AND NOT EXISTS (SELECT 1 FROM products x WHERE x."organizationId" = ${o}.id)
    AND NOT EXISTS (SELECT 1 FROM automations x WHERE x."organizationId" = ${o}.id)
    AND NOT EXISTS (SELECT 1 FROM api_tokens x WHERE x."organizationId" = ${o}.id)
    AND NOT EXISTS (SELECT 1 FROM organization_invites x WHERE x."organizationId" = ${o}.id)
    AND (SELECT count(*) FROM users x WHERE x."organizationId" = ${o}.id) = 1`;
}

function candidateWhere(cutoff: Date): Prisma.Sql {
  return Prisma.sql`
    o."createdAt" < ${cutoff}
    AND o."onboardingCompletedAt" IS NULL
    AND u."organizationId" = o.id
    AND u."emailVerifiedAt" IS NULL
    AND u."isSuperAdmin" = false
    AND ${noDataSql("o")}`;
}

function emailHash(email: string): string {
  return createHash("sha256").update(email.trim().toLowerCase()).digest("hex").slice(0, 12);
}

export async function findUnverifiedSignupCandidates(
  now: Date = new Date(),
  limit = 200,
): Promise<CleanupCandidate[]> {
  const cutoff = new Date(now.getTime() - cleanupMinAgeDays() * 86_400_000);
  // raw-sql-revisado: varredura da plataforma entre empresas (job diário / super-admin); só lê id, slug e data da empresa e o e-mail do admin (vira hash), NOT EXISTS por organizationId.
  const rows = await prismaBase.$queryRaw<Array<{ id: string; slug: string; createdAt: Date; email: string }>>`
    SELECT o.id, o.slug, o."createdAt", u.email
      FROM organizations o
      JOIN users u ON u.id = o."createdById"
     WHERE ${candidateWhere(cutoff)}
     ORDER BY o."createdAt" ASC
     LIMIT ${Math.max(1, Math.min(1000, limit))}`;
  return rows.map((r) => ({
    organizationId: r.id,
    slug: r.slug,
    createdAt: r.createdAt,
    adminEmailHash: emailHash(r.email),
  }));
}

export async function runUnverifiedSignupCleanup(opts: {
  apply: boolean;
  now?: Date;
  limit?: number;
  actorId?: string | null;
}): Promise<CleanupResult> {
  const now = opts.now ?? new Date();
  const candidates = await findUnverifiedSignupCandidates(now, opts.limit);
  const result: CleanupResult = {
    apply: opts.apply,
    olderThanDays: cleanupMinAgeDays(),
    candidates,
    deleted: [],
    kept: [],
  };
  if (!opts.apply) return result;

  const cutoff = new Date(now.getTime() - cleanupMinAgeDays() * 86_400_000);
  for (const c of candidates) {
    try {
      const deleted = await prismaBase.$transaction(async (tx) => {
        // Trava a linha da empresa e reconfere tudo: entre a busca e aqui o
        // admin pode ter confirmado o e-mail ou criado algum dado.
        // raw-sql-revisado: reconfere UMA empresa (id ligado) com trava FOR UPDATE antes de apagar; mesmos critérios da busca.
        const still = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT o.id
            FROM organizations o
            JOIN users u ON u.id = o."createdById"
           WHERE o.id = ${c.organizationId} AND ${candidateWhere(cutoff)}
           FOR UPDATE OF o`;
        if (still.length === 0) return false;
        await tx.organization.delete({ where: { id: c.organizationId } });
        return true;
      });
      if (!deleted) {
        result.kept.push({ organizationId: c.organizationId, reason: "mudou desde a busca" });
        continue;
      }
      result.deleted.push(c.organizationId);
      await logAudit({
        entity: "organization",
        action: "delete",
        entityId: c.organizationId,
        organizationId: null,
        actorId: opts.actorId ?? null,
        metadata: {
          reason: "unverified_signup_cleanup",
          slug: c.slug,
          createdAt: c.createdAt.toISOString(),
          adminEmailHash: c.adminEmailHash,
          olderThanDays: result.olderThanDays,
        },
      });
    } catch (err) {
      log.error({ err, organizationId: c.organizationId }, "falha ao apagar cadastro não confirmado");
      result.kept.push({ organizationId: c.organizationId, reason: "erro" });
    }
  }
  return result;
}

// ── Job diário (uma instância por dia, trava no Redis) ─────────

const TICK_MS = 60 * 60_000;
let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

export function isCleanupApplyEnabled(): boolean {
  return process.env.UNVERIFIED_SIGNUP_CLEANUP_APPLY === "1";
}

export async function runUnverifiedSignupCleanupTick(now: Date = new Date()): Promise<CleanupResult | null> {
  const day = now.toISOString().slice(0, 10);
  if (!(await cache.tryClaim(`unverified-signup-cleanup:${day}`, 26 * 3600))) return null;
  const res = await runUnverifiedSignupCleanup({ apply: isCleanupApplyEnabled(), now });
  log.info(
    {
      apply: res.apply,
      olderThanDays: res.olderThanDays,
      candidates: res.candidates.length,
      deleted: res.deleted.length,
      kept: res.kept.length,
    },
    res.apply
      ? "[unverified-signup-cleanup] rodada diária concluída"
      : "[unverified-signup-cleanup] relatório diário (nada apagado; UNVERIFIED_SIGNUP_CLEANUP_APPLY=1 para apagar)",
  );
  return res;
}

/** `UNVERIFIED_SIGNUP_CLEANUP_WORKER=0` desliga o job (relatório ou limpeza). */
export function startUnverifiedSignupCleanupSweeper(): void {
  if (timer || process.env.UNVERIFIED_SIGNUP_CLEANUP_WORKER === "0") return;
  const tick = () => {
    if (running) return;
    running = true;
    void runUnverifiedSignupCleanupTick()
      .catch((err) => log.error({ err }, "[unverified-signup-cleanup] rodada falhou"))
      .finally(() => {
        running = false;
      });
  };
  timer = setInterval(tick, TICK_MS);
  timer.unref?.();
}

export function stopUnverifiedSignupCleanupSweeper(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
}
