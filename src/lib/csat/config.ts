/**
 * Pesquisa de satisfação (CSAT) igual para IA e pessoa: configuração por org.
 *
 * Chave de org `csat.config` (JSON). Parser PURO: recebe texto/objeto e devolve
 * a configuração normalizada, ou `null` = DESLIGADO. A chave nasce AUSENTE:
 * ausente, vazia, JSON inválido, campo desconhecido, valor fora da faixa ou
 * `enabled` diferente de `true` contam como desligado (falha fechada). O código
 * nunca liga nada: quem liga é o dono, por organização.
 *
 * Nenhum domínio de cliente. O texto padrão é neutro: não cita IA, robô nem
 * nome de atendente.
 */

import { z } from "zod";

export const CSAT_CONFIG_KEY = "csat.config";

export const DEFAULT_CSAT_QUESTION = "De 1 a 5, quanto você ficou satisfeito(a) com este atendimento? Responda só com o número.";
export const CSAT_QUESTION_MAX_CHARS = 300;

const idList = z.array(z.string().trim().min(1).max(64)).max(100).default([]);

const csatConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    question: z.string().trim().min(1).max(CSAT_QUESTION_MAX_CHARS).default(DEFAULT_CSAT_QUESTION),
    /** Muda quando o texto muda; gravado em cada pedido. */
    questionVersion: z.number().int().min(1).max(1_000_000).default(1),
    /** 0 a 1; a mesma taxa para todas as classes. */
    sampleRate: z.number().min(0).max(1).default(0.2),
    minDaysBetweenPerContact: z.number().int().min(0).max(365).default(30),
    delayMinutes: z.number().int().min(0).max(240).default(5),
    answerWindowHours: z.number().int().min(1).max(24).default(24),
    /** v1: só WhatsApp. */
    channels: z.array(z.literal("whatsapp")).min(1).default(["whatsapp"]),
    /** Vazio = todos. */
    channelIds: idList,
    departmentIds: idList,
    /** Vazio = DEFAULT_OPT_OUT_TERMS de ai-v2/agenda. */
    optOutTerms: z.array(z.string().trim().min(1).max(80)).max(50).default([]),
  })
  .strict();

export type CsatConfig = z.infer<typeof csatConfigSchema>;

/** Janela de varredura depois do atraso: uma conversa encerrada é considerada por este tempo. */
export const CSAT_SCAN_WINDOW_MS = 15 * 60_000;

/** Configuração ligada e válida, ou `null` (desligado). Nunca lança. */
export function parseCsatConfigOrDisabled(raw: unknown): CsatConfig | null {
  try {
    if (raw === null || raw === undefined) return null;
    let value: unknown = raw;
    if (typeof raw === "string") {
      if (!raw.trim()) return null;
      value = JSON.parse(raw);
    }
    const parsed = csatConfigSchema.safeParse(value);
    if (!parsed.success) return null;
    return parsed.data.enabled === true ? parsed.data : null;
  } catch {
    return null;
  }
}
