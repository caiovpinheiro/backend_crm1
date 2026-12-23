/**
 * Ação durável no máximo uma vez por (grupo de turno, tipo, argumentos normalizados).
 *
 * Armazenamento: `organization_settings` (tabela existente; UNIQUE organizationId+key, durável, atômica
 * no INSERT). Uma linha por ação, com a chave `ai.gw.once:<grupo>:<tipo>:<hash>` e o estado em JSON.
 * Nada fica em memória do processo: reinício e outro worker enxergam o mesmo estado.
 *
 * Grupo = id do turno que ficou em voo (o turno absorvido não roda, então não tem ações próprias).
 * Reprocessamento do mesmo turno (falha, sweeper) usa o mesmo grupo.
 *
 * GARANTIAS REAIS (não prometem mais do que isto):
 *  - Concorrência (dois workers, mesmo grupo/tipo/args): o INSERT unique decide; só um executa `fn`.
 *    O outro recebe `in_progress` (dentro da concessão) ou o resultado (`replayed`) quando o primeiro terminou.
 *  - Reprocessamento depois que o resultado foi gravado: `fn` NÃO roda de novo e o resultado volta (`replayed`).
 *  - Queda do processo ENTRE executar `fn` e gravar o resultado: não há como saber se o efeito aconteceu.
 *    Ação não idempotente: NUNCA repete (`in_doubt`), resultado perdido (no máximo uma vez). Quem chama pode
 *    passar `reconcile` (consulta o mundo, ex.: "a mensagem existe?") para recuperar o resultado, ou
 *    `idempotent: true` (efeito natural repetível, ex.: gravar o mesmo valor) para executar de novo.
 *  - `fn` que lança: estado "unknown" (mesma regra acima). `ok(result) === false`: ação falhou de forma
 *    definitiva, linha liberada, a próxima tentativa pode executar.
 *  - Banco indisponível na reserva: lança e `fn` não roda (falha fechada).
 *  - Privacidade: a linha NÃO guarda texto do cliente nem da resposta. Só: chave, hash dos argumentos, estado, tempos,
 *    ids (`sentMessageIds`, ids de entidades) e números/booleanos do resultado. Texto do resultado é descartado
 *    (`slimResult`). Nenhum resultado de busca de catálogo passa por aqui (as consultas não são ações duráveis).
 *  - Limpeza: `clearActionLedger` (fim do turno), `purgeStaleActionLedger` (por idade, oportunista no início do turno do
 *    gateway). Nenhum agendador. Turno que morre sem passar por nenhum fim fica até a próxima limpeza por idade.
 *  - O prefixo fica fora da rota `/api/settings/org` (ver `ledger-prefix.ts`).
 */
import { createHash, randomUUID } from "node:crypto";
import { getLogger } from "@/lib/logger";
import { prismaBase } from "@/lib/prisma-base";
import { turnStaleMs } from "@/services/ai/turn-manager";
import { ACTION_LEDGER_PREFIX } from "./ledger-prefix";

const log = getLogger("ai-gateway.once");
export { ACTION_LEDGER_PREFIX };
const MAX_RESULT_CHARS = 50_000;

type State = "started" | "done" | "released" | "unknown";
type Entry = { v: 1; state: State; owner: string; type: string; /** hash dos argumentos normalizados */ args: string; startedAt: number; finishedAt?: number; result?: unknown; sentMessageIds?: string[]; resultDropped?: boolean; error?: string };

/** Hash (não o texto) dos argumentos normalizados. É o que `LedgerEntry.args` devolve. */
export const argsHash = (args: unknown): string => createHash("sha256").update(normalizeActionArgs(args)).digest("hex").slice(0, 32);

const ID_KEY = /(^id$|Id$|Ids$)/;
const CODE_KEYS = new Set(["type", "status", "state", "kind", "reason", "error"]);
const SAFE_ID = /^[A-Za-z0-9_.:-]{1,80}$/;
/**
 * Reduz um resultado ao que o registro pode guardar: números, booleanos, nulos, ids (chaves `id`/`...Id`/`...Ids`) e
 * códigos curtos (`type`, `status`, `reason`, `error`...). TODO outro texto é descartado (pode ser fala do cliente,
 * nota, valor gravado ou a resposta). Objetos e listas são percorridos; o que sobra vazio some.
 */
