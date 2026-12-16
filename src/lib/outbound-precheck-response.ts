/**
 * Resposta HTTP da pré-checagem de envio (a MESMA decisão da última etapa,
 * `outbound-decision`, antes de gravar a bolha). 409 `CONTACT_OPTED_OUT` quando o
 * contato pediu para não receber proativas e o envio não é resposta nem
 * operacional; 423 `PROACTIVE_SENDS_STOPPED` quando a consulta falhou ou o kill
 * switch está acionado. Sem mudança de frontend: os códigos são os que as rotas
 * por token já devolviam.
 */
import { NextResponse } from "next/server";

import { precheckOutbound, type OutboundContent, type OutboundInput } from "@/lib/outbound-decision";
import type { OutboundDestination } from "@/lib/outbound-facts";

export async function outboundPrecheckResponse(args: {
  destination: OutboundDestination;
  organizationId: string | null | undefined;
  channelId?: string | null;
  content?: OutboundContent;
  point?: OutboundInput["point"];
  mailbox?: string | null;
}): Promise<NextResponse | null> {
  const r = await precheckOutbound({
    point: args.point ?? "manual",
    destination: args.destination,
    content: args.content ?? { kind: "livre" },
    organizationId: args.organizationId ?? null,
    channelId: args.channelId ?? null,
    mailbox: args.mailbox ?? null,
  });
  if (r.ok) return null;
  if (r.status === 423) {
    return NextResponse.json(
      { message: "Envios proativos estão parados nesta organização. Tente de novo depois.", code: r.code },
      { status: 423 },
    );
  }
  return NextResponse.json({ message: "O contato pediu para não receber mensagens proativas.", code: r.code }, { status: 409 });
}
