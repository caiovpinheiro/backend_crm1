import { NextResponse } from "next/server";

import { logAudit } from "@/lib/audit/log";
import { requireSuperAdmin } from "@/lib/auth-helpers";
import {
  SIGNUPS_BLOCKED_DOMAINS_KEY,
  SIGNUPS_MODE_KEY,
  getBlockedEmailDomains,
  getSignupsMode,
  isCaptchaEnabled,
  parseDomainList,
} from "@/lib/platform/signup-policy";
import { prismaBase } from "@/lib/prisma-base";

export const runtime = "nodejs";

/**
 * Controle do cadastro público pelo super-admin (Etapa 2.1).
 * `GET`: modo atual, domínios recusados e se o captcha está ligado.
 * `PUT { mode?: "open" | "closed", blockedEmailDomains?: string[] | string }`.
 * Vale na hora em todas as réplicas (leitura sem cache). Cada mudança vai
 * para `audit_logs`.
 */
export async function GET() {
  const r = await requireSuperAdmin();
  if (!r.ok) return r.response;
  return NextResponse.json({
    mode: await getSignupsMode(),
    blockedEmailDomains: await getBlockedEmailDomains(),
    captchaEnabled: isCaptchaEnabled(),
  });
}

export async function PUT(request: Request) {
  const r = await requireSuperAdmin();
  if (!r.ok) return r.response;

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ message: "JSON inválido." }, { status: 400 });
  }

  const before = { mode: await getSignupsMode(), blockedEmailDomains: await getBlockedEmailDomains() };

  if (body.mode !== undefined) {
    if (body.mode !== "open" && body.mode !== "closed") {
      return NextResponse.json({ message: "mode deve ser \"open\" ou \"closed\"." }, { status: 400 });
    }
    await prismaBase.systemSetting.upsert({
      where: { key: SIGNUPS_MODE_KEY },
      update: { value: body.mode },
      create: { key: SIGNUPS_MODE_KEY, value: body.mode },
    });
  }

  if (body.blockedEmailDomains !== undefined) {
    const raw = Array.isArray(body.blockedEmailDomains)
      ? body.blockedEmailDomains.map(String).join(",")
      : String(body.blockedEmailDomains ?? "");
    const domains = parseDomainList(raw);
    if (domains.length > 5000) {
      return NextResponse.json({ message: "Lista longa demais (máximo 5000 domínios)." }, { status: 400 });
    }
    await prismaBase.systemSetting.upsert({
      where: { key: SIGNUPS_BLOCKED_DOMAINS_KEY },
      update: { value: domains.join(",") },
      create: { key: SIGNUPS_BLOCKED_DOMAINS_KEY, value: domains.join(",") },
    });
  }

  const after = { mode: await getSignupsMode(), blockedEmailDomains: await getBlockedEmailDomains() };
  await logAudit({
    entity: "platform",
    action: "signups_policy_update",
    entityId: "signups",
    organizationId: null,
    actorId: r.session.user.id,
    before: { mode: before.mode, blockedDomains: before.blockedEmailDomains.length },
    after: { mode: after.mode, blockedDomains: after.blockedEmailDomains.length },
  });

  return NextResponse.json({ ...after, captchaEnabled: isCaptchaEnabled() });
}
