/**
 * Cobertura de espera humana: configuração por organização (PR 1, sem efeito).
 *
 * Chave de org `conversation.humanWaitCoverage` (JSON versionado). Parser PURO:
 * recebe texto/objeto, devolve configuração normalizada ou a lista de erros.
 * Sem leitura de banco, sem envio, sem relógio.
 *
 * Regras de segurança desta etapa:
 * - Sem configuração (ausente/vazia) = desligada = comportamento atual.
 * - `mode`: `off` | `shadow` | `active`. `active` é REJEITADO pela validação
 *   (só sombra por enquanto). Padrão: `shadow`, mas só vale com `enabled=true`.
 * - IA em cobertura (`aiCover`, `returnToHumanTickets` diferente do padrão) é
 *   reservada e rejeitada.
 * - Validação estrita: campo desconhecido, tipo errado ou valor fora da faixa
 *   são erros (nada é "corrigido" em silêncio).
 * - Texto ao cliente: neutro, até 300 caracteres, sem promessa de prazo e sem
 *   termos de produto da lista de neutralidade.
 *
 * Nenhum domínio de cliente.
 */

import neutralityTerms from "../../../config/neutrality-terms.json";

export const HUMAN_WAIT_COVERAGE_SETTING_KEY = "conversation.humanWaitCoverage";
export const HUMAN_WAIT_COVERAGE_SCHEMA_VERSION = 1;

export const DEFAULT_NOTIFY_TEXT =
  "Recebemos sua mensagem. A pessoa responsável pelo seu atendimento continua com você por aqui.";
export const NOTIFY_TEXT_MAX_CHARS = 300;

export const COVERAGE_MODES = ["off", "shadow", "active"] as const;
export type CoverageMode = (typeof COVERAGE_MODES)[number];
/** Modos que a validação aceita hoje. */
export const ACCEPTED_COVERAGE_MODES: readonly CoverageMode[] = ["off", "shadow"];

export const COVERAGE_WHEN = ["business", "outside", "always"] as const;
export type CoverageWhen = (typeof COVERAGE_WHEN)[number];

export const COVERAGE_OWNERS = ["person", "queueAfterTransfer"] as const;
export type CoverageOwner = (typeof COVERAGE_OWNERS)[number];

export const WAIT_MINUTES_MIN = 10;
export const WAIT_MINUTES_MAX = 240;
export const MAX_RULES = 20;
export const MAX_IDS_PER_SCOPE = 100;
export const MAX_SUPERVISOR_USERS = 50;
export const HOLDOUT_PERCENT_MAX = 50;
export const MAX_EPISODES_PER_CONVERSATION_PER_DAY_MAX = 10;
export const DAILY_CAP_PER_ORG_MAX = 10_000;

export type CoverageNotifyCustomer = { enabled: boolean; text: string };
export type CoverageAlert = {
  owner: boolean;
  supervisor: boolean;
  /** Minutos desde a âncora para o alerta ao supervisor (X2). */
  supervisorAfterMinutes: number;
  /** Vazio = gestores do departamento (resolvido por quem executa). */
  supervisorUserIds: string[];
};
export type CoverageLimits = {
  maxEpisodesPerConversationPerDay: number;
  dailyCapPerOrg: number;
  /** Mensagem só de cortesia não dispara. */
  skipCourtesy: boolean;
  /** Espera de automação ativa não dispara. */
  skipActiveAutomationWait: boolean;
  /** Opt-out do cliente sempre bloqueia; `false` é rejeitado. */
  respectOptOut: true;
  /** Resposta de robô/IA/aviso de fila para o relógio (padrão: só humano para). */
  botReplyStopsClock: boolean;
};

export type CoverageRule = {
  id: string;
  /** Vazio = todos. */
  departmentIds: string[];
  /** Vazio = todos. */
  channelIds: string[];
  waitMinutes: number;
  when: CoverageWhen;
  owners: CoverageOwner[];
  notifyCustomer: CoverageNotifyCustomer;
  alert: CoverageAlert;
};

