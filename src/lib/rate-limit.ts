/**
 * Rate-limit por organização / IP / usuário (PR 2.3).
 *
 * Backend
 * ───────
 * - **Self-host MVP**: `rate-limiter-flexible` com `RateLimiterRedis` apontando
 *   pro mesmo Redis usado por BullMQ/sseBus. Sliding-window com TTL por chave;
 *   atomicidade via Lua script da própria lib.
 * - **Fallback in-memory**: se `REDIS_URL` ausente, cai pra `RateLimiterMemory`
 *   (1 réplica, sem replicação). Garante que `next dev` local não exija Redis.
 * - **SaaS futuro (Upstash)**: a interface pública (`consumeRateLimit`,
 *   `withRateLimit`) é suficientemente abstrata para trocar pra
 *   `@upstash/ratelimit` sem mexer em call-sites — só recompilando este
 *   arquivo. Documentado em docs/rate-limit.md.
 *
 * Convenções de chave
 * ───────────────────
 * Toda chave é prefixada com `rl:` + scope para inspeção fácil no Redis CLI:
 *   - `rl:org:<organizationId>:<route>`
 *   - `rl:user:<userId>:<route>`
 *   - `rl:ip:<ip>:<route>`
 *   - `rl:cost:<classe>:<userId>` (cookie NextAuth — requireAuth; ver
 *     `api-cost-limit.ts`, token bucket por classe de custo da rota)
 *   - `rl:api.token:token:<hash>` (Bearer)
 *
 * Nunca misturar IP e org na mesma chave — quem dispara abuso pode trocar
 * de IP, mas a organização não muda. O critério "pior ofensor primeiro" é
 * o `org` quando autenticado, `ip` em rotas públicas (login, signup).
 *
 * Multi-tier: o handler decide qual perfil usar (login=ip-strict,
 * api-padrão=org-default, AI tools=org-strict). Os perfis ficam centralizados
 * em `RATE_LIMIT_PROFILES` pra evitar mágica espalhada.
 */

import { createHash } from "node:crypto";

import {
  RateLimiterMemory,
  RateLimiterRedis,
  type IRateLimiterStoreOptions,
  type RateLimiterAbstract,
  type RateLimiterRes,
} from "rate-limiter-flexible";

import { getLogger } from "@/lib/logger";
import { metrics, safeLabel } from "@/lib/metrics";
import {
  getOrgRateLimitRpm,
  getTokenOrgRateLimitRpm,
} from "@/lib/org-rate-limit-config";
import { logRateLimitReject } from "@/lib/rate-limit-reject-log";

const log = getLogger("rate-limit");

/** Janela em que erros de Redis "not writeable" viram 1 warn, não 1 error/request. */
const REDIS_UNAVAILABLE_LOG_WINDOW_MS = 15_000;
let lastRedisUnavailableLogAt = 0;
let redisUnavailableHits = 0;

function isRedisOfflineError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /isn't writeable|enableOfflineQueue|ECONNREFUSED|ETIMEDOUT|Connection is closed/i.test(
    msg,
  );
}

/** Fail-open permanece; só reduz spam no boot/reconnect. */
export function logRedisUnavailableOnce(
  err: unknown,
  msg: string,
  extra?: Record<string, unknown>,
): void {
  redisUnavailableHits += 1;
  const now = Date.now();
  const offline = isRedisOfflineError(err);
  if (offline && now - lastRedisUnavailableLogAt < REDIS_UNAVAILABLE_LOG_WINDOW_MS) {
    return;
  }
  lastRedisUnavailableLogAt = now;
  const payload = { err, ...extra, sampledHits: redisUnavailableHits, failOpen: true };
  if (offline) {
    log.warn(payload, msg);
  } else {
    log.error(payload, msg);
  }
}

