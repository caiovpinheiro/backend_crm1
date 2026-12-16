/**
 * Trava de última milha contra rajada de envio.
 *
 * Motivo: incidente de 10/12 (2.326 cópias em 344 conversas). Corrigir a
 * causa em cada origem não basta; esta trava é independente de QUEM gerou o
 * envio (lembrete, agenda, automação, campanha, IA, retry de fila) e fica no
 * ponto mais próximo do provedor: Graph (WhatsApp Meta), Messenger/Instagram,
 * Baileys e webchat — os mesmos pontos do kill switch E0.1.
 *
 * Só para envio NÃO humano. Atendente humano (ator HUMAN, ou job de fila
 * carimbado `human`) nunca é tocado.
 *
 * Três camadas, nesta ordem, para cada envio não humano:
 * 1. Duplicata: mesma org + destinatário/canal + conteúdo normalizado dentro
 *    de uma janela (padrão 10 min), zerada quando o contato escreve (época). Reserva atômica (Redis SET NX) ANTES de
 *    enviar; se o envio falha de vez, a chave é liberada.
 * 2. Teto por conversa: no máximo N por janela (padrão 6 em 60 s), zerado
 *    quando o contato escreve (mesma época da duplicata: robô conversando não
 *    é rajada) e, para
 *    envio proativo (escopo do E0.1), 2 a cada 10 min, só nas origens que repetem lembrete (inatividade, agenda). Janela deslizante,
 *    atômica entre réplicas.
 * 3. Disjuntor por org (`outbound-guard-breaker`): bloqueios demais (duplicata,
 *    teto proativo; o teto por conversa no escopo proativo conta só no limiar de conversas distintas) aciona o kill switch de envio proativo da org. Nunca religa sozinho.
 *
 * Bloqueio = retenção registrada, nunca falha que gere retry: o erro é terminal
 * para o BullMQ (`name` "UnrecoverableError", sem nova tentativa) e a mensagem fica com
 * `sendError` claro. O excedente NUNCA sai atrasado.
 *
 * Padrão LIGADO por decisão deliberada do dono (é trava de segurança).
 * Config por org: `OrganizationSetting` `outbound.guard` (JSON, ver
 * `parseOutboundGuardConfig`); desligar por org: `{"enabled":false}`.
 * Emergência: `OUTBOUND_GUARD_DISABLED=1` desliga a trava toda (todas as
 * réplicas, depois de reiniciar).
 *
 * Falha do Redis: DUPLICATA E TETO ABREM (fail-open) com alerta em log e
 * métrica, para não derrubar o atendimento; caem para um armazenamento em
 * memória por processo (proteção parcial, sem coordenação entre réplicas).
 * O disjuntor e a correção da causa seguem protegendo.
 */
import { createHash, randomUUID } from "node:crypto";

import { circuitIsOpen, getCacheClient, noteFailure, noteSuccess } from "@/lib/cache/redis-client";
import { getLogger } from "@/lib/logger";
import { prismaBase } from "@/lib/prisma-base";
import { currentProactiveSendScope } from "@/lib/proactive-send-guard";
import {
  isOutboundGuardBlockedError,
  OUTBOUND_GUARD_BLOCKED_CODE,
  outboundGuardScope,
  resolveOutboundSender,
  resolveOutboundOrigin,
  type OutboundGuardScope,
  type OutboundSender,
} from "@/lib/outbound-guard-scope";
import { getOrgIdOrNull } from "@/lib/request-context";

// Reexporta a parte leve (sem bullmq) para quem importa só daqui.
export {
  isOutboundGuardBlockedError,
  OUTBOUND_GUARD_BLOCKED_CODE,
  outboundSenderMark,
  withOutboundGuardScope,
  type OutboundGuardScope,
  type OutboundSender,
} from "@/lib/outbound-guard-scope";

const log = getLogger("outbound-guard");

/** Chave de org com os limites (JSON). Ausente = padrões abaixo, trava LIGADA. */
export const OUTBOUND_GUARD_CONFIG_KEY = "outbound.guard";
/** Variável de emergência: "1"/"true" desliga a trava toda. */
export const OUTBOUND_GUARD_DISABLED_ENV = "OUTBOUND_GUARD_DISABLED";

