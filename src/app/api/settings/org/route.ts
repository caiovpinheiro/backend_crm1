/**
 * Settings org-scoped — endpoint cliente da `OrganizationSetting`.
 *
 * Multi-tenancy v0: este endpoint substitui `/api/settings/system` para
 * qualquer chave per-tenant. O endpoint legado fica restrito a
 * super-admin EduIT (chaves verdadeiramente globais).
 *
 * Permissões:
 *  - GET: ADMIN ou MANAGER da org (operadores que precisam ler config).
 *  - PUT: ADMIN da org (escrita estritamente operação de dono).
 *  - DELETE: ADMIN da org.
 *
 * Tenant isolation: a leitura/escrita usa `prisma.organizationSetting`,
 * que está em SCOPED_MODELS (extension injeta organizationId
 * automaticamente). RLS na tabela `organization_settings` é a 2a camada.
 */
import { NextResponse } from "next/server";

import { withOrgContext } from "@/lib/auth-helpers";
import {
  deleteOrgSetting,
  getOrgSetting,
  getOrgSettingsByPrefix,
  setOrgSetting,
} from "@/lib/org-settings";
import { respondWithCachedJson } from "@/lib/cache/response-cache";
import { getLogger } from "@/lib/logger";
import { ServerTiming } from "@/lib/server-timing";
import { timedJson } from "@/lib/server-timing-response";
import { orgSettingSpec } from "@/services/startup-cache";
import { PROACTIVE_RELEASE_GUARDED_KEYS } from "@/lib/proactive-release";
import { coversLedger, isLedgerKey } from "@/services/ai-gateway/ledger-prefix";
import { PROACTIVE_HOLD_MAX_HOURS_KEY, PROACTIVE_SENDS_STOPPED_KEY } from "@/lib/proactive-send-guard";

const log = getLogger("api/settings/org");

// Bug 24/jun/26: usávamos `requireAuth` / `requireAdmin` direto. Os helpers
// validam role mas NÃO populam o AsyncLocalStorage do `RequestContext`. Como
// `setOrgSetting`/`getOrgSetting` chamam `getOrgIdOrThrow()` (que lê do ALS),
// qualquer escrita disparava `Error: getOrgIdOrThrow: organization context
// ausente`. Toggle de "Motivo obrigatório" e qualquer outra setting via UI
// quebravam em 500. Migrado para `withOrgContext`, que combina `requireAuth`
// + `runWithContext`. Checagem de role passa a ser inline (admin pra escrita,
// admin/manager pra leitura) — mesmo padrão de `/api/deals/bulk` etc.

// Feature flags de UI legíveis por QUALQUER membro autenticado da org
// (ex.: composer precisa saber se a assinatura do agente está habilitada).
// São chaves não sensíveis — nunca segredos (`ai.*`, `whatsapp_call_secret`
// etc.), que continuam restritos a ADMIN/MANAGER.
const MEMBER_READABLE_PREFIXES = ["conversation."] as const;

/**
 * Kill switch de envio proativo (E0.1): acionar e retirar só pela rota
 * própria (`/api/settings/proactive-sends`), que grava a trilha de auditoria.
 * Escrita genérica aqui retiraria o acionamento sem autor nem motivo.
 */
function guardedKeyResponse(key: string): NextResponse | null {
  if (
    key !== PROACTIVE_SENDS_STOPPED_KEY &&
    key !== PROACTIVE_HOLD_MAX_HOURS_KEY &&
    !PROACTIVE_RELEASE_GUARDED_KEYS.includes(key)
  ) {
    return null;
  }
  return NextResponse.json(
    {
      message: "Use /api/settings/proactive-sends para parar ou retomar envios proativos.",
      code: "GUARDED_SETTING",
    },
    { status: 409 },
  );
}

/** Registro durável de ações do gateway: interno, nunca lido nem escrito por esta rota. */
function ledgerKeyResponse(): NextResponse {
  return NextResponse.json({ message: "Chave reservada ao sistema.", code: "RESERVED_SETTING" }, { status: 403 });
}

function isMemberReadable(target: string): boolean {
  return MEMBER_READABLE_PREFIXES.some(
    (p) => target === p || target.startsWith(p),
  );
}

