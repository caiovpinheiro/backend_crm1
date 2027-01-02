import { randomBytes } from "crypto";

import { ensureWhatsappFlowHiddenAtColumn } from "@/lib/meta-whatsapp/ensure-hidden-at";
import { prisma } from "@/lib/prisma";
import {
  buildWaFlowJsonString,
  WA_FLOW_JSON_VERSION,
  type CrmFlowScreenInput,
} from "@/lib/meta-whatsapp/build-static-wa-flow-json";
import { isMetaGraphError, type MetaWhatsAppClient } from "@/lib/meta-whatsapp/client";
import {
  cleanFlowFieldLabel,
  normalizeFlowMatchKey,
} from "@/lib/meta-whatsapp/parse-flow-response";
import { parseWaFlowJsonToCrmScreens } from "@/lib/meta-whatsapp/parse-wa-flow-json";
import { coerceOrgBool, getOrgSetting, getOrgSettingFor } from "@/lib/org-settings";

/**
 * Chave por organização: formulário em rascunho na Meta (DRAFT com
 * `metaFlowId`) pode ser escolhido e enviado (agente, envio manual,
 * automação) com `mode: "draft"` na mensagem interativa. Serve para conta de
 * teste da Meta, que não publica formulário. Ausente ou "false" = só
 * publicados, como sempre.
 */
export const FLOW_DRAFT_SEND_KEY = "whatsapp.flows.allowDraftSend";

/** Lê a chave; org explícita em worker/webhook, senão a do contexto. Erro = desligada. */
export async function flowDraftSendAllowed(organizationId?: string | null): Promise<boolean> {
  try {
    const raw = organizationId
      ? await getOrgSettingFor(organizationId, FLOW_DRAFT_SEND_KEY)
      : await getOrgSetting(FLOW_DRAFT_SEND_KEY);
    return coerceOrgBool(raw, false);
  } catch {
    return false;
  }
}

/** Filtro de status do que pode ser enviado: publicado, e rascunho na Meta se a chave permite. */
export function flowSendableStatusWhere(allowDraft: boolean) {
  return allowDraft
    ? { OR: [{ status: "PUBLISHED" as const }, { status: "DRAFT" as const, metaFlowId: { not: null } }] }
    : { status: "PUBLISHED" as const };
}

/** Gera 8 chars base64url (6 bytes de entropia = 48 bits). */
function generateShortId(): string {
  return randomBytes(6).toString("base64url");
}

export type FlowDefinitionInputScreen = {
  title: string;
  sortOrder?: number;
  fields: {
    fieldKey: string;
    label: string;
    fieldType?: string;
    options?: string[];
    required?: boolean;
    sortOrder?: number;
    mapping?: {
      targetKind: "CONTACT_NATIVE" | "DEAL_NATIVE" | "CUSTOM_FIELD";
      nativeKey?: string | null;
      customFieldId?: string | null;
    } | null;
  }[];
};

