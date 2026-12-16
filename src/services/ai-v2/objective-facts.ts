/**
 * Leitura dos fatos do objetivo da missão (resolvedor de fato, lado banco).
 *
 * Lê só o que alguma condição do objetivo pede: sem objetivo, nenhuma
 * consulta nova. O negócio é SEMPRE o da linha da agenda (ou o da conversa),
 * nunca "o mais recente do contato": é isso que liga o fato à inscrição certa.
 * Consultas por `prismaBase` com `organizationId` explícito, como a agenda.
 *
 * Campos e etiquetas não têm data no banco: a idade do fato não é medida
 * aqui. Só `deal_event` tem data (e dá o `completionEventId`).
 * Nunca registra valor: o que sai daqui para o registro são códigos de fonte.
 */

import type { V2AgentConfig, V2BusinessHoursSlot, V2Objective } from "@/lib/ai-v2/types";
import { prismaBase } from "@/lib/prisma-base";
import { getLogger } from "@/lib/logger";
import {
  deadlinePassed,
  objectiveRefs,
  resolveObjective,
  type FactContext,
  type FactResolution,
  type FactSnapshot,
} from "./objective";

const log = getLogger("ai-v2.objective");

const db = prismaBase as unknown as {
  $queryRawUnsafe: <T = unknown>(q: string, ...v: unknown[]) => Promise<T>;
};

/** Colunas embutidas legíveis; qualquer outra chave é id de campo personalizado. */
const DEAL_BUILTIN: Record<string, string> = {
  status: `d."status"::text`,
  value: `d."value"::text`,
  expectedClose: `d."expectedClose"::text`,
  lostReason: `d."lostReason"`,
};
const CONTACT_BUILTIN: Record<string, string> = {
  email: `c."email"`,
  phone: `c."phone"`,
  name: `c."name"`,
};

export function findObjective(config: Pick<V2AgentConfig, "objectives">, id: string | null | undefined): V2Objective | null {
  if (!id) return null;
  return (config.objectives ?? []).find((o) => o.id === id) ?? null;
}

/** Horário próprio do objetivo (vazio: vale `autoSend.sendWindow`). Só entram faixas válidas. */
export function objectiveSendWindow(config: Pick<V2AgentConfig, "objectives" | "autoSend">, objectiveId: string | null | undefined): V2BusinessHoursSlot[] | undefined {
  const own = (config.objectives ?? []).find((o) => o.id === objectiveId)?.followupCondition.sendWindow;
  const valid = (own ?? []).filter((slot) => Number.isInteger(slot.day) && slot.day >= 0 && slot.day <= 6 && !!slot.start && !!slot.end);
  return valid.length > 0 ? valid : config.autoSend?.sendWindow;
}

