/**
 * Régua ÚNICA da inscrição automática: UMA automação para todas as tags.
 *
 * Em vez de N automações (uma por tag), a régua única usa o gatilho
 * "Tag adicionada com vários caminhos" (`triggerConfig.tagRoutes`):
 *
 *   tag_added { tagRoutes: [{ id: "regua-<chave>", tagName, nextStepId }], reguaUnica: true }
 *     ├─ rota `prova`    → send_whatsapp_template (reguaChave: prova)    ─┐
 *     ├─ rota `aprovado` → send_whatsapp_template (reguaChave: aprovado) ─┼→ finish
 *     └─ ...                                                             ─┘
 *
 * - `reguaUnica: true` marca as automações gerenciadas por esta API.
 * - Rota LIGADA = entrada da tag com `nextStepId` apontando para o passo de
 *   modelo. Rota DESLIGADA = mesma entrada SEM `nextStepId` (o executor não
 *   roda nada para essa tag; ver `automation-executor.ts`, `matchTagRoute`).
 * - Cada passo de modelo carrega `reguaChave`, `nextStepId` (o `finish`
 *   compartilhado) e `__hasExplicitEdges: true`.
 * - Ids dos passos: na criação, o serviço gera os ids (`newStepId`) ANTES de
 *   gravar e os usa em `nextStepId` / `tagRoutes`; `createAutomation` aceita
 *   `id` por passo. Na edição, o id do passo é reaproveitado pela `chave`
 *   (o histórico do `AutomationLog` fica no mesmo passo) e o do `finish` também.
 *
 * FORMATO "condicao" (desenho do executivo): UMA tag gatilho → Condição → um
 * caminho por mensagem. Sem `tagRoutes`; a escolha da mensagem é uma
 * condição sobre as tags do negócio, avaliada por prioridade:
 *
 *   tag_added { tagName: <gatilho>, reguaUnica: true, formato: "condicao" }
 *     └─ condition { branches: [
 *            { id: "regua-<chave>", label: <tag>, rules: [deal.tags has_tag <tag>], nextStepId },
 *            ... (na ordem de `rotas` do corpo: etapa mais avançada primeiro)
 *          ], elseStepId: <finish> }
 *          ├─ rota LIGADA    → nextStepId = passo de modelo ─┐
 *          └─ rota DESLIGADA → nextStepId = finish           ─┴→ finish
 *
 * Rota desligada continua "segurando" o ramo (aponta para o `finish`): o
 * executor usa o PRIMEIRO ramo que bate, então um ramo de baixo nunca
 * assume o lugar de um de cima. Ramo que bate SEM `nextStepId` só para o
 * fluxo (nunca cai no passo vizinho). O campo é `deal.tags`: para
 * `has_tag` o executor usa a união das tags do contato e do negócio.
 *
 * Toda consulta leva `organizationId` explícito.
 */
import type { Prisma } from "@prisma/client";

import { logAudit } from "@/lib/audit/log";
import { normalizeConditionConfig } from "@/lib/automation-condition";
import { readTagRoutes, type TagRoute } from "@/lib/automation-tag-routes";
import { defaultStepConfig, newStepId, validateFirstMessageChannel } from "@/lib/automation-workflow";
import { prisma } from "@/lib/prisma";
import { getActorContext } from "@/lib/request-context";
import { saveAutomationVersion } from "@/services/automation-versions";
import { validateAutomationTriggerConfig } from "@/services/automations";
import {
  asObject,
  channelConfig,
  findReguaAutomation,
  parseChannel,
  parseComponents,
  parseTemplateName,
  REGUA_AUDIT_SOURCE,
  REGUA_FINISH_STEP,
  REGUA_TEMPLATE_STEP,
  REGUA_TRIGGER_TYPE,
  ReguaError,
  str,
  summarizeStep,
  type ParseResult,
  type ReguaAutomationRow,
  type ReguaChannel,
  type ReguaStep,
} from "@/services/inscricao-regua";

