/**
 * Aviso por template WhatsApp (Meta Cloud API) para usuários da própria org —
 * gestores, não clientes. Usado por serviço externo (ex.: inscrição automática
 * desligou a automação e precisa avisar quem cuida do fluxo manual).
 *
 * - Destino: `User.phone` (texto livre, normalizado com `normalizePhone`).
 *   Os `userIds` informados ou, sem eles, os usuários com `role` em `roles`
 *   (padrão ADMIN + MANAGER). Só humanos, sem usuário anonimizado.
 * - Canal: o `channelId` pedido ou o WhatsApp Meta CONNECTED mais antigo da
 *   org (mesma regra do executor de automações). Nunca o singleton de env.
 * - Não cria conversa nem mensagem no inbox: é aviso interno.
 * - Telefone sai sempre mascarado (`***1234`) na resposta e no log.
 * - `dryRun`: resolve canal, destinatários e `components`, sem chamar a Meta.
 *
 * Envio síncrono (o chamador quer saber quem recebeu): 1 tentativa por
 * destinatário, 10 s de timeout, 5 em paralelo, teto de 50 destinatários.
 */
import { getLogger } from "@/lib/logger";
import { buildTemplateComponents } from "@/lib/meta-whatsapp/build-template-components";
import {
  formatMetaSendError,
  isMetaGraphError,
  metaClientFromConfig,
} from "@/lib/meta-whatsapp/client";
import { normalizePhone } from "@/lib/phone";
import { maskPhone } from "@/lib/pii-mask";
import { prisma } from "@/lib/prisma";
import { isProactiveSendHeldError, PROACTIVE_SENDS_STOPPED_CODE } from "@/lib/proactive-send-guard";

const log = getLogger("manager-whatsapp-notify");

export const MANAGER_NOTIFY_ROLES = ["ADMIN", "MANAGER"] as const;
export type ManagerNotifyRole = (typeof MANAGER_NOTIFY_ROLES)[number];

export const MANAGER_NOTIFY_MAX_RECIPIENTS = 50;
const SEND_CONCURRENCY = 5;
const SEND_TIMEOUT_MS = 10_000;

export type NotifyManagersInput = {
  organizationId: string;
  templateName: string;
  languageCode: string;
  /** Parâmetros posicionais do corpo: `variables[0]` → `{{1}}`. */
  variables: string[];
  userIds?: string[];
  roles?: ManagerNotifyRole[];
  channelId?: string;
  dryRun?: boolean;
};

export type NotifyManagersRecipient = {
  userId: string;
  name: string | null;
  role: string | null;
  /** Mascarado: `***1234`. Vazio quando o usuário não tem telefone. */
  phone: string;
  /** `ready` só no dryRun. */
  status: "sent" | "ready" | "failed" | "skipped";
  messageId?: string;
  error?: { code: string; message: string };
};

export type NotifyManagersResult = {
  ok: boolean;
  dryRun: boolean;
  channel: { id: string; name: string };
  template: { name: string; languageCode: string; components: unknown[] };
  summary: {
    total: number;
    sent: number;
    ready: number;
    failed: number;
    skipped: number;
    /** Mais usuários casaram do que o teto; só os primeiros foram considerados. */
    truncated: boolean;
  };
  results: NotifyManagersRecipient[];
};

export class NotifyManagersError extends Error {
  constructor(
    readonly code:
      | "CHANNEL_NOT_FOUND"
      | "CHANNEL_NOT_CONNECTED"
      | "NO_META_CHANNEL"
      | "CHANNEL_NOT_CONFIGURED",
    readonly httpStatus: 404 | 409,
    message: string,
  ) {
    super(message);
    this.name = "NotifyManagersError";
  }
}

/** Erro da Meta pode citar o número: some com qualquer sequência longa de dígitos. */
function redactDigits(text: string): string {
  return text.replace(/\+?\d[\d\s-]{6,}\d/g, "***").slice(0, 500);
}

async function resolveChannel(organizationId: string, channelId?: string) {
  const base = { organizationId, type: "WHATSAPP" as const, provider: "META_CLOUD_API" as const };
  const select = { id: true, name: true, status: true, config: true } as const;
  let channel;
  if (channelId) {
    channel = await prisma.channel.findFirst({ where: { ...base, id: channelId }, select });
    if (!channel) {
      throw new NotifyManagersError(
        "CHANNEL_NOT_FOUND",
        404,
        "Canal WhatsApp Cloud API não encontrado nesta organização.",
      );
    }
    if (channel.status !== "CONNECTED") {
      throw new NotifyManagersError("CHANNEL_NOT_CONNECTED", 409, "Canal WhatsApp não está conectado.");
    }
  } else {
    channel = await prisma.channel.findFirst({
      where: { ...base, status: "CONNECTED" },
      select,
      orderBy: { createdAt: "asc" },
    });
    if (!channel) {
      throw new NotifyManagersError(
        "NO_META_CHANNEL",
        409,
        "Organização sem canal WhatsApp Cloud API conectado.",
      );
    }
  }
  const client = metaClientFromConfig(channel.config as Record<string, unknown> | null, {
    allowEnvFallback: false,
  });
  if (!client.configured) {
    throw new NotifyManagersError(
      "CHANNEL_NOT_CONFIGURED",
      409,
      "Canal WhatsApp sem token ou phoneNumberId configurado.",
    );
  }
  return { channel: { id: channel.id, name: channel.name }, client };
}

