/**
 * Soltura do freio de envio proativo em ritmo controlado (opcional, por org).
 *
 * Três chaves em `organization_settings`, todas com padrão = comportamento
 * anterior (chave ausente ou inválida não muda nada):
 * - `proactive.release.ratePerMinute` (1..600): ao retirar o freio, os itens
 *   que ficaram retidos saem a esse ritmo, por org, entre todas as réplicas.
 *   Ausente = sem limite (saem todos assim que a retomada de cada um vence).
 * - `proactive.hold.maxDelayMinutes` (1..4320): teto de atraso do retido.
 *   Vale o menor entre ele e `proactive.holdMaxHours`. Passado o teto, o item
 *   é descartado e registrado (`expired_on_hold`), nunca enviado atrasado.
 *   Ausente = só vale a validade de horas (24 h padrão).
 * - `proactive.hold.backoffMaxMinutes` (5..240): a nova leitura de um retido
 *   cresce de 5 min até esse teto, em vez de girar a cada 5 min. Ausente = 5
 *   min fixos (como antes).
 *
 * Reserva de ritmo: um "próximo horário livre" por org, avançado por troca
 * condicional (compare-and-swap) no banco. Duas réplicas nunca recebem o
 * mesmo horário; cada item guarda o horário reservado e, ao chegar nele, sai
 * sem reservar de novo.
 *
 * Ritmo e teto: o horário só é reservado se ainda cabe no prazo do item
 * (retido desde + teto). Se o próximo horário livre já passa do prazo, o
 * item é descartado na hora (`expired_on_hold`) e o contador NÃO avança, então
 * ele nunca passa de agora + teto e quem vai vencer não gasta horário.
 */
import { getLogger } from "@/lib/logger";
import { prismaBase } from "@/lib/prisma-base";

const log = getLogger("proactive-release");

export const PROACTIVE_RELEASE_RATE_KEY = "proactive.release.ratePerMinute";
export const PROACTIVE_HOLD_MAX_DELAY_MINUTES_KEY = "proactive.hold.maxDelayMinutes";
export const PROACTIVE_HOLD_BACKOFF_MAX_MINUTES_KEY = "proactive.hold.backoffMaxMinutes";
/** Estado interno (não é configuração): próximo horário livre de soltura, em ms. */
export const PROACTIVE_RELEASE_NEXT_SLOT_KEY = "proactive.release.nextSlotAt";

/** Chaves que só a rota própria (com trilha de auditoria) pode escrever. */
export const PROACTIVE_RELEASE_GUARDED_KEYS: readonly string[] = [
  PROACTIVE_RELEASE_RATE_KEY,
  PROACTIVE_HOLD_MAX_DELAY_MINUTES_KEY,
  PROACTIVE_HOLD_BACKOFF_MAX_MINUTES_KEY,
  PROACTIVE_RELEASE_NEXT_SLOT_KEY,
];

/** Intervalo base da nova leitura de um retido (igual ao de sempre). */
export const PROACTIVE_HOLD_BASE_REQUEUE_MS = 5 * 60_000;

const MAX_RATE_PER_MINUTE = 600;
const MAX_DELAY_MINUTES = 72 * 60;
const MAX_BACKOFF_MINUTES = 240;
const MAX_CAS_ATTEMPTS = 24;

function parseIntInRange(value: string | null | undefined, min: number, max: number): number | null {
  if (value === null || value === undefined) return null;
  const v = String(value).trim();
  if (!/^\d{1,5}$/.test(v)) return null;
  const n = Number(v);
  return n >= min && n <= max ? n : null;
}

/** Itens por minuto; ausente ou inválido = null (sem limite). */
export function parseReleaseRatePerMinute(value: string | null | undefined): number | null {
  return parseIntInRange(value, 1, MAX_RATE_PER_MINUTE);
}

/** Teto de atraso em ms; ausente ou inválido = null (sem teto extra). */
export function parseHoldMaxDelayMs(value: string | null | undefined): number | null {
  const m = parseIntInRange(value, 1, MAX_DELAY_MINUTES);
  return m === null ? null : m * 60_000;
}

/** Teto do backoff em ms; ausente, inválido ou ≤ base = base (5 min fixos). */
export function parseHoldBackoffMaxMs(value: string | null | undefined): number {
  const m = parseIntInRange(value, 5, MAX_BACKOFF_MINUTES);
  return m === null ? PROACTIVE_HOLD_BASE_REQUEUE_MS : m * 60_000;
}