export const MAX_REGUA_ROTAS = 30;
/** Campo da condição que o executor lê para tags (união contato + negócio em `has_tag`). */
export const REGUA_CONDICAO_FIELD = "deal.tags";
const CONDITION_STEP = "condition";
const CHAVE_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,40}$/;

/** Id da entrada em `tagRoutes` para uma chave. */
export function reguaRouteId(chave: string): string {
  return `regua-${chave}`;
}

// ── Corpo de criação / edição ────────────────────────────────────────────

export type ReguaUnicaRotaInput = {
  chave: string;
  tagName: string;
  templateName: string;
  languageCode: string;
  components: Prisma.InputJsonValue[];
  /** undefined = manter o estado atual (rota nova nasce desligada). */
  ligada: boolean | undefined;
};

export type ReguaFormato = "condicao" | "tagRoutes";

export type ReguaUnicaInput = {
  /** Sem `formato` no corpo = "tagRoutes" (compatibilidade). */
  formato: ReguaFormato;
  /** Tag do gatilho; só no formato "condicao". */
  gatilho: { tagName: string } | null;
  nome: string;
  descricao: string | null | undefined;
  canal: ReguaChannel;
  rotas: ReguaUnicaRotaInput[];
  substituirPassos: boolean;
};

/**
 * Corpo de `POST /unica` e `PUT /unica/:id`:
 * `{ nome, descricao?, formato?: "condicao", gatilho?: { tagName } (obrigatório com
 *    formato "condicao"), channelId | channelIds | channelScope,
 *    rotas: [{ chave, tagName, templateName, languageCode?, components?, ligada? }],
 *    substituirPassos? }`.
 */
export function parseReguaUnicaBody(body: unknown): ParseResult<ReguaUnicaInput> {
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

  const canal = parseChannel(b);
  if (!canal.ok) return canal;

  if (b.formato !== undefined && b.formato !== "condicao" && b.formato !== "tagRoutes") {
    return { ok: false, message: 'formato deve ser "condicao" ou "tagRoutes".' };
  }
  const formato: ReguaFormato = b.formato === "condicao" ? "condicao" : "tagRoutes";
  let gatilho: { tagName: string } | null = null;
  if (formato === "condicao") {
    const g = b.gatilho;
    if (!g || typeof g !== "object" || Array.isArray(g)) {
      return { ok: false, message: 'gatilho é obrigatório com formato "condicao": { tagName }.' };
    }
    const gTag = str((g as Record<string, unknown>).tagName);
    if (!gTag) return { ok: false, message: "gatilho.tagName é obrigatório." };
    if (gTag.length > 200) return { ok: false, message: "gatilho.tagName tem no máximo 200 caracteres." };
    gatilho = { tagName: gTag };
  }

  if (b.substituirPassos !== undefined && typeof b.substituirPassos !== "boolean") {
    return { ok: false, message: "substituirPassos deve ser true ou false." };
  }

  if (!Array.isArray(b.rotas) || b.rotas.length === 0) {
    return { ok: false, message: "rotas deve ser um array com ao menos uma rota." };
  }
  if (b.rotas.length > MAX_REGUA_ROTAS) {
    return { ok: false, message: `rotas aceita no máximo ${MAX_REGUA_ROTAS} itens.` };
  }

  const rotas: ReguaUnicaRotaInput[] = [];
  const chaves = new Set<string>();
  const tags = new Set<string>();
  for (const [i, raw] of b.rotas.entries()) {
    const at = `rotas[${i}]`;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, message: `${at} deve ser um objeto.` };
    }
    const r = raw as Record<string, unknown>;

    const chave = str(r.chave);
    if (!CHAVE_RE.test(chave)) {
      return {
        ok: false,
        message: `${at}.chave é obrigatória: começa com letra; letras, números e sublinhado; até 41 caracteres.`,
      };
    }
    if (chaves.has(chave.toLowerCase())) return { ok: false, message: `${at}.chave "${chave}" repetida.` };
    chaves.add(chave.toLowerCase());

    const tagName = str(r.tagName);
    if (!tagName) return { ok: false, message: `${at}.tagName é obrigatório.` };
    if (tags.has(tagName.toLowerCase())) return { ok: false, message: `${at}.tagName "${tagName}" repetido.` };
    tags.add(tagName.toLowerCase());

    const templateName = parseTemplateName(r.templateName);
    if (!templateName.ok) return { ok: false, message: `${at}.${templateName.message}` };

    const languageCode = r.languageCode === undefined ? "pt_BR" : str(r.languageCode);
    if (!languageCode) return { ok: false, message: `${at}.languageCode inválido.` };

    const components = parseComponents(r.components);
    if (!components.ok) return { ok: false, message: `${at}.${components.message}` };

    if (r.ligada !== undefined && typeof r.ligada !== "boolean") {
      return { ok: false, message: `${at}.ligada deve ser true ou false.` };
    }

    rotas.push({
      chave,
      tagName,
      templateName: templateName.value,
      languageCode,
      components: components.value,
      ligada: r.ligada as boolean | undefined,
    });
  }

  return {
    ok: true,
    value: { formato, gatilho, nome, descricao, canal: canal.value, rotas, substituirPassos: b.substituirPassos === true },
  };
}

