import { NextResponse } from "next/server";

import { withIntegrationsApi } from "@/lib/integrations-api";
import {
  MANAGER_NOTIFY_MAX_RECIPIENTS,
  MANAGER_NOTIFY_ROLES,
  NotifyManagersError,
  notifyManagersByTemplate,
  type ManagerNotifyRole,
} from "@/services/manager-whatsapp-notify";

const TEMPLATE_NAME_RE = /^[a-z0-9_]{1,512}$/;
const LANGUAGE_CODE_RE = /^[a-z]{2,3}(_[A-Z]{2,3})?$/;
const MAX_VARIABLES = 20;
const MAX_VARIABLE_LENGTH = 1024;

type ParsedBody = {
  templateName: string;
  languageCode: string;
  variables: string[];
  userIds?: string[];
  roles?: ManagerNotifyRole[];
  channelId?: string;
  dryRun: boolean;
};

/** A Meta recusa parâmetro com quebra de linha, tab ou 4+ espaços seguidos. */
function normalizeVariable(value: string): string {
  return value.replace(/[\r\n\t]+/g, " ").replace(/ {4,}/g, "   ").trim();
}

function parseBody(body: unknown): ParsedBody | { error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "Corpo inválido." };
  }
  const b = body as Record<string, unknown>;

  const templateName = typeof b.templateName === "string" ? b.templateName.trim() : "";
  if (!TEMPLATE_NAME_RE.test(templateName)) {
    return { error: "templateName inválido (minúsculas, números e _)." };
  }
  const languageCode = typeof b.languageCode === "string" ? b.languageCode.trim() : "";
  if (!LANGUAGE_CODE_RE.test(languageCode)) {
    return { error: "languageCode inválido (ex.: pt_BR)." };
  }

  if (!Array.isArray(b.variables)) {
    return { error: "variables deve ser um array de strings (pode ser vazio)." };
  }
  if (b.variables.length > MAX_VARIABLES) {
    return { error: `No máximo ${MAX_VARIABLES} variáveis.` };
  }
  const variables: string[] = [];
  for (const v of b.variables) {
    if (typeof v !== "string") return { error: "variables deve conter só strings." };
    const norm = normalizeVariable(v);
    if (norm.length > MAX_VARIABLE_LENGTH) {
      return { error: `Cada variável aceita até ${MAX_VARIABLE_LENGTH} caracteres.` };
    }
    variables.push(norm);
  }

  let userIds: string[] | undefined;
  if (b.userIds !== undefined && b.userIds !== null) {
    if (!Array.isArray(b.userIds)) return { error: "userIds deve ser um array de ids." };
    userIds = [];
    for (const raw of b.userIds) {
      const id = typeof raw === "string" ? raw.trim() : "";
      if (!id) return { error: "Cada userId deve ser uma string não vazia." };
      if (!userIds.includes(id)) userIds.push(id);
    }
    if (userIds.length > MANAGER_NOTIFY_MAX_RECIPIENTS) {
      return { error: `No máximo ${MANAGER_NOTIFY_MAX_RECIPIENTS} userIds.` };
    }
  }

  let roles: ManagerNotifyRole[] | undefined;
  if (b.roles !== undefined && b.roles !== null) {
    if (!Array.isArray(b.roles)) return { error: "roles deve ser um array." };
    roles = [];
    for (const r of b.roles) {
      if (!(MANAGER_NOTIFY_ROLES as readonly unknown[]).includes(r)) {
        return { error: `roles aceita só ${MANAGER_NOTIFY_ROLES.join(", ")}.` };
      }
      if (!roles.includes(r as ManagerNotifyRole)) roles.push(r as ManagerNotifyRole);
    }
  }

  let channelId: string | undefined;
  if (b.channelId !== undefined && b.channelId !== null) {
    if (typeof b.channelId !== "string" || !b.channelId.trim()) {
      return { error: "channelId deve ser uma string não vazia." };
    }
    channelId = b.channelId.trim();
  }

  if (b.dryRun !== undefined && typeof b.dryRun !== "boolean") {
    return { error: "dryRun deve ser true ou false." };
  }

  return {
    templateName,
    languageCode,
    variables,
    userIds,
    roles,
    channelId,
    dryRun: b.dryRun === true,
  };
}

/**
 * POST /api/integrations/inscricao/notify-managers
 *
 * Envia um template WhatsApp aprovado aos gestores da org (`User.phone`).
 * Só Bearer (`withIntegrationsApi`, mesma base das rotas da régua);
 * permissão `conversation:send_template`. `dryRun: true` valida e monta sem
 * chamar a Meta. Contrato em API_REFERENCE.md §9.3.
 */
export async function POST(request: Request) {
  return withIntegrationsApi(request, "conversation:send_template", async (user) => {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ message: "JSON inválido." }, { status: 400 });
    }
    const parsed = parseBody(body);
    if ("error" in parsed) {
      return NextResponse.json({ message: parsed.error }, { status: 400 });
    }

    try {
      const result = await notifyManagersByTemplate({ organizationId: user.organizationId, ...parsed });
      return NextResponse.json(result);
    } catch (err) {
      if (err instanceof NotifyManagersError) {
        return NextResponse.json({ message: err.message, code: err.code }, { status: err.httpStatus });
      }
      throw err;
    }
  });
}