async function readKey(organizationId: string, key: string): Promise<string | null> {
  const row = await prismaBase.organizationSetting.findFirst({
    where: { organizationId, key },
    select: { value: true },
  });
  return row?.value ?? null;
}

/** Ritmo de soltura da org. Sem organização ou erro de leitura = sem limite (padrão). */
export async function readReleaseRatePerMinute(organizationId: string | null | undefined): Promise<number | null> {
  const orgId = organizationId?.trim();
  if (!orgId) return null;
  try {
    return parseReleaseRatePerMinute(await readKey(orgId, PROACTIVE_RELEASE_RATE_KEY));
  } catch (err) {
    log.warn({ org: orgId, err: err instanceof Error ? err.message : err }, "[proactive-release] leitura do ritmo falhou: sem limite");
    return null;
  }
}

/** Teto de atraso extra da org (ms) ou null. Erro de leitura = null. */
export async function readHoldMaxDelayMs(organizationId: string | null | undefined): Promise<number | null> {
  const orgId = organizationId?.trim();
  if (!orgId) return null;
  try {
    return parseHoldMaxDelayMs(await readKey(orgId, PROACTIVE_HOLD_MAX_DELAY_MINUTES_KEY));
  } catch {
    return null;
  }
}

/** Teto do backoff da org (ms). Sem organização ou erro de leitura = 5 min. */
export async function readHoldBackoffMaxMs(organizationId: string | null | undefined): Promise<number> {
  const orgId = organizationId?.trim();
  if (!orgId) return PROACTIVE_HOLD_BASE_REQUEUE_MS;
  try {
    return parseHoldBackoffMaxMs(await readKey(orgId, PROACTIVE_HOLD_BACKOFF_MAX_MINUTES_KEY));
  } catch {
    return PROACTIVE_HOLD_BASE_REQUEUE_MS;
  }
}

/**
 * Atraso até a próxima leitura de um retido. Sem estado: dobra a cada vez
 * (espera tanto quanto já ficou retido), de 5 min até `capMs`. Com `capMs`
 * ≤ 5 min devolve 5 min (comportamento anterior). Com `deadlineMs` (retido
 * desde + teto), o atraso não passa do que falta até o prazo (mínimo 5 min),
 * para o backoff nunca pular o prazo e descartar quem ainda estava dentro dele.
 */
export function holdRequeueDelayMs(args: {
  sinceMs: number | null | undefined;
  nowMs: number;
  capMs: number;
  deadlineMs?: number | null;
}): number {
  const base = PROACTIVE_HOLD_BASE_REQUEUE_MS;
  if (args.capMs <= base || args.sinceMs == null) return base;
  const elapsed = Math.max(0, args.nowMs - args.sinceMs);
  const backoff = Math.min(args.capMs, Math.max(base, elapsed));
  if (args.deadlineMs == null || !Number.isFinite(args.deadlineMs)) return backoff;
  return Math.min(backoff, Math.max(base, args.deadlineMs - args.nowMs));
}

/**
 * Apaga o contador de horários da org. Chamado quando o freio muda de estado:
 * os horários reservados deixam de valer (itens voltam a ser retidos e perdem
 * o horário), e o contador à frente atrasaria ou descartaria a próxima soltura.
 */
export async function clearReleaseSlotCounter(
  db: { organizationSetting: { deleteMany?(args: unknown): Promise<unknown> } },
  organizationId: string,
): Promise<void> {
  await db.organizationSetting.deleteMany?.({ where: { organizationId, key: PROACTIVE_RELEASE_NEXT_SLOT_KEY } });
}

/** Parte do banco usada na reserva (injetável nos testes). */
export type ReleaseSlotStore = {
  read(organizationId: string): Promise<{ id: string; value: string } | null>;
  create(organizationId: string, value: string): Promise<boolean>;
  /** Troca condicional: só grava se o valor ainda é `expected`. */
  swap(id: string, expected: string, next: string): Promise<boolean>;
};