// ── Leitura do formato ───────────────────────────────────────────────────

export function isUnicaShape(automation: { triggerType: string; triggerConfig: unknown }): boolean {
  return automation.triggerType === REGUA_TRIGGER_TYPE && asObject(automation.triggerConfig).reguaUnica === true;
}

export function isCondicaoShape(automation: { triggerType: string; triggerConfig: unknown }): boolean {
  return isUnicaShape(automation) && asObject(automation.triggerConfig).formato === "condicao";
}

function chaveOf(step: { type: string; config: unknown }): string | null {
  if (step.type !== REGUA_TEMPLATE_STEP) return null;
  return str(asObject(step.config).reguaChave) || null;
}

function routeFor(routes: TagRoute[], chave: string): TagRoute | undefined {
  return routes.find((r) => r.id === reguaRouteId(chave));
}

type StepRef = { id: string; type: string; config: unknown };

function conditionStepOf(steps: StepRef[]): StepRef | undefined {
  return steps.find((s) => s.type === CONDITION_STEP);
}

/** Ramo da condição de uma rota (id `regua-<chave>`). */
function branchFor(steps: StepRef[], chave: string) {
  const cond = conditionStepOf(steps);
  if (!cond) return undefined;
  return normalizeConditionConfig(cond.config).branches.find((b) => b.id === reguaRouteId(chave));
}

/** Rota ligada no formato do automation (condição: ramo aponta para o passo de modelo; tagRoutes: entrada com nextStepId). */
function rotaLigada(
  a: { triggerType: string; triggerConfig: unknown; steps: StepRef[] },
  chave: string,
  stepId: string,
): boolean {
  if (isCondicaoShape(a)) return branchFor(a.steps, chave)?.nextStepId === stepId;
  return Boolean(routeFor(readTagRoutes(a.triggerConfig), chave)?.nextStepId);
}

// ── Montagem ─────────────────────────────────────────────────────────────

export type ReguaUnicaBuild = {
  steps: ReguaStep[];
  triggerConfig: Prisma.InputJsonValue;
};

/**
 * Passos + gatilho da régua única. `existing` (edição) fornece os ids a
 * reaproveitar (passo de modelo por `reguaChave`, `finish`), o estado
 * ligada/desligada atual e a config gravada pela tela quando o modelo não mudou.
 */
