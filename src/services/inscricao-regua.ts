/**
 * Régua de comunicação da inscrição automática (crm1 ⇄ serviço de inscrição).
 *
 * Cada régua é uma automação de forma fixa:
 *   gatilho `tag_added` (`triggerConfig.tagName`) → `send_whatsapp_template` → `finish`.
 * O serviço lê, cria, edita e liga/desliga essas automações pelas rotas
 * `/api/integrations/inscricao/regua/*` (token de API). A gravação usa os
 * serviços de sempre (`createAutomation` / `updateAutomation`), com a mesma
 * checagem de canal do toggle (`validateFirstMessageChannel`).
 *
 * Toda consulta aqui leva `organizationId` explícito, além do escopo da
 * extension de tenant do Prisma.
 */
import type { Prisma } from "@prisma/client";

import { logAudit } from "@/lib/audit/log";
import {
  defaultStepConfig,
  readStepAllowedChannelIds,
  validateFirstMessageChannel,
} from "@/lib/automation-workflow";
import { prisma } from "@/lib/prisma";
import { isNumericPublicId } from "@/lib/public-id";
import { getActorContext } from "@/lib/request-context";
import { validateAutomationTriggerConfig } from "@/services/automations";

export const REGUA_TRIGGER_TYPE = "tag_added";
/** Origem gravada no histórico de mudanças da automação. */
export const REGUA_AUDIT_SOURCE = "integration:inscricao-regua";
export const REGUA_TEMPLATE_STEP = "send_whatsapp_template";
export const REGUA_FINISH_STEP = "finish";
/** Passos que uma automação de régua pode ter (edição sem `substituirPassos`). */
const REGUA_STEP_TYPES = new Set([REGUA_TEMPLATE_STEP, REGUA_FINISH_STEP]);

export const MAX_REGUA_IDS = 50;
/** Ver `fireTrigger` (automation-triggers.ts): lista de gatilhos 10 s, existência 45 s. */
export const PROPAGATION_DEACTIVATE_MS = 10_000;
export const PROPAGATION_ACTIVATE_MS = 45_000;

export const REGUA_ERROR_MESSAGES: Record<string, string> = {
  NOT_FOUND: "Automação não encontrada nesta organização.",
  INVALID_NAME: "Nome inválido.",
  INVALID_TRIGGER_CONFIG: "Configuração do gatilho inválida.",
  MISSING_CHANNEL_ON_FIRST_MESSAGE_STEP:
    "Selecione o canal do passo de modelo — a organização tem mais de um canal WhatsApp conectado.",
  CANAL_INVALIDO: "Canal WhatsApp Cloud API não encontrado nesta organização.",
  FORMATO_NAO_REGUA:
    "A automação não tem o formato da régua (tag_added → send_whatsapp_template → finish). Envie substituirPassos: true para trocar os passos.",
  FORMATO_NAO_UNICA:
    "A automação não é uma régua única (gatilho tag_added com tagRoutes e reguaUnica). Envie substituirPassos: true para trocar os passos.",
  ROTA_NAO_ENCONTRADA: "Rota não encontrada nesta régua única.",
};

export class ReguaError extends Error {
  constructor(
    readonly code: string,
    readonly httpStatus: number,
    readonly details?: Record<string, unknown>,
  ) {
    super(code);
  }
}

// ── Corpo de criação / edição ────────────────────────────────────────────

export type ReguaChannel =
  | { channelScope: "all" }
  | { channelScope: "selected"; channelIds: string[] }
  | { channelId: string }
  | null;

export type ReguaAutomationInput = {
  nome: string;
  descricao: string | null | undefined;
  tagName: string;
  templateName: string;
  languageCode: string;
  components: Prisma.InputJsonValue[];
  canal: ReguaChannel;
  ativa: boolean | undefined;
  substituirPassos: boolean;
};

export type ParseResult<T> = { ok: true; value: T } | { ok: false; message: string };

export function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/** Nome do modelo na Meta: minúsculas, números e sublinhado. */
export function parseTemplateName(v: unknown): ParseResult<string> {
  const templateName = str(v);
  if (!templateName || !/^[a-z0-9_]+$/.test(templateName)) {
    return {
      ok: false,
      message: "templateName é obrigatório: letras minúsculas, números e sublinhado (nome do modelo na Meta).",
    };
  }
  return { ok: true, value: templateName };
}