export type HumanWaitCoverageConfig = {
  version: typeof HUMAN_WAIT_COVERAGE_SCHEMA_VERSION;
  /** Versão do conteúdo (gravada por quem edita; o episódio guarda este número). */
  revision: number;
  enabled: boolean;
  mode: CoverageMode;
  rules: CoverageRule[];
  limits: CoverageLimits;
  holdoutPercent: number;
  returnToHumanTickets: "notifyAndAlertOnly";
};

export type ParseResult =
  | { ok: true; config: HumanWaitCoverageConfig }
  | { ok: false; errors: string[] };

export const DEFAULT_LIMITS: CoverageLimits = {
  maxEpisodesPerConversationPerDay: 2,
  dailyCapPerOrg: 200,
  skipCourtesy: true,
  skipActiveAutomationWait: true,
  respectOptOut: true,
  botReplyStopsClock: false,
};

/** Configuração desligada: o que vale quando não há configuração. */
export function disabledCoverageConfig(): HumanWaitCoverageConfig {
  return {
    version: HUMAN_WAIT_COVERAGE_SCHEMA_VERSION,
    revision: 0,
    enabled: false,
    mode: "shadow",
    rules: [],
    limits: { ...DEFAULT_LIMITS },
    holdoutPercent: 15,
    returnToHumanTickets: "notifyAndAlertOnly",
  };
}

// ---------------------------------------------------------------------------
// Validação do texto ao cliente
// ---------------------------------------------------------------------------

/**
 * Espaços especiais (NBSP, espaços Unicode) viram espaço simples; caracteres
 * invisíveis (largura zero, BOM, hífen suave, marcas direcionais) somem; depois
 * os espaços repetidos são colapsados. Isso fecha o desvio "em&nbsp;instantes".
 */
