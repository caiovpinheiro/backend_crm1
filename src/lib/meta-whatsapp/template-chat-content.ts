/**
 * Texto do template enviado, como fica gravado no histórico do chat:
 * cabeçalho, corpo completo e rodapé lidos do template aprovado na Graph, com
 * as variáveis preenchidas, e o marcador `[Botões: …]` que a bolha do CRM
 * transforma em botões.
 *
 * Existe porque o `bodyPreview` que chega do painel vem do config local, que
 * guarda um corpo cortado e não tem os botões: a bolha do CRM mostrava menos
 * do que o lead recebia no WhatsApp.
 */

import { analyzeTemplateComponents } from "./analyze-template-components";
import {
  renderTemplatePreview,
  templateVariablesOfComponent,
  type TemplateVariableInput,
} from "./build-template-components";
import { buildOutboundTemplateMessageContent } from "@/lib/whatsapp-outbound-template-label";

/**
 * @param raw Resposta de `GET /{template-id}` na Graph.
 * @returns `null` quando a resposta não tem corpo nem botões (o chamador
 *   mantém o texto que já tinha).
 */
export function templateChatContentFromGraph(
  raw: unknown,
  args: {
    templateName: string;
    category: string | null;
    variables: TemplateVariableInput[] | null | undefined;
  },
): string | null {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  const comps = Array.isArray(o?.components) ? (o.components as unknown[]) : [];
  if (comps.length === 0) return null;

  const analysis = analyzeTemplateComponents(comps, {
    parameterFormat: typeof o?.parameter_format === "string" ? o.parameter_format : null,
  });
  const body = renderTemplatePreview(
    analysis.bodyText,
    templateVariablesOfComponent(args.variables, "body"),
  ).trim();
  const buttons = analysis.buttons.map((b) => b.text.trim()).filter(Boolean);
  if (!body && buttons.length === 0) return null;

  const header = renderTemplatePreview(
    analysis.headerText,
    templateVariablesOfComponent(args.variables, "header"),
  ).trim();
  const category =
    args.category ?? (typeof o?.category === "string" ? o.category : null);

  return buildOutboundTemplateMessageContent(args.templateName, "generic", category, body, {
    bodyText: body,
    headerText: header || null,
    footerText: analysis.footerText,
    buttons,
  });
}