export type OutboundGuardConfig = {
  enabled: boolean;
  /** Janela da trava de duplicata (s). */
  dupWindowSec: number;
  /** Teto por conversa para envio não humano: `convMax` por `convWindowSec`. */
  convMax: number;
  convWindowSec: number;
  /** Teto para envio proativo: `proactiveMax` por `proactiveWindowSec`. */
  proactiveMax: number;
  proactiveWindowSec: number;
  /** Disjuntor: bloqueios na janela OU conversas distintas bloqueadas. */
  breakerBlocks: number;
  breakerWindowSec: number;
  breakerConversations: number;
  /**
   * Erro AMBÍGUO do provedor (timeout, 5xx sem confirmação, conexão caída): a
   * Meta pode ter entregue. false (padrão, regra segura) = a chave de duplicata
   * fica até o fim da janela; true = comportamento antigo (libera em qualquer erro).
   */
  releaseOnAmbiguousError: boolean;
  /**
   * Campanha (origem `campaign`) FORA da trava em erro ambíguo por padrão: se
   * `releaseOnAmbiguousError` for false, a campanha ainda se comporta como se
   * fosse true (libera a chave e reenvia nos códigos transientes, como antes).
   * true = a campanha também mantém a chave no erro ambíguo. A trava em timeout
   * segue valendo para a fila meta-outbound (inbox, IA, automação).
   */
  holdCampaignOnAmbiguousError: boolean;
};

export const OUTBOUND_GUARD_DEFAULTS: OutboundGuardConfig = {
  enabled: true,
  dupWindowSec: 600,
  convMax: 6,
  convWindowSec: 60,
  proactiveMax: 2,
  proactiveWindowSec: 600,
  breakerBlocks: 20,
  breakerWindowSec: 300,
  breakerConversations: 10,
  releaseOnAmbiguousError: false,
  holdCampaignOnAmbiguousError: false,
};

/** Limites aceitos por campo (fora disso, volta ao padrão do campo). */
const RANGES: Record<Exclude<keyof OutboundGuardConfig, "enabled" | "releaseOnAmbiguousError" | "holdCampaignOnAmbiguousError">, [number, number]> = {
  dupWindowSec: [10, 86_400],
  convMax: [1, 1_000],
  convWindowSec: [5, 3_600],
  proactiveMax: [1, 1_000],
  proactiveWindowSec: [30, 86_400],
  breakerBlocks: [2, 100_000],
  breakerWindowSec: [30, 3_600],
  breakerConversations: [2, 100_000],
};

/**
 * Lê o JSON da chave. Ausente ou ilegível = padrões (LIGADA). Só
 * `enabled:false` explícito desliga; campo numérico fora da faixa usa o
 * padrão daquele campo.
 */
export function parseOutboundGuardConfig(raw: string | null | undefined): OutboundGuardConfig {
  const cfg = { ...OUTBOUND_GUARD_DEFAULTS };
  if (raw === null || raw === undefined || !String(raw).trim()) return cfg;
  let obj: unknown;
  try {
    obj = JSON.parse(String(raw));
  } catch {
    return cfg;
  }
  if (!obj || typeof obj !== "object") return cfg;
  const o = obj as Record<string, unknown>;
  if (o.enabled === false) cfg.enabled = false;
  if (o.releaseOnAmbiguousError === true) cfg.releaseOnAmbiguousError = true;
  if (o.holdCampaignOnAmbiguousError === true) cfg.holdCampaignOnAmbiguousError = true;
  for (const [k, [min, max]] of Object.entries(RANGES)) {
    const v = o[k];
    if (typeof v === "number" && Number.isInteger(v) && v >= min && v <= max) {
      (cfg as Record<string, unknown>)[k] = v;
    }
  }
  return cfg;
}

export function isOutboundGuardDisabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env[OUTBOUND_GUARD_DISABLED_ENV]?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

// ───────────────────────── erro de bloqueio ─────────────────────────

export type OutboundGuardReason = "duplicate" | "duplicate_unconfirmed" | "conversation_cap" | "proactive_cap";
export type OutboundPoint = "meta" | "baileys" | "messenger" | "webchat" | "email";

/**
 * Envio retido pela trava de última milha. Retenção, nunca retry: o BullMQ
 * trata `name === "UnrecoverableError"` como falha terminal (sem nova
 * tentativa), igual à classe `UnrecoverableError` dele. Declarado aqui, sem
 * importar a biblioteca, para o cliente do provedor não arrastar a fila.
 */
export class OutboundGuardBlockedError extends Error {
  readonly code = OUTBOUND_GUARD_BLOCKED_CODE;
  constructor(
    readonly reason: OutboundGuardReason,
    readonly origin: string,
    message: string,
    /** Teto por conversa: em quanto tempo a janela esvazia (nova tentativa da automação). */
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "UnrecoverableError";
  }
}

function blockMessage(reason: OutboundGuardReason, cfg: OutboundGuardConfig): string {
  const min = (s: number) => (s % 60 === 0 ? `${s / 60} min` : `${s} s`);
  if (reason === "duplicate") {
    return `Retida pela trava de envio: mensagem idêntica já enviada a este contato há menos de ${min(cfg.dupWindowSec)}.`;
  }
  if (reason === "duplicate_unconfirmed") {
    return `Retida pela trava de envio: o envio anterior desta mesma mensagem não teve confirmação da Meta (timeout ou erro ambíguo) e pode já ter chegado ao contato. Nova tentativa idêntica retida por até ${min(cfg.dupWindowSec)} para não duplicar.`;
  }
  if (reason === "proactive_cap") {
    return `Retida pela trava de envio: limite de ${cfg.proactiveMax} envios proativos por conversa em ${min(cfg.proactiveWindowSec)}.`;
  }
  return `Retida pela trava de envio: limite de ${cfg.convMax} mensagens automáticas por conversa em ${min(cfg.convWindowSec)}.`;
}