async function mapLimited<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return out;
}

export async function notifyManagersByTemplate(
  input: NotifyManagersInput,
): Promise<NotifyManagersResult> {
  const dryRun = input.dryRun === true;
  const { channel, client } = await resolveChannel(input.organizationId, input.channelId);

  const components = buildTemplateComponents(
    input.variables.map((value, i) => ({ key: String(i + 1), value })),
  );

  // User não passa pela extension de org-scope: o filtro de org é explícito.
  const userIds = input.userIds ?? [];
  const roles = input.roles?.length ? input.roles : [...MANAGER_NOTIFY_ROLES];
  const users = await prisma.user.findMany({
    where: {
      organizationId: input.organizationId,
      type: "HUMAN",
      isErased: false,
      ...(userIds.length > 0 ? { id: { in: userIds } } : { role: { in: roles } }),
    },
    select: { id: true, name: true, role: true, phone: true },
    orderBy: [{ role: "asc" }, { name: "asc" }],
    take: MANAGER_NOTIFY_MAX_RECIPIENTS + 1,
  });
  const truncated = users.length > MANAGER_NOTIFY_MAX_RECIPIENTS;
  const considered = users.slice(0, MANAGER_NOTIFY_MAX_RECIPIENTS);

  const results: NotifyManagersRecipient[] = [];
  const toSend: { result: NotifyManagersRecipient; to: string }[] = [];
  const seenPhones = new Set<string>();

  for (const u of considered) {
    const raw = u.phone?.trim() ?? "";
    const e164 = normalizePhone(raw);
    const result: NotifyManagersRecipient = {
      userId: u.id,
      name: u.name ?? null,
      role: u.role ?? null,
      phone: raw ? maskPhone(raw) : "",
      status: "skipped",
    };
    results.push(result);
    if (!raw) {
      result.error = { code: "NO_PHONE", message: "Usuário sem telefone cadastrado." };
    } else if (!e164) {
      result.error = { code: "INVALID_PHONE", message: "Telefone do usuário inválido." };
    } else if (seenPhones.has(e164)) {
      result.error = { code: "DUPLICATE_PHONE", message: "Telefone já recebe por outro usuário." };
    } else {
      seenPhones.add(e164);
      toSend.push({ result, to: e164.replace(/^\+/, "") });
    }
  }

  const foundIds = new Set(considered.map((u) => u.id));
  for (const id of userIds) {
    if (foundIds.has(id) || truncated) continue;
    results.push({
      userId: id,
      name: null,
      role: null,
      phone: "",
      status: "skipped",
      error: { code: "USER_NOT_FOUND", message: "Usuário não encontrado nesta organização." },
    });
  }

  if (dryRun) {
    for (const s of toSend) s.result.status = "ready";
  } else {
    await mapLimited(toSend, SEND_CONCURRENCY, async ({ result, to }) => {
      try {
        const res = await client.sendTemplate(
          to,
          input.templateName,
          input.languageCode,
          components,
          undefined,
          { maxAttempts: 1, timeoutMs: SEND_TIMEOUT_MS },
        );
        result.status = "sent";
        const messageId = res?.messages?.[0]?.id;
        if (messageId) result.messageId = messageId;
      } catch (err) {
        result.status = "failed";
        // Kill switch (E0.1): a rota só aceita Bearer, então o envio roda no
        // escopo `api_external` e a Meta relê a chave; retido = nada saiu.
        const code = isProactiveSendHeldError(err)
          ? PROACTIVE_SENDS_STOPPED_CODE
          : isMetaGraphError(err) && err.code != null
            ? `META_${err.code}`
            : err instanceof Error && /timeout|abort/i.test(err.name)
              ? "TIMEOUT"
              : "SEND_FAILED";
        result.error = { code, message: redactDigits(formatMetaSendError(err)) };
        log.warn(
          { userId: result.userId, phone: result.phone, code },
          "[notify-managers] envio do template falhou",
        );
      }
    });
  }

  const count = (s: NotifyManagersRecipient["status"]) =>
    results.filter((r) => r.status === s).length;
  const summary = {
    total: results.length,
    sent: count("sent"),
    ready: count("ready"),
    failed: count("failed"),
    skipped: count("skipped"),
    truncated,
  };

  log.info(
    {
      organizationId: input.organizationId,
      channelId: channel.id,
      template: input.templateName,
      dryRun,
      ...summary,
    },
    "[notify-managers] concluído",
  );

  return {
    ok: summary.failed === 0 && (dryRun ? summary.ready : summary.sent) > 0,
    dryRun,
    channel,
    template: { name: input.templateName, languageCode: input.languageCode, components },
    summary,
    results,
  };
}