function normalizeFieldOptions(options?: unknown): string[] {
  if (typeof options === "string") {
    return options.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  }
  if (!Array.isArray(options)) return [];
  return options
    .flatMap((o) => (typeof o === "string" ? o.split(/\r?\n/) : []))
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Campos do negócio (deal) disponíveis para mapeamento no editor de Flow. */
export async function listLeadMappingFields() {
  const customFields = await prisma.customField.findMany({
    where: { entity: "deal" },
    orderBy: { label: "asc" },
    select: { id: true, name: true, label: true, type: true },
  });
  return {
    nativeFields: [
      { key: "title", label: "Título do negócio" },
      { key: "value", label: "Valor do negócio" },
      { key: "expectedClose", label: "Previsão de fechamento" },
    ],
    customFields,
  };
}

function isAllowedMappingTarget(
  m: FlowDefinitionInputScreen["fields"][number]["mapping"],
): m is NonNullable<FlowDefinitionInputScreen["fields"][number]["mapping"]> {
  return (
    !!m &&
    (m.targetKind === "CONTACT_NATIVE" ||
      m.targetKind === "DEAL_NATIVE" ||
      m.targetKind === "CUSTOM_FIELD")
  );
}

export type FlowDefinitionUpsertInput = {
  name: string;
  flowCategory?: string;
  screens: FlowDefinitionInputScreen[];
};

export async function listFlowDefinitions() {
  await ensureWhatsappFlowHiddenAtColumn();
  return prisma.whatsappFlowDefinition.findMany({
    orderBy: { updatedAt: "desc" },
    select: {
      id: true,
      shortId: true,
      name: true,
      status: true,
      metaFlowId: true,
      flowCategory: true,
      publishedAt: true,
      hiddenAt: true,
      updatedAt: true,
    },
  });
}

/**
 * Flows publicados com `metaFlowId` — catálogo do node, do `/` e do agente.
 * Com `whatsapp.flows.allowDraftSend` ligada, entram também os rascunhos que
 * já estão na Meta (`status: "DRAFT"`, enviados com `mode: "draft"`).
 * `hiddenAt` preenchido sai da lista. `includeHidden` só para resolver um
 * flow que a configuração já escolheu (o envio não depende desta lista).
 */
export async function listPublishedFlowDefinitions(opts?: { includeHidden?: boolean }) {
  await ensureWhatsappFlowHiddenAtColumn();
  const allowDraft = await flowDraftSendAllowed();
  const rows = await prisma.whatsappFlowDefinition.findMany({
    where: {
      ...flowSendableStatusWhere(allowDraft),
      ...(opts?.includeHidden ? {} : { hiddenAt: null }),
    },
    orderBy: { name: "asc" },
    select: {
      id: true,
      shortId: true,
      name: true,
      metaFlowId: true,
      publishedAt: true,
      status: true,
    },
  });
  return rows.filter((r) => Boolean(r.metaFlowId?.trim()));
}

/** Oculta ou reexibe no seletor. Não apaga na Meta nem no CRM. */
export async function setFlowDefinitionHidden(id: string, hidden: boolean): Promise<void> {
  await ensureWhatsappFlowHiddenAtColumn();
  const existing = await prisma.whatsappFlowDefinition.findFirst({
    where: { id },
    select: { id: true },
  });
  if (!existing) throw new Error("Flow não encontrado.");
  await prisma.whatsappFlowDefinition.update({
    where: { id: existing.id },
    data: { hiddenAt: hidden ? new Date() : null },
  });
}

/**
 * Resolve um flow pronto para envio de sessão (`interactive.type=flow`).
 * Publicado: `mode` ausente (como sempre). Rascunho na Meta, só com
 * `whatsapp.flows.allowDraftSend` ligada: `mode: "draft"` — quem envia
 * repassa ao `sendInteractiveFlow`.
 */
export async function getPublishedFlowForSend(idOrShortId: string): Promise<{
  id: string;
  name: string;
  metaFlowId: string;
  mode?: "draft";
} | null> {
  const allowDraft = await flowDraftSendAllowed();
  const flow = await prisma.whatsappFlowDefinition.findFirst({
    where: {
      AND: [{ OR: [{ id: idOrShortId }, { shortId: idOrShortId }] }, flowSendableStatusWhere(allowDraft)],
    },
    select: { id: true, name: true, metaFlowId: true, status: true },
  });
  const metaFlowId = flow?.metaFlowId?.trim() || "";
  if (!flow || !metaFlowId) return null;
  return {
    id: flow.id,
    name: flow.name,
    metaFlowId,
    ...(flow.status === "DRAFT" ? { mode: "draft" as const } : {}),
  };
}

/**
 * Resolve um flow pelo CUID (`id`) ou pelo `shortId` de 8 chars.
 * Aceita ambos para compatibilidade com registros legados sem shortId.
 */
export async function getFlowDefinitionById(idOrShortId: string) {
  return prisma.whatsappFlowDefinition.findFirst({
    where: { OR: [{ id: idOrShortId }, { shortId: idOrShortId }] },
    include: {
      screens: {
        orderBy: { sortOrder: "asc" },
        include: {
          fields: {
            orderBy: { sortOrder: "asc" },
            include: { mapping: true },
          },
        },
      },
    },
  });
}

export async function createFlowDefinitionDraft(
  orgId: string,
  input: FlowDefinitionUpsertInput,
): Promise<{ id: string }> {
  const name = input.name.trim();
  if (!name) throw new Error("Nome do flow é obrigatório.");
  const screensIn = input.screens?.length
    ? input.screens
    : [{ title: "Tela 1", fields: [] as FlowDefinitionInputScreen["fields"] }];

  const created = await prisma.$transaction(async (tx) => {
    const flow = await tx.whatsappFlowDefinition.create({
      data: {
        organizationId: orgId,
        name,
        shortId: generateShortId(),
        status: "DRAFT",
        flowCategory: (input.flowCategory ?? "LEAD_GENERATION").trim() || "LEAD_GENERATION",
      },
    });

    let order = 0;
    for (const sc of screensIn) {
      const screen = await tx.whatsappFlowScreen.create({
        data: {
          flowId: flow.id,
          sortOrder: sc.sortOrder ?? order,
          title: sc.title.trim() || `Tela ${order + 1}`,
        },
      });
      let fOrder = 0;
      for (const f of sc.fields ?? []) {
        const field = await tx.whatsappFlowField.create({
          data: {
            screenId: screen.id,
            fieldKey: f.fieldKey.trim(),
            label: f.label.trim(),
            fieldType: (f.fieldType ?? "TEXT").trim(),
            options: normalizeFieldOptions(f.options),
            required: Boolean(f.required),
            sortOrder: f.sortOrder ?? fOrder,
          },
        });
        const m = f.mapping;
        if (isAllowedMappingTarget(m)) {
          await tx.whatsappFlowFieldMapping.create({
            data: {
              fieldId: field.id,
              targetKind: m.targetKind,
              nativeKey: m.nativeKey?.trim() || null,
              customFieldId: m.customFieldId?.trim() || null,
            },
          });
        }
        fOrder += 1;
      }
      order += 1;
    }

    return flow;
  });

  return { id: created.shortId ?? created.id };
}

/**
 * Atualiza apenas os mappings de um flow já publicado na Meta.
 * Estrutura do formulário (telas/campos) não é alterada — não exige republicação.
 */
export async function updatePublishedFlowMappings(
  id: string,
  input: FlowDefinitionUpsertInput,
): Promise<void> {
  const existing = await prisma.whatsappFlowDefinition.findFirst({
    where: { id },
    include: {
      screens: {
        include: {
          fields: { include: { mapping: true } },
        },
      },
    },
  });
  if (!existing) throw new Error("Flow não encontrado.");
  if (existing.status !== "PUBLISHED") {
    throw new Error("Mapeamento editável só em flows publicados. Use o editor de rascunho.");
  }

  const fieldByKey = new Map<string, { fieldId: string }>();
  for (const sc of existing.screens) {
    for (const f of sc.fields) {
      fieldByKey.set(f.fieldKey.trim(), { fieldId: f.id });
    }
  }

  const incomingMappings = new Map<
    string,
    FlowDefinitionInputScreen["fields"][number]["mapping"]
  >();
  for (const sc of input.screens ?? []) {
    for (const f of sc.fields ?? []) {
      const key = f.fieldKey.trim();
      if (key) incomingMappings.set(key, f.mapping ?? null);
    }
  }

  await prisma.$transaction(async (tx) => {
    for (const [fieldKey, mapping] of incomingMappings) {
      const row = fieldByKey.get(fieldKey);
      if (!row) continue;

      if (
        isAllowedMappingTarget(mapping)
      ) {
        await tx.whatsappFlowFieldMapping.upsert({
          where: { fieldId: row.fieldId },
          create: {
            fieldId: row.fieldId,
            targetKind: mapping.targetKind,
            nativeKey: mapping.nativeKey?.trim() || null,
            customFieldId: mapping.customFieldId?.trim() || null,
          },
          update: {
            targetKind: mapping.targetKind,
            nativeKey: mapping.nativeKey?.trim() || null,
            customFieldId: mapping.customFieldId?.trim() || null,
          },
        });
      } else {
        await tx.whatsappFlowFieldMapping.deleteMany({ where: { fieldId: row.fieldId } });
      }
    }
  });
}

/** Assinatura do que vai para o FLOW_JSON (telas e campos, na ordem); mapeamento fica fora. */
export function flowStructureSignature(
  screens: Array<{
    title?: string | null;
    fields?: Array<{
      fieldKey: string;
      label: string;
      fieldType?: string | null;
      required?: boolean | null;
      options?: unknown;
    }>;
  }>,
): string {
  return JSON.stringify(
    screens.map((sc) => [
      (sc.title ?? "").trim(),
      (sc.fields ?? []).map((f) => [
        f.fieldKey.trim(),
        f.label.trim(),
        (f.fieldType ?? "TEXT").trim(),
        Boolean(f.required),
        normalizeFieldOptions(f.options),
      ]),
    ]),
  );
}

export async function replaceFlowDefinitionDraft(
  id: string,
  input: FlowDefinitionUpsertInput,
): Promise<void> {
  const existing = await prisma.whatsappFlowDefinition.findFirst({ where: { id } });
  if (!existing) throw new Error("Flow não encontrado.");
  if (existing.status !== "DRAFT") {
    throw new Error("Só é possível editar a estrutura do flow em rascunho.");
  }

  // Rascunho já na Meta: estrutura mudada no CRM fica marcada
  // (`metaJsonVersion` nulo) para a próxima publicação subir as telas novas.
  let structureChanged = false;
  if (existing.metaFlowId?.trim()) {
    const current = await prisma.whatsappFlowScreen.findMany({
      where: { flowId: id },
      orderBy: { sortOrder: "asc" },
      include: { fields: { orderBy: { sortOrder: "asc" } } },
    });
    structureChanged = flowStructureSignature(current) !== flowStructureSignature(input.screens ?? []);
  }

  await prisma.$transaction(async (tx) => {
    await tx.whatsappFlowScreen.deleteMany({ where: { flowId: id } });
    await tx.whatsappFlowDefinition.update({
      where: { id },
      data: {
        name: input.name.trim(),
        flowCategory: (input.flowCategory ?? existing.flowCategory).trim() || "LEAD_GENERATION",
        ...(structureChanged ? { metaJsonVersion: null } : {}),
      },
    });

    const screensIn = input.screens?.length
      ? input.screens
      : [{ title: "Tela 1", fields: [] as FlowDefinitionInputScreen["fields"] }];
    let order = 0;
    for (const sc of screensIn) {
      const screen = await tx.whatsappFlowScreen.create({
        data: {
          flowId: id,
          sortOrder: sc.sortOrder ?? order,
          title: sc.title.trim() || `Tela ${order + 1}`,
        },
      });
      let fOrder = 0;
      for (const f of sc.fields ?? []) {
        const field = await tx.whatsappFlowField.create({
          data: {
            screenId: screen.id,
            fieldKey: f.fieldKey.trim(),
            label: f.label.trim(),
            fieldType: (f.fieldType ?? "TEXT").trim(),
            options: normalizeFieldOptions(f.options),
            required: Boolean(f.required),
            sortOrder: f.sortOrder ?? fOrder,
          },
        });
        const m = f.mapping;
        if (isAllowedMappingTarget(m)) {
          await tx.whatsappFlowFieldMapping.create({
            data: {
              fieldId: field.id,
              targetKind: m.targetKind,
              nativeKey: m.nativeKey?.trim() || null,
              customFieldId: m.customFieldId?.trim() || null,
            },
          });
        }
        fOrder += 1;
      }
      order += 1;
    }
  });
}

export async function deleteFlowDefinitionDraft(id: string, metaClient: MetaWhatsAppClient): Promise<void> {
  const existing = await prisma.whatsappFlowDefinition.findFirst({ where: { id } });
  if (!existing) throw new Error("Flow não encontrado.");
  if (existing.status !== "DRAFT") {
    throw new Error("Só é possível apagar flows em rascunho na Meta.");
  }
  if (existing.metaFlowId?.trim()) {
    try {
      await metaClient.deleteFlow(existing.metaFlowId.trim());
    } catch {
      /* best-effort */
    }
  }
  await prisma.whatsappFlowDefinition.delete({ where: { id } });
}

export type MetaCreateFlowResponse = {
  id?: string;
  success?: boolean;
  validation_errors?: unknown[];
};

/**
 * Prazo total de uma publicação (criar + subir JSON + publicar + conferir).
 * O gateway corta a requisição perto de 60 s (3×20 s já estourava, ver
 * `createFlow`); sobra margem para o banco e a resposta.
 */
export const FLOW_PUBLISH_BUDGET_MS = 50_000;
/** Abaixo disto não vale começar outra chamada à Meta: devolve "tente de novo". */
const FLOW_PUBLISH_MIN_CALL_MS = 4_000;

function publishDeadline(budgetMs: number) {
  const end = Date.now() + budgetMs;
  return {
    /** Tempo para a próxima chamada, limitado a `capMs`; null = não dá tempo. */
    slot(capMs: number): number | null {
      const left = end - Date.now();
      return left < FLOW_PUBLISH_MIN_CALL_MS ? null : Math.min(capMs, left);
    },
  };
}
type PublishDeadline = ReturnType<typeof publishDeadline>;

function flowPublishError(
  message: string,
  extra: { metaFlowId: string; validationErrors?: unknown[] },
): Error {
  return Object.assign(new Error(message), { validationErrors: [], ...extra });
}

function crmScreensForMeta(full: { screens: Array<{ title: string; fields: Array<{ fieldKey: string; label: string; fieldType: string; required: boolean; options?: unknown }> }> }): CrmFlowScreenInput[] {
  return full.screens.map((s) => ({
    title: s.title,
    fields: s.fields.map((f) => ({
      fieldKey: f.fieldKey,
      label: f.label,
      fieldType: f.fieldType,
      required: f.required,
      options: normalizeFieldOptions(f.options),
    })),
  }));
}

/**
 * Publica o rascunho na Meta em dois passos: cria o flow (sem publicar) e
 * grava o `metaFlowId` na hora, depois publica. Se a publicação falha (Flow
 * JSON com erro, conta de teste que não publica, tempo esgotado…), a
 * definição fica DRAFT com o `metaFlowId` — o id não se perde e, com
 * `whatsapp.flows.allowDraftSend`, o rascunho pode ser enviado.
 *
 * Nova tentativa (rascunho que já tem `metaFlowId`) não cria outro flow:
 * consulta a Meta (já publicado → só marca), sobe as telas atuais do CRM
 * quando a Meta acusa erro no JSON ou a estrutura mudou no CRM depois da
 * criação (`metaJsonVersion` nulo, ver `replaceFlowDefinitionDraft`) e
 * publica. Flow corrigido direto na Meta, sem erro e sem mudança no CRM, é
 * publicado como está (não é sobrescrito).
 */
export async function publishFlowDefinition(
  id: string,
  metaClient: MetaWhatsAppClient,
  opts?: { budgetMs?: number },
): Promise<{ metaFlowId: string; validationErrors: unknown[] }> {
  const full = await getFlowDefinitionById(id);
  if (!full) throw new Error("Flow não encontrado.");
  if (full.status !== "DRAFT") {
    throw new Error("Flow já publicado ou arquivado.");
  }
  const deadline = publishDeadline(opts?.budgetMs ?? FLOW_PUBLISH_BUDGET_MS);
  const flowJson = buildWaFlowJsonString({ screens: crmScreensForMeta(full) });

  const existingMetaFlowId = full.metaFlowId?.trim() || null;
  if (existingMetaFlowId) {
    await republishExistingOnMeta({
      id,
      metaFlowId: existingMetaFlowId,
      crmChanged: !full.metaJsonVersion,
      flowJson,
      metaClient,
      deadline,
    });
    return { metaFlowId: existingMetaFlowId, validationErrors: [] };
  }

  const categories = [full.flowCategory.trim().toUpperCase() || "LEAD_GENERATION"];
  const baseName = full.name.slice(0, 512);
  const uniqueName = `${baseName} ${full.shortId ?? full.id.slice(-6)}`.trim().slice(0, 512);

  async function createOnMeta(name: string) {
    const timeoutMs = deadline.slot(30_000);
    if (timeoutMs == null) throw new Error("Tempo esgotado antes de criar o Flow na Meta. Tente de novo.");
    return (await metaClient.createFlow(
      { name, categories, flow_json: flowJson, publish: false },
      { timeoutMs },
    )) as MetaCreateFlowResponse;
  }

  let raw: MetaCreateFlowResponse;
  try {
    raw = await createOnMeta(baseName);
  } catch (e) {
    const duplicateName =
      isMetaGraphError(e) &&
      e.code === 100 &&
      /unique|already|exist|nome/i.test(`${e.message} ${e.details ?? ""} ${e.userMsg ?? ""}`);
    if (!duplicateName) throw e;
    raw = await createOnMeta(uniqueName);
  }

  const validationErrors = Array.isArray(raw.validation_errors) ? raw.validation_errors : [];
  const metaFlowId = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : null;

  if (!metaFlowId) {
    const err = new Error(
      validationErrors.length
        ? "A Meta rejeitou o Flow JSON. Veja validation_errors."
        : "Resposta da Meta sem id do Flow.",
    );
    (err as Error & { validationErrors?: unknown[] }).validationErrors = validationErrors;
    throw err;
  }

  // O flow já existe na Meta: grava o id antes de tentar publicar.
  await prisma.whatsappFlowDefinition.update({
    where: { id },
    data: { metaFlowId, metaJsonVersion: WA_FLOW_JSON_VERSION },
  });

  if (validationErrors.length) {
    throw flowPublishError(
      "A Meta criou o Flow em rascunho, mas o Flow JSON tem erros e não pode ser publicado. Corrija e publique de novo. Veja validation_errors.",
      { metaFlowId, validationErrors },
    );
  }

  await publishExistingOnMeta(id, metaFlowId, metaClient, deadline);
  return { metaFlowId, validationErrors };
}

async function readMetaFlowState(
  metaFlowId: string,
  metaClient: MetaWhatsAppClient,
  timeoutMs: number,
): Promise<{ status: string; validationErrors: unknown[] }> {
  const detail = (await metaClient.getFlowById(metaFlowId, "id,status,validation_errors", {
    timeoutMs,
  })) as Record<string, unknown> | null;
  return {
    status: typeof detail?.status === "string" ? detail.status.trim().toUpperCase() : "",
    validationErrors: Array.isArray(detail?.validation_errors) ? detail.validation_errors : [],
  };
}

async function markFlowPublished(id: string): Promise<void> {
  await prisma.whatsappFlowDefinition.update({
    where: { id },
    data: { status: "PUBLISHED", publishedAt: new Date() },
  });
}

/** Nova tentativa de um rascunho que já tem id na Meta. */
async function republishExistingOnMeta(args: {
  id: string;
  metaFlowId: string;
  crmChanged: boolean;
  flowJson: string;
  metaClient: MetaWhatsAppClient;
  deadline: PublishDeadline;
}): Promise<void> {
  const { id, metaFlowId, metaClient, deadline } = args;
  const readMs = deadline.slot(8_000);
  if (readMs == null) throw flowPublishError("Tempo esgotado. Publique de novo.", { metaFlowId });
  let state: { status: string; validationErrors: unknown[] };
  try {
    state = await readMetaFlowState(metaFlowId, metaClient, readMs);
  } catch (e) {
    if (e instanceof Error) Object.assign(e, { metaFlowId });
    throw e;
  }
  if (state.status === "PUBLISHED") {
    await markFlowPublished(id);
    return;
  }
  if (state.status && state.status !== "DRAFT") {
    throw flowPublishError(
      `O Flow está ${state.status} na Meta e não pode ser publicado daqui.`,
      { metaFlowId },
    );
  }

  if (args.crmChanged || state.validationErrors.length > 0) {
    const uploadMs = deadline.slot(20_000);
    if (uploadMs == null) throw flowPublishError("Tempo esgotado. Publique de novo.", { metaFlowId });
    let upload: { validation_errors?: unknown[] };
    try {
      upload = await metaClient.updateFlowJson(metaFlowId, args.flowJson, { timeoutMs: uploadMs });
    } catch (e) {
      if (e instanceof Error) Object.assign(e, { metaFlowId });
      throw e;
    }
    const validationErrors = Array.isArray(upload?.validation_errors) ? upload.validation_errors : [];
    if (validationErrors.length) {
      throw flowPublishError(
        "A Meta recusou as telas atuais do Flow. Corrija e publique de novo. Veja validation_errors.",
        { metaFlowId, validationErrors },
      );
    }
    // As telas do CRM estão na Meta.
    await prisma.whatsappFlowDefinition.update({
      where: { id },
      data: { metaJsonVersion: WA_FLOW_JSON_VERSION },
    });
  }

  await publishExistingOnMeta(id, metaFlowId, metaClient, deadline);
}

/**
 * Publica na Meta um flow que já tem id. Falhou ou esgotou o tempo: confere
 * o status na Meta (a publicação pode ter entrado mesmo sem resposta) e, se
 * já está PUBLISHED, marca. Senão continua DRAFT com o id gravado.
 */
async function publishExistingOnMeta(
  id: string,
  metaFlowId: string,
  metaClient: MetaWhatsAppClient,
  deadline: PublishDeadline,
): Promise<void> {
  const publishMs = deadline.slot(20_000);
  if (publishMs == null) {
    throw flowPublishError(
      "A Meta demorou: o Flow ficou criado em rascunho (id gravado). Publique de novo.",
      { metaFlowId },
    );
  }
  try {
    await metaClient.publishFlow(metaFlowId, { timeoutMs: publishMs });
  } catch (e) {
    const checkMs = deadline.slot(8_000);
    if (checkMs != null) {
      const state = await readMetaFlowState(metaFlowId, metaClient, checkMs).catch(() => null);
      if (state?.status === "PUBLISHED") {
        await markFlowPublished(id);
        return;
      }
    }
    if (e instanceof Error) Object.assign(e, { metaFlowId });
    throw e;
  }
  await markFlowPublished(id);
}

const flowDefinitionInclude = {
  screens: {
    orderBy: { sortOrder: "asc" as const },
    include: {
      fields: {
        orderBy: { sortOrder: "asc" as const },
        include: {
          mapping: {
            include: {
              customField: {
                select: { id: true, name: true, type: true, entity: true },
              },
            },
          },
        },
      },
    },
  },
} as const;

export type ResolvedFlowDefinition = NonNullable<
  Awaited<ReturnType<typeof resolveFlowDefinitionForInbound>>
>;

/**
 * Correlaciona resposta inbound com definição publicada no CRM. Cascata em
 * ordem decrescente de precisão:
 *
 *   1. FK exata: `Message.templateConfigId` → `WhatsAppTemplateConfig.flowId`
 *      Caminho preferido — funciona corretamente quando a org tem múltiplos
 *      templates com Flow. Requer que o envio outbound persista o vínculo
 *      (ver `prisma.message.create(... templateConfigId)` nos call sites de
 *      envio de template).
 *
 *   2. `flowMetaName` (nome do Flow na Meta) → casa com `metaFlowId` ou
 *      `name` do `WhatsappFlowDefinition`. Útil quando a Meta envia o
 *      `nfm_reply.name` (nem sempre vem preenchido).
 *
 *   3. Best-match por field keys — fallback histórico para mensagens
 *      outbound antigas sem `templateConfigId` (pré-migration). Funciona
 *      bem se as `fieldKey` forem distintas entre flows da org.
 *
 * IMPORTANTE: a cascata é "primeiro positivo retorna". Não dá fallback se o
 * passo 1 encontra outbound mas o template não tem `flowId` (cenário
 * configurado errado pelo operador) — registra alerta no log para o
 * applier reportar à UI.
 */
export async function resolveFlowDefinitionForInbound(params: {
  organizationId: string;
  conversationId: string;
  flowMetaName?: string | null;
  flowToken?: string | null;
  responseKeys: string[];
}) {
  // Rascunho enviado com `mode: "draft"` responde pelo mesmo caminho: entra
  // no conjunto quando a chave da org permite enviá-lo.
  const allowDraft = await flowDraftSendAllowed(params.organizationId);
  const published = await prisma.whatsappFlowDefinition.findMany({
    where: { organizationId: params.organizationId, ...flowSendableStatusWhere(allowDraft) },
    include: flowDefinitionInclude,
  });

  if (published.length === 0) return null;

  // O `flowId` do template guarda o METAFLOWID (id da Meta), não o id interno
  // do CRM. Bug histórico: a resolução comparava com `f.id` (cuid) e nunca
  // casava → mesmo com token, tudo caía no match por rótulo (ambíguo quando a
  // org tem flows publicados com rótulos parecidos).
  const byMetaFlowId = (metaFlowId: string | null | undefined) =>
    metaFlowId ? published.find((f) => f.metaFlowId === metaFlowId) ?? null : null;

  // (1) Resolução exata via flow_token persistido no envio outbound.
  const token = params.flowToken?.trim();
  if (token) {
    const outbound = await prisma.message.findFirst({
      where: {
        conversationId: params.conversationId,
        flowToken: token,
        direction: "out",
      },
      orderBy: { createdAt: "desc" },
      select: { templateConfig: { select: { flowId: true } } },
    });
    const linked = byMetaFlowId(outbound?.templateConfig?.flowId);
    if (linked) return linked;
  }

  // (1b) Resolução pelos templates de Flow disparados NESTA conversa. A Meta
  // frequentemente omite o `flow_token` no nfm_reply, mas os templates
  // outbound carregam `templateConfig.flowId` (= metaFlowId). Restringir os
  // candidatos aos flows efetivamente enviados na conversa elimina a
  // ambiguidade entre flows publicados com rótulos parecidos — principal
  // causa de respostas gravadas no flow errado (ou não gravadas).
  const sentOutbound = await prisma.message.findMany({
    where: {
      conversationId: params.conversationId,
      direction: "out",
      templateConfig: { is: { flowId: { not: null } } },
    },
    orderBy: { createdAt: "desc" },
    select: { templateConfig: { select: { flowId: true } } },
  });
  const sentPublished: typeof published = [];
  for (const m of sentOutbound) {
    const f = byMetaFlowId(m.templateConfig?.flowId);
    if (f && !sentPublished.some((x) => x.id === f.id)) sentPublished.push(f);
  }

  // Candidatos: prioriza flows enviados na conversa; senão, todos os publicados.
  const pool = sentPublished.length > 0 ? sentPublished : published;

  // Um único flow com Flow enviado na conversa → resolução determinística.
  if (sentPublished.length === 1) return sentPublished[0];

  // (2) Match por nome enviado pela Meta no payload do nfm_reply.
  const metaName = params.flowMetaName?.trim();
  if (metaName) {
    const byMeta = pool.find(
      (f) => f.metaFlowId === metaName || f.name === metaName,
    );
    if (byMeta) return byMeta;
  }

  // (3) Best-match por campo, restrito ao pool de candidatos. Compara tanto a
  // chave crua quanto o RÓTULO normalizado — as respostas da Meta normalmente
  // vêm com a chave derivada do label, não do `fieldKey` salvo (que tem
  // sufixo hash). Sem normalizar por label, o score dava 0 e caía no
  // primeiro candidato (flow errado), fazendo os campos não casarem.
  const respNorms = params.responseKeys
    .map((k) => normalizeFlowMatchKey(cleanFlowFieldLabel(k)))
    .filter((s) => s.length >= 3);
  if (respNorms.length === 0) return pool[0] ?? null;

  let best: (typeof published)[number] | null = null;
  let bestScore = 0;
  for (const flow of pool) {
    const fieldNorms = flow.screens.flatMap((s) =>
      s.fields.flatMap((f) => [
        normalizeFlowMatchKey(f.label),
        normalizeFlowMatchKey(f.fieldKey),
      ]),
    );
    const score = respNorms.filter((r) =>
      fieldNorms.some((fn) => fn === r || (r.length >= 3 && fn.startsWith(r))),
    ).length;
    if (score > bestScore) {
      bestScore = score;
      best = flow;
    }
  }

  return bestScore > 0 ? best : pool[0] ?? null;
}

export type MetaFlowListItem = {
  id: string;
  name: string;
  status: string;
  categories: string[];
  alreadyImported: boolean;
  crmFlowDefinitionId: string | null;
  /** Canal META_CLOUD_API cuja WABA contém o flow (para importar com o token certo). */
  channelId: string | null;
  channelName: string | null;
  wabaId: string | null;
};

type ParsedMetaFlow = Pick<MetaFlowListItem, "id" | "name" | "status" | "categories">;

export function parseMetaFlowList(raw: unknown): ParsedMetaFlow[] {
  const envelope = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const data = Array.isArray(envelope.data) ? envelope.data : [];
  return data
    .map((item) => {
      const row = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
      const id = typeof row.id === "string" ? row.id.trim() : "";
      const name = typeof row.name === "string" ? row.name.trim() : id;
      const status = typeof row.status === "string" ? row.status.trim() : "UNKNOWN";
      const categories = Array.isArray(row.categories)
        ? row.categories.filter((c): c is string => typeof c === "string")
        : [];
      if (!id) return null;
      return { id, name, status, categories };
    })
    .filter((x): x is ParsedMetaFlow => x !== null);
}

export type MetaFlowSource = {
  channelId: string | null;
  channelName: string | null;
  client: MetaWhatsAppClient;
};

/**
 * Flows existentes nas WABAs (Meta) com flag se já foram importados no CRM.
 *
 * Percorre TODAS as WABAs dos canais Cloud API da org (deduplicadas) e todas
 * as páginas da Graph — antes era só a 1ª página (25) do último canal
 * conectado, e flows do Business Manager sumiam da lista.
 */
export async function listMetaFlowsForImport(
  organizationId: string,
  sources: MetaFlowSource[] | MetaWhatsAppClient,
): Promise<MetaFlowListItem[]> {
  const list: MetaFlowSource[] = Array.isArray(sources)
    ? sources
    : [{ channelId: null, channelName: null, client: sources }];
  const usable = list.filter((s) => s.client.configured);
  if (usable.length === 0) {
    throw new Error("Meta WhatsApp API não configurada para esta organização.");
  }

  const seenWaba = new Set<string>();
  const seenFlow = new Set<string>();
  const parsed: Array<ParsedMetaFlow & { source: MetaFlowSource }> = [];
  let lastError: unknown = null;
  let anyOk = false;
  for (const source of usable) {
    const waba = source.client.wabaId;
    if (waba) {
      if (seenWaba.has(waba)) continue;
      seenWaba.add(waba);
    }
    try {
      const raw = await source.client.listAllFlows();
      anyOk = true;
      for (const f of parseMetaFlowList(raw)) {
        if (seenFlow.has(f.id)) continue;
        seenFlow.add(f.id);
        parsed.push({ ...f, source });
      }
    } catch (e) {
      // Uma WABA com token vencido não deve esconder os flows das outras.
      lastError = e;
    }
  }
  if (!anyOk && lastError) throw lastError;

  const imported = await prisma.whatsappFlowDefinition.findMany({
    where: { organizationId },
    select: { id: true, shortId: true, metaFlowId: true },
  });
  const byMetaId = new Map(
    imported
      .filter((f) => f.metaFlowId?.trim())
      .map((f) => [f.metaFlowId!.trim(), f.shortId ?? f.id] as const),
  );

  return parsed.map(({ source, ...f }) => ({
    ...f,
    alreadyImported: byMetaId.has(f.id),
    crmFlowDefinitionId: byMetaId.get(f.id) ?? null,
    channelId: source.channelId,
    channelName: source.channelName,
    wabaId: source.client.wabaId || null,
  }));
}

/** `flow_id` do primeiro botão FLOW de um template (definição Graph). */
export function extractFlowIdFromTemplateDefinition(template: unknown): string | null {
  const t = template && typeof template === "object" ? (template as Record<string, unknown>) : {};
  const components = Array.isArray(t.components) ? t.components : [];
  for (const c of components) {
    const comp = c && typeof c === "object" ? (c as Record<string, unknown>) : {};
    if (String(comp.type ?? "").toUpperCase() !== "BUTTONS") continue;
    const buttons = Array.isArray(comp.buttons) ? comp.buttons : [];
    for (const b of buttons) {
      const btn = b && typeof b === "object" ? (b as Record<string, unknown>) : {};
      const flowId = btn.flow_id;
      if (flowId != null && String(flowId).trim()) return String(flowId).trim();
    }
  }
  return null;
}

/**
 * Aceita tanto o ID do Flow quanto o ID de um TEMPLATE com botão de Flow
 * (o "Identificação" da tela do template no WhatsApp Manager é do template,
 * não do flow). Devolve o ID do flow, ou `null` se o client não enxerga o ID.
 */
export async function resolveMetaFlowIdFromInput(
  metaClient: MetaWhatsAppClient,
  rawId: string,
): Promise<{ flowId: string; viaTemplate: boolean } | null> {
  const id = rawId.trim();
  if (!id) return null;
  try {
    const detail = (await metaClient.getFlowById(id, "id,name,status")) as Record<string, unknown>;
    if (detail && typeof detail.status === "string") return { flowId: id, viaTemplate: false };
  } catch {
    // não é flow (ou não é desta WABA) — tenta como template abaixo
  }
  try {
    const tpl = await metaClient.getMessageTemplateByGraphId(id);
    const flowId = extractFlowIdFromTemplateDefinition(tpl);
    if (flowId) return { flowId, viaTemplate: true };
    const name =
      tpl && typeof tpl === "object" && typeof (tpl as Record<string, unknown>).name === "string"
        ? String((tpl as Record<string, unknown>).name)
        : id;
    throw new Error(`O template "${name}" não tem botão de Flow — não há o que importar.`);
  } catch (e) {
    if (e instanceof Error && e.message.includes("não tem botão de Flow")) throw e;
    return null;
  }
}

/**
 * Importa um flow já publicado na Meta para o CRM (status PUBLISHED + metaFlowId).
 * Permite configurar mapeamento de respostas sem republicar o formulário.
 */
export async function importFlowFromMeta(
  organizationId: string,
  metaFlowId: string,
  metaClient: MetaWhatsAppClient,
): Promise<{ id: string; created: boolean }> {
  const flowId = metaFlowId.trim();
  if (!flowId) throw new Error("metaFlowId é obrigatório.");

  const existing = await prisma.whatsappFlowDefinition.findFirst({
    where: { organizationId, metaFlowId: flowId },
    select: { id: true, shortId: true },
  });
  if (existing) {
    return { id: existing.shortId ?? existing.id, created: false };
  }

  const detail = (await metaClient.getFlowById(flowId)) as Record<string, unknown>;
  const flowName =
    typeof detail.name === "string" && detail.name.trim()
      ? detail.name.trim()
      : `Flow ${flowId}`;
  const categories = Array.isArray(detail.categories)
    ? detail.categories.filter((c): c is string => typeof c === "string")
    : [];
  const flowCategory = categories[0]?.trim().toUpperCase() || "LEAD_GENERATION";
  const metaStatus =
    typeof detail.status === "string" ? detail.status.trim().toUpperCase() : "PUBLISHED";

  const flowJson = await metaClient.downloadFlowJson(flowId);
  const screens = parseWaFlowJsonToCrmScreens(flowJson);

  const created = await prisma.$transaction(async (tx) => {
    const flow = await tx.whatsappFlowDefinition.create({
      data: {
        organizationId,
        name: flowName.slice(0, 512),
        shortId: generateShortId(),
        status: metaStatus === "DRAFT" ? "DRAFT" : "PUBLISHED",
        flowCategory,
        metaFlowId: flowId,
        publishedAt: metaStatus === "DRAFT" ? null : new Date(),
        metaJsonVersion: WA_FLOW_JSON_VERSION,
      },
    });

    let order = 0;
    for (const sc of screens) {
      const screen = await tx.whatsappFlowScreen.create({
        data: {
          flowId: flow.id,
          sortOrder: order,
          title: sc.title.trim() || `Tela ${order + 1}`,
        },
      });
      let fOrder = 0;
      for (const f of sc.fields) {
        await tx.whatsappFlowField.create({
          data: {
            screenId: screen.id,
            fieldKey: f.fieldKey.trim(),
            label: f.label.trim(),
            fieldType: (f.fieldType ?? "TEXT").trim(),
            options: normalizeFieldOptions(f.options),
            required: Boolean(f.required),
            sortOrder: fOrder,
          },
        });
        fOrder += 1;
      }
      order += 1;
    }

    return flow;
  });

  return { id: created.shortId ?? created.id, created: true };
}

/** Erro de vínculo com status HTTP sugerido (404 sem definição, 409 conflito). */
export class FlowLinkError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409,
  ) {
    super(message);
    this.name = "FlowLinkError";
  }
}

