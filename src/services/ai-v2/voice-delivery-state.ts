/**
 * Tipos e prazos da entrega de voz incerta (leve, sem dependências: a agenda e
 * a inatividade importam daqui sem puxar o provedor de voz).
 */

/** Áudio ainda "pending" depois da espera: o reconciliador pede cancelamento a partir daqui. */
export const VOICE_UNCERTAIN_CANCEL_MS = 5 * 60_000;
/** Sem confirmação até aqui: nada sai (na dúvida, não duplica). */
export const VOICE_UNCERTAIN_FINAL_MS = 15 * 60_000;

/** Por que a resposta de voz foi superada entre a síntese e o envio. */
export type VoiceSupersedeReason = "superseded" | "opt_out" | "objective_met" | "human";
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
