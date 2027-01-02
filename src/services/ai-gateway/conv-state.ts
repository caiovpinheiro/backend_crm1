/**
 * Estado do gateway dentro da conversa. Mora no estado existente da conversa (`ai_simple_conversation_states.collectedVariables`,
 * chave `gateway`): sem coluna nova, e o motor atual preserva a chave porque copia `collectedVariables` inteiro.
 *
 * Só o gateway grava aqui. Fora do gateway a chave não existe, então toda leitura abaixo devolve "nada" e o comportamento é o de antes.
 *
 *   presented            compromissos de preço já ditos ao cliente, por produto, em ordem (valor gravado; o formato antigo, só o nome da opção, também é lido)
 *   pending              compromissos do turno gravados ANTES do envio; viram `presented` depois do envio confirmado (ou no início do turno seguinte)
 *   declaredNoted        produtos cuja declaração do modelo ("informei a condição") sem valor lido na mensagem já gerou aviso à equipe (um por conversa e produto)
 *   termsRequested       produtos cujo pedido de condição à equipe já foi registrado (um por conversa e produto)
 *   noPriceNoted         produtos cuja nota "sem valor confirmado" já foi dada à equipe (uma vez por conversa e item)
 *   teamNotified         produtos cujo aviso de condição fora da autorização já foi dado (uma vez por conversa e item)
 *   postponed            a pessoa já adiou a decisão (vou pensar/depois chamo): o turno seguinte recebe esse fato; como agir é do negócio
 *   inconsistencyNoted   o aviso de incoerência apontada pelo cliente já foi dado (uma vez por conversa)
 *   exit                 marca de despedida (`farewell`) ou de espaço dado pelo agente (`space`, só com a opção ligada): bloqueia retomada automática nova até o cliente escrever de novo
 *   read                 última leitura útil para a continuidade (critério, objeção, momento)
 *   requests             pedidos de condição registrados (os últimos)
 *   openQuestions        ids das tarefas de dúvida decisiva ainda abertas (as 3 últimas; só com `resume` ligado)
 */

export const GATEWAY_STATE_KEY = "gateway";

export type ExitMark = { kind: "farewell" | "space"; /** Quando a marca foi gravada. */ at: string; /** Hora da última mensagem do cliente que o turno conhecia. A marca vale enquanto não houver mensagem mais nova. */ inboundAt: string };
export type GatewayRead = { momento?: string; criterio?: string; objecao?: string; /** valor máximo que a pessoa disse poder pagar */ limite?: number; /** sinal de compra lido (`leitura.sinal_compra`) */ sinal?: string; /** saída lida no último turno (só com `resume` ligado; sem valor herdado do turno anterior) */ saida?: string; at?: string };
/** Condição que o cliente já ouviu ou recebeu. Vale pelo VALOR gravado, não pelo nome da opção (mesmo formato do adendo da espec). */
export type Commitment = { option: string | null; finalPrice: number; listPrice: number; discountPercent: number; at: string };
/** `textHash`: impressão (hash, nunca o texto) da mensagem que o turno ia enviar; é o vínculo para provar, depois, que ESTA mensagem saiu. */
export type PendingCommitments = { turnId: string; at: string; textHash?: string; commitments: Array<{ productId: string; commitment: Commitment }> };
export type GatewayConvState = {
  presented?: Record<string, Array<Commitment | string>>;
  pending?: PendingCommitments | null;
  termsRequested?: string[];
  declaredNoted?: string[];
  noPriceNoted?: string[];
  teamNotified?: string[];
  inconsistencyNoted?: boolean;
  postponed?: boolean;
  exit?: ExitMark | null;
  read?: GatewayRead;
  requests?: string[];
  openQuestions?: string[];
};

export const OPEN_QUESTIONS_MAX = 3;

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const strs = (x: unknown, max = 200): string[] => (Array.isArray(x) ? x.filter((v): v is string => typeof v === "string" && v.trim().length > 0).slice(0, max) : []);
const iso = (x: unknown): x is string => typeof x === "string" && /^\d{4}-\d{2}-\d{2}T/.test(x) && !Number.isNaN(Date.parse(x));

const isExitKind = (x: unknown): x is ExitMark["kind"] => x === "farewell" || x === "space";

const num = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const isCommitment = (x: unknown): x is Commitment => isObj(x) && num(x.finalPrice) && num(x.listPrice) && num(x.discountPercent) && iso(x.at) && (x.option === null || typeof x.option === "string");
/** Lista de compromissos: aceita o formato novo (objeto com valor) e o antigo (só o nome da opção). */
const commitments = (x: unknown): Array<Commitment | string> => (Array.isArray(x) ? x.flatMap((v): Array<Commitment | string> => (typeof v === "string" && v.trim() ? [v] : isCommitment(v) ? [v] : [])).slice(0, 20) : []);
/** Mesmo compromisso (mesmo valor final: o valor é o que vale, não o nome da opção): usado para não duplicar ao promover. */
export const sameCommitment = (a: Commitment | string, b: Commitment | string): boolean => (typeof a === "string" || typeof b === "string" ? a === b : a.finalPrice === b.finalPrice);

