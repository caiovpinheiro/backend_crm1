/** Resposta de erro das rotas `/api/integrations/inscricao/negocios/*`. */
import { NextResponse } from "next/server";

import { AnexoError } from "@/services/inscricao-anexos";

export function anexoErrorResponse(err: unknown): NextResponse {
  if (err instanceof AnexoError) {
    return NextResponse.json({ message: err.message, code: err.code }, { status: err.httpStatus });
  }
  throw err;
}