export async function GET(request: Request) {
  // `Server-Timing`: auth, query, serialize, total.
  const timing = new ServerTiming();
  return withOrgContext(async (session) => {
    timing.add("auth", timing.totalMs());
    const role = session.user.role;
    const isPrivileged = role === "ADMIN" || role === "MANAGER";

    const url = new URL(request.url);
    const key = url.searchParams.get("key");
    const prefix = url.searchParams.get("prefix");

    // MEMBER só pode ler o whitelist de feature flags não sensíveis.
    if (!isPrivileged) {
      const target = key ?? prefix ?? "";
      if (!target || !isMemberReadable(target)) {
        return NextResponse.json({ message: "Acesso negado." }, { status: 403 });
      }
    }

    if ((key && isLedgerKey(key.trim())) || (prefix && isLedgerKey(prefix.trim()))) return ledgerKeyResponse();

    try {
      // Cache por org + query, com ETag/304 (`services/startup-cache.ts`).
      const spec = key
        ? orgSettingSpec(session.user, { key })
        : prefix
          ? orgSettingSpec(session.user, { prefix })
          : null;
      // Prefixo mais amplo que cobre o registro (ex.: "ai."): mesma resposta e mesmo cache, sem as linhas do registro.
      if (spec && !key && prefix && coversLedger(prefix.trim())) {
        const load = spec.load;
        return await respondWithCachedJson(request, { ...spec, load: async () => Object.fromEntries(Object.entries((await load()) as Record<string, string>).filter(([k]) => !isLedgerKey(k))) }, timing);
      }
      if (spec) return await respondWithCachedJson(request, spec, timing);
      if (key) {
        const value = await timing.time("query", () => getOrgSetting(key));
        return timedJson(timing, { key, value });
      }
      if (prefix) {
        const map = await timing.time("query", () => getOrgSettingsByPrefix(prefix));
        return timedJson(timing, Object.fromEntries([...map].filter(([k]) => !isLedgerKey(k))));
      }
      return NextResponse.json(
        { message: "Informe `?key=` ou `?prefix=`." },
        { status: 400 },
      );
    } catch (err) {
      log.error({ err }, "[settings/org] GET falhou");
      return NextResponse.json(
        { message: "Erro ao ler configuração." },
        { status: 500 },
      );
    }
  });
}

export async function PUT(request: Request) {
  return withOrgContext(async (session) => {
    if (session.user.role !== "ADMIN") {
      return NextResponse.json({ message: "Acesso negado." }, { status: 403 });
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ message: "JSON inválido." }, { status: 400 });
    }
    const b = body as { key?: unknown; value?: unknown };
    const key = typeof b.key === "string" ? b.key.trim() : "";
    const value = typeof b.value === "string" ? b.value : "";
    if (!key) {
      return NextResponse.json({ message: "key é obrigatório." }, { status: 400 });
    }
    if (isLedgerKey(key)) return ledgerKeyResponse();
    const guarded = guardedKeyResponse(key);
    if (guarded) return guarded;

    try {
      await setOrgSetting(key, value);
      return NextResponse.json({ key, value });
    } catch (err) {
      log.error({ err }, "[settings/org] PUT falhou");
      return NextResponse.json(
        { message: "Erro ao salvar configuração." },
        { status: 500 },
      );
    }
  });
}

export async function DELETE(request: Request) {
  return withOrgContext(async (session) => {
    if (session.user.role !== "ADMIN") {
      return NextResponse.json({ message: "Acesso negado." }, { status: 403 });
    }

    const url = new URL(request.url);
    const key = url.searchParams.get("key");
    if (!key) {
      return NextResponse.json({ message: "key é obrigatório." }, { status: 400 });
    }
    if (isLedgerKey(key.trim())) return ledgerKeyResponse();
    const guarded = guardedKeyResponse(key.trim());
    if (guarded) return guarded;

    try {
      await deleteOrgSetting(key);
      return NextResponse.json({ ok: true });
    } catch (err) {
      log.error({ err }, "[settings/org] DELETE falhou");
      return NextResponse.json(
        { message: "Erro ao remover configuração." },
        { status: 500 },
      );
    }
  });
}