/** Lê (e valida) o estado do gateway de `collectedVariables`. Qualquer forma inesperada vale como "sem estado". */
export function readGatewayState(collectedVariables: unknown): GatewayConvState {
  const raw = isObj(collectedVariables) ? collectedVariables[GATEWAY_STATE_KEY] : undefined;
  if (!isObj(raw)) return {};
  const presented: Record<string, Array<Commitment | string>> = {};
  if (isObj(raw.presented)) for (const [k, v] of Object.entries(raw.presented)) { const l = commitments(v); if (l.length) presented[k] = l; }
  const pend = isObj(raw.pending) && typeof raw.pending.turnId === "string" && iso(raw.pending.at) && Array.isArray(raw.pending.commitments)
    ? { turnId: raw.pending.turnId, at: raw.pending.at, ...(typeof raw.pending.textHash === "string" && /^[a-f0-9]{8,64}$/.test(raw.pending.textHash) ? { textHash: raw.pending.textHash } : {}), commitments: raw.pending.commitments.flatMap((c: unknown) => (isObj(c) && typeof c.productId === "string" && isCommitment(c.commitment) ? [{ productId: c.productId, commitment: c.commitment }] : [])) } : null;
  const e = isObj(raw.exit) ? raw.exit : null;
  const read = isObj(raw.read) ? raw.read : null;
  return {
    ...(Object.keys(presented).length ? { presented } : {}),
    ...(pend && pend.commitments.length ? { pending: pend } : {}),
    ...(strs(raw.termsRequested).length ? { termsRequested: strs(raw.termsRequested) } : {}),
    ...(strs(raw.declaredNoted).length ? { declaredNoted: strs(raw.declaredNoted) } : {}),
    ...(strs(raw.noPriceNoted).length ? { noPriceNoted: strs(raw.noPriceNoted) } : {}),
    ...(strs(raw.teamNotified).length ? { teamNotified: strs(raw.teamNotified) } : {}),
    ...(raw.inconsistencyNoted === true ? { inconsistencyNoted: true } : {}),
    ...(raw.postponed === true ? { postponed: true } : {}),
    ...(e && isExitKind(e.kind) && iso(e.at) && iso(e.inboundAt) ? { exit: { kind: e.kind, at: e.at, inboundAt: e.inboundAt } } : {}),
    ...(read ? { read: { ...(typeof read.momento === "string" ? { momento: read.momento } : {}), ...(typeof read.criterio === "string" ? { criterio: read.criterio } : {}), ...(typeof read.objecao === "string" ? { objecao: read.objecao } : {}), ...(num(read.limite) && read.limite > 0 ? { limite: read.limite } : {}), ...(typeof read.sinal === "string" ? { sinal: read.sinal } : {}), ...(typeof read.saida === "string" ? { saida: read.saida } : {}), ...(typeof read.at === "string" ? { at: read.at } : {}) } } : {}),
    ...(strs(raw.requests, 5).length ? { requests: strs(raw.requests, 5) } : {}),
    ...(strs(raw.openQuestions).length ? { openQuestions: strs(raw.openQuestions).slice(-OPEN_QUESTIONS_MAX) } : {}),
  };
}

/** `collectedVariables` com o estado do gateway trocado (o resto fica como está). */
export function withGatewayState(collectedVariables: unknown, next: GatewayConvState): Record<string, unknown> {
  const base = isObj(collectedVariables) ? { ...collectedVariables } : {};
  base[GATEWAY_STATE_KEY] = { ...next, ...(next.exit ? {} : { exit: null }) };
  return base;
}

/** Tolerância entre a hora da mensagem e a hora gravada em `lastInboundAt` (mesma folga que o lembrete usa para reconhecer o próprio envio). */
export const EXIT_MARK_TOLERANCE_MS = 5000;

/**
 * A marca (despedida ou espaço) ainda vale? Só enquanto o cliente não escreveu depois da mensagem que a gerou.
 * `lastInboundAt` ausente = o cliente nunca escreveu (não há o que a derrube).
 */
export function exitMarkActive(exit: ExitMark | null | undefined, lastInboundAt: Date | string | null | undefined): boolean {
  if (!exit || !isExitKind(exit.kind) || !iso(exit.inboundAt)) return false;
  if (!lastInboundAt) return true;
  const last = new Date(lastInboundAt).getTime();
  return Number.isFinite(last) ? last <= Date.parse(exit.inboundAt) + EXIT_MARK_TOLERANCE_MS : true;
}

/**
 * Mesma regra, para SQL: `s` = ai_simple_conversation_states, `c` = conversations. Devolve boolean nunca nulo.
 * Sem estado, sem a chave ou com forma inválida: falso (comportamento de antes).
 */
export const exitMarkActiveSql = (s = "s", c = "c"): string => {
  const exit = `${s}."collectedVariables"->'${GATEWAY_STATE_KEY}'->'exit'`;
  return `COALESCE((${exit}->>'kind' IN ('farewell', 'space')
    AND CASE WHEN ${exit}->>'inboundAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
             THEN (${c}."lastInboundAt" IS NULL OR ${c}."lastInboundAt" <= ((${exit}->>'inboundAt')::timestamptz + interval '${EXIT_MARK_TOLERANCE_MS / 1000} seconds'))
             ELSE false END), false)`;
};