export const prismaReleaseSlotStore: ReleaseSlotStore = {
  async read(organizationId) {
    return prismaBase.organizationSetting.findFirst({
      where: { organizationId, key: PROACTIVE_RELEASE_NEXT_SLOT_KEY },
      select: { id: true, value: true },
    });
  },
  async create(organizationId, value) {
    try {
      await prismaBase.organizationSetting.create({
        data: { organizationId, key: PROACTIVE_RELEASE_NEXT_SLOT_KEY, value },
      });
      return true;
    } catch {
      // Outra réplica criou primeiro (chave única): quem chama relê.
      return false;
    }
  },
  async swap(id, expected, next) {
    const r = await prismaBase.organizationSetting.updateMany({
      where: { id, value: expected },
      data: { value: next },
    });
    return r.count === 1;
  },
};

/** Resultado de `reserveReleaseSlot` quando o horário passaria do prazo do item. */
export const RELEASE_SLOT_EXPIRED = "expired" as const;

/**
 * Reserva o próximo horário livre da org (ms). Atômico entre réplicas: o
 * horário devolvido é seu e de mais ninguém. Devolve `null` se a disputa não
 * resolveu em poucas tentativas (quem chama adia e tenta de novo). Com
 * `deadline`, se o horário passa dele devolve `RELEASE_SLOT_EXPIRED` sem
 * avançar o contador (a checagem vem antes da troca condicional).
 */
export async function reserveReleaseSlot(args: {
  organizationId: string;
  ratePerMinute: number;
  now: number;
  /** Prazo do item (ms epoch): horário além dele não é reservado. */
  deadline?: number | null;
  store?: ReleaseSlotStore;
}): Promise<number | typeof RELEASE_SLOT_EXPIRED | null> {
  const store = args.store ?? prismaReleaseSlotStore;
  const intervalMs = Math.ceil(60_000 / args.ratePerMinute);
  for (let i = 0; i < MAX_CAS_ATTEMPTS; i++) {
    const row = await store.read(args.organizationId);
    const parsed = row ? Number(row.value) : 0;
    const current = Number.isFinite(parsed) ? parsed : 0;
    const slot = Math.max(current, args.now);
    if (args.deadline != null && slot > args.deadline) return RELEASE_SLOT_EXPIRED;
    const next = String(slot + intervalMs);
    if (!row) {
      if (await store.create(args.organizationId, next)) return slot;
      continue;
    }
    if (await store.swap(row.id, row.value, next)) return slot;
  }
  return null;
}

export type ReleaseGate =
  | { go: true }
  /** O horário livre passaria do prazo do item: descartar (expired_on_hold), sem reservar. */
  | { go: false; expired: true }
  | {
      go: false;
      expired?: false;
      /** Quando tentar de novo (ms epoch). */
      at: number;
      /** Horário reservado para o item (guardar; sai nele sem reservar de novo); null = disputa. */
      slot: number | null;
      ratePerMinute: number;
    };

/**
 * Item retido e agora liberado: pode sair já? Sem ritmo configurado, sim
 * (padrão). Com horário já reservado antes (`reservedSlot`), sim. Senão
 * reserva um horário: se já chegou, sai; se não, adia até ele. Se o horário
 * passa do prazo do item (`resolveDeadline`), descarta já (`expired`).
 */
export async function gateReleasedItem(args: {
  organizationId: string | null | undefined;
  now: number;
  reservedSlot?: number | null;
  /** Prazo do item (retido desde + teto), lido só quando há ritmo e horário a reservar. */
  resolveDeadline?: () => Promise<number | null>;
  store?: ReleaseSlotStore;
}): Promise<ReleaseGate> {
  const orgId = args.organizationId?.trim();
  if (!orgId) return { go: true };
  if (args.reservedSlot != null) return { go: true };
  const rate = await readReleaseRatePerMinute(orgId);
  if (rate === null) return { go: true };
  const deadline = args.resolveDeadline ? await args.resolveDeadline() : null;
  const slot = await reserveReleaseSlot({ organizationId: orgId, ratePerMinute: rate, now: args.now, deadline, store: args.store });
  if (slot === RELEASE_SLOT_EXPIRED) return { go: false, expired: true };
  if (slot === null) {
    return { go: false, at: args.now + Math.ceil(60_000 / rate), slot: null, ratePerMinute: rate };
  }
  if (slot <= args.now) return { go: true };
  return { go: false, at: slot, slot, ratePerMinute: rate };
}