export function buildReguaUnica(
  input: ReguaUnicaInput,
  existing?: { triggerType: string; triggerConfig: unknown; steps: { id: string; type: string; config: unknown }[] },
): ReguaUnicaBuild {
  const prevSteps = existing?.steps ?? [];
  const prevByChave = new Map<string, { id: string; config: unknown }>();
  for (const s of prevSteps) {
    const c = chaveOf(s);
    if (c && !prevByChave.has(c)) prevByChave.set(c, s);
  }
  const prevFinish = prevSteps.find((s) => s.type === REGUA_FINISH_STEP);
  const prevTrigger = existing?.triggerType === REGUA_TRIGGER_TYPE ? asObject(existing.triggerConfig) : {};
  const prevRoutes = existing && isUnicaShape(existing) ? readTagRoutes(existing.triggerConfig) : [];
  const prevCondicao = existing !== undefined && isCondicaoShape(existing);
  const prevCondition = prevCondicao ? conditionStepOf(prevSteps) : undefined;
  const condicao = input.formato === "condicao";
  const conditionId = prevCondition?.id ?? newStepId();

  const finishId = prevFinish?.id ?? newStepId();
  const finishConfig = (prevFinish ? asObject(prevFinish.config) : defaultStepConfig(REGUA_FINISH_STEP)) as Record<string, unknown>;
  // O `finish` é o fim do fluxo: nada depois dele.
  finishConfig.nextStepId = "__none__";

  const templateSteps: ReguaStep[] = [];
  const tagRoutes: Record<string, unknown>[] = [];
  const branches: Record<string, unknown>[] = [];

  // Sem canal no corpo (PUT): cada rota mantém o canal que já tem; rota nova herda o das outras.
  const CANAL_KEYS = ["channelScope", "channelIds", "channelId"] as const;
  const canalDe = (cfg: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const k of CANAL_KEYS) if (cfg[k] !== undefined) out[k] = cfg[k];
    return out;
  };
  const canalPadrao = (() => {
    for (const s of prevSteps) {
      if (s.type !== REGUA_TEMPLATE_STEP) continue;
      const c = canalDe(asObject(s.config));
      if (Object.keys(c).length > 0) return c;
    }
    return {};
  })();

  for (const rota of input.rotas) {
    const prev = prevByChave.get(rota.chave);
    const stepId = prev?.id ?? newStepId();

    const prevCfg = asObject(prev?.config);
    const sameTemplate = prev !== undefined && prevCfg.templateName === rota.templateName;
    const base = sameTemplate ? prevCfg : defaultStepConfig(REGUA_TEMPLATE_STEP);
    delete base.channelScope;
    delete base.channelIds;
    delete base.channelId;

    templateSteps.push({
      id: stepId,
      type: REGUA_TEMPLATE_STEP,
      config: {
        ...base,
        templateName: rota.templateName,
        languageCode: rota.languageCode,
        components: rota.components,
        ...(input.canal
          ? channelConfig(input.canal)
          : prev
            ? canalDe(asObject(prev.config))
            : canalPadrao),
        reguaChave: rota.chave,
        nextStepId: finishId,
        __hasExplicitEdges: true,
      } as Prisma.InputJsonValue,
    });

    const prevRoute = routeFor(prevRoutes, rota.chave);
    const prevLigada = prevCondicao
      ? prev !== undefined && branchFor(prevSteps, rota.chave)?.nextStepId === prev.id
      : Boolean(prevRoute?.nextStepId);
    const ligada = rota.ligada ?? prevLigada;

    if (condicao) {
      // Rota desligada segura o ramo apontando para o `finish`.
      branches.push({
        id: reguaRouteId(rota.chave),
        label: rota.tagName,
        rules: [{ field: REGUA_CONDICAO_FIELD, op: "has_tag", value: rota.tagName }],
        nextStepId: ligada ? stepId : finishId,
      });
      continue;
    }
    // `tagId` antigo bloquearia a tag nova no casamento da rota.
    const keepTagId =
      prevRoute?.tagId && prevRoute.tagName.toLowerCase() === rota.tagName.toLowerCase() ? prevRoute.tagId : null;
    tagRoutes.push({
      id: reguaRouteId(rota.chave),
      tagName: rota.tagName,
      ...(keepTagId ? { tagId: keepTagId } : {}),
      ...(ligada ? { nextStepId: stepId } : {}),
    });
  }

  const finishStep: ReguaStep = { id: finishId, type: REGUA_FINISH_STEP, config: finishConfig as Prisma.InputJsonValue };
  const { tagName: _t, tagId: _i, tagRoutes: _r, formato: _f, ...keep } = prevTrigger;

  if (condicao) {
    const conditionStep: ReguaStep = {
      id: conditionId,
      type: CONDITION_STEP,
      config: { branches, elseStepId: finishId } as unknown as Prisma.InputJsonValue,
    };
    return {
      steps: [conditionStep, ...templateSteps, finishStep],
      triggerConfig: {
        ...keep,
        tagName: input.gatilho!.tagName,
        reguaUnica: true,
        formato: "condicao",
      } as Prisma.InputJsonValue,
    };
  }
  return {
    steps: [...templateSteps, finishStep],
    triggerConfig: { ...keep, tagRoutes, reguaUnica: true } as Prisma.InputJsonValue,
  };
}