/** `components` de envio da Meta: array de objetos (ausente = vazio). */
export function parseComponents(v: unknown): ParseResult<Prisma.InputJsonValue[]> {
  if (v === undefined || v === null) return { ok: true, value: [] };
  if (!Array.isArray(v)) {
    return { ok: false, message: "components deve ser um array (componentes de envio da Meta)." };
  }
  for (const c of v) {
    if (!c || typeof c !== "object" || Array.isArray(c)) {
      return { ok: false, message: "Cada item de components deve ser um objeto." };
    }
  }
  return { ok: true, value: v as Prisma.InputJsonValue[] };
}

export function parseChannel(b: Record<string, unknown>): ParseResult<ReguaChannel> {
  const hasScope = b.channelScope !== undefined && b.channelScope !== null;
  const hasIds = b.channelIds !== undefined && b.channelIds !== null;
  const hasId = b.channelId !== undefined && b.channelId !== null && b.channelId !== "";

  if (hasScope && b.channelScope !== "all" && b.channelScope !== "selected") {
    return { ok: false, message: 'channelScope deve ser "all" ou "selected".' };
  }
  if (b.channelScope === "all") {
    if (hasIds || hasId) {
      return { ok: false, message: 'channelScope "all" não aceita channelIds nem channelId.' };
    }
    return { ok: true, value: { channelScope: "all" } };
  }
  if (hasIds) {
    if (hasId) return { ok: false, message: "Use channelIds ou channelId, não os dois." };
    if (!Array.isArray(b.channelIds) || b.channelIds.length === 0) {
      return { ok: false, message: "channelIds deve ser um array com ao menos um id." };
    }
    const ids: string[] = [];
    for (const raw of b.channelIds) {
      const id = str(raw);
      if (!id) return { ok: false, message: "Cada channelId deve ser uma string não vazia." };
      if (!ids.includes(id)) ids.push(id);
    }
    return { ok: true, value: { channelScope: "selected", channelIds: ids } };
  }
  if (b.channelScope === "selected") {
    return { ok: false, message: 'channelScope "selected" exige channelIds.' };
  }
  if (hasId) {
    const id = str(b.channelId);
    if (!id) return { ok: false, message: "channelId deve ser uma string não vazia." };
    return { ok: true, value: { channelId: id } };
  }
  return { ok: true, value: null };
}

/**
 * Corpo de `POST /automacoes` e `PUT /automacoes/:id`:
 * `{ nome, descricao?, tagName, templateName, languageCode?, components,
 *    channelScope | channelIds | channelId, ativa?, substituirPassos? }`.
 */
export function parseReguaAutomationBody(body: unknown): ParseResult<ReguaAutomationInput> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, message: "Corpo inválido." };
  }
  const b = body as Record<string, unknown>;

  const nome = str(b.nome);
  if (!nome) return { ok: false, message: "nome é obrigatório." };
  if (nome.length > 200) return { ok: false, message: "nome tem no máximo 200 caracteres." };

  let descricao: string | null | undefined;
  if (b.descricao === null) descricao = null;
  else if (b.descricao === undefined) descricao = undefined;
  else if (typeof b.descricao === "string") descricao = b.descricao;
  else return { ok: false, message: "descricao deve ser texto." };

  const tagName = str(b.tagName);
  if (!tagName) return { ok: false, message: "tagName é obrigatório." };

  const templateName = parseTemplateName(b.templateName);
  if (!templateName.ok) return templateName;

  const languageCode = b.languageCode === undefined ? "pt_BR" : str(b.languageCode);
  if (!languageCode) return { ok: false, message: "languageCode inválido." };

  const components = parseComponents(b.components);
  if (!components.ok) return components;

  const canal = parseChannel(b);
  if (!canal.ok) return canal;

  if (b.ativa !== undefined && typeof b.ativa !== "boolean") {
    return { ok: false, message: "ativa deve ser true ou false." };
  }
  if (b.substituirPassos !== undefined && typeof b.substituirPassos !== "boolean") {
    return { ok: false, message: "substituirPassos deve ser true ou false." };
  }

  return {
    ok: true,
    value: {
      nome,
      descricao,
      tagName,
      templateName: templateName.value,
      languageCode,
      components: components.value,
      canal: canal.value,
      ativa: b.ativa as boolean | undefined,
      substituirPassos: b.substituirPassos === true,
    },
  };
}

