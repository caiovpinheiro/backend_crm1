/**
 * Tipos e prazos da entrega de voz incerta (leve, sem dependências: a agenda e
 * a inatividade importam daqui sem puxar o provedor de voz).
 */

/** Áudio ainda "pending" depois da espera: o reconciliador pede cancelamento a partir daqui. */
export const VOICE_UNCERTAIN_CANCEL_MS = 5 * 60_000;
/** Sem confirmação até aqui: nada sai (na dúvida, não duplica). */
export const VOICE_UNCERTAIN_FINAL_MS = 15 * 60_000;

/** Por que a resposta de voz foi superada entre a síntese e o envio. */
export type VoiceSupersedeReason = "superseded" | "opt_out" | "objective_met" | "human" | "check_failed";
export type VoicePreSendCheck = () => Promise<{ ok: true } | { ok: false; reason: VoiceSupersedeReason }>;

/** Estado da entrega de uma resposta de voz cujo desfecho não se sabe (guardado em `counters.voiceDelivery`). */
export type VoiceDeliveryState = {
  /** Mensagem do áudio (id da linha). O texto de contingência é o `content` dela. */
  messageId: string;
  state: "delivery_uncertain" | "fallback_claimed" | "delivered_late" | "failed_confirmed" | "dropped" | "uncertain_final";
  since: string;
  /** A linha escrita acompanhava o áudio. */
  companion: boolean;
  /** Pedido de cancelamento já feito pelo reconciliador. */
  cancelRequestedAt?: string;
};

/** Códigos transitórios da Meta (espelha `META_TRANSIENT_SERVICE_CODES`): o envio pode ter chegado. */
const TRANSIENT_META_CODES = new Set([1, 2, 131000, 131016, 133004]);

/**
 * A linha do áudio falhou de forma DEFINITIVA (o áudio não chegou e não vai chegar)?
 * Só assim o texto de contingência pode sair. Na dúvida, não: "na dúvida, não duplica" (#404).
 * - `cancelled:*` (confirmado pelo job, que nem chamou a Meta): definitiva;
 * - retida pela trava de envio (duplicata / sem confirmação): INCERTA, o envio anterior pode ter chegado;
 * - erro da Graph com código fora dos transitórios (`(code N, ...)`): definitiva (recusa 4xx);
 * - falha de conexão antes de sair (DNS, conexão recusada): definitiva;
 * - o resto (timeout, reset, 5xx, texto desconhecido, vazio): incerta.
 */
export function isDefinitiveVoiceFailure(sendError: string | null | undefined): boolean {
  const err = (sendError ?? "").trim();
  if (!err) return false;
  if (err.startsWith("cancelled:")) return true;
  if (err.includes("Retida pela trava de envio")) return false;
  const m = /\(code (\d+)(?:\/\d+)?[,)]/.exec(err);
  if (m) return !TRANSIENT_META_CODES.has(Number(m[1]));
  return /\b(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|UND_ERR_CONNECT_TIMEOUT)\b/.test(err);
}