// ── Checagens ────────────────────────────────────────────────────────────

/**
 * Canal para automação que vai ficar ATIVA: `validateFirstMessageChannel`
 * só olha o primeiro passo de mensagem, então valida CADA passo de modelo
 * (todos devem dizer o canal quando a org tem 2+ canais conectados).
 */
export async function assertUnicaChannels(
  orgId: string,
  automation: { triggerType: string; triggerConfig: unknown; steps: { type: string; config?: unknown }[] },
): Promise<void> {
  const connected = await prisma.channel.count({
    where: { organizationId: orgId, type: "WHATSAPP", status: "CONNECTED", provider: "META_CLOUD_API" },
  });
  for (const step of automation.steps) {
    if (step.type !== REGUA_TEMPLATE_STEP) continue;
    const err = validateFirstMessageChannel([step], connected, {
      triggerType: automation.triggerType,
      triggerConfig: automation.triggerConfig,
    });
    if (err) throw new ReguaError(err, 400, { chave: chaveOf({ type: step.type, config: step.config }) });
  }
}

// ── Resumo ───────────────────────────────────────────────────────────────

export type ReguaUnicaRotaResumo = {
  chave: string;
  tagName: string;
  ligada: boolean;
  stepId: string;
  templateName: string | null;
  languageCode: string | null;
  components: unknown[];
  channelId: string | null;
  channelScope: "all" | "selected" | null;
  channelIds: string[];
  ultimoEnvio: { executedAt: string; dealId: string | null; dealNumber: number | null } | null;
};

export type ReguaUnicaResumo = {
  automationId: string;
  number: number;
  nome: string;
  ativa: boolean;
  formatoUnica: boolean;
  /** "condicao" = tag gatilho → Condição → um caminho por mensagem; "tagRoutes" = um caminho por tag. */
  formato: ReguaFormato;
  /** Tag do gatilho (só no formato "condicao"). */
  gatilho: { tagName: string } | null;
  rotas: ReguaUnicaRotaResumo[];
  atualizadaEm: string;
};