export async function loadFactSnapshot(args: {
  organizationId: string;
  conversationId: string;
  contactId: string;
  dealId: string | null;
  objective: V2Objective;
}): Promise<FactSnapshot> {
  const { organizationId, conversationId, contactId, dealId, objective } = args;
  const refs = objectiveRefs(objective);
  const need = new Set(refs.map((r) => r.source));
  const snap: FactSnapshot = { dealId, readErrors: [] };
  const fail = (source: string, err: unknown) => {
    snap.readErrors.push(source);
    log.warn({ conv: conversationId, source, err: err instanceof Error ? err.message : String(err) }, "[ai-v2 objetivo] leitura do fato falhou");
  };

  const dealKeys = refs.filter((r): r is Extract<typeof r, { source: "deal_field" }> => r.source === "deal_field").map((r) => r.key);
  const needsDeal = need.has("deal_field") || need.has("deal_stage") || need.has("deal_tag") || need.has("deal_event");
  if (needsDeal) {
    if (!dealId) {
      snap.deal = null;
    } else {
      try {
        const builtinKeys = [...new Set(dealKeys.filter((k) => DEAL_BUILTIN[k]))];
        const cols = builtinKeys.map((k, i) => `${DEAL_BUILTIN[k]} AS "f${i}"`).join(", ");
        // raw-sql-revisado: leitura por id do negócio da linha da agenda + organizationId explícito; colunas de uma lista fixa; sem dado pessoal no retorno usado (só comparado).
        const [row] = await db.$queryRawUnsafe<Array<Record<string, string | null>>>(
          `SELECT d."status"::text AS "status", d."stageId" AS "stageId"${cols ? `, ${cols}` : ""}
             FROM "deals" d WHERE d."id" = $1 AND d."organizationId" = $2`,
          dealId,
          organizationId,
        );
        if (!row) {
          snap.deal = null;
        } else {
          const fields: Record<string, string | null> = {};
          builtinKeys.forEach((k, i) => { fields[k] = row[`f${i}`] ?? null; });
          const customKeys = [...new Set(dealKeys.filter((k) => !DEAL_BUILTIN[k]))];
          if (customKeys.length > 0) {
            // raw-sql-revisado: valores dos campos personalizados pedidos pelo objetivo, do negócio da linha, com organizationId explícito.
            const values = await db.$queryRawUnsafe<Array<{ customFieldId: string; value: string | null }>>(
              `SELECT "customFieldId", "value" FROM "deal_custom_field_values"
                WHERE "dealId" = $1 AND "organizationId" = $2 AND "customFieldId" = ANY($3::text[])`,
              dealId,
              organizationId,
              customKeys,
            );
            for (const k of customKeys) fields[k] = values.find((v) => v.customFieldId === k)?.value ?? null;
          }
          snap.deal = { status: row.status ?? null, stageId: row.stageId ?? null, fields };
        }
      } catch (err) {
        // Sem a leitura do negócio, o motivo é erro de leitura (não "sem negócio").
        for (const src of ["deal_field", "deal_stage", "deal_tag", "deal_event"] as const) if (need.has(src)) fail(src, err);
        snap.deal = null;
      }
    }
  }

  if (need.has("deal_tag") && dealId && snap.deal) {
    try {
      // raw-sql-revisado: etiquetas do negócio da linha (nome e id), com organizationId da etiqueta; sem dado pessoal.
      const rows = await db.$queryRawUnsafe<Array<{ id: string; name: string }>>(
        `SELECT t."id", t."name" FROM "tags_on_deals" td JOIN "tags" t ON t."id" = td."tagId"
          WHERE td."dealId" = $1 AND t."organizationId" = $2`,
        dealId,
        organizationId,
      );
      snap.dealTags = rows.flatMap((r) => [r.name, r.id]);
    } catch (err) {
      fail("deal_tag", err);
    }
  }

  if (need.has("deal_event") && dealId && snap.deal) {
    try {
      const types = [...new Set(refs.filter((r) => r.source === "deal_event").map((r) => (r as { eventType: string }).eventType))];
      // raw-sql-revisado: eventos do negócio da linha, só tipos pedidos; devolve id, tipo, data e as CHAVES de meta (nunca os valores).
      const rows = await db.$queryRawUnsafe<Array<{ id: string; type: string; createdAt: Date; metaKeys: string[] | null }>>(
        `SELECT e."id", e."type", e."createdAt",
                CASE WHEN jsonb_typeof(e."meta") = 'object' THEN ARRAY(SELECT jsonb_object_keys(e."meta")) ELSE ARRAY[]::text[] END AS "metaKeys"
           FROM "deal_events" e
          WHERE e."dealId" = $1 AND e."organizationId" = $2 AND e."type" = ANY($3::text[])
          ORDER BY e."createdAt" DESC LIMIT 50`,
        dealId,
        organizationId,
        types,
      );
      snap.dealEvents = rows.map((r) => ({ id: r.id, type: r.type, createdAt: new Date(r.createdAt), metaKeys: r.metaKeys ?? [] }));
    } catch (err) {
      fail("deal_event", err);
    }
  }

  if (need.has("contact_field") || need.has("contact_tag")) {
    try {
      const contactKeys = refs.filter((r): r is Extract<typeof r, { source: "contact_field" }> => r.source === "contact_field").map((r) => r.key);
      const fields: Record<string, string | null> = {};
      const builtinKeys = [...new Set(contactKeys.filter((k) => CONTACT_BUILTIN[k]))];
      if (builtinKeys.length > 0) {
        const cols = builtinKeys.map((k, i) => `${CONTACT_BUILTIN[k]} AS "f${i}"`).join(", ");
        // raw-sql-revisado: colunas de contato de uma lista fixa, pelo contactId da linha + organizationId explícito; só comparadas, nunca registradas.
        const [row] = await db.$queryRawUnsafe<Array<Record<string, string | null>>>(
          `SELECT ${cols} FROM "contacts" c WHERE c."id" = $1 AND c."organizationId" = $2`,
          contactId,
          organizationId,
        );
        builtinKeys.forEach((k, i) => { fields[k] = row?.[`f${i}`] ?? null; });
      }
      const customKeys = [...new Set(contactKeys.filter((k) => !CONTACT_BUILTIN[k]))];
      if (customKeys.length > 0) {
        // raw-sql-revisado: valores dos campos personalizados do contato pedidos pelo objetivo, com organizationId explícito.
        const values = await db.$queryRawUnsafe<Array<{ customFieldId: string; value: string | null }>>(
          `SELECT "customFieldId", "value" FROM "contact_custom_field_values"
            WHERE "contactId" = $1 AND "organizationId" = $2 AND "customFieldId" = ANY($3::text[])`,
          contactId,
          organizationId,
          customKeys,
        );
        for (const k of customKeys) fields[k] = values.find((v) => v.customFieldId === k)?.value ?? null;
      }
      let tags: string[] = [];
      if (need.has("contact_tag")) {
        // raw-sql-revisado: etiquetas do contato da linha (nome e id), com organizationId da etiqueta; sem dado pessoal.
        const rows = await db.$queryRawUnsafe<Array<{ id: string; name: string }>>(
          `SELECT t."id", t."name" FROM "tags_on_contacts" tc JOIN "tags" t ON t."id" = tc."tagId"
            WHERE tc."contactId" = $1 AND t."organizationId" = $2`,
          contactId,
          organizationId,
        );
        tags = rows.flatMap((r) => [r.name, r.id]);
      }
      snap.contact = { fields, tags };
    } catch (err) {
      fail("contact_field", err);
      if (need.has("contact_tag")) snap.readErrors.push("contact_tag");
    }
  }

  if (need.has("collected_variable")) {
    try {
      const keys = [...new Set(refs.filter((r) => r.source === "collected_variable").map((r) => (r as { key: string }).key))];
      // raw-sql-revisado: variáveis coletadas da própria conversa (id da linha); só as chaves pedidas são mantidas.
      const [row] = await db.$queryRawUnsafe<Array<{ collected: Record<string, unknown> | null }>>(
        `SELECT "collectedVariables" AS "collected" FROM "ai_simple_conversation_states" WHERE "conversationId" = $1 AND "organizationId" = $2`,
        conversationId,
        organizationId,
      );
      const all = row?.collected && typeof row.collected === "object" ? row.collected : {};
      snap.collected = Object.fromEntries(keys.map((k) => [k, (all as Record<string, unknown>)[k]]));
    } catch (err) {
      fail("collected_variable", err);
    }
  }
  return snap;
}

export type ObjectiveFactResult = {
  fact: FactResolution;
  snapshot: FactSnapshot;
  deadlinePassed: boolean | null;
};

/** Lê e resolve o objetivo para uma conversa (e o negócio dela). */
export async function resolveObjectiveFact(args: {
  organizationId: string;
  conversationId: string;
  contactId: string;
  dealId: string | null;
  objective: V2Objective;
  anchorAt: Date | null;
  rowCreatedAt: Date | null;
  now: Date;
  timeZone: string;
}): Promise<ObjectiveFactResult> {
  const snapshot = await loadFactSnapshot(args);
  const ctx: FactContext = { anchorAt: args.anchorAt, rowCreatedAt: args.rowCreatedAt, now: args.now, timeZone: args.timeZone };
  return {
    snapshot,
    fact: resolveObjective(args.objective, snapshot, ctx),
    deadlinePassed: deadlinePassed(args.objective, snapshot, ctx),
  };
}
