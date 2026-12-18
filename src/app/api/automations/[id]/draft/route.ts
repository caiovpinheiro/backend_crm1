import { NextResponse } from "next/server";

import { withOrgContext } from "@/lib/auth-helpers";
import { requirePermission } from "@/lib/authz";
import { draftErrorResponse, parseDraftBody, readRevision } from "@/lib/automation-draft-http";
import {
  discardAutomationDraft,
  getAutomationDraft,
  saveAutomationDraft,
} from "@/services/automation-drafts";

type RouteContext = { params: Promise<{ id: string }> };

export const dynamic = "force-dynamic";

const NO_STORE = { headers: { "Cache-Control": "no-store, max-age=0" } };
const notFound = () => NextResponse.json({ message: "Automação não encontrada." }, { status: 404 });

/** GET /api/automations/:id/draft — o rascunho, a conferência e se o que está no ar mudou. */
export async function GET(_request: Request, context: RouteContext) {
  return withOrgContext(async (session) => {
    const denied = await requirePermission(session.user, "automation:view");
    if (denied) return denied;
    try {
      const { id } = await context.params;
      const organizationId = session.user.organizationId;
      const result = id && organizationId ? await getAutomationDraft(organizationId, id) : null;
      return result ? NextResponse.json(result, NO_STORE) : notFound();
    } catch (e) {
      return draftErrorResponse(e, "Erro ao buscar o rascunho.");
    }
  });
}

/** PUT /api/automations/:id/draft — guarda o rascunho; o que está no ar não muda. */
export async function PUT(request: Request, context: RouteContext) {
  return withOrgContext(async (session) => {
    const denied = await requirePermission(session.user, "automation:edit");
    if (denied) return denied;
    try {
      const { id } = await context.params;
      const body = await request.json().catch(() => null);
      const parsed = parseDraftBody(body);
      if ("message" in parsed) return NextResponse.json({ message: parsed.message }, { status: 400 });
      const organizationId = session.user.organizationId;
      const result =
        id && organizationId
          ? await saveAutomationDraft(organizationId, id, parsed.input, parsed.expectedRevision)
          : null;
      return result ? NextResponse.json(result, NO_STORE) : notFound();
    } catch (e) {
      return draftErrorResponse(e, "Erro ao salvar o rascunho.");
    }
  });
}

/** DELETE /api/automations/:id/draft?expectedRevision=N — descarta o rascunho. */
export async function DELETE(request: Request, context: RouteContext) {
  return withOrgContext(async (session) => {
    const denied = await requirePermission(session.user, "automation:edit");
    if (denied) return denied;
    try {
      const { id } = await context.params;
      const raw = new URL(request.url).searchParams.get("expectedRevision");
      const expectedRevision = readRevision(raw && /^\d{1,9}$/.test(raw) ? Number(raw) : null);
      if (expectedRevision === null) {
        return NextResponse.json({ message: "expectedRevision é obrigatório." }, { status: 400 });
      }
      const organizationId = session.user.organizationId;
      const result =
        id && organizationId ? await discardAutomationDraft(organizationId, id, expectedRevision) : null;
      return result ? NextResponse.json(result) : notFound();
    } catch (e) {
      return draftErrorResponse(e, "Erro ao descartar o rascunho.");
    }
  });
}
