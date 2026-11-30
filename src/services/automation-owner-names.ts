/**
 * Nome/e-mail dos responsáveis no passo Webhook:
 *  - `{{deal.ownerName}}` / `{{deal.ownerEmail}}`        → responsável do negócio
 *  - `{{contact.assignedToName}}` / `{{contact.assignedToEmail}}` → responsável do contato
 *
 * O contexto da automação só carrega os IDs (`deal.ownerId`,
 * `contact.assignedToId`); a busca do usuário acontece aqui, e só quando
 * algum template do passo cita esses tokens.
 *
 * Mantenha alinhado com `frontend: src/lib/automation-webhook-variables.ts`.
 */
import { prisma } from "@/lib/prisma";

const TOKENS = ["deal.ownerName", "deal.ownerEmail", "contact.assignedToName", "contact.assignedToEmail"];

export function webhookUsesOwnerNames(cfg: Record<string, unknown>): boolean {
  try {
    const raw = JSON.stringify(cfg);
    return TOKENS.some((t) => raw.includes(t));
  } catch {
    return false;
  }
}

type Named = { name: string | null; email: string | null };

/**
 * Devolve `deal`/`contact` do root com os campos de nome acrescentados.
 * Sem responsável → string vazia (o token sai vazio).
 */
export async function withOwnerNames(root: Record<string, unknown>): Promise<{
  deal: Record<string, unknown> | null;
  contact: Record<string, unknown> | null;
}> {
  const deal = (root.deal ?? null) as Record<string, unknown> | null;
  const contact = (root.contact ?? null) as Record<string, unknown> | null;
  const dealOwnerId = typeof deal?.ownerId === "string" ? deal.ownerId : null;
  const contactOwnerId = typeof contact?.assignedToId === "string" ? contact.assignedToId : null;
  const ids = [...new Set([dealOwnerId, contactOwnerId].filter((v): v is string => Boolean(v)))];
  const users = ids.length
    ? await prisma.user.findMany({
        where: { id: { in: ids } },
        select: { id: true, name: true, email: true },
      })
    : [];
  const byId = new Map<string, Named>(users.map((u) => [u.id, u]));
  const dealOwner = dealOwnerId ? byId.get(dealOwnerId) : undefined;
  const contactOwner = contactOwnerId ? byId.get(contactOwnerId) : undefined;
  return {
    deal: deal
      ? { ...deal, ownerName: dealOwner?.name ?? "", ownerEmail: dealOwner?.email ?? "" }
      : null,
    contact: contact
      ? {
          ...contact,
          assignedToName: contactOwner?.name ?? "",
          assignedToEmail: contactOwner?.email ?? "",
        }
      : null,
  };
}
