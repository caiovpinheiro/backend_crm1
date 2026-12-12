import { NextResponse } from "next/server";

import { withApiAuthContext } from "@/lib/api-auth";
import { requirePermissionForUser } from "@/lib/authz/resource-policy";
import { readContactOptOut, recordContactOptOut, revokeContactOptOut } from "@/lib/contact-optout";
import { prisma } from "@/lib/prisma";

type Ctx = { params: Promise<{ id: string }> };

/**
 * Pedido do contato para não receber mensagens PROATIVAS (campanha, automação,
 * lembrete da IA, mensagem agendada, API). Só códigos e datas.
 * GET: lê. PUT: marca (origem "human"). DELETE: libera, só com
 * `contact:optout_revoke`. O contato precisa ser da organização do usuário
 * (o `prisma` filtra por org; o registro usa a org do usuário, nunca a do corpo).
 */
async function ownContact(contactId: string): Promise<boolean> {
  const c = await prisma.contact.findUnique({ where: { id: contactId }, select: { id: true } });
  return !!c;
}

export async function GET(request: Request, ctx: Ctx) {
  return withApiAuthContext(request, async (user) => {
    const denied = await requirePermissionForUser(user, "contact:view");
    if (denied) return denied;
    const { id } = await ctx.params;
    const orgId = user.organizationId;
    if (!orgId) return NextResponse.json({ message: "Organização não resolvida." }, { status: 403 });
    if (!(await ownContact(id))) return NextResponse.json({ message: "Contato não encontrado." }, { status: 404 });
    try {
      const s = await readContactOptOut(orgId, id);
      return NextResponse.json({ optedOut: s.optedOut, optedOutAt: s.optedOutAt, source: s.source, channel: s.channel });
    } catch {
      return NextResponse.json({ message: "Não foi possível ler o registro." }, { status: 503 });
    }
  });
}

export async function PUT(request: Request, ctx: Ctx) {
  return withApiAuthContext(request, async (user) => {
    const denied = await requirePermissionForUser(user, "contact:edit");
    if (denied) return denied;
    const { id } = await ctx.params;
    const orgId = user.organizationId;
    if (!orgId) return NextResponse.json({ message: "Organização não resolvida." }, { status: 403 });
    if (!(await ownContact(id))) return NextResponse.json({ message: "Contato não encontrado." }, { status: 404 });
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const channel = typeof body.channel === "string" ? body.channel.trim().slice(0, 20) : null;
    await recordContactOptOut({
      organizationId: orgId,
      contactId: id,
      source: "human",
      channel: channel || null,
      actorUserId: user.id,
    });
    const s = await readContactOptOut(orgId, id).catch(() => null);
    if (!s?.optedOut) return NextResponse.json({ message: "Não foi possível gravar o registro." }, { status: 503 });
    return NextResponse.json({ optedOut: true, optedOutAt: s.optedOutAt, source: s.source, channel: s.channel });
  });
}

export async function DELETE(request: Request, ctx: Ctx) {
  return withApiAuthContext(request, async (user) => {
    const denied = await requirePermissionForUser(user, "contact:optout_revoke");
    if (denied) return denied;
    const { id } = await ctx.params;
    const orgId = user.organizationId;
    if (!orgId) return NextResponse.json({ message: "Organização não resolvida." }, { status: 403 });
    if (!(await ownContact(id))) return NextResponse.json({ message: "Contato não encontrado." }, { status: 404 });
    await revokeContactOptOut({
      organizationId: orgId,
      contactId: id,
      source: "human",
      actorUserId: user.id,
    });
    const s = await readContactOptOut(orgId, id).catch(() => null);
    if (!s) return NextResponse.json({ message: "Não foi possível ler o registro." }, { status: 503 });
    return NextResponse.json({ optedOut: s.optedOut });
  });
}