// ───────────────────────── armazenamento ─────────────────────────

/** Operações atômicas que a trava precisa. Redis em produção, memória no fallback/teste. */
export interface GuardStore {
  /** SET NX com TTL. true = esta chamada reservou. */
  claim(key: string, ttlSec: number): Promise<boolean>;
  release(key: string): Promise<void>;
  /** Janela deslizante: consome 1 vaga se houver. true = coube. */
  slide(key: string, nowMs: number, windowMs: number, max: number): Promise<boolean>;
  /** Registra `member` na janela e devolve os membros dela (até `limit`). */
  record(key: string, member: string, nowMs: number, windowMs: number, limit: number): Promise<string[]>;
  /** Lê um contador simples (null = ausente). */
  get(key: string): Promise<string | null>;
  /** Incrementa um contador com TTL e devolve o novo valor. */
  bump(key: string, ttlSec: number): Promise<number>;
}

export function createMemoryGuardStore(now: () => number = () => Date.now()): GuardStore {
  const claims = new Map<string, number>();
  const windows = new Map<string, Array<{ at: number; member: string }>>();
  const counters = new Map<string, { n: number; exp: number }>();
  const prune = (arr: Array<{ at: number; member: string }>, nowMs: number, windowMs: number) =>
    arr.filter((e) => e.at > nowMs - windowMs);
  return {
    async claim(key, ttlSec) {
      const t = now();
      const exp = claims.get(key);
      if (exp !== undefined && exp > t) return false;
      claims.set(key, t + ttlSec * 1000);
      if (claims.size > 5_000) for (const [k, e] of claims) if (e <= t) claims.delete(k);
      return true;
    },
    async release(key) {
      claims.delete(key);
      windows.delete(key);
    },
    async slide(key, nowMs, windowMs, max) {
      const arr = prune(windows.get(key) ?? [], nowMs, windowMs);
      if (arr.length >= max) {
        windows.set(key, arr);
        return false;
      }
      arr.push({ at: nowMs, member: "" });
      windows.set(key, arr);
      return true;
    },
    async record(key, member, nowMs, windowMs, limit) {
      const arr = prune(windows.get(key) ?? [], nowMs, windowMs);
      arr.push({ at: nowMs, member });
      windows.set(key, arr);
      return arr.slice(-limit).map((e) => e.member);
    },
    async get(key) {
      const c = counters.get(key);
      return c && c.exp > now() ? String(c.n) : null;
    },
    async bump(key, ttlSec) {
      const t = now();
      const c = counters.get(key);
      const n = (c && c.exp > t ? c.n : 0) + 1;
      counters.set(key, { n, exp: t + ttlSec * 1000 });
      if (counters.size > 5_000) for (const [k, e] of counters) if (e.exp <= t) counters.delete(k);
      return n;
    },
  };
}

const SLIDE_LUA = `
local k=KEYS[1]
local now=tonumber(ARGV[1]); local win=tonumber(ARGV[2]); local max=tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE',k,'-inf',now-win)
if redis.call('ZCARD',k) >= max then return 0 end
redis.call('ZADD',k,now,ARGV[4]); redis.call('PEXPIRE',k,win)
return 1`;

const KEY_PREFIX = "outbound-guard:";

/**
 * Origens em que o teto proativo por destinatário vale: as que REPETEM o mesmo
 * lembrete (inatividade, agenda; o caminho do incidente). Automação com várias
 * mensagens de boas-vindas, grupo, stakeholder e aviso a gestor por API enviam
 * legitimamente mais de 2 ao mesmo destino; para elas valem duplicata e teto
 * por conversa.
 */
export const PROACTIVE_CAP_ORIGINS: ReadonlySet<string> = new Set(["inactivity", "agenda"]);

/**
 * Origens de envio em massa legítimo, cuja duplicata é "fraca" (só pesa com 2+
 * do mesmo assunto; ver `block`). Todas as demais (inactivity, agenda, ai,
 * agent_template, agent_flow, missed_call_offer, unknown, system...) são fortes:
 * contam para o disjuntor desde a 1ª duplicata.
 */
export const WEAK_DUPLICATE_ORIGINS: ReadonlySet<string> = new Set([
  "automation",
  "automation_email",
  "api_external",
  "stakeholder_notify",
  "group_send",
  "scheduled_message",
]);

type RedisLike = NonNullable<ReturnType<typeof getCacheClient>>;