/**
 * Liga um flow que já existe na Meta (rascunho ou publicado) a uma definição
 * do CRM em rascunho que ainda não tem `metaFlowId` — o caso do flow criado
 * na Meta cujo id se perdeu. Grava o `metaFlowId`, segue o status da Meta
 * (DRAFT continua DRAFT; os demais viram PUBLISHED, como na importação) e
 * refaz telas/campos pelo FLOW_JSON da Meta mantendo os mapeamentos por
 * chave ou rótulo (`syncFlowFieldsFromMeta`), para a resposta casar.
 * Mesmo id já ligado a esta definição = sem mudança.
 */
export async function linkFlowDefinitionToMeta(
  organizationId: string,
  definitionIdOrShortId: string,
  metaFlowId: string,
  metaClient: MetaWhatsAppClient,
): Promise<{ id: string; linked: boolean }> {
  const flowId = metaFlowId.trim();
  if (!flowId) throw new FlowLinkError("metaFlowId é obrigatório.", 400);
  const def = await prisma.whatsappFlowDefinition.findFirst({
    where: {
      organizationId,
      OR: [{ id: definitionIdOrShortId }, { shortId: definitionIdOrShortId }],
    },
    select: { id: true, shortId: true, status: true, metaFlowId: true },
  });
  if (!def) throw new FlowLinkError("Formulário não encontrado.", 404);
  const publicId = def.shortId ?? def.id;
  const current = def.metaFlowId?.trim() || null;
  if (current === flowId) return { id: publicId, linked: false };
  if (current) {
    throw new FlowLinkError("Este formulário já está ligado a outro flow da Meta.", 409);
  }
  if (def.status !== "DRAFT") {
    throw new FlowLinkError("Só um formulário em rascunho pode ser ligado a um flow da Meta.", 409);
  }
  const taken = await prisma.whatsappFlowDefinition.findFirst({
    where: { organizationId, metaFlowId: flowId, NOT: { id: def.id } },
    select: { id: true },
  });
  if (taken) {
    throw new FlowLinkError("Este flow da Meta já está ligado a outro formulário.", 409);
  }

  const detail = (await metaClient.getFlowById(flowId, "id,name,status")) as Record<string, unknown>;
  const metaStatus =
    typeof detail?.status === "string" ? detail.status.trim().toUpperCase() : "DRAFT";

  await prisma.whatsappFlowDefinition.update({
    where: { id: def.id },
    data: { metaFlowId: flowId, metaJsonVersion: WA_FLOW_JSON_VERSION },
  });
  try {
    await syncFlowFieldsFromMeta(def.id, metaClient);
  } catch (e) {
    // Sem as telas da Meta a resposta não casa: desfaz o vínculo.
    await prisma.whatsappFlowDefinition
      .update({ where: { id: def.id }, data: { metaFlowId: null } })
      .catch(() => {});
    throw e;
  }
  if (metaStatus !== "DRAFT") {
    await prisma.whatsappFlowDefinition.update({
      where: { id: def.id },
      data: { status: "PUBLISHED", publishedAt: new Date() },
    });
  }
  return { id: publicId, linked: true };
}