export async function summarizeUnica(orgId: string, row: ReguaAutomationRow): Promise<ReguaUnicaResumo> {
  const routes = readTagRoutes(row.triggerConfig);
  const condicao = isCondicaoShape(row);
  // Na condição a ordem das rotas é a dos ramos (prioridade); sem ramo, a dos passos.
  const tplAll = row.steps.filter((s) => chaveOf(s) !== null);
  const branchOrder = condicao
    ? normalizeConditionConfig(conditionStepOf(row.steps)?.config).branches.map((b) => b.id)
    : [];
  const rank = (s: { id: string; type: string; config: unknown }) => {
    const i = branchOrder.indexOf(reguaRouteId(chaveOf(s)!));
    return i < 0 ? branchOrder.length : i;
  };
  const tplSteps = condicao ? [...tplAll].sort((a, b) => rank(a) - rank(b)) : tplAll;

  // Último envio com sucesso por passo (no máximo MAX_REGUA_ROTAS consultas
  // por índice, em paralelo) e um único lookup dos negócios.
  const logs = await Promise.all(
    tplSteps.map((s) =>
      prisma.automationLog.findFirst({
        where: { organizationId: orgId, automationId: row.id, stepId: s.id, stepType: REGUA_TEMPLATE_STEP, status: "SUCCESS" },
        orderBy: { executedAt: "desc" },
        select: { executedAt: true, dealId: true },
      }),
    ),
  );
  const dealIds = [...new Set(logs.map((l) => l?.dealId).filter((d): d is string => Boolean(d)))];
  const deals = dealIds.length
    ? await prisma.deal.findMany({ where: { organizationId: orgId, id: { in: dealIds } }, select: { id: true, number: true } })
    : [];
  const numberById = new Map(deals.map((d) => [d.id, d.number]));

  const rotas = tplSteps.map((s, i): ReguaUnicaRotaResumo => {
    const chave = chaveOf(s)!;
    const route = routeFor(routes, chave);
    const branch = condicao ? branchFor(row.steps, chave) : undefined;
    const sum = summarizeStep(s);
    const log = logs[i];
    return {
      chave,
      tagName: condicao ? String(branch?.rules[0]?.value ?? branch?.label ?? "") : (route?.tagName ?? ""),
      ligada: condicao
        ? branch?.nextStepId === s.id
        : Boolean(route?.nextStepId && route.nextStepId === s.id),
      stepId: s.id,
      templateName: sum.templateName ?? null,
      languageCode: sum.languageCode ?? null,
      components: sum.components ?? [],
      channelId: sum.channelId ?? null,
      channelScope: sum.channelScope ?? null,
      channelIds: sum.channelIds ?? [],
      ultimoEnvio: log
        ? {
            executedAt: new Date(log.executedAt).toISOString(),
            dealId: log.dealId ?? null,
            dealNumber: log.dealId ? (numberById.get(log.dealId) ?? null) : null,
          }
        : null,
    };
  });

  return {
    automationId: row.id,
    number: row.number,
    nome: row.name,
    ativa: row.active,
    formatoUnica: isUnicaShape(row),
    formato: condicao ? "condicao" : "tagRoutes",
    gatilho: condicao ? { tagName: str(asObject(row.triggerConfig).tagName) } : null,
    rotas,
    atualizadaEm: new Date(row.updatedAt).toISOString(),
  };
}

// ── Estado de uma rota ───────────────────────────────────────────────────

export type ReguaRotaEstadoResult = {
  chave: string;
  ligada: boolean;
  mudou: boolean;
  automacaoAtiva: boolean;
};

/**
 * Deixa UMA rota no estado pedido (define, não inverte). Ligar numa
 * automação desativada também a ativa (valida gatilho e canal); desligar a
 * última rota ligada desativa a automação. Escrita condicional em
 * `updatedAt` (+ `active`): com duas chamadas simultâneas, uma escreve e a
 * outra devolve `mudou: false` com o estado atual.
 */