export function normalizeNoticeText(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\u00A0\u1680\u180E\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]/g, " ")
    .replace(/[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180D\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Para casar promessa de prazo: normalizado, minúsculo e sem acentos (NFD sem marcas). */
function foldForPromise(text: string): string {
  return normalizeNoticeText(text).toLowerCase().normalize("NFD").replace(/\p{M}+/gu, "");
}

const NUM_WORDS =
  "(?:um|uma|dois|duas|tres|quatro|cinco|seis|sete|oito|nove|dez|onze|doze|treze|catorze|quatorze|quinze|dezesseis|dezessete|dezoito|dezenove|vinte|trinta|quarenta|cinquenta|sessenta|noventa|cem|meia|meio|alguns|algumas|poucos|poucas|varios|varias)";
const NUM = `(?:\\d+(?:[.,]\\d+)?|${NUM_WORDS})`;
const UNIT = "(?:segundos?|seg|minutos?|mins?|horas?|hrs?|h|dias?|instantes?)";
const B = "(?<![\\p{L}\\p{N}])";
const E = "(?![\\p{L}\\p{N}])";
const pr = (src: string) => new RegExp(src, "u");

/**
 * Detecção por expressões comuns de promessa de prazo; NÃO é exaustiva (não
 * apanha toda paráfrase). O texto é configurado por quem administra, e a
 * revisão humana continua necessária. Casa contra o texto normalizado, em
 * minúsculas e SEM acentos (ver `foldForPromise`).
 */
const PROMISE_PATTERNS: RegExp[] = [
  pr(`${B}em instantes${E}`),
  pr(`${B}em breve${E}`),
  pr(`${B}brevemente${E}`),
  pr(`${B}imediat\\p{L}*`),
  pr(`${B}agora mesmo${E}`),
  pr(`${B}ja ja${E}`),
  pr(`${B}logo (?:mais|em seguida|retornaremos|retorno|voltamos|respondemos|responderemos|te respondemos|entramos)${E}`),
  pr(`${B}(?:responderemos|retornaremos|respondemos|retornamos|voltaremos|entraremos em contato) logo${E}`),
  pr(`${B}em alguns (?:minutos|instantes|segundos)${E}`),
  pr(`${B}em ate ${NUM}`),
  pr(`${B}em ${NUM}\\s*${UNIT}${E}`),
  pr(`${B}em (?:um|num) instante${E}`),
  pr(`${B}num instante${E}`),
  pr(`${B}em minutos${E}`),
  pr(`${B}em poucos? (?:minutos|instantes|segundos|horas)${E}`),
  pr(`${B}em (?:uma )?hora e meia${E}`),
  pr(`${B}daqui a (?:pouco|${NUM}\\s*${UNIT})${E}`),
  pr(`${B}o quanto antes${E}`),
  pr(`${B}o mais (?:rapido|breve|cedo) possivel${E}`),
  pr(`${B}o mais rapido que (?:puder|pudermos)${E}`),
  pr(`${B}assim que possivel${E}`),
  pr(`${B}em seguida${E}`),
  pr(`${B}rapidinho${E}`),
  pr(`${B}rapidamente${E}`),
  pr(`${B}sem demora${E}`),
  pr(`${B}dentro de ${NUM}`),
  pr(`${B}dentro do prazo${E}`),
  pr(`${B}nos proximos (?:${NUM}\\s*)?${UNIT}${E}`),
  pr(`${B}nas proximas (?:${NUM}\\s*)?${UNIT}${E}`),
  pr(`${B}ainda hoje${E}`),
  pr(`${B}hoje mesmo${E}`),
  pr(`${B}ate (?:amanha|hoje|o fim do dia|o final do dia|o fim do expediente|o final do expediente)${E}`),
  pr(`${B}ate (?:as |a )?${NUM}\\s*(?:h|hs|horas?|min|mins|minutos?|dias?)${E}`),
  pr(`${B}amanha${E}`),
  pr(`${B}prazo de${E}`),
  pr(`${B}${NUM}\\s*(?:min(?:uto)?s?|h|hrs?|horas?)${E}`),
  pr(`${B}garant\\p{L}*`),
];

const PRODUCT_TERM_PATTERNS: Array<{ id: string; re: RegExp }> = (
  neutralityTerms as { termos: Array<{ id: string; padrao: string; flags?: string }> }
).termos.map((t) => ({
  id: t.id,
  re: new RegExp(t.padrao, (t.flags ?? "").replace(/g/g, "")),
}));

/** Motivos de recusa do texto ao cliente (vazio = aceito). */
export function notifyTextProblems(text: string): string[] {
  const out: string[] = [];
  const t = text.trim();
  if (!t) return ["texto vazio"];
  if (t.length > NOTIFY_TEXT_MAX_CHARS) {
    out.push(`texto acima de ${NOTIFY_TEXT_MAX_CHARS} caracteres`);
  }
  if (/[\u0000-\u0009\u000b-\u001f\u007f]/.test(t)) out.push("caracteres de controle");
  const folded = foldForPromise(t);
  if (PROMISE_PATTERNS.some((re) => re.test(folded))) out.push("promete prazo ou resultado");
  const cleaned = normalizeNoticeText(t);
  for (const p of PRODUCT_TERM_PATTERNS) {
    if (p.re.test(t) || p.re.test(cleaned)) {
      out.push(`termo de produto proibido (${p.id})`);
      break;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Parser estrito
// ---------------------------------------------------------------------------

type Rec = Record<string, unknown>;

function isRec(v: unknown): v is Rec {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function checkKeys(obj: Rec, allowed: readonly string[], path: string, errors: string[]): void {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) errors.push(`${path}.${k}: campo desconhecido`);
  }
}

function readBool(v: unknown, path: string, def: boolean, errors: string[]): boolean {
  if (v === undefined) return def;
  if (typeof v !== "boolean") {
    errors.push(`${path}: esperado verdadeiro/falso`);
    return def;
  }
  return v;
}

function readInt(
  v: unknown,
  path: string,
  def: number,
  min: number,
  max: number,
  errors: string[],
): number {
  if (v === undefined) return def;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    errors.push(`${path}: esperado inteiro entre ${min} e ${max}`);
    return def;
  }
  return v;
}

function readEnum<T extends string>(
  v: unknown,
  path: string,
  allowed: readonly T[],
  def: T,
  errors: string[],
): T {
  if (v === undefined) return def;
  if (typeof v !== "string" || !allowed.includes(v as T)) {
    errors.push(`${path}: valor inválido (aceitos: ${allowed.join(", ")})`);
    return def;
  }
  return v as T;
}

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function readIdList(v: unknown, path: string, max: number, errors: string[]): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) {
    errors.push(`${path}: esperada lista`);
    return [];
  }
  if (v.length > max) errors.push(`${path}: no máximo ${max} itens`);
  const out: string[] = [];
  for (const item of v) {
    if (typeof item !== "string" || !ID_RE.test(item)) {
      errors.push(`${path}: id inválido`);
      continue;
    }
    if (out.includes(item)) {
      errors.push(`${path}: id repetido`);
      continue;
    }
    out.push(item);
  }
  return out;
}

function readOwners(v: unknown, path: string, def: CoverageOwner[], errors: string[]): CoverageOwner[] {
  if (v === undefined) return [...def];
  if (!Array.isArray(v) || v.length === 0) {
    errors.push(`${path}: esperada lista não vazia`);
    return [...def];
  }
  const out: CoverageOwner[] = [];
  for (const item of v) {
    if (typeof item !== "string" || !(COVERAGE_OWNERS as readonly string[]).includes(item)) {
      errors.push(`${path}: valor inválido (aceitos: ${COVERAGE_OWNERS.join(", ")})`);
      continue;
    }
    if (out.includes(item as CoverageOwner)) {
      errors.push(`${path}: valor repetido`);
      continue;
    }
    out.push(item as CoverageOwner);
  }
  return out.length ? out : [...def];
}

function readNotify(
  v: unknown,
  path: string,
  def: CoverageNotifyCustomer,
  errors: string[],
): CoverageNotifyCustomer {
  if (v === undefined) return { ...def };
  if (!isRec(v)) {
    errors.push(`${path}: esperado objeto`);
    return { ...def };
  }
  checkKeys(v, ["enabled", "text"], path, errors);
  const enabled = readBool(v.enabled, `${path}.enabled`, def.enabled, errors);
  let text = def.text;
  if (v.text !== undefined) {
    if (typeof v.text !== "string") {
      errors.push(`${path}.text: esperado texto`);
    } else {
      const problems = notifyTextProblems(v.text);
      if (problems.length) errors.push(`${path}.text: ${problems.join("; ")}`);
      else text = v.text.trim();
    }
  }
  return { enabled, text };
}

function readAlert(v: unknown, path: string, def: CoverageAlert, errors: string[]): CoverageAlert {
  if (v === undefined) return { ...def, supervisorUserIds: [...def.supervisorUserIds] };
  if (!isRec(v)) {
    errors.push(`${path}: esperado objeto`);
    return { ...def, supervisorUserIds: [...def.supervisorUserIds] };
  }
  checkKeys(v, ["owner", "supervisor", "supervisorAfterMinutes", "supervisorUserIds"], path, errors);
  return {
    owner: readBool(v.owner, `${path}.owner`, def.owner, errors),
    supervisor: readBool(v.supervisor, `${path}.supervisor`, def.supervisor, errors),
    supervisorAfterMinutes: readInt(
      v.supervisorAfterMinutes,
      `${path}.supervisorAfterMinutes`,
      def.supervisorAfterMinutes,
      1,
      1440,
      errors,
    ),
    supervisorUserIds:
      v.supervisorUserIds === undefined
        ? [...def.supervisorUserIds]
        : readIdList(v.supervisorUserIds, `${path}.supervisorUserIds`, MAX_SUPERVISOR_USERS, errors),
  };
}

function readLimits(v: unknown, path: string, errors: string[]): CoverageLimits {
  const def = DEFAULT_LIMITS;
  if (v === undefined) return { ...def };
  if (!isRec(v)) {
    errors.push(`${path}: esperado objeto`);
    return { ...def };
  }
  checkKeys(
    v,
    [
      "maxEpisodesPerConversationPerDay",
      "dailyCapPerOrg",
      "skipCourtesy",
      "skipActiveAutomationWait",
      "respectOptOut",
      "botReplyStopsClock",
    ],
    path,
    errors,
  );
  if (v.respectOptOut !== undefined && v.respectOptOut !== true) {
    errors.push(`${path}.respectOptOut: não pode ser desligado`);
  }
  return {
    maxEpisodesPerConversationPerDay: readInt(
      v.maxEpisodesPerConversationPerDay,
      `${path}.maxEpisodesPerConversationPerDay`,
      def.maxEpisodesPerConversationPerDay,
      1,
      MAX_EPISODES_PER_CONVERSATION_PER_DAY_MAX,
      errors,
    ),
    dailyCapPerOrg: readInt(v.dailyCapPerOrg, `${path}.dailyCapPerOrg`, def.dailyCapPerOrg, 1, DAILY_CAP_PER_ORG_MAX, errors),
    skipCourtesy: readBool(v.skipCourtesy, `${path}.skipCourtesy`, def.skipCourtesy, errors),
    skipActiveAutomationWait: readBool(
      v.skipActiveAutomationWait,
      `${path}.skipActiveAutomationWait`,
      def.skipActiveAutomationWait,
      errors,
    ),
    respectOptOut: true,
    botReplyStopsClock: readBool(v.botReplyStopsClock, `${path}.botReplyStopsClock`, def.botReplyStopsClock, errors),
  };
}

const TOP_KEYS = [
  "version",
  "revision",
  "enabled",
  "mode",
  "waitMinutes",
  "when",
  "owners",
  "notifyCustomer",
  "alert",
  "rules",
  "limits",
  "holdoutPercent",
  "returnToHumanTickets",
] as const;

const RULE_KEYS = [
  "id",
  "departmentIds",
  "channelIds",
  "waitMinutes",
  "when",
  "owners",
  "notifyCustomer",
  "alert",
  // Reservado: presente = rejeitado com mensagem própria.
  "aiCover",
] as const;

/**
 * Normaliza e valida. Texto JSON ou objeto. Ausente/vazio = desligada.
 * Qualquer erro devolve `ok:false` com TODOS os erros achados.
 */
export function parseHumanWaitCoverageConfig(raw: unknown): ParseResult {
  if (raw === undefined || raw === null) return { ok: true, config: disabledCoverageConfig() };
  let value: unknown = raw;
  if (typeof raw === "string") {
    if (!raw.trim()) return { ok: true, config: disabledCoverageConfig() };
    try {
      value = JSON.parse(raw);
    } catch {
      return { ok: false, errors: ["JSON inválido"] };
    }
  }
  if (!isRec(value)) return { ok: false, errors: ["esperado objeto"] };

  const errors: string[] = [];
  checkKeys(value, TOP_KEYS, "$", errors);

  if (value.aiCover !== undefined) errors.push("$.aiCover: IA em cobertura é reservada (não aceita)");

  if (value.version !== HUMAN_WAIT_COVERAGE_SCHEMA_VERSION) {
    errors.push(`$.version: esperado ${HUMAN_WAIT_COVERAGE_SCHEMA_VERSION}`);
  }
  const revision = readInt(value.revision, "$.revision", 0, 0, 1_000_000, errors);
  const enabled = readBool(value.enabled, "$.enabled", false, errors);
  const mode = readEnum(value.mode, "$.mode", COVERAGE_MODES, "shadow", errors);
  if (!ACCEPTED_COVERAGE_MODES.includes(mode)) {
    errors.push("$.mode: 'active' ainda não é aceito (somente 'shadow' ou 'off')");
  }
  const holdoutPercent = readInt(value.holdoutPercent, "$.holdoutPercent", 15, 0, HOLDOUT_PERCENT_MAX, errors);
  if (value.returnToHumanTickets !== undefined && value.returnToHumanTickets !== "notifyAndAlertOnly") {
    errors.push("$.returnToHumanTickets: somente 'notifyAndAlertOnly' (IA reservada)");
  }

  // Padrões herdados pelas regras.
  const defWait = readInt(value.waitMinutes, "$.waitMinutes", 30, WAIT_MINUTES_MIN, WAIT_MINUTES_MAX, errors);
  const defWhen = readEnum(value.when, "$.when", COVERAGE_WHEN, "business", errors);
  const defOwners = readOwners(value.owners, "$.owners", ["person"], errors);
  const defNotify = readNotify(
    value.notifyCustomer,
    "$.notifyCustomer",
    { enabled: false, text: DEFAULT_NOTIFY_TEXT },
    errors,
  );
  const defAlert = readAlert(
    value.alert,
    "$.alert",
    { owner: true, supervisor: false, supervisorAfterMinutes: 2 * defWait, supervisorUserIds: [] },
    errors,
  );
  const limits = readLimits(value.limits, "$.limits", errors);

  const rules: CoverageRule[] = [];
  if (value.rules !== undefined) {
    if (!Array.isArray(value.rules)) {
      errors.push("$.rules: esperada lista");
    } else {
      if (value.rules.length > MAX_RULES) errors.push(`$.rules: no máximo ${MAX_RULES} regras`);
      const seen = new Set<string>();
      value.rules.forEach((r, i) => {
        const p = `$.rules[${i}]`;
        if (!isRec(r)) {
          errors.push(`${p}: esperado objeto`);
          return;
        }
        checkKeys(r, RULE_KEYS, p, errors);
        if (r.aiCover !== undefined) errors.push(`${p}.aiCover: IA em cobertura é reservada (não aceita)`);
        let id = "";
        if (typeof r.id !== "string" || !ID_RE.test(r.id)) errors.push(`${p}.id: id inválido`);
        else if (seen.has(r.id)) errors.push(`${p}.id: id repetido`);
        else {
          id = r.id;
          seen.add(r.id);
        }
        const waitMinutes = readInt(r.waitMinutes, `${p}.waitMinutes`, defWait, WAIT_MINUTES_MIN, WAIT_MINUTES_MAX, errors);
        // Alerta herdado: o X2 padrão acompanha o X da regra quando o valor
        // não foi escrito em lugar nenhum.
        const inheritedAlert: CoverageAlert =
          isRec(value.alert) && value.alert.supervisorAfterMinutes !== undefined
            ? defAlert
            : { ...defAlert, supervisorAfterMinutes: 2 * waitMinutes };
        const supervisorExplicit =
          (isRec(r.alert) && r.alert.supervisorAfterMinutes !== undefined) ||
          (isRec(value.alert) && value.alert.supervisorAfterMinutes !== undefined);
        const rule: CoverageRule = {
          id,
          departmentIds: readIdList(r.departmentIds, `${p}.departmentIds`, MAX_IDS_PER_SCOPE, errors),
          channelIds: readIdList(r.channelIds, `${p}.channelIds`, MAX_IDS_PER_SCOPE, errors),
          waitMinutes,
          when: readEnum(r.when, `${p}.when`, COVERAGE_WHEN, defWhen, errors),
          owners: readOwners(r.owners, `${p}.owners`, defOwners, errors),
          notifyCustomer: readNotify(r.notifyCustomer, `${p}.notifyCustomer`, defNotify, errors),
          alert: readAlert(r.alert, `${p}.alert`, inheritedAlert, errors),
        };
        if (supervisorExplicit && rule.alert.supervisorAfterMinutes <= rule.waitMinutes) {
          errors.push(`${p}.alert.supervisorAfterMinutes: deve ser maior que waitMinutes`);
        }
        if (!rule.notifyCustomer.enabled && !rule.alert.owner && !rule.alert.supervisor) {
          errors.push(`${p}: regra sem nenhuma ação (aviso ao cliente ou alerta)`);
        }
        rules.push(rule);
      });
    }
  }

  if (enabled && mode !== "off" && rules.length === 0) {
    errors.push("$.rules: configuração ligada exige ao menos uma regra");
  }

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    config: {
      version: HUMAN_WAIT_COVERAGE_SCHEMA_VERSION,
      revision,
      enabled,
      mode,
      rules,
      limits,
      holdoutPercent,
      returnToHumanTickets: "notifyAndAlertOnly",
    },
  };
}

/**
 * Leitura segura para quem executa: valor inválido NUNCA liga nada; cai na
 * configuração desligada (falha fechada) e devolve os erros para registro.
 */
export function parseCoverageConfigOrDisabled(raw: unknown): {
  config: HumanWaitCoverageConfig;
  errors: string[];
} {
  const r = parseHumanWaitCoverageConfig(raw);
  if (r.ok) return { config: r.config, errors: [] };
  return { config: disabledCoverageConfig(), errors: r.errors };
}
