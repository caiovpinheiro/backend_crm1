/**
 * Gravação do kill switch de envio proativo (E0.1): único caminho de escrita.
 *
 * Usado pela rota `/api/settings/proactive-sends` (ação humana) e pelo
 * disjuntor automático da trava de última milha (`outbound-guard-breaker`).
 * Mesma chave, mesmo `bumpCacheVersion`, mesma trilha em `audit_logs`; só
 * muda o autor. Quem chama escolhe o cliente (`prisma` escopado na rota,
 * `prismaBase` com org explícita no disjuntor, que roda sem requisição).
 */
import { logAudit } from "@/lib/audit/log";
import { bumpCacheVersion, cacheVersionName } from "@/lib/cache/versions";
import {
  PROACTIVE_HOLD_BACKOFF_MAX_MINUTES_KEY,
  PROACTIVE_HOLD_MAX_DELAY_MINUTES_KEY,
  PROACTIVE_RELEASE_RATE_KEY,
  clearReleaseSlotCounter,
} from "@/lib/proactive-release";
import {
  parseProactiveSendsStopped,
  PROACTIVE_HOLD_MAX_HOURS_KEY,
  PROACTIVE_SENDS_STOPPED_KEY,
  readProactiveHoldMaxMs,
} from "@/lib/proactive-send-guard";

/** Parte do cliente Prisma que a gravação usa (escopado ou base). */
export type ProactiveStopDb = {
  organizationSetting: {
    findFirst(args: unknown): Promise<{ value: string } | null>;
    upsert(args: unknown): Promise<unknown>;
    deleteMany?(args: unknown): Promise<unknown>;
  };
};

export type ApplyProactiveStopInput = {
  db: ProactiveStopDb;
  organizationId: string;
  stopped: boolean;
  /** Validade de um item retido, em horas (1–72). Ausente = não mexe. */
  holdMaxHours?: number;
  /**
   * Ritmo de soltura (itens/min), teto de atraso (min) e teto do backoff
   * (min) do retido. Ausente = não mexe; `null` = remove (volta ao padrão).
   */
  releaseRatePerMinute?: number | null;
  maxDelayMinutes?: number | null;
  backoffMaxMinutes?: number | null;
  reason?: string;
  actorId: string | null;
  actorEmail: string | null;
  ip?: string | null;
  userAgent?: string | null;
  /** Campos extras na trilha (ex.: quem acionou de forma automática e por quê). */
  extraMetadata?: Record<string, unknown>;
  /**
   * Disjuntor automático: se a chave já está acionada, não faz nada (nem
   * trilha, nem validade nova, nem relógio reiniciado). Só vale para acionar.
   */
  onlyIfRunning?: boolean;
};

export type ApplyProactiveStopResult = {
  /** false = nada foi gravado (`onlyIfRunning` e a chave já estava acionada). */
  applied: boolean;
  wasStopped: boolean;
  holdBefore: number;
  holdAfter: number;
};

export async function applyProactiveSendsStop(input: ApplyProactiveStopInput): Promise<ApplyProactiveStopResult> {
  const { db, organizationId: orgId } = input;
  const before = await db.organizationSetting.findFirst({
    where: { key: PROACTIVE_SENDS_STOPPED_KEY, organizationId: orgId },
    select: { value: true },
  });
  const wasStopped = parseProactiveSendsStopped(before?.value ?? null);
  if (input.onlyIfRunning && input.stopped && wasStopped) {
    const hold = Math.round((await readProactiveHoldMaxMs(orgId)) / 3_600_000);
    return { applied: false, wasStopped, holdBefore: hold, holdAfter: hold };
  }
  const value = input.stopped ? "true" : "false";
  // Só grava se o estado muda: `updatedAt` marca o acionamento e conta a
  // validade dos retidos; reenviar "true" não pode reiniciar esse relógio.
  if (wasStopped !== input.stopped || before?.value !== value) {
    await db.organizationSetting.upsert({
      where: { organizationId_key: { organizationId: orgId, key: PROACTIVE_SENDS_STOPPED_KEY } },
      update: { value },
      create: { organizationId: orgId, key: PROACTIVE_SENDS_STOPPED_KEY, value },
    });
  }
  // O freio mudou (ligou ou desligou): os horários reservados não valem mais.
  if (wasStopped !== input.stopped) await clearReleaseSlotCounter(db, orgId);
  const holdBefore = Math.round((await readProactiveHoldMaxMs(orgId)) / 3_600_000);
  if (input.holdMaxHours !== undefined && input.holdMaxHours !== holdBefore) {
    await db.organizationSetting.upsert({
      where: { organizationId_key: { organizationId: orgId, key: PROACTIVE_HOLD_MAX_HOURS_KEY } },
      update: { value: String(input.holdMaxHours) },
      create: { organizationId: orgId, key: PROACTIVE_HOLD_MAX_HOURS_KEY, value: String(input.holdMaxHours) },
    });
  }
  const holdAfter = input.holdMaxHours ?? holdBefore;
  const release: Record<string, number | null> = {};
  for (const [field, key] of [
    ["releaseRatePerMinute", PROACTIVE_RELEASE_RATE_KEY],
    ["maxDelayMinutes", PROACTIVE_HOLD_MAX_DELAY_MINUTES_KEY],
    ["backoffMaxMinutes", PROACTIVE_HOLD_BACKOFF_MAX_MINUTES_KEY],
  ] as const) {
    const v = input[field];
    if (v === undefined) continue;
    if (v === null) {
      await db.organizationSetting.deleteMany?.({ where: { organizationId: orgId, key } });
    } else {
      await db.organizationSetting.upsert({
        where: { organizationId_key: { organizationId: orgId, key } },
        update: { value: String(v) },
        create: { organizationId: orgId, key, value: String(v) },
      });
    }
    release[field] = v;
  }
  // A guarda não usa cache; isto só mantém leitores genéricos coerentes.
  await bumpCacheVersion(cacheVersionName("org_settings", orgId)).catch(() => undefined);

  const metadata = { ...(input.reason ? { reason: input.reason } : {}), ...(input.extraMetadata ?? {}) };
  await logAudit({
    entity: "settings",
    entityId: PROACTIVE_SENDS_STOPPED_KEY,
    action: input.stopped ? "proactive_sends_stop" : "proactive_sends_release",
    organizationId: orgId,
    actorId: input.actorId,
    actorEmail: input.actorEmail,
    before: { stopped: wasStopped, holdMaxHours: holdBefore },
    after: { stopped: input.stopped, holdMaxHours: holdAfter, ...release },
    metadata: Object.keys(metadata).length ? metadata : undefined,
    ip: input.ip ?? null,
    userAgent: input.userAgent ?? null,
  });
  return { applied: true, wasStopped, holdBefore, holdAfter };
}