/**
 * Rebaixa campos do flow a partir do JSON atual na Meta, preservando mappings por fieldKey.
 */
export async function syncFlowFieldsFromMeta(
  flowDefinitionId: string,
  metaClient: MetaWhatsAppClient,
): Promise<void> {
  const existing = await prisma.whatsappFlowDefinition.findFirst({
    where: { id: flowDefinitionId },
    include: {
      screens: {
        include: {
          fields: { include: { mapping: true } },
        },
      },
    },
  });
  if (!existing) throw new Error("Flow não encontrado.");
  const metaFlowId = existing.metaFlowId?.trim();
  if (!metaFlowId) {
    throw new Error("Este flow não tem metaFlowId — importe da Meta primeiro.");
  }

  const flowJson = await metaClient.downloadFlowJson(metaFlowId);
  const parsedScreens = parseWaFlowJsonToCrmScreens(flowJson);

  const mappingByKey = new Map<
    string,
    FlowDefinitionInputScreen["fields"][number]["mapping"]
  >();
  // Fallback por rótulo: a chave de um campo pode mudar entre versões do
  // parser (ex.: passou a usar a chave do `complete` da última tela).
  const mappingByLabel = new Map<
    string,
    FlowDefinitionInputScreen["fields"][number]["mapping"]
  >();
  for (const sc of existing.screens) {
    for (const f of sc.fields) {
      if (!f.mapping) continue;
      const m = {
        targetKind: f.mapping.targetKind,
        nativeKey: f.mapping.nativeKey,
        customFieldId: f.mapping.customFieldId,
      };
      mappingByKey.set(f.fieldKey.trim(), m);
      const labelKey = f.label.trim().toLowerCase();
      if (labelKey && !mappingByLabel.has(labelKey)) mappingByLabel.set(labelKey, m);
    }
  }

  await prisma.$transaction(async (tx) => {
    await tx.whatsappFlowScreen.deleteMany({ where: { flowId: flowDefinitionId } });

    let order = 0;
    for (const sc of parsedScreens) {
      const screen = await tx.whatsappFlowScreen.create({
        data: {
          flowId: flowDefinitionId,
          sortOrder: order,
          title: sc.title.trim() || `Tela ${order + 1}`,
        },
      });
      let fOrder = 0;
      for (const f of sc.fields) {
        const fieldKey = f.fieldKey.trim();
        const field = await tx.whatsappFlowField.create({
          data: {
            screenId: screen.id,
            fieldKey,
            label: f.label.trim(),
            fieldType: (f.fieldType ?? "TEXT").trim(),
            options: normalizeFieldOptions(f.options),
            required: Boolean(f.required),
            sortOrder: fOrder,
          },
        });
        const m =
          mappingByKey.get(fieldKey) ?? mappingByLabel.get(f.label.trim().toLowerCase());
        if (isAllowedMappingTarget(m)) {
          await tx.whatsappFlowFieldMapping.create({
            data: {
              fieldId: field.id,
              targetKind: m.targetKind,
              nativeKey: m.nativeKey?.trim() || null,
              customFieldId: m.customFieldId?.trim() || null,
            },
          });
        }
        fOrder += 1;
      }
      order += 1;
    }

    // As telas agora são as da Meta: nada pendente para subir.
    await tx.whatsappFlowDefinition.update({
      where: { id: flowDefinitionId },
      data: { updatedAt: new Date(), metaJsonVersion: WA_FLOW_JSON_VERSION },
    });
  });
}