// ── Montagem ─────────────────────────────────────────────────────────────

type StepRow = { id: string; type: string; config: unknown };
export type ReguaStep = { id?: string; type: string; config: Prisma.InputJsonValue };

export function asObject(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? { ...(v as Record<string, unknown>) } : {};
}

export function channelConfig(canal: ReguaChannel): Record<string, unknown> {
  if (!canal) return {};
  if ("channelId" in canal) return { channelId: canal.channelId };
  if (canal.channelScope === "all") return { channelScope: "all", channelIds: [], channelId: "" };
  return {
    channelScope: "selected",
    channelIds: canal.channelIds,
    // Um canal só: o envio usa esse; vários: o motor escolhe entre eles.
    channelId: canal.channelIds.length === 1 ? canal.channelIds[0] : "",
  };
}

/**
 * Passos da régua. Na edição reaproveita os ids do passo de modelo e do
 * `finish` (o histórico do `AutomationLog` continua no mesmo passo) e, se o
 * modelo não mudou, preserva o resto da config do passo (mídia do
 * cabeçalho, timeouts, prévia do corpo) que a tela do crm1 possa ter gravado.
 */
export function buildReguaSteps(input: ReguaAutomationInput, existing: StepRow[] = []): ReguaStep[] {
  const prevTpl = existing.find((s) => s.type === REGUA_TEMPLATE_STEP);
  const prevFinish = existing.find((s) => s.type === REGUA_FINISH_STEP);

  const prevCfg = asObject(prevTpl?.config);
  const sameTemplate = prevTpl !== undefined && prevCfg.templateName === input.templateName;
  const base = sameTemplate ? prevCfg : defaultStepConfig(REGUA_TEMPLATE_STEP);
  delete base.channelScope;
  delete base.channelIds;
  delete base.channelId;

  const tplConfig = {
    ...base,
    templateName: input.templateName,
    languageCode: input.languageCode,
    components: input.components,
    ...channelConfig(input.canal),
  } as Prisma.InputJsonValue;

  const finishConfig = (prevFinish ? asObject(prevFinish.config) : defaultStepConfig(REGUA_FINISH_STEP)) as Prisma.InputJsonValue;

  return [
    { ...(prevTpl ? { id: prevTpl.id } : {}), type: REGUA_TEMPLATE_STEP, config: tplConfig },
    { ...(prevFinish ? { id: prevFinish.id } : {}), type: REGUA_FINISH_STEP, config: finishConfig },
  ];
}

export function buildReguaTriggerConfig(tagName: string, existing?: { triggerType: string; triggerConfig: unknown }) {
  const keep = existing?.triggerType === REGUA_TRIGGER_TYPE ? asObject(existing.triggerConfig) : {};
  // `tagId` antigo bloquearia a tag nova no casamento do gatilho.
  if (keep.tagName !== tagName) delete keep.tagId;
  return { ...keep, tagName } as Prisma.InputJsonValue;
}

export function isReguaShape(automation: { triggerType: string; steps: { type: string }[] }): boolean {
  return (
    automation.triggerType === REGUA_TRIGGER_TYPE &&
    automation.steps.every((s) => REGUA_STEP_TYPES.has(s.type)) &&
    automation.steps.filter((s) => s.type === REGUA_TEMPLATE_STEP).length <= 1
  );
}

// ── Checagens ────────────────────────────────────────────────────────────

/** Canais citados no corpo existem na org (WhatsApp Cloud API). */
export async function assertReguaChannelsExist(orgId: string, canal: ReguaChannel): Promise<void> {
  if (!canal || ("channelScope" in canal && canal.channelScope === "all")) return;
  const ids = "channelId" in canal ? [canal.channelId] : canal.channelIds;
  const found = await prisma.channel.findMany({
    where: { organizationId: orgId, id: { in: ids }, type: "WHATSAPP", provider: "META_CLOUD_API" },
    select: { id: true },
  });
  const known = new Set(found.map((c) => c.id));
  const missing = ids.filter((id) => !known.has(id));
  if (missing.length > 0) {
    throw new ReguaError("CANAL_INVALIDO", 400, { channelIds: missing });
  }
}

