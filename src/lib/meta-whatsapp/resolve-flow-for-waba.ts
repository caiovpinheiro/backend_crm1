import { getLogger } from "@/lib/logger";
import { isMetaGraphError, type MetaWhatsAppClient } from "./client";
import { createFlowCloner } from "./clone-message-templates";
import { listMetaTemplatesClients } from "./resolve-templates-client";

/**
 * Um flow da Meta pertence a uma única WABA. Quando a org tem números em WABAs
 * diferentes, o `metaFlowId` salvo no CRM só funciona pelo número da WABA de
 * origem — pelos outros a Meta responde 131009 (parâmetro inválido).
 *
 * Aqui traduzimos o ID para a WABA do canal que vai enviar: usa o próprio ID se
 * ele existe lá, senão a cópia com o mesmo nome (publicando se for rascunho),
 * senão copia o flow da WABA de origem e publica.
 */

const log = getLogger("meta-whatsapp");

const CACHE_TTL_MS = 60 * 60 * 1000;
const cache = new Map<string, { at: number; id: string }>();

type FlowListClient = Pick<MetaWhatsAppClient, "wabaId" | "listAllFlows">;

async function wabaHasFlow(client: FlowListClient, flowId: string): Promise<boolean> {
  const res = (await client.listAllFlows()) as { data?: unknown };
  const rows = Array.isArray(res?.data) ? res.data : [];
  return rows.some(
    (r) => !!r && typeof r === "object" && String((r as { id?: unknown }).id ?? "") === flowId,
  );
}

export type ResolveFlowForWabaDeps = {
  listSources?: (organizationId: string) => Promise<MetaWhatsAppClient[]>;
};

async function defaultListSources(organizationId: string): Promise<MetaWhatsAppClient[]> {
  const res = await listMetaTemplatesClients({ organizationId, isSuperAdmin: false });
  return res.ok ? res.sources.map((s) => s.client) : [];
}

export async function resolveFlowIdForClient(
  params: { organizationId: string; metaFlowId: string; target: MetaWhatsAppClient },
  deps: ResolveFlowForWabaDeps = {},
): Promise<string> {
  const { organizationId, metaFlowId, target } = params;
  const targetWaba = target.wabaId;
  if (!metaFlowId || !targetWaba || !target.templatesConfigured) return metaFlowId;

  const key = `${targetWaba}:${metaFlowId}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.id;

  let resolved = metaFlowId;
  try {
    if (!(await wabaHasFlow(target, metaFlowId))) {
      const sources = organizationId
        ? await (deps.listSources ?? defaultListSources)(organizationId)
        : [];
      const seen = new Set<string>([targetWaba]);
      let owner: MetaWhatsAppClient | null = null;
      for (const s of sources) {
        if (!s.wabaId || seen.has(s.wabaId)) continue;
        seen.add(s.wabaId);
        if (await wabaHasFlow(s, metaFlowId)) {
          owner = s;
          break;
        }
      }
      if (!owner) {
        // Não achamos a WABA dona: deixa a Meta responder com o erro original.
        return metaFlowId;
      }
      resolved = await createFlowCloner(owner, target)(metaFlowId);
      log.info("[whatsapp-flow] flow traduzido para a WABA do canal", {
        organizationId,
        sourceFlowId: metaFlowId,
        sourceWabaId: owner.wabaId,
        targetWabaId: targetWaba,
        targetFlowId: resolved,
      });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Não foi possível disponibilizar o flow ${metaFlowId} na conta WhatsApp deste número: ${msg}`,
    );
  }

  cache.set(key, { at: Date.now(), id: resolved });
  return resolved;
}

export function __clearFlowForWabaCache(): void {
  cache.clear();
}

/** Erro da Meta para parâmetro inválido — é o que vem quando o flow não é da WABA do número. */
function isInvalidFlowParamError(err: unknown): boolean {
  return isMetaGraphError(err) && err.code === 131009;
}

/**
 * Envia o flow com o ID salvo no CRM, exatamente como sempre foi. Só se a Meta
 * recusar com 131009 (flow de outra WABA) procura a cópia na WABA do canal e
 * tenta de novo. Antes a tradução acontecia ANTES de enviar e trocava flows
 * que funcionavam (ex.: importados do Meta, que não aparecem em /{waba}/flows)
 * por outro flow de mesmo nome — e a resposta desse outro não voltava ao CRM.
 */
export async function sendFlowWithWabaFallback<T>(
  params: {
    organizationId: string;
    metaFlowId: string;
    target: MetaWhatsAppClient;
    /** Rascunho (`mode: "draft"`): sem procurar/clonar em outra WABA — o clone publicaria. */
    draft?: boolean;
  },
  send: (flowId: string) => Promise<T>,
  deps: ResolveFlowForWabaDeps = {},
): Promise<{ result: T; flowId: string }> {
  if (params.draft) {
    return { result: await send(params.metaFlowId), flowId: params.metaFlowId };
  }
  try {
    return { result: await send(params.metaFlowId), flowId: params.metaFlowId };
  } catch (err) {
    if (!isInvalidFlowParamError(err)) throw err;
    let alt: string;
    try {
      alt = await resolveFlowIdForClient(params, deps);
    } catch (resolveErr) {
      log.warn("[whatsapp-flow] 131009 e não deu para achar o flow na WABA do canal", {
        organizationId: params.organizationId,
        metaFlowId: params.metaFlowId,
        error: resolveErr instanceof Error ? resolveErr.message : String(resolveErr),
      });
      throw err;
    }
    if (!alt || alt === params.metaFlowId) throw err;
    return { result: await send(alt), flowId: alt };
  }
}
