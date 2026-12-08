import { formatMetaSendError, type MetaWhatsAppClient } from "./client";
import { isFlowDefinitionButton } from "./is-flow-definition-button";

type GraphRow = Record<string, unknown>;

function extractAfter(raw: unknown): string | undefined {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  const paging = o?.paging as Record<string, unknown> | undefined;
  const cursors = paging?.cursors as Record<string, unknown> | undefined;
  const a = cursors?.after;
  return typeof a === "string" && a.length > 0 ? a : undefined;
}

function templateKey(name: string, language: string): string {
  return `${name}::${language}`;
}

export async function listAllMessageTemplates(
  client: MetaWhatsAppClient,
): Promise<GraphRow[]> {
  const out: GraphRow[] = [];
  let after: string | undefined;
  do {
    const raw = await client.listMessageTemplates({ limit: 500, after });
    const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const data = Array.isArray(o.data) ? (o.data as GraphRow[]) : [];
    out.push(...data);
    after = extractAfter(raw);
  } while (after);
  return out;
}

/**
 * Monta o body de create a partir de uma linha de listagem Graph.
 * Remove id/status/quality — a Meta exige re-aprovação no destino.
 */
export function buildCloneCreatePayload(row: GraphRow): Record<string, unknown> | null {
  const name = typeof row.name === "string" ? row.name.trim() : "";
  const language = typeof row.language === "string" ? row.language.trim() : "";
  const category = typeof row.category === "string" ? row.category.trim().toUpperCase() : "";
  if (!name || !language || !category) return null;
  if (!Array.isArray(row.components)) return null;

  const payload: Record<string, unknown> = {
    name,
    language,
    category,
    components: row.components,
  };

  const pf = typeof row.parameter_format === "string" ? row.parameter_format.trim() : "";
  if (pf && (category === "MARKETING" || category === "UTILITY")) {
    payload.parameter_format = pf;
  }

  return payload;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** IDs de flow referenciados pelos botões FLOW do template (definição Graph). */
export function collectTemplateFlowIds(components: unknown): string[] {
  const out: string[] = [];
  if (!Array.isArray(components)) return out;
  for (const c of components) {
    const comp = asRecord(c);
    if (!comp || String(comp.type ?? "").toUpperCase() !== "BUTTONS") continue;
    for (const b of Array.isArray(comp.buttons) ? comp.buttons : []) {
      const btn = asRecord(b);
      if (!btn || !isFlowDefinitionButton(btn)) continue;
      const id = btn.flow_id != null ? String(btn.flow_id).trim() : "";
      if (id && !out.includes(id)) out.push(id);
    }
  }
  return out;
}

/** Cópia dos components com `flow_id` trocado pelo do destino (`flowIdMap`). */
export function remapTemplateFlowIds(
  components: unknown[],
  flowIdMap: Map<string, string>,
): unknown[] {
  return components.map((c) => {
    const comp = asRecord(c);
    if (!comp || String(comp.type ?? "").toUpperCase() !== "BUTTONS" || !Array.isArray(comp.buttons)) {
      return c;
    }
    return {
      ...comp,
      buttons: comp.buttons.map((b) => {
        const btn = asRecord(b);
        if (!btn || btn.flow_id == null) return b;
        const mapped = flowIdMap.get(String(btn.flow_id).trim());
        if (!mapped) return b;
        // flow_name/flow_json concorrem com flow_id no create — só o id vale.
        const { flow_name: _n, flow_json: _j, ...rest } = btn;
        return { ...rest, flow_id: mapped };
      }),
    };
  });
}

type FlowRow = { id: string; name: string; status: string };

function parseFlowRows(raw: unknown): FlowRow[] {
  const data = Array.isArray(asRecord(raw)?.data) ? (asRecord(raw)!.data as unknown[]) : [];
  return data
    .map((r) => {
      const o = asRecord(r) ?? {};
      return {
        id: typeof o.id === "string" ? o.id.trim() : "",
        name: typeof o.name === "string" ? o.name.trim() : "",
        status: typeof o.status === "string" ? o.status.trim().toUpperCase() : "",
      };
    })
    .filter((f) => f.id);
}

/**
 * Leva os flows dos botões para a WABA de destino. Um template com botão FLOW
 * aponta para o `flow_id` da WABA de origem — no destino a Meta recusa com
 * "O flow associado ao botão não existe" (2388141). Para cada flow:
 *  1. já existe no destino com o mesmo nome e PUBLISHED → reaproveita;
 *  2. existe em DRAFT → publica e reaproveita;
 *  3. senão → cria com o FLOW_JSON da origem e publica.
 * Um mapeamento por execução: N templates do mesmo flow geram 1 cópia.
 */
export function createFlowCloner(source: MetaWhatsAppClient, target: MetaWhatsAppClient) {
  const resolved = new Map<string, Promise<string>>();
  let targetFlows: Promise<FlowRow[]> | null = null;

  const loadTargetFlows = () => {
    targetFlows ??= target.listAllFlows().then(parseFlowRows);
    return targetFlows;
  };

  const cloneOne = async (sourceFlowId: string): Promise<string> => {
    const detail = asRecord(await source.getFlowById(sourceFlowId, "id,name,status,categories")) ?? {};
    const name = typeof detail.name === "string" && detail.name.trim() ? detail.name.trim() : `flow_${sourceFlowId}`;
    const categories = Array.isArray(detail.categories)
      ? detail.categories.filter((c): c is string => typeof c === "string")
      : [];

    const sameName = (await loadTargetFlows()).filter((f) => f.name === name);
    const published = sameName.find((f) => f.status === "PUBLISHED");
    if (published) return published.id;
    const draft = sameName.find((f) => f.status === "DRAFT");
    if (draft) {
      await target.publishFlow(draft.id);
      draft.status = "PUBLISHED";
      return draft.id;
    }

    const flowJson = await source.downloadFlowJson(sourceFlowId);
    const raw = asRecord(
      await target.createFlow({
        name,
        categories: categories.length ? categories : ["OTHER"],
        flow_json: JSON.stringify(flowJson),
        publish: true,
      }),
    ) ?? {};
    const newId = typeof raw.id === "string" ? raw.id.trim() : "";
    if (!newId) throw new Error(`Meta não devolveu o ID do flow "${name}" criado no destino.`);
    const errors = Array.isArray(raw.validation_errors) ? raw.validation_errors : [];
    if (errors.length > 0) {
      const first = asRecord(errors[0]);
      const msg = typeof first?.message === "string" ? first.message : JSON.stringify(errors[0]);
      throw new Error(`flow "${name}" foi criado no destino mas não publicou: ${msg}`);
    }
    (await loadTargetFlows()).push({ id: newId, name, status: "PUBLISHED" });
    return newId;
  };

  return (sourceFlowId: string): Promise<string> => {
    let p = resolved.get(sourceFlowId);
    if (!p) {
      p = cloneOne(sourceFlowId);
      resolved.set(sourceFlowId, p);
    }
    return p;
  };
}

export type CloneMessageTemplatesResult = {
  sourceWabaId: string;
  targetWabaId: string;
  created: Array<{ name: string; language: string; id?: string }>;
  skipped: Array<{ name: string; language: string; reason: string }>;
  failed: Array<{ name: string; language: string; error: string }>;
};

export async function cloneMessageTemplatesBetweenClients(args: {
  source: MetaWhatsAppClient;
  target: MetaWhatsAppClient;
  skipNames?: string[];
}): Promise<CloneMessageTemplatesResult> {
  const skip = new Set(
    (args.skipNames?.length ? args.skipNames : ["hello_world"]).map((n) =>
      n.trim().toLowerCase(),
    ),
  );

  const sourceRows = await listAllMessageTemplates(args.source);
  const targetRows = await listAllMessageTemplates(args.target);
  const existingOnTarget = new Set(
    targetRows
      .map((r) => {
        const name = typeof r.name === "string" ? r.name.trim() : "";
        const language = typeof r.language === "string" ? r.language.trim() : "";
        return name && language ? templateKey(name, language) : "";
      })
      .filter(Boolean),
  );

  const resolveTargetFlow = createFlowCloner(args.source, args.target);

  const created: CloneMessageTemplatesResult["created"] = [];
  const skipped: CloneMessageTemplatesResult["skipped"] = [];
  const failed: CloneMessageTemplatesResult["failed"] = [];

  for (const row of sourceRows) {
    const name = typeof row.name === "string" ? row.name.trim() : "";
    const language = typeof row.language === "string" ? row.language.trim() : "";
    if (!name || !language) {
      skipped.push({ name: name || "?", language: language || "?", reason: "linha sem name/language" });
      continue;
    }
    if (skip.has(name.toLowerCase())) {
      skipped.push({ name, language, reason: "skipNames" });
      continue;
    }
    if (existingOnTarget.has(templateKey(name, language))) {
      skipped.push({ name, language, reason: "já existe no destino (mesmo name+language)" });
      continue;
    }

    const payload = buildCloneCreatePayload(row);
    if (!payload) {
      skipped.push({ name, language, reason: "payload incompleto (category/components)" });
      continue;
    }

    // Botão FLOW: o flow precisa existir na WABA de destino antes do template.
    const flowIds = collectTemplateFlowIds(payload.components);
    if (flowIds.length > 0) {
      const flowIdMap = new Map<string, string>();
      let flowError: string | null = null;
      for (const fid of flowIds) {
        try {
          flowIdMap.set(fid, await resolveTargetFlow(fid));
        } catch (err) {
          flowError = `não foi possível levar o flow ${fid} para o canal de destino: ${formatMetaSendError(err)}`;
          break;
        }
      }
      if (flowError) {
        failed.push({ name, language, error: flowError });
        continue;
      }
      payload.components = remapTemplateFlowIds(payload.components as unknown[], flowIdMap);
    }

    try {
      const raw = await args.target.createMessageTemplate(payload);
      const createdId =
        raw && typeof raw === "object" && typeof (raw as Record<string, unknown>).id === "string"
          ? String((raw as Record<string, unknown>).id)
          : undefined;
      created.push({ name, language, id: createdId });
      existingOnTarget.add(templateKey(name, language));
    } catch (err) {
      failed.push({ name, language, error: formatMetaSendError(err) });
    }
  }

  return {
    sourceWabaId: args.source.wabaId,
    targetWabaId: args.target.wabaId,
    created,
    skipped,
    failed,
  };
}
