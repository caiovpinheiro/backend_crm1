/**
 * Empresa vinculada à TAREFA que disparou a automação, exposta no passo
 * Webhook como `{{activityCompany.<campo>}}` (ex.: `{{activityCompany.id}}`).
 *
 * Vale para os gatilhos de tarefa ("Tarefa criada no negócio" e "Horário da
 * tarefa"), que trazem `data.activityId`. Lê a empresa atual da tarefa no
 * momento do passo. Sem tarefa ou sem empresa → `activityCompany: null`.
 *
 * Na tela de Empresas o CNPJ fica na coluna `size` e o e-mail em `domain`;
 * aqui saem com os nomes de negócio (`cnpj`, `email`).
 *
 * Mantenha os campos alinhados com o grupo "Empresa da tarefa" em
 * `frontend: src/lib/automation-webhook-variables.ts`.
 */
import { prisma } from "@/lib/prisma";

export type WebhookActivityCompany = {
  id: string;
  number: number;
  name: string;
  cnpj: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  cep: string | null;
  city: string | null;
  state: string | null;
  industry: string | null;
};

/** Algum template do passo cita a empresa da tarefa? Evita a query em todo webhook. */
export function webhookUsesActivityCompany(cfg: Record<string, unknown>): boolean {
  try {
    return JSON.stringify(cfg).includes("activityCompany");
  } catch {
    return false;
  }
}

export async function loadActivityCompanyForWebhook(
  data: Record<string, unknown> | null | undefined,
): Promise<{ activityCompany: WebhookActivityCompany | null }> {
  const activityId = typeof data?.activityId === "string" ? data.activityId : null;
  if (!activityId) return { activityCompany: null };
  const activity = await prisma.activity.findFirst({
    where: { id: activityId },
    select: {
      company: {
        select: {
          id: true,
          number: true,
          name: true,
          size: true,
          domain: true,
          phone: true,
          address: true,
          cep: true,
          city: true,
          state: true,
          industry: true,
        },
      },
    },
  });
  const c = activity?.company;
  if (!c) return { activityCompany: null };
  return {
    activityCompany: {
      id: c.id,
      number: c.number,
      name: c.name,
      cnpj: c.size,
      email: c.domain,
      phone: c.phone,
      address: c.address,
      cep: c.cep,
      city: c.city,
      state: c.state,
      industry: c.industry,
    },
  };
}