export function slimResult(v: unknown, key = "", depth = 0): unknown {
  if (v === null || typeof v === "number" || typeof v === "boolean") return v;
  if (typeof v === "string") return (ID_KEY.test(key) || CODE_KEYS.has(key)) && SAFE_ID.test(v) ? v : undefined;
  if (depth > 4) return undefined;
  if (Array.isArray(v)) { const a = v.map((x) => slimResult(x, key, depth + 1)).filter((x) => x !== undefined); return a.length ? a : undefined; }
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) { const r = slimResult(val, k, depth + 1); if (r !== undefined) out[k] = r; }
    return Object.keys(out).length ? out : undefined;
  }
  return undefined;
}
/** Ids das mensagens que a ação enviou: `sentMessageIds` do resultado, ou `messageId`. */
function messageIdsOf(r: unknown): string[] | undefined {
  if (!r || typeof r !== "object") return undefined;
  const o = r as Record<string, unknown>, ids = new Set<string>();
  if (Array.isArray(o.sentMessageIds)) for (const x of o.sentMessageIds) if (typeof x === "string" && SAFE_ID.test(x)) ids.add(x);
  if (typeof o.messageId === "string" && SAFE_ID.test(o.messageId)) ids.add(o.messageId);
  return ids.size ? [...ids] : undefined;
}

/** JSON estável: chaves ordenadas, texto aparado e com espaços colapsados, `undefined` ignorado. */
export function normalizeActionArgs(v: unknown): string {
  const walk = (x: unknown): unknown => {
    if (typeof x === "string") return x.normalize("NFC").replace(/\s+/g, " ").trim();
    if (Array.isArray(x)) return x.map(walk);
    if (x instanceof Date) return x.toISOString();
    if (x && typeof x === "object") {
      return Object.fromEntries(Object.entries(x as Record<string, unknown>).filter(([, val]) => val !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, val]) => [k, walk(val)]));
    }
    return x === undefined ? null : x;
  };
  return JSON.stringify(walk(v));
}

const safe = (s: string) => s.replace(/[^a-zA-Z0-9_.-]/g, "_");
export const actionLedgerPrefix = (groupId: string) => `${ACTION_LEDGER_PREFIX}${safe(groupId)}:`;
export function actionKey(groupId: string, type: string, args: unknown): string {
  return `${actionLedgerPrefix(groupId)}${safe(type)}:${createHash("sha256").update(normalizeActionArgs(args)).digest("hex").slice(0, 32)}`;
}

const isUnique = (e: unknown) => typeof e === "object" && e !== null && (e as { code?: string }).code === "P2002";
const parse = (raw: string): Entry | null => { try { const e = JSON.parse(raw) as Entry; return e && e.v === 1 ? e : null; } catch { return null; } };

export type OnceParams<T> = {
  organizationId: string;
  groupId: string;
  type: string;
  args: unknown;
  /** Efeito repetível sem dano (mesmo valor, mesma etapa, mesma etiqueta): em dúvida, executa de novo. */
  idempotent?: boolean;
  /** Tempo em que outro dono ainda é considerado vivo. Padrão: teto de PROCESSING do turno. */
  leaseMs?: number;
  /** `false` = falha definitiva: libera a linha para a próxima tentativa. Padrão: tudo é sucesso. */
  ok?: (result: T) => boolean;
  /** Em dúvida, consulta o mundo: devolve o resultado se o efeito já existe. */
  reconcile?: () => Promise<{ found: true; result: T } | { found: false }>;
  now?: () => number;
};
export type OnceOutcome<T> =
  | { status: "ran"; result: T; recorded: boolean }
  | { status: "replayed"; result: T; via: "ledger" | "reconcile" }
  | { status: "in_progress" }
  | { status: "in_doubt"; since: number };