/**
 * Mesma regra do toggle / `updateAutomation` para a automação que vai
 * ficar ATIVA: com 2+ canais WhatsApp conectados, o passo de modelo
 * precisa dizer o canal. Desativada nunca é bloqueada.
 */
export async function assertFirstMessageChannel(
  orgId: string,
  automation: { triggerType: string; triggerConfig: unknown; steps: { type: string; config?: unknown }[] },
): Promise<void> {
  const connected = await prisma.channel.count({
    where: { organizationId: orgId, type: "WHATSAPP", status: "CONNECTED", provider: "META_CLOUD_API" },
  });
  const err = validateFirstMessageChannel(automation.steps, connected, {
    triggerType: automation.triggerType,
    triggerConfig: automation.triggerConfig,
  });
  if (err) throw new ReguaError(err, 400);
}

// ── Leitura ──────────────────────────────────────────────────────────────

const AUTOMATION_SELECT = {
  id: true,
  number: true,
  name: true,
  description: true,
  active: true,
  triggerType: true,
  triggerConfig: true,
  updatedAt: true,
  steps: { select: { id: true, type: true, config: true }, orderBy: { position: "asc" } },
} satisfies Prisma.AutomationSelect;

export type ReguaAutomationRow = Prisma.AutomationGetPayload<{ select: typeof AUTOMATION_SELECT }>;

export function automationWhere(orgId: string, idOrNumber: string): Prisma.AutomationWhereInput {
  return isNumericPublicId(idOrNumber)
    ? { organizationId: orgId, number: Number.parseInt(idOrNumber, 10) }
    : { organizationId: orgId, id: idOrNumber };
}

export async function findReguaAutomation(orgId: string, idOrNumber: string): Promise<ReguaAutomationRow | null> {
  return prisma.automation.findFirst({ where: automationWhere(orgId, idOrNumber), select: AUTOMATION_SELECT });
}

export const MAX_REGUA_LISTA = 300;

export type ReguaAutomationOption = {
  automationId: string;
  number: number;
  nome: string;
  ativa: boolean;
  triggerType: string;
  tagName: string | null;
};

/**
 * Lista enxuta das automações da org, para o painel do serviço mostrar
 * seletores pelo nome em vez de CUID. Só leitura, sem passos nem envios.
 */
export async function listReguaAutomationOptions(orgId: string, limite = MAX_REGUA_LISTA): Promise<ReguaAutomationOption[]> {
  const rows = await prisma.automation.findMany({
    where: { organizationId: orgId },
    select: { id: true, number: true, name: true, active: true, triggerType: true, triggerConfig: true },
    orderBy: { name: "asc" },
    take: Math.max(1, Math.min(MAX_REGUA_LISTA, limite)),
  });
  return rows
    .map((r) => {
      const cfg = r.triggerConfig && typeof r.triggerConfig === "object" ? (r.triggerConfig as Record<string, unknown>) : {};
      return {
        automationId: r.id,
        number: r.number,
        nome: r.name,
        ativa: r.active,
        triggerType: r.triggerType,
        tagName: typeof cfg.tagName === "string" ? cfg.tagName : null,
      };
    })
    .sort((x, y) => x.nome.localeCompare(y.nome, "pt-BR"));
}

export type ReguaStepSummary = {
  id: string;
  tipo: string;
  templateName?: string | null;
  languageCode?: string | null;
  components?: unknown[];
  channelScope?: "all" | "selected" | null;
  channelIds?: string[];
  channelId?: string | null;
};

export type ReguaLastSend = { executedAt: string; dealId: string | null; dealNumber: number | null; stepId: string | null };

export type ReguaAutomationSummary = {
  automationId: string;
  number: number;
  nome: string;
  descricao: string | null;
  ativa: boolean;
  formatoRegua: boolean;
  triggerType: string;
  triggerConfig: unknown;
  passos: ReguaStepSummary[];
  ultimoEnvio: ReguaLastSend | null;
  atualizadaEm: string;
};

