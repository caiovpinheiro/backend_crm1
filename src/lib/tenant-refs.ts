/**
 * Referências recebidas do cliente (ids de usuário/contato) precisam ser da
 * organização atual antes de virarem FK. A extension do Prisma filtra o
 * `where`, mas NÃO valida FK escalar em `data` (ver `prisma.ts`, "risco
 * residual") e `User` é global — um `ownerId` de outra org gravado num deal
 * expõe nome/e-mail/foto dessa pessoa via `include` (Etapa 1, bloqueador B6).
 *
 * Memo curto por org: imports chamam isto por linha (até 100k).
 */
import { prisma } from "@/lib/prisma";
import { getRequestContext } from "@/lib/request-context";

const TTL_MS = 60_000;
const MAX_ENTRIES = 5_000;
const memo = new Map<string, { ok: boolean; exp: number }>();

/**
 * Org do contexto. `null` = super-admin sem org (bypass, igual à extension).
 * `undefined` = sem RequestContext: a extension ainda tenta o cookie da
 * sessão (ou lança), então aqui não se bloqueia o fluxo — o contato segue
 * conferido pelo `prisma` escopado; o usuário fica sem a checagem extra.
 */
function currentOrgId(): string | null | undefined {
  const ctx = getRequestContext();
  if (!ctx) return undefined;
  return ctx.organizationId ?? null;
}

async function memoized(key: string, check: () => Promise<boolean>): Promise<boolean> {
  const now = Date.now();
  const hit = memo.get(key);
  if (hit && hit.exp > now) return hit.ok;
  const ok = await check();
  if (memo.size >= MAX_ENTRIES) memo.clear();
  memo.set(key, { ok, exp: now + TTL_MS });
  return ok;
}

/** Usuário (humano ou IA) pertence à org atual. */
export async function userBelongsToCurrentOrg(userId: string): Promise<boolean> {
  const orgId = currentOrgId();
  if (!orgId) return true;
  return memoized(`u\u0000${orgId}\u0000${userId}`, async () =>
    Boolean(
      await prisma.user.findFirst({
        where: { id: userId, organizationId: orgId },
        select: { id: true },
      }),
    ),
  );
}

/** Contato pertence à org atual (`prisma` escopado: outra org = inexistente). */
export async function contactBelongsToCurrentOrg(contactId: string): Promise<boolean> {
  const orgId = currentOrgId();
  if (orgId === null) return true;
  const check = async () =>
    Boolean(await prisma.contact.findFirst({ where: { id: contactId }, select: { id: true } }));
  if (orgId === undefined) return check();
  return memoized(`c\u0000${orgId}\u0000${contactId}`, check);
}

/**
 * `code = "P2003"` de propósito: é o código de FK inválida do Prisma, que as
 * rotas de deal/lead e o import já traduzem para 400 "Referência inválida"
 * — id de outra org responde igual a id inexistente (sem revelar nada).
 */
export class TenantRefError extends Error {
  readonly code = "P2003";
  constructor(readonly reason: "INVALID_OWNER" | "INVALID_CONTACT") {
    super(reason);
    this.name = "TenantRefError";
  }
}

/** Lança `TenantRefError` se `ownerId`/`contactId` informados não forem da org. */
export async function assertDealRefsInOrg(data: {
  ownerId?: string | null;
  contactId?: string | null;
}): Promise<void> {
  if (data.ownerId && !(await userBelongsToCurrentOrg(data.ownerId))) {
    throw new TenantRefError("INVALID_OWNER");
  }
  if (data.contactId && !(await contactBelongsToCurrentOrg(data.contactId))) {
    throw new TenantRefError("INVALID_CONTACT");
  }
}

/** Só para testes. */
export function clearTenantRefsMemoForTests(): void {
  memo.clear();
}