function createRedisGuardStore(client: RedisLike): GuardStore {
  return {
    async claim(key, ttlSec) {
      return (await client.set(KEY_PREFIX + key, "1", "EX", ttlSec, "NX")) === "OK";
    },
    async release(key) {
      await client.del(KEY_PREFIX + key);
    },
    async slide(key, nowMs, windowMs, max) {
      const r = await client.eval(SLIDE_LUA, 1, KEY_PREFIX + key, nowMs, windowMs, max, `${nowMs}-${randomUUID()}`);
      return Number(r) === 1;
    },
    async record(key, member, nowMs, windowMs, limit) {
      const k = KEY_PREFIX + key;
      const res = await client
        .multi()
        .zadd(k, nowMs, `${nowMs}-${randomUUID()}|${member}`)
        .zremrangebyscore(k, "-inf", nowMs - windowMs)
        .pexpire(k, windowMs)
        .zrange(k, -limit, -1)
        .exec();
      const range = res?.[3]?.[1];
      return Array.isArray(range) ? range.map((m) => String(m).split("|").slice(1).join("|")) : [];
    },
    async get(key) {
      return client.get(KEY_PREFIX + key);
    },
    async bump(key, ttlSec) {
      const k = KEY_PREFIX + key;
      const res = await client.multi().incr(k).expire(k, ttlSec).exec();
      return Number(res?.[0]?.[1] ?? 0);
    },
  };
}

const memoryFallback = createMemoryGuardStore();
let storeOverride: GuardStore | null = null;
let lastRedisAlertAt = 0;

/** Só para teste: troca o armazenamento (null volta ao normal). */
export function __setOutboundGuardStoreForTests(store: GuardStore | null): void {
  storeOverride = store;
}

function alertRedisFailure(op: string, err: unknown): void {
  const t = Date.now();
  if (t - lastRedisAlertAt < 60_000) return;
  lastRedisAlertAt = t;
  log.error(
    { op, err: err instanceof Error ? err.message : String(err) },
    "[outbound-guard] ALERTA: Redis indisponível — trava abre (fail-open) com proteção só em memória por processo",
  );
  countMetric("outbound_guard.redis_falha", op);
}

/**
 * Executa `op` no Redis; sem Redis configurado usa memória em silêncio; com
 * falha do Redis usa a memória do processo e alerta. Nunca lança.
 */
export async function guardStoreOp<T>(opName: string, op: (s: GuardStore) => Promise<T>): Promise<T> {
  if (storeOverride) return op(storeOverride);
  const client = circuitIsOpen() ? null : getCacheClient();
  if (!client) {
    if (circuitIsOpen()) alertRedisFailure(opName, "circuito do Redis aberto");
    return op(memoryFallback);
  }
  try {
    const out = await op(createRedisGuardStore(client));
    noteSuccess();
    return out;
  } catch (err) {
    noteFailure(err, KEY_PREFIX, opName);
    alertRedisFailure(opName, err);
    return op(memoryFallback);
  }
}

/**
 * Reserva "uma só vez" por chave, entre réplicas (Redis SET NX; sem Redis, memória
 * do processo; falha do Redis abre com alerta, como o resto da trava). `true` =
 * quem chamou ganhou. Usada para garantir uma só saída entre áudio e texto de
 * contingência (`vf:{org}:{idDoÁudio}`). Não é liberada: expira no TTL.
 */
export async function claimOnce(key: string, ttlSec: number): Promise<boolean> {
  return guardStoreOp("claim_once", (st) => st.claim(`once:${key}`, ttlSec));
}

// ───────────────────────── config por org ─────────────────────────

const CONFIG_TTL_MS = 30_000;
const configCache = new Map<string, { at: number; cfg: OutboundGuardConfig }>();

/** Só para teste. */
export function __resetOutboundGuardForTests(): void {
  configCache.clear();
  storeOverride = null;
  lastRedisAlertAt = 0;
}

export async function loadOutboundGuardConfig(orgId: string | null): Promise<OutboundGuardConfig> {
  if (!orgId) return OUTBOUND_GUARD_DEFAULTS;
  const hit = configCache.get(orgId);
  if (hit && Date.now() - hit.at < CONFIG_TTL_MS) return hit.cfg;
  let cfg = OUTBOUND_GUARD_DEFAULTS;
  try {
    const row = await prismaBase.organizationSetting.findFirst({
      where: { organizationId: orgId, key: OUTBOUND_GUARD_CONFIG_KEY },
      select: { value: true },
    });
    cfg = parseOutboundGuardConfig(row?.value ?? null);
  } catch (err) {
    // Trava de segurança: leitura falha não a desliga, usa os padrões.
    log.warn({ org: orgId, err: err instanceof Error ? err.message : String(err) }, "[outbound-guard] leitura da config falhou: padrões");
  }
  if (configCache.size > 2_000) configCache.clear();
  configCache.set(orgId, { at: Date.now(), cfg });
  return cfg;
}

