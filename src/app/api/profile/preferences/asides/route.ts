/**
 * PATCH /api/profile/preferences/asides
 *
 * Ordem e visibilidade pessoais das secoes das laterais (negocio, Inbox,
 * Flow) — uma ordem unica para as tres. As chaves sao definidas pelo
 * frontend: diferente da sidebar, nao ha teto por papel. Body:
 *   { items: [{ key, enabled, order }] }  — salva
 *   { reset: true }                       — zera (volta a ordem padrao)
 */

import { NextResponse } from "next/server";
import { z } from "zod";

import { withOrgContext } from "@/lib/auth-helpers";
import { bumpMeBootstrap } from "@/lib/cache/response-families";
import {
  clearAsidesPreferences,
  saveAsidesPreferences,
} from "@/services/user-preferences";
import { getLogger } from "@/lib/logger";

const log = getLogger("api/profile/preferences/asides");

const itemSchema = z.object({
  key: z.string().min(1).max(100),
  enabled: z.boolean(),
  order: z.number().int().min(0).max(1000),
});

const bodySchema = z
  .object({
    items: z
      .array(itemSchema)
      .max(50)
      .refine(
        (items) => new Set(items.map((it) => it.key)).size === items.length,
        { message: "Seção repetida." },
      )
      .optional(),
    reset: z.boolean().optional(),
  })
  .refine((data) => data.reset === true || Array.isArray(data.items), {
    message: "Informe items ou reset.",
  });

export async function PATCH(request: Request) {
  return withOrgContext(async (session) => {
    let json: unknown;
    try {
      json = await request.json();
    } catch {
      return NextResponse.json({ message: "JSON inválido." }, { status: 400 });
    }

    const parsed = bodySchema.safeParse(json);
    if (!parsed.success) {
      return NextResponse.json(
        { message: "Dados inválidos.", issues: parsed.error.flatten() },
        { status: 400 },
      );
    }

    try {
      const asides = parsed.data.reset
        ? await clearAsidesPreferences(session.user.id)
        : await saveAsidesPreferences(session.user.id, parsed.data.items ?? []);
      // `preferences` do bootstrap v2 (cache por usuário).
      await bumpMeBootstrap(session.user.organizationId, session.user.id);
      return NextResponse.json({ asides });
    } catch (e) {
      log.error({ err: e }, "[PATCH /api/profile/preferences/asides] falhou");
      return NextResponse.json(
        { message: "Erro ao salvar as seções." },
        { status: 500 },
      );
    }
  });
}
