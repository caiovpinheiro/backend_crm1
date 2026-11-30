/**
 * Classificação de envio proativo nas automações (matriz E0.1, seção 12).
 *
 * Funções puras: quem decide se um passo da automação passa pelo kill switch.
 * - B1 por mensagem recebida (e conversa aberta pelo cliente, ligação
 *   recebida): reativa, isenta — enquanto responde ao cliente agora.
 * - B1 por negócio, etapa, etiqueta, tabulação, mensagem enviada, tempo,
 *   campanha, execução manual: proativa.
 * - Retomada por tempo (fim de espera, "sem resposta", passo retido) chega
 *   com escopo proativo aberto e é proativa mesmo em automação reativa.
 * - B2 (e-mail), B3 (aviso a terceiro) e G1a (grupo): sempre proativas.
 */
import type { ProactiveOrigin } from "@/lib/proactive-send-guard";

/** Gatilhos em que a automação responde ao cliente que acabou de escrever/ligar. */
export const REACTIVE_AUTOMATION_EVENTS: ReadonlySet<string> = new Set([
  "message_received",
  "conversation_created",
  "call_received",
]);

/** Passos que entregam conteúdo ao contato pelo canal da conversa. */
export const AUTOMATION_CONTACT_SEND_STEPS: ReadonlySet<string> = new Set([
  "send_whatsapp_message",
  "send_whatsapp_template",
  "send_whatsapp_media",
  "send_whatsapp_interactive",
  "send_whatsapp_list",
  "send_whatsapp_flow",
  "send_product",
  "question",
  "closing_protocol",
  "ask_ai_agent",
]);

/** Passos proativos qualquer que seja o gatilho. */
export const ALWAYS_PROACTIVE_AUTOMATION_STEPS: ReadonlyMap<string, ProactiveOrigin> = new Map<
  string,
  ProactiveOrigin
>([
  ["send_email", "automation_email"],
  ["stakeholder_notify", "stakeholder_notify"],
  ["stakeholder.notify", "stakeholder_notify"],
  ["send_company_group", "group_send"],
]);

/**
 * `event`: o evento da execução (`message_received`, `stage_changed`,
 * `campaign_trigger`, `manual`…) ou, na continuação (`continue`), o
 * `triggerType` da automação. `inProactiveScope`: a execução já veio de uma
 * origem proativa (retomada por tempo).
 */
export function automationStepProactiveOrigin(args: {
  event: string | null | undefined;
  stepType: string;
  inProactiveScope: boolean;
}): ProactiveOrigin | null {
  const always = ALWAYS_PROACTIVE_AUTOMATION_STEPS.get(args.stepType);
  if (always) return always;
  if (!AUTOMATION_CONTACT_SEND_STEPS.has(args.stepType)) return null;
  if (args.inProactiveScope) return "automation";
  if (args.event && REACTIVE_AUTOMATION_EVENTS.has(args.event)) return null;
  return "automation";
}