// ───────────────────────── impressão digital ─────────────────────────

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** NFC, espaços colapsados, sem espaço nas pontas. */
export function normalizeOutboundText(s: unknown): string {
  return typeof s === "string" ? s.normalize("NFC").replace(/\s+/g, " ").trim() : "";
}

function digits(s: unknown): string {
  return typeof s === "string" ? s.replace(/\D/g, "") : "";
}

export type OutboundFingerprint = { recipient: string; hash: string };

/** Época do contato vive o bastante para cobrir a maior janela de duplicata. */
const EPOCH_TTL_SEC = 2 * 86_400;

/** Telefone vira só dígitos; id opaco (PSID, conversa) só perde espaços. */
function epochRecipient(r: string): string {
  const t = String(r ?? "").trim();
  return /^[\d+\s()-]+$/.test(t) ? t.replace(/\D/g, "") : t;
}

function epochKey(ns: string, recipient: string): string {
  return `e:${ns}:${sha(epochRecipient(recipient)).slice(0, 32)}`;
}

/**
 * Chegou mensagem do CONTATO: a conversa andou, então o que o bot disser a
 * seguir (menu reenviado após opção inválida, "Ok" duas vezes) não é rajada.
 * Incrementa a "época" do destinatário, que entra no hash de duplicata e na
 * chave do teto por conversa (robô que responde a cada mensagem do contato não
 * acumula no teto). Não zera o teto proativo nem o disjuntor. Nunca lança
 * (falha abre).
 */
export async function noteInboundFromContact(input: {
  organizationId: string | null | undefined;
  recipients: Array<string | null | undefined>;
}): Promise<void> {
  try {
    if (isOutboundGuardDisabledByEnv()) return;
    const ns = input.organizationId ?? "_sem_org";
    const seen = new Set<string>();
    for (const r of input.recipients) {
      const rec = r ? epochRecipient(r) : "";
      if (!rec || seen.has(rec)) continue;
      seen.add(rec);
      await guardStoreOp("epoch_bump", (st) => st.bump(epochKey(ns, rec), EPOCH_TTL_SEC));
    }
  } catch {
    // Trava auxiliar: falha aqui só deixa a duplicata mais estrita, nunca derruba o inbound.
  }
}

/**
 * Corpo JSON do Graph `/messages` (Cloud API). `null` = não é mensagem de
 * conteúdo ao contato (reação, leitura, digitando): a trava não se aplica.
 * Texto: texto normalizado; template: nome + idioma + parâmetros; mídia: id
 * ou url (+ legenda); demais: o objeto do tipo.
 */
export function fingerprintMetaBody(body: unknown): OutboundFingerprint | null {
  let b: Record<string, unknown>;
  try {
    b = typeof body === "string" ? (JSON.parse(body) as Record<string, unknown>) : (body as Record<string, unknown>);
  } catch {
    return null;
  }
  if (!b || typeof b !== "object") return null;
  const type = typeof b.type === "string" ? b.type : "";
  if (!type || type === "reaction") return null;
  const recipient = digits(b.to) || (typeof b.recipient === "string" ? b.recipient.trim() : "");
  const obj = (b[type] ?? {}) as Record<string, unknown>;
  let payload: string;
  if (type === "text") {
    payload = normalizeOutboundText(obj.body);
  } else if (type === "template") {
    const lang = (obj.language as { code?: unknown } | undefined)?.code;
    payload = `${String(obj.name ?? "")}|${String(lang ?? "")}|${JSON.stringify(obj.components ?? [])}`;
  } else if (["image", "document", "video", "audio", "sticker"].includes(type)) {
    payload = `${String(obj.id ?? obj.link ?? "")}|${normalizeOutboundText(obj.caption)}`;
  } else {
    payload = JSON.stringify(obj);
  }
  return { recipient, hash: sha(`${type}:${payload}`) };
}

/** Conteúdo do `sendMessage` do Baileys. `null` = reação/presença (fora da trava). */
export function fingerprintBaileysContent(jid: string, content: unknown): OutboundFingerprint | null {
  if (!content || typeof content !== "object") return null;
  const c = content as Record<string, unknown>;
  if ("react" in c || "delete" in c || "forward" in c) return null;
  const recipient = String(jid).replace(/@.*$/, "").replace(/:\d+$/, "");
  if (typeof c.text === "string") return { recipient, hash: sha(`text:${normalizeOutboundText(c.text)}`) };
  for (const kind of ["image", "video", "document", "audio", "sticker"] as const) {
    const m = c[kind];
    if (m === undefined) continue;
    let ref = "";
    if (Buffer.isBuffer(m)) ref = createHash("sha256").update(m).digest("hex");
    else if (m && typeof m === "object") ref = String((m as { url?: unknown }).url ?? "");
    return { recipient, hash: sha(`${kind}:${ref}|${normalizeOutboundText(c.caption)}`) };
  }
  let raw = "";
  try {
    raw = JSON.stringify(c);
  } catch {
    raw = String(Object.keys(c));
  }
  return { recipient, hash: sha(`other:${raw}`) };
}