export async function runOnce<T>(p: OnceParams<T>, fn: () => Promise<T>): Promise<OnceOutcome<T>> {
  const now = p.now ?? Date.now, key = actionKey(p.groupId, p.type, p.args), lease = p.leaseMs ?? turnStaleMs();
  const owner = randomUUID(), table = prismaBase.organizationSetting, where = { organizationId: p.organizationId, key };
  const mine = (): Entry => ({ v: 1, state: "started", owner, type: p.type, args: argsHash(p.args), startedAt: now() });
  const execute = async (startedValue: string, started: Entry): Promise<OnceOutcome<T>> => {
    let result: T;
    try { result = await fn(); } catch (err) {
      await table.updateMany({ where: { ...where, value: startedValue }, data: { value: JSON.stringify({ ...started, state: "unknown", finishedAt: now(), error: err instanceof Error ? err.name.slice(0, 40) : "error" } satisfies Entry) } }).catch(() => undefined);
      throw err;
    }
    const good = p.ok ? p.ok(result) : true;
    let stored: unknown, dropped = false;
    try { stored = slimResult(result); const s = JSON.stringify(stored ?? null); if (s.length > MAX_RESULT_CHARS) { stored = undefined; dropped = true; } } catch { stored = undefined; dropped = true; }
    const ids = messageIdsOf(result);
    const next: Entry = { ...started, state: good ? "done" : "released", finishedAt: now(), ...(good && !dropped && stored !== undefined ? { result: stored } : {}), ...(good && ids ? { sentMessageIds: ids } : {}), ...(good && dropped ? { resultDropped: true } : {}) };
    const w = await table.updateMany({ where: { ...where, value: startedValue }, data: { value: JSON.stringify(next) } }).catch((e) => { log.error({ key, err: e instanceof Error ? e.message : String(e) }, "[once] ação executada mas o registro falhou"); return { count: 0 }; });
    return { status: "ran", result, recorded: good && w.count === 1 };
  };
  const take = async (oldValue: string): Promise<OnceOutcome<T> | null> => {
    const e = mine(), v = JSON.stringify(e);
    const w = await table.updateMany({ where: { ...where, value: oldValue }, data: { value: v } });
    return w.count === 1 ? execute(v, e) : null;
  };

  for (let round = 0; round < 3; round += 1) {
    const e0 = mine(), v0 = JSON.stringify(e0);
    try {
      await table.create({ data: { organizationId: p.organizationId, key, value: v0 } });
      return await execute(v0, e0);
    } catch (err) { if (!isUnique(err)) throw err; }

    const row = await table.findUnique({ where: { organizationId_key: where } });
    if (!row) continue;
    const cur = parse(row.value);
    if (!cur) return { status: "in_doubt", since: now() };
    if (cur.state === "done") return { status: "replayed", result: cur.result as T, via: "ledger" };
    if (cur.state === "released") { const o = await take(row.value); if (o) return o; continue; }
    // started (outro dono) ou unknown (o dono lançou erro): só segue se a concessão venceu ou o dono já terminou com erro.
    if (cur.state === "started" && now() - cur.startedAt < lease) return { status: "in_progress" };
    if (p.reconcile) {
      const r = await p.reconcile();
      if (r.found) {
        await table.updateMany({ where: { ...where, value: row.value }, data: { value: JSON.stringify({ ...cur, state: "done", finishedAt: now(), result: slimResult(r.result), ...(messageIdsOf(r.result) ? { sentMessageIds: messageIdsOf(r.result) } : {}) } satisfies Entry) } }).catch(() => undefined);
        return { status: "replayed", result: r.result, via: "reconcile" };
      }
    }
    if (p.idempotent) { const o = await take(row.value); if (o) return o; continue; }
    return { status: "in_doubt", since: cur.startedAt };
  }
  return { status: "in_progress" };
}

export type LedgerEntry = { type: string; /** hash dos argumentos (`argsHash`) */ args: string; state: State; result?: unknown; sentMessageIds?: string[]; resultDropped?: boolean; startedAt: number; finishedAt?: number };
/** O que o grupo já fez (e o que ficou em dúvida), para o gateway não repetir nem perder o resultado ao reprocessar. */
export async function loadActionLedger(organizationId: string, groupId: string): Promise<LedgerEntry[]> {
  const rows = await prismaBase.organizationSetting.findMany({ where: { organizationId, key: { startsWith: actionLedgerPrefix(groupId) } } });
  return rows.map((r) => parse(r.value)).filter((e): e is Entry => !!e).map(({ type, args, state, result, sentMessageIds, resultDropped, startedAt, finishedAt }) => ({ type, args, state, result, sentMessageIds, resultDropped, startedAt, finishedAt })).sort((a, b) => a.startedAt - b.startedAt);
}

/** Há linha do registro para este grupo? (o motor usa para delegar a nova tentativa ao gateway) */
export async function hasActionLedger(organizationId: string, groupId: string): Promise<boolean> {
  return (await prismaBase.organizationSetting.count({ where: { organizationId, key: { startsWith: actionLedgerPrefix(groupId) } } })) > 0;
}
/** Fim do turno: apaga as linhas do grupo. Quem chama decide se pode (dono do turno; sem nova tentativa pela frente). */
export async function clearActionLedger(organizationId: string, groupId: string): Promise<number> {
  return (await prismaBase.organizationSetting.deleteMany({ where: { organizationId, key: { startsWith: actionLedgerPrefix(groupId) } } })).count;
}
/** Limpeza por idade de UMA organização (oportunista, sem agendador): linhas sem atividade há mais que `olderThanMs`. */
export async function purgeStaleActionLedger(organizationId: string, olderThanMs: number = Number(process.env.AI_GW_LEDGER_MAX_AGE_MS) || 24 * 3600_000): Promise<number> {
  return (await prismaBase.organizationSetting.deleteMany({ where: { organizationId, key: { startsWith: ACTION_LEDGER_PREFIX }, updatedAt: { lt: new Date(Date.now() - olderThanMs) } } })).count;
}
/** Limpeza manual de linhas antigas (todas as organizações). Nenhum agendador a chama. */
export async function purgeActionLedger(olderThanMs: number): Promise<number> {
  const r = await prismaBase.organizationSetting.deleteMany({ where: { key: { startsWith: ACTION_LEDGER_PREFIX }, updatedAt: { lt: new Date(Date.now() - olderThanMs) } } });
  return r.count;
}