export async function setReguaRotaLigada(
  orgId: string,
  idOrNumber: string,
  chave: string,
  ligada: boolean,
): Promise<ReguaRotaEstadoResult> {
  const row = await findReguaAutomation(orgId, idOrNumber);
  if (!row) throw new ReguaError("NOT_FOUND", 404);
  if (!isUnicaShape(row)) throw new ReguaError("FORMATO_NAO_UNICA", 409);

  const step = row.steps.find((s) => chaveOf(s) === chave);
  const cfg = asObject(row.triggerConfig);
  const routeId = reguaRouteId(chave);
  const condicao = isCondicaoShape(row);

  let triggerConfig = row.triggerConfig as Prisma.InputJsonValue;
  let stepsData: { steps: ReguaStep[] } | null = null;
  let current: boolean;
  let othersOn: boolean;

  if (condicao) {
    const cond = conditionStepOf(row.steps);
    const rawCfg = asObject(cond?.config);
    const rawBranches = Array.isArray(rawCfg.branches) ? (rawCfg.branches as unknown[]) : [];
    const idx = rawBranches.findIndex((b) => str(asObject(b).id) === routeId);
    if (!cond || !step || idx < 0) throw new ReguaError("ROTA_NAO_ENCONTRADA", 404, { chave });

    current = str(asObject(rawBranches[idx]).nextStepId) === step.id;
    if (current === ligada) return { chave, ligada, mudou: false, automacaoAtiva: row.active };

    const finish = row.steps.find((s) => s.type === REGUA_FINISH_STEP);
    const finishId = str(rawCfg.elseStepId) || finish?.id;
    if (!finishId) throw new ReguaError("ROTA_NAO_ENCONTRADA", 404, { chave });

    const newBranches = rawBranches.map((b, i) =>
      i === idx ? { ...asObject(b), nextStepId: ligada ? step.id : finishId } : b,
    );
    const newCond = { ...rawCfg, branches: newBranches };
    othersOn = rawBranches.some((b, i) => {
      if (i === idx) return false;
      const target = str(asObject(b).nextStepId);
      return row.steps.some((s) => chaveOf(s) !== null && s.id === target);
    });
    stepsData = {
      steps: row.steps.map((s) => ({
        id: s.id,
        type: s.type,
        config: (s.id === cond.id ? newCond : s.config) as Prisma.InputJsonValue,
      })),
    };
  } else {
    const rawRoutes = Array.isArray(cfg.tagRoutes) ? (cfg.tagRoutes as unknown[]) : [];
    const rawIdx = rawRoutes.findIndex((r) => str(asObject(r).id) === routeId);
    if (!step || rawIdx < 0) throw new ReguaError("ROTA_NAO_ENCONTRADA", 404, { chave });

    current = Boolean(routeFor(readTagRoutes(row.triggerConfig), chave)?.nextStepId);
    if (current === ligada) return { chave, ligada, mudou: false, automacaoAtiva: row.active };

    const newRoutes = rawRoutes.map((r, i) => {
      if (i !== rawIdx) return r;
      const { nextStepId: _drop, ...rest } = asObject(r);
      return ligada ? { ...rest, nextStepId: step.id } : rest;
    });
    triggerConfig = { ...cfg, tagRoutes: newRoutes } as Prisma.InputJsonValue;
    othersOn = readTagRoutes(triggerConfig).some((r) => r.id !== routeId && r.nextStepId);
  }
  const ativa = ligada ? true : row.active && othersOn;

  if (ligada && !row.active) {
    if (!validateAutomationTriggerConfig(row.triggerType, triggerConfig)) {
      throw new ReguaError("INVALID_TRIGGER_CONFIG", 400);
    }
    await assertUnicaChannels(orgId, { triggerType: row.triggerType, triggerConfig, steps: row.steps });
  }

  // Escrita condicional em `updatedAt` (+ `active`). No formato condição o
  // ramo mora na config do passo `condition` (tabela própria): grava junto,
  // na mesma transação, só se a condicional da automação passou.
  const gravou = await prisma.$transaction(async (tx) => {
    const res = await tx.automation.updateMany({
      where: { id: row.id, organizationId: orgId, active: row.active, updatedAt: row.updatedAt },
      data: { triggerConfig, active: ativa },
    });
    if (res.count === 0) return false;
    if (stepsData) {
      const cond = conditionStepOf(stepsData.steps as StepRef[])!;
      await tx.automationStep.updateMany({
        where: { id: cond.id, automationId: row.id, organizationId: orgId },
        data: { config: cond.config as Prisma.InputJsonValue },
      });
    }
    return true;
  });
  if (!gravou) {
    const fresh = await findReguaAutomation(orgId, row.id);
    if (!fresh) throw new ReguaError("NOT_FOUND", 404);
    const now = rotaLigada(fresh, chave, step!.id);
    return { chave, ligada: now, mudou: false, automacaoAtiva: fresh.active };
  }

  const versionNumber = await saveAutomationVersion(row.id, { before: row, source: REGUA_AUDIT_SOURCE });
  const actor = getActorContext();
  await logAudit({
    entity: "automation",
    action: "update",
    entityId: row.id,
    organizationId: orgId,
    before: { active: row.active, rota: { chave, ligada: current } },
    after: { active: ativa, rota: { chave, ligada } },
    metadata: {
      field: "reguaRota",
      ...(versionNumber ? { versionNumber } : {}),
      chave,
      source: REGUA_AUDIT_SOURCE,
      ...(actor ? { actorType: actor.type, actorLabel: actor.label } : {}),
    },
  });
  return { chave, ligada, mudou: true, automacaoAtiva: ativa };
}
