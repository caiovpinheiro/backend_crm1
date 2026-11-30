/**
 * Peças HTTP das rotas `/api/integrations/inscricao/regua/*`: resposta de
 * erro da régua e a trava de escrita de modelos na Meta.
 */
import { NextResponse } from "next/server";

import { requirePermissionForUser } from "@/lib/authz/resource-policy";
import type { IntegrationUser } from "@/lib/integrations-api";
import { REGUA_ERROR_MESSAGES, ReguaError } from "@/services/inscricao-regua";

/** `{ message, code, ...details }` com o status do erro; outros erros sobem (500). */
export function reguaErrorResponse(err: unknown): NextResponse {
  if (err instanceof ReguaError) {
    return NextResponse.json(
      { message: REGUA_ERROR_MESSAGES[err.code] ?? err.code, code: err.code, ...(err.details ?? {}) },
      { status: err.httpStatus },
    );
  }
  // Erros por código que os serviços de automação lançam como `Error`.
  if (err instanceof Error && REGUA_ERROR_MESSAGES[err.message]) {
    const status = err.message === "NOT_FOUND" ? 404 : 400;
    return NextResponse.json(
      { message: REGUA_ERROR_MESSAGES[err.message], code: err.message },
      { status },
    );
  }
  throw err;
}

/**
 * Criar / clonar modelo na Meta: mesma regra da tela (ADMIN ou MANAGER) ou
 * a permissão `template:submit_meta` concedida ao dono do token.
 */
export async function requireTemplateSubmit(user: IntegrationUser): Promise<NextResponse | null> {
  if (user.role === "ADMIN" || user.role === "MANAGER") return null;
  return requirePermissionForUser(user, "template:submit_meta");
}