/** Messenger/Instagram: `recipient.id` + `message` (texto ou anexo). */
export function fingerprintMessagingBody(body: unknown): OutboundFingerprint | null {
  if (!body || typeof body !== "object") return null;
  const b = body as { recipient?: { id?: unknown }; message?: Record<string, unknown>; sender_action?: unknown };
  if (b.sender_action || !b.message) return null;
  const recipient = String(b.recipient?.id ?? "").trim();
  const m = b.message;
  const payload =
    typeof m.text === "string" ? `text:${normalizeOutboundText(m.text)}` : `att:${JSON.stringify(m.attachment ?? m)}`;
  return { recipient, hash: sha(payload) };
}

/** E-mail ao contato (SMTP): destinatário + assunto + corpo normalizados. */
export function fingerprintEmail(mail: { to: string; subject?: string; text?: string; html?: string }): OutboundFingerprint | null {
  const recipient = String(mail.to ?? "").trim().toLowerCase();
  if (!recipient) return null;
  const body = normalizeOutboundText(mail.text) || normalizeOutboundText((mail.html ?? "").replace(/<[^>]*>/g, " "));
  return { recipient, hash: sha(`email:${normalizeOutboundText(mail.subject)}|${body}`) };
}

// ───────────────────────── a trava ─────────────────────────

export type OutboundReservation = {
  /** Envio falhou de vez: libera a reserva de duplicata. Idempotente. */
  release(): Promise<void>;
  /**
   * Envio falhou. `definitive` = o provedor rejeitou sem enviar: libera a chave.
   * Ambíguo (`definitive:false`: timeout, 5xx, conexão caída): mantém a chave até
   * o fim da janela e marca-a como "sem confirmação", salvo
   * `releaseOnAmbiguousError` da org e da campanha (fora por padrão, ver
   * `holdCampaignOnAmbiguousError`). Idempotente.
   */
  fail(definitive: boolean): Promise<void>;
};

const NOOP_RESERVATION: OutboundReservation = { release: async () => undefined, fail: async () => undefined };

/**
 * Erro do provedor que garante NÃO envio: resposta HTTP 4xx (rejeição da
 * Graph) com corpo de erro estruturado, ou falha de conexão anterior ao envio
 * (DNS, recusada, TLS). Ficam de fora e são ambíguos: timeout,
 * conexão caída depois do envio (ECONNRESET), 5xx, 408 e os códigos transientes da Meta (1, 2, 131000,
 * 131016, 133004) que podem vir com 4xx sem garantia de não envio. EHOSTUNREACH e
 * ENETUNREACH (rota/rede inalcançável) também ficam de fora DE PROPÓSITO: podem
 * surgir no meio de uma conexão já estabelecida, então seguem ambíguos (mantêm a
 * chave; o custo é uma retentativa retida, nunca uma cópia). Duck-typed (sem
 * importar o cliente da Meta).
 */
export function isDefinitiveSendRejection(err: unknown, isTransientCode?: (code: number) => boolean): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: unknown; httpStatus?: unknown; code?: unknown };
  if (isConnectBeforeSendError(err)) return true;
  if (e.name !== "MetaGraphError") return false;
  const st = e.httpStatus;
  if (typeof st !== "number" || st < 400 || st > 499 || st === 408) return false;
  if (typeof e.code !== "number") return false;
  return !(isTransientCode?.(e.code) ?? false);
}

/**
 * Códigos de falha de transporte que só ocorrem ANTES de a requisição sair
 * (resolução de DNS, conexão recusada/expirada, validação TLS): a Meta nunca
 * recebeu o corpo, então não há risco de cópia. ECONNRESET, UND_ERR_SOCKET,
 * "socket hang up" e o timeout do AbortSignal ficam de fora (podem ter ocorrido
 * depois do envio) e seguem ambíguos.
 */
const CONNECT_BEFORE_SEND_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "UND_ERR_CONNECT_TIMEOUT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
]);

function isConnectBeforeSendCode(code: unknown): boolean {
  return typeof code === "string" && (CONNECT_BEFORE_SEND_CODES.has(code) || code.startsWith("CERT_"));
}

/**
 * Falha de conexão antes do envio. Lê `causeCode` (MetaGraphNetworkError) ou
 * `cause.code` (TypeError "fetch failed" cru do undici, Messenger), inclusive
 * em AggregateError (várias tentativas de endereço). Todo código encontrado
 * precisa ser de pré-envio; qualquer outro (ex.: ECONNRESET) vira ambíguo.
 */