export function summarizeStep(step: { id: string; type: string; config: unknown }): ReguaStepSummary {
  if (step.type !== REGUA_TEMPLATE_STEP) return { id: step.id, tipo: step.type };
  const c = asObject(step.config);
  const allowed = readStepAllowedChannelIds(c);
  return {
    id: step.id,
    tipo: step.type,
    templateName: str(c.templateName) || null,
    languageCode: str(c.languageCode) || null,
    components: Array.isArray(c.components) ? c.components : [],
    channelScope: c.channelScope === "all" ? "all" : allowed ? "selected" : null,
    channelIds: allowed ?? [],
    channelId: str(c.channelId) || null,
  };
}

/** Último `send_whatsapp_template` com sucesso desta automação. */
export async function findLastTemplateSend(orgId: string, automationId: string): Promise<ReguaLastSend | null> {
  const log = await prisma.automationLog.findFirst({
    where: { organizationId: orgId, automationId, stepType: REGUA_TEMPLATE_STEP, status: "SUCCESS" },
    orderBy: { executedAt: "desc" },
    select: { executedAt: true, dealId: true, stepId: true },
  });
  if (!log) return null;
  const deal = log.dealId
    ? await prisma.deal.findFirst({ where: { organizationId: orgId, id: log.dealId }, select: { number: true } })
    : null;
  return {
    executedAt: new Date(log.executedAt).toISOString(),
    dealId: log.dealId ?? null,
    dealNumber: deal?.number ?? null,
    stepId: log.stepId ?? null,
  };
}

export async function summarizeAutomation(orgId: string, row: ReguaAutomationRow): Promise<ReguaAutomationSummary> {
  return {
    automationId: row.id,
    number: row.number,
    nome: row.name,
    descricao: row.description ?? null,
    ativa: row.active,
    formatoRegua: isReguaShape(row),
    triggerType: row.triggerType,
    triggerConfig: row.triggerConfig,
    passos: row.steps.map(summarizeStep),
    ultimoEnvio: await findLastTemplateSend(orgId, row.id),
    atualizadaEm: new Date(row.updatedAt).toISOString(),
  };
}

// ── Estado ───────────────────────────────────────────────────────────────

export type ReguaStateResult = {
  automationId: string;
  number: number;
  nome: string;
  ativaAnterior: boolean;
  ativa: boolean;
  /** false = já estava no estado pedido (idempotente). */
  mudou: boolean;
};

/**
 * Deixa a automação no estado pedido (define, não inverte). Ativar passa
 * pela validação do gatilho e do canal; desativar nunca é bloqueado.
 */
export async function setReguaAutomationActive(
  orgId: string,
  idOrNumber: string,
  ativa: boolean,
): Promise<ReguaStateResult> {
  const row = await findReguaAutomation(orgId, idOrNumber);
  if (!row) throw new ReguaError("NOT_FOUND", 404);
  const base = { automationId: row.id, number: row.number, nome: row.name };
  if (row.active === ativa) return { ...base, ativaAnterior: ativa, ativa, mudou: false };

  if (ativa) {
    if (!validateAutomationTriggerConfig(row.triggerType, row.triggerConfig)) {
      throw new ReguaError("INVALID_TRIGGER_CONFIG", 400);
    }
    await assertFirstMessageChannel(orgId, row);
  }

  // Escrita condicional: com duas chamadas simultâneas, uma escreve e a
  // outra devolve `mudou: false` com o estado atual.
  const res = await prisma.automation.updateMany({
    where: { id: row.id, organizationId: orgId, active: row.active },
    data: { active: ativa },
  });
  if (res.count === 0) {
    const current = await prisma.automation.findFirst({
      where: { id: row.id, organizationId: orgId },
      select: { active: true },
    });
    if (!current) throw new ReguaError("NOT_FOUND", 404);
    return { ...base, ativaAnterior: current.active, ativa: current.active, mudou: false };
  }

  const actor = getActorContext();
  await logAudit({
    entity: "automation",
    action: "update",
    entityId: row.id,
    organizationId: orgId,
    before: { active: row.active },
    after: { active: ativa },
    metadata: {
      field: "active",
      source: REGUA_AUDIT_SOURCE,
      ...(actor ? { actorType: actor.type, actorLabel: actor.label } : {}),
    },
  });
  return { ...base, ativaAnterior: row.active, ativa, mudou: true };
}