/**
 * Perfis canônicos. Todo handler escolhe um destes — não inventar limites
 * ad-hoc na rota. Mudanças aqui se aplicam em massa.
 *
 * Os números são ponto de partida razoável pra um SaaS B2B em MVP; quando
 * tivermos métricas de tráfego real (Prom + grafana de PR 2.2), revisar
 * com base no p95 observado.
 */
/** `MCP_RATE_LIMIT_RPM` (default 60, 10–600): chamadas MCP por conexão/min. */
function mcpRateLimitRpm(): number {
  const n = Number(process.env.MCP_RATE_LIMIT_RPM);
  if (!Number.isFinite(n) || n <= 0) return 60;
  return Math.min(600, Math.max(10, Math.floor(n)));
}

/**
 * Teto técnico vindo de env (Etapa 2.1): inteiro positivo ou o padrão.
 * Lido no carregamento do módulo — mudar a env exige reiniciar o processo.
 */
export function envLimit(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

export const RATE_LIMIT_PROFILES = {
  /** Endpoints quentes do CRM (mensagens, search, kanban). Teto por rota = ORG_RATE_LIMIT_RPM. */
  "api.default": { points: getOrgRateLimitRpm(), durationSec: 60 },
  /** AI tools (geração de copy, drafts). LLMs custam $$ — 60 req/min/org. */
  "api.ai": { points: 60, durationSec: 60 },
  /** Webhooks do CRM (in vez de Meta). 120/min/org. */
  "api.webhooks": { points: 120, durationSec: 60 },
  /** Endpoints públicos sensíveis: login, signup, recover-password. 10 req/min/IP. */
  "auth.public": { points: 10, durationSec: 60 },
  /**
   * Callback de credenciais (`authorize()` do NextAuth), por IP. Roda ANTES
   * do lockout por e-mail e do bcrypt: barra password spraying (N e-mails ×
   * 4 tentativas cada) e flood de CPU. 20/min cabe um escritório atrás de
   * NAT (login com MFA = 2 chamadas) e ainda limita a ~30k tentativas/dia/IP.
   */
  "auth.credentials": { points: 20, durationSec: 60 },
  /**
   * Segunda janela do tenant-lookup (enumeração lenta): além dos 10/min de
   * `auth.public`, no máximo 120/h por IP. Login legítimo gasta 1-2 por sessão.
   */
  "auth.lookup.hourly": { points: 120, durationSec: 3600 },
  /**
   * Tenant-lookup por E-MAIL (chave = hash do e-mail, nunca o e-mail cru):
   * barra a consulta repetida do mesmo endereço a partir de vários IPs.
   * Conta igual para e-mail cadastrado ou não. Login legítimo gasta 1-2.
   */
  "auth.lookup.email": { points: 10, durationSec: 600 },
  /**
   * Reenvio do código de verificação disparado pelo LOGIN (senha correta +
   * e-mail não confirmado), por usuário. Roda em segundo plano; estourado,
   * só deixa de enviar (o login responde igual).
   */
  "auth.verify-resend": { points: 3, durationSec: 3600 },
  /**
   * "Trocar de organização" (`/api/me/organizations/switch`), por usuário da
   * sessão. A senha da conta de destino ainda passa pelo lockout por e-mail;
   * este teto barra o flood de bcrypt/tickets a partir de uma sessão.
   */
  "auth.org-switch": { points: 10, durationSec: 60 },
  /** Convites: previne enumeration. 30 tentativas/hora/IP. */
  "auth.invite": { points: 30, durationSec: 3600 },
  // ── Proteção operacional (Etapa 2.1). Tetos técnicos, não comerciais. ──
  /** Cadastro público por IP por dia (`SIGNUP_MAX_PER_IP_PER_DAY`, padrão 5). */
  "auth.signup.daily": { points: envLimit("SIGNUP_MAX_PER_IP_PER_DAY", 5), durationSec: 86_400 },
  /** Cadastro público na plataforma inteira por hora (`SIGNUP_MAX_PER_HOUR`, padrão 30). */
  "auth.signup.global": { points: envLimit("SIGNUP_MAX_PER_HOUR", 30), durationSec: 3600 },
  /**
   * Tentativas de código de verificação por e-mail (hash), em 30 min — o
   * tempo de vida do código. Sem isso, 6 dígitos caem com IPs variados.
   */
  "auth.verify-code": { points: envLimit("VERIFY_CODE_MAX_ATTEMPTS", 10), durationSec: 1800 },
  /** "Reenviar código" e "Esqueci a senha" por e-mail (hash), por hora. */
  "auth.mail.email": { points: envLimit("AUTH_MAIL_MAX_PER_EMAIL_PER_HOUR", 5), durationSec: 3600 },
  /** E-mail transacional por destinatário (hash), por hora. */
  "mail.recipient": { points: envLimit("MAIL_MAX_PER_RECIPIENT_PER_HOUR", 10), durationSec: 3600 },
  /** E-mail transacional da plataforma inteira, por hora (protege o remetente). */
  "mail.global": { points: envLimit("MAIL_MAX_PER_HOUR", 2000), durationSec: 3600 },
  /** Convites criados ou reenviados por empresa, por dia. */
  "org.invites": { points: envLimit("INVITES_MAX_PER_ORG_PER_DAY", 100), durationSec: 86_400 },
  // IA e transcrição com as CHAVES DA PLATAFORMA (não a do cliente).
  /** Copiloto de automação: chamadas por empresa por minuto. */
  "ai.copilot.rpm": { points: envLimit("PLATFORM_COPILOT_MAX_PER_MINUTE", 10), durationSec: 60 },
  /** Copiloto de automação: tokens (entrada + saída) por empresa por dia. */
  "ai.copilot.tokens": { points: envLimit("PLATFORM_COPILOT_DAILY_TOKENS", 3_000_000), durationSec: 86_400 },
  /** Transcrição pela chave da plataforma (Groq): áudios por empresa por minuto. */
  "ai.transcribe.rpm": { points: envLimit("PLATFORM_TRANSCRIBE_MAX_PER_MINUTE", 30), durationSec: 60 },
  /** Transcrição pela chave da plataforma (Groq): áudios por empresa por dia. */
  "ai.transcribe.daily": { points: envLimit("PLATFORM_TRANSCRIBE_DAILY_MAX", 3000), durationSec: 86_400 },
  /** Relay SMTP compartilhado (env da plataforma): envios por empresa por hora. */
  "smtp.relay.global": { points: envLimit("SMTP_RELAY_GLOBAL_MAX_PER_ORG_PER_HOUR", 300), durationSec: 3600 },
  /** Bulk-ops (import contatos, export). 5/min/org. */
  "api.bulk": { points: 5, durationSec: 60 },

  /** Bearer API tokens (n8n/integrações). Teto por token = TOKEN_ORG_RATE_LIMIT_RPM. */
  "api.token": { points: getTokenOrgRateLimitRpm(), durationSec: 60 },
  // Webchat público (docs/decisoes/webchat-widget.md §3.4). Visitante = id
  // da sessão do widget; IP só como teto de rajada (NAT de escritório).
  /** `POST /api/public/webchat/session` — visitante novo, por IP. */
  "webchat.session": { points: 10, durationSec: 60 },
  /** `POST /api/public/webchat/messages` — por visitante. */
  "webchat.message": { points: 20, durationSec: 60 },
  /** `POST /api/public/webchat/messages` — por IP. */
  "webchat.message.ip": { points: 120, durationSec: 60 },
  /** Polling `GET /messages`, `typing`, `read`, renovação de sessão — por visitante. */
  "webchat.poll": { points: 60, durationSec: 60 },
  /** `GET /api/public/webchat/config` — por IP (uma vez por carga de página). */
  "webchat.config": { points: 120, durationSec: 60 },
  // Webchat v2 (docs/decisoes/webchat-widget.md §9.3/§9.6).
  /** `POST /api/public/webchat/context` — por visitante (o loader agrega). */
  "webchat.context": { points: 30, durationSec: 60 },
  /** `POST /api/public/webchat/events` — lotes por visitante. */
  "webchat.track": { points: 30, durationSec: 60 },
  /** `context` + `events` — por IP (teto de rajada). */
  "webchat.track.ip": { points: 600, durationSec: 60 },
  /** `POST /api/public/webchat/s2s/{publicKey}` — por canal. */
  "webchat.s2s": { points: 300, durationSec: 60 },
  // Servidor MCP (APP_MODE=mcp) — ChatGPT/Claude/Cursor. Só leitura.
  /** Chamadas de ferramenta, por conexão autorizada. `MCP_RATE_LIMIT_RPM`. */
  "mcp.tool": { points: mcpRateLimitRpm(), durationSec: 60 },
  /** Teto da organização somando todas as conexões MCP. */
  "mcp.org": { points: 600, durationSec: 60 },
  /** `/oauth/authorize|token|revoke` — por IP. */
  "mcp.oauth": { points: 60, durationSec: 60 },
  /** `/oauth/register` (DCR) — por IP, contra registro em massa. */
  "mcp.register": { points: 20, durationSec: 3600 },
  // Sessão cookie (NextAuth) NÃO tem perfil aqui: o antigo `api.session`
  // (600 pontos/60 s por usuário) bloqueava o usuário inteiro até a janela
  // virar. Agora é por classe de custo da rota — `api-cost-limit.ts`
  // (`SESSION_RATE_LIMIT_RPM` virou alias da classe de leituras comuns).
} as const satisfies Record<string, { points: number; durationSec: number }>;

export type RateLimitProfile = keyof typeof RATE_LIMIT_PROFILES;

/**
 * Perfis "duros": rotas públicas de autenticação. Com Redis fora do ar o
 * `consume` NÃO libera (fail-open) — cai num limiter em memória do processo
 * (`insuranceLimiter`), com o mesmo teto. Os demais perfis seguem fail-open:
 * derrubar a API autenticada inteira por causa do Redis é pior.
 */
function isHardProfile(profile: RateLimitProfile): boolean {
  return profile.startsWith("auth.");
}

type RateLimiterCacheKey = string;

const limiterCache = new Map<RateLimiterCacheKey, RateLimiterAbstract>();

let sharedRedis: import("ioredis").Redis | null = null;
/** Só testes: cliente falso para exercitar o caminho Redis (ver setter). */
let redisOverrideForTests: unknown = null;

export function getRateLimitRedis(): import("ioredis").Redis | null {
  return getRedisOrNull();
}

function getProfileConfig(profile: RateLimitProfile): {
  points: number;
  durationSec: number;
} {
  if (profile === "api.token") {
    return { points: getTokenOrgRateLimitRpm(), durationSec: 60 };
  }
  return RATE_LIMIT_PROFILES[profile];
}

function getRedisOrNull(): import("ioredis").Redis | null {
  // Vitest: memória, senão REDIS_URL do shell faria o consume ir pro Redis
  // e fake timers não expirariam a janela.
  if (process.env.VITEST === "true") {
    return redisOverrideForTests as import("ioredis").Redis | null;
  }
  if (sharedRedis) return sharedRedis;
  const url = process.env.REDIS_URL?.trim();
  if (!url) return null;
  try {
    const IORedis = require("ioredis").default ?? require("ioredis");
    sharedRedis = new IORedis(url, {
      maxRetriesPerRequest: null,
      enableOfflineQueue: false,
      keyPrefix: "",
      lazyConnect: false,
    });
    sharedRedis!.on("error", (err: Error) => {
      logRedisUnavailableOnce(err, "Redis rate-limit indisponível — fallback memória");
    });
    return sharedRedis;
  } catch (err) {
    log.warn({ err }, "Falha ao instanciar IORedis — usando memória");
    return null;
  }
}

function getLimiter(profile: RateLimitProfile): RateLimiterAbstract {
  const cfg = getProfileConfig(profile);
  const cacheKey = `${profile}:${cfg.points}:${cfg.durationSec}`;
  const cached = limiterCache.get(cacheKey);
  if (cached) return cached;

  const redis = getRedisOrNull();
  let limiter: RateLimiterAbstract;
  if (redis) {
    const opts: IRateLimiterStoreOptions = {
      storeClient: redis,
      keyPrefix: `rl:${profile}`,
      points: cfg.points,
      duration: cfg.durationSec,
      // Penalidade de bloqueio depois de estourar — nada mais agressivo
      // que a janela em si. Mantém comportamento "self-healing".
      blockDuration: 0,
      inMemoryBlockOnConsumed: cfg.points + 1,
      inMemoryBlockDuration: cfg.durationSec,
      ...(isHardProfile(profile)
        ? {
            insuranceLimiter: new RateLimiterMemory({
              keyPrefix: `rl:${profile}`,
              points: cfg.points,
              duration: cfg.durationSec,
            }),
          }
        : {}),
    };
    limiter = new RateLimiterRedis(opts);
  } else {
    limiter = new RateLimiterMemory({
      keyPrefix: `rl:${profile}`,
      points: cfg.points,
      duration: cfg.durationSec,
    });
  }
  limiterCache.set(cacheKey, limiter);
  return limiter;
}

/** Só testes. Descarta limiters em cache (ex.: depois de mudar uma env de limite). */
export function resetRateLimitersForTests(): void {
  limiterCache.clear();
  sharedRedis = null;
  redisOverrideForTests = null;
}

/** Só testes. Injeta um cliente Redis falso (o Vitest usa memória por padrão). */
export function setRateLimitRedisForTests(client: unknown): void {
  limiterCache.clear();
  redisOverrideForTests = client;
}

export type RateLimitDecision = {
  allowed: boolean;
  /** Pontos restantes na janela atual. */
  remaining: number;
  /** Quando a janela reseta (epoch ms). */
  resetAt: number;
  /** Header `Retry-After` (segundos) — só faz sentido se !allowed. */
  retryAfterSec: number;
  /** Limite total da janela (header `X-RateLimit-Limit`). */
  limit: number;
};

/**
 * Consome 1 ponto da chave dada no profile especificado. Idempotente,
 * thread-safe via Lua script no Redis.
 *
 * @param key chave estável (org/user/ip + route).
 * @param profile perfil de RATE_LIMIT_PROFILES.
 * @param points ponto a consumir (default 1).
 */
export async function consumeRateLimit(
  key: string,
  profile: RateLimitProfile,
  points = 1,
): Promise<RateLimitDecision> {
  const limiter = getLimiter(profile);
  const cfg = getProfileConfig(profile);
  try {
    const res = await limiter.consume(key, points);
    return {
      allowed: true,
      remaining: res.remainingPoints,
      resetAt: Date.now() + res.msBeforeNext,
      retryAfterSec: 0,
      limit: cfg.points,
    };
  } catch (err) {
    if (err instanceof Error && !("remainingPoints" in err)) {
      // Fail-open de propósito: fail-closed travaria todos os usuários se o
      // Redis cair. Não inverter o default sem teto memória conservador +
      // circuito. Durante reconnect (boot) um warn amostrado basta.
      logRedisUnavailableOnce(
        err,
        "Rate-limit infra error — FAIL-OPEN (pedido permitido). Redis down não deve derrubar a API.",
        { profile, key },
      );
      metrics.errors.inc({
        scope: "rate-limit",
        kind: "fail-open",
      });
      return {
        allowed: true,
        remaining: cfg.points,
        resetAt: Date.now() + cfg.durationSec * 1000,
        retryAfterSec: 0,
        limit: cfg.points,
      };
    }
    const r = err as RateLimiterRes;
    return {
      allowed: false,
      remaining: 0,
      resetAt: Date.now() + r.msBeforeNext,
      retryAfterSec: Math.ceil(r.msBeforeNext / 1000),
      limit: cfg.points,
    };
  }
}

/**
 * Identificador opaco para chave de rate-limit a partir de dado pessoal
 * (e-mail): a chave vai para o Redis e para o log de rejeição.
 */
export function hashRateLimitId(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

export type RateLimitScope = "org" | "user" | "ip" | "email" | "visitor";

export type WithRateLimitOpts = {
  /** Identificador da rota (template, não path). Vai pro key e pra métrica. */
  route: string;
  /** Profile do RATE_LIMIT_PROFILES. */
  profile: RateLimitProfile;
  /** Scope da chave — fonte do "id". */
  scope: RateLimitScope;
  /** Id estável (orgId, userId, ipv4/ipv6; `email` = hash, ver `hashRateLimitId`). */
  id: string | null | undefined;
  /** Pontos a consumir. Default 1. Use >1 pra rotas pesadas (ex.: bulk import = 10). */
  points?: number;
};

/**
 * Helper de alto nível para uso em handlers. Retorna:
 *   - `{ ok: true, headers }` quando dentro do limite (anexar `headers` na resposta)
 *   - `{ ok: false, response }` quando estourado (devolver direto a `Response` 429)
 */
export async function withRateLimit(
  opts: WithRateLimitOpts,
): Promise<
  | { ok: true; headers: Record<string, string> }
  | { ok: false; response: Response; headers: Record<string, string> }
> {
  if (!opts.id) {
    // Sem id estável (request anônimo sem ip resolvido?), fail-open. Cobertura
    // melhor cai no IP via getClientIp() que sempre devolve algo.
    return { ok: true, headers: {} };
  }
  const key = `${opts.scope}:${opts.id}:${opts.route}`;
  const decision = await consumeRateLimit(key, opts.profile, opts.points ?? 1);

  const headers: Record<string, string> = {
    "X-RateLimit-Limit": String(decision.limit),
    "X-RateLimit-Remaining": String(decision.remaining),
    "X-RateLimit-Reset": String(Math.floor(decision.resetAt / 1000)),
  };

  if (decision.allowed) {
    return { ok: true, headers };
  }

  metrics.errors.inc({
    scope: "rate-limit",
    kind: safeLabel(`${opts.profile}:${opts.scope}`),
  });
  // 1 JSON / IP-ou-token / 10s (não 1 linha por 429). Ver logRateLimitReject.
  logRateLimitReject(`${opts.scope}:${opts.id}`, {
    profile: opts.profile,
    scope: opts.scope,
    route: opts.route,
    ip: opts.scope === "ip" ? opts.id : undefined,
    organizationId: opts.scope === "org" ? opts.id : undefined,
    limit: decision.limit,
    retryAfterSec: decision.retryAfterSec,
  });

  headers["Retry-After"] = String(decision.retryAfterSec);
  const response = new Response(
    JSON.stringify({
      error: "rate_limit_exceeded",
      message: "Muitas requisições. Tente novamente em instantes.",
      retryAfterSec: decision.retryAfterSec,
    }),
    {
      status: 429,
      headers: {
        ...headers,
        "Content-Type": "application/json",
      },
    },
  );
  return { ok: false, response, headers };
}

/**
 * IP do cliente respeitando `TRUSTED_PROXY_HOPS` / `TRUSTED_PROXY_CIDRS`.
 * A regra (e o porquê de não confiar no começo de `X-Forwarded-For`) está
 * em `client-ip.ts`; reexportado aqui porque todo call-site de rate-limit
 * importa deste módulo.
 */
export { getClientIp } from "@/lib/client-ip";