function isConnectBeforeSendError(err: object): boolean {
  const e = err as { name?: unknown; causeCode?: unknown; cause?: unknown };
  if (e.name === "MetaGraphTimeoutError" || e.name === "TimeoutError" || e.name === "AbortError") return false;
  const codes: unknown[] = [];
  if (e.causeCode !== undefined) codes.push(e.causeCode);
  const cause = e.cause as { code?: unknown; errors?: unknown } | undefined;
  if (cause && typeof cause === "object") {
    if (Array.isArray(cause.errors) && cause.errors.length > 0) {
      for (const sub of cause.errors) codes.push((sub as { code?: unknown } | null)?.code);
    } else {
      codes.push(cause.code);
    }
  }
  return codes.length > 0 && codes.every(isConnectBeforeSendCode);
}

const ambiguousKey = (dupKey: string) => `da:${dupKey}`;

function countMetric(scope: string, kind: string): void {
  void import("@/lib/metrics")
    .then(({ metrics }) => metrics.errors.inc({ scope, kind }))
    .catch(() => undefined);
}

/**
 * Reserva o envio ANTES do provedor. Humano, trava desligada ou conteúdo que
 * não é mensagem: devolve reserva nula. Bloqueado: lança
 * `OutboundGuardBlockedError`. Qualquer outro erro interno abre (fail-open).
 */
export async function reserveOutbound(input: {
  point: OutboundPoint;
  /** Canal/número de saída (phoneNumberId, channelId, pageId). */
  channelKey: string;
  fingerprint: OutboundFingerprint | null;
  /** Org conhecida pelo chamador (vence escopo e contexto). */
  organizationId?: string | null;
}): Promise<OutboundReservation> {
  if (!input.fingerprint) return NOOP_RESERVATION;
  if (isOutboundGuardDisabledByEnv()) return NOOP_RESERVATION;
  try {
    if (resolveOutboundSender() === "human") return NOOP_RESERVATION;
    const scope: OutboundGuardScope | undefined = outboundGuardScope();
    const proactive = currentProactiveSendScope();
    const orgId = input.organizationId ?? scope?.organizationId ?? proactive?.organizationId ?? getOrgIdOrNull();
    const cfg = await loadOutboundGuardConfig(orgId);
    if (!cfg.enabled) return NOOP_RESERVATION;

    const ns = orgId ?? "_sem_org";
    const subject = sha(`${input.channelKey}\0${input.fingerprint.recipient}`).slice(0, 32);
    // Época do contato: mensagem dele no meio zera a duplicata (1 GET a mais).
    const epoch = (await guardStoreOp("epoch_get", (s) => s.get(epochKey(ns, input.fingerprint!.recipient)))) ?? "0";
    const dupKey = `d:${ns}:${subject}:${epoch}:${input.fingerprint.hash.slice(0, 40)}`;
    const origin = resolveOutboundOrigin();

    const claimed = await guardStoreOp("claim", (s) => s.claim(dupKey, cfg.dupWindowSec));
    if (!claimed) {
      // Cópia de um envio sem confirmação da Meta (retry de fila após timeout)
      // não é laço: retida, mas fora do disjuntor.
      const unconfirmed = await guardStoreOp("amb_get", (s) => s.get(ambiguousKey(dupKey))).catch(() => null);
      return await block(unconfirmed ? "duplicate_unconfirmed" : "duplicate", {
        orgId,
        subject,
        origin,
        point: input.point,
        cfg,
        proactive: !!proactive,
      });
    }
    const undo = () => guardStoreOp("release", (s) => s.release(dupKey)).catch(() => undefined);
    const now = Date.now();
    try {
      if (proactive && PROACTIVE_CAP_ORIGINS.has(proactive.origin)) {
        const ok = await guardStoreOp("slide", (s) =>
          s.slide(`pc:${ns}:${subject}`, now, cfg.proactiveWindowSec * 1000, cfg.proactiveMax),
        );
        if (!ok) {
          await undo();
          return await block("proactive_cap", { orgId, subject, origin, point: input.point, cfg, proactive: !!proactive });
        }
      }
      // Época na chave: mensagem do contato abre janela nova do teto. Rajada
      // de verdade (laço, lembrete repetido) não tem o contato no meio.
      const ok = await guardStoreOp("slide", (s) =>
        s.slide(`cc:${ns}:${subject}:${epoch}`, now, cfg.convWindowSec * 1000, cfg.convMax),
      );
      if (!ok) {
        await undo();
        return await block("conversation_cap", { orgId, subject, origin, point: input.point, cfg, proactive: !!proactive });
      }
    } catch (err) {
      if (!isOutboundGuardBlockedError(err)) await undo();
      throw err;
    }
    let settled = false;
    // Campanha fica fora da trava em erro ambíguo (padrão): age como release.
    const releaseOnAmbiguous = cfg.releaseOnAmbiguousError || (origin === "campaign" && !cfg.holdCampaignOnAmbiguousError);
    return {
      release: async () => {
        if (settled) return;
        settled = true;
        await undo();
      },
      fail: async (definitive) => {
        if (settled) return;
        settled = true;
        if (definitive || releaseOnAmbiguous) return void (await undo());
        // Ambíguo: a chave continua até o TTL. Marca "sem confirmação" para a
        // próxima cópia não contar no disjuntor.
        await guardStoreOp("amb_mark", (s) => s.bump(ambiguousKey(dupKey), cfg.dupWindowSec)).catch(() => undefined);
        log.warn(
          { org: orgId, origin, point: input.point, conversa: subject.slice(0, 8) },
          "[outbound-guard] envio sem confirmação do provedor: chave de duplicata mantida até o fim da janela",
        );
        countMetric("outbound_guard.chave_mantida_ambiguo", `${orgId ?? "_sem_org"}:${origin}`);
      },
    };
  } catch (err) {
    if (isOutboundGuardBlockedError(err)) throw err;
    // Falha interna da trava nunca derruba o atendimento.
    log.error({ err: err instanceof Error ? err.message : String(err) }, "[outbound-guard] falha interna: envio liberado (fail-open)");
    countMetric("outbound_guard.falha_interna", input.point);
    return NOOP_RESERVATION;
  }
}

async function block(
  reason: OutboundGuardReason,
  ctx: { orgId: string | null; subject: string; origin: string; point: OutboundPoint; cfg: OutboundGuardConfig; proactive: boolean },
): Promise<never> {
  const metric = reason === "duplicate" || reason === "duplicate_unconfirmed" ? "outbound_guard.bloqueio_duplicata" : "outbound_guard.bloqueio_teto";
  log.warn(
    { org: ctx.orgId, origin: ctx.origin, point: ctx.point, reason, conversa: ctx.subject.slice(0, 8) },
    `[outbound-guard] ${reason === "duplicate" || reason === "duplicate_unconfirmed" ? "bloqueio_duplicata" : "bloqueio_teto"}: envio retido, não enviado`,
  );
  countMetric(metric, `${ctx.orgId ?? "_sem_org"}:${ctx.origin}${reason === "duplicate_unconfirmed" ? ":sem_confirmacao" : ""}`);
  // Disjuntor conta duplicata e teto proativo (laço com texto variável não gera
  // duplicata) e o teto por conversa DENTRO do escopo proativo. Teto por conversa
  // em resposta a mensagem recebida fica fora: retém tráfego legítimo e não pode
  // virar kill switch da org inteira.
  // Duplicata de campanha NÃO conta: a campanha já é idempotente por destinatário
  // (único por [campaignId, contactId]) e não entra em laço; telefone repetido no
  // público gera cópia retida (destinatário FAILED "Retida pela trava"), não incidente.
  const campaignDup = reason === "duplicate" && ctx.origin === "campaign";
  const countsForBreaker =
    !campaignDup && (reason === "duplicate" || reason === "proactive_cap" || (reason === "conversation_cap" && ctx.proactive));
  // Duplicata de origem de envio em massa (automação, API externa, grupo, stakeholder...)
  // é "fraca": só pesa quando o MESMO assunto acumula 2+ duplicatas (3ª cópia em
  // diante), o que separa laço de lista com telefone repetido. Inatividade, agenda
  // e IA (origem do incidente) contam desde a 1ª duplicata.
  const weakDuplicate = reason === "duplicate" && WEAK_DUPLICATE_ORIGINS.has(ctx.origin);
  if (ctx.orgId && countsForBreaker) {
    try {
      const { registerOutboundBlock } = await import("@/lib/outbound-guard-breaker");
      await registerOutboundBlock({ orgId: ctx.orgId, subject: ctx.subject, reason, origin: ctx.origin, cfg: ctx.cfg, weakDuplicate });
    } catch (err) {
      log.error({ org: ctx.orgId, err: err instanceof Error ? err.message : String(err) }, "[outbound-guard] disjuntor falhou ao registrar bloqueio");
    }
  }
  throw new OutboundGuardBlockedError(
    reason,
    ctx.origin,
    blockMessage(reason, ctx.cfg),
    reason === "conversation_cap" ? ctx.cfg.convWindowSec * 1000 : undefined,
  );
}

/**
 * Atalho: reserva, roda o envio e libera a reserva se ele falhar de vez
 * (inclusive o bloqueio por camada seguinte não chega aqui: já liberou).
 */
export async function guardedOutboundSend<T>(
  input: Parameters<typeof reserveOutbound>[0],
  send: () => Promise<T>,
  /** Sem isto, todo erro libera a chave (comportamento anterior). */
  opts?: { isDefinitive?: (err: unknown) => boolean },
): Promise<T> {
  const reservation = await reserveOutbound(input);
  try {
    return await send();
  } catch (err) {
    await reservation.fail(opts?.isDefinitive ? opts.isDefinitive(err) : true);
    throw err;
  }
}
