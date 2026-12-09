/**
 * Arquivos dos campos de documento do negócio para o serviço de inscrição
 * (somente leitura).
 *
 * O formulário do WhatsApp (Flow) grava o arquivo anexado (ex.: boletim do
 * ENEM) num campo personalizado do tipo DOCUMENT, do negócio ou do contato:
 * `[{ url, name, mimeType }]` (ou só as URLs, se o campo for de outro tipo).
 * O arquivo em si fica no storage da org, no bucket `inbound-media`, igual à
 * mídia recebida na conversa. Estas funções só LEEM esses valores e entregam os
 * bytes pelo mesmo módulo de storage. Nenhuma URL externa é seguida: só
 * caminhos de storage da PRÓPRIA organização (`resolveAnexoRef`).
 */
import { getActorContext } from "@/lib/request-context";
import { logAudit } from "@/lib/audit/log";
import { prisma } from "@/lib/prisma";
import { readStoredFile, statStoredFile } from "@/lib/storage/local";
import { ANEXO_MAX_BYTES, AnexoError, resolveAnexoRef, type StorageRef } from "@/services/inscricao-anexos";

export const DOCUMENTO_AUDIT_SOURCE = "integration:inscricao-documentos";

export type DocumentoResumo = {
  /** `n-<campoId>-<i>` (campo do negócio) ou `c-<campoId>-<i>` (campo do contato) */
  id: string;
  origem: "negocio" | "contato";
  campo: { id: string; nome: string; rotulo: string };
  nome: string | null;
  mimeType: string;
  tamanhoBytes: number | null;
};

type Campo = { id: string; name: string; label: string; type: string };
type Valor = { customFieldId: string; value: string; customField: Campo };
type Item = { url: string; nome: string | null };

/** `[{url,name}]` (DOCUMENT) ou "url1, url2" (campo de outro tipo). */
export function parseDocumentos(value: string): Item[] {
  const v = String(value ?? "").trim();
  if (!v) return [];
  if (v.startsWith("[")) {
    try {
      const arr = JSON.parse(v) as unknown;
      if (!Array.isArray(arr)) return [];
      return arr
        .map((o) => (o && typeof o === "object" ? (o as Record<string, unknown>) : {}))
        .filter((o) => typeof o.url === "string" && o.url)
        .map((o) => ({ url: String(o.url), nome: typeof o.name === "string" && o.name ? o.name : null }));
    } catch {
      return [];
    }
  }
  return v
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.startsWith("/api/storage/"))
    .map((url) => ({ url, nome: null }));
}

async function loadDeal(orgId: string, idOrNumber: string): Promise<{ id: string; contactId: string | null }> {
  const isNumeric = /^\d+$/.test(idOrNumber);
  const deal = (await prisma.deal.findFirst({
    where: isNumeric
      ? { organizationId: orgId, number: parseInt(idOrNumber, 10) }
      : { organizationId: orgId, id: idOrNumber },
    select: { id: true, contactId: true },
  })) as { id: string; contactId: string | null } | null;
  if (!deal) throw new AnexoError("NOT_FOUND", 404, "Negócio não encontrado.");
  return deal;
}

async function camposDeDocumento(orgId: string, deal: { id: string; contactId: string | null }) {
  const campos = (await prisma.customField.findMany({
    where: { organizationId: orgId, type: "DOCUMENT" },
    select: { id: true, name: true, label: true, type: true },
  })) as Campo[];
  if (campos.length === 0) return [];
  const porId = new Map(campos.map((c) => [c.id, c]));
  const ids = campos.map((c) => c.id);
  const sel = { customFieldId: true, value: true };
  const doNegocio = (await prisma.dealCustomFieldValue.findMany({
    where: { organizationId: orgId, dealId: deal.id, customFieldId: { in: ids } },
    select: sel,
  })) as Array<{ customFieldId: string; value: string }>;
  const doContato = deal.contactId
    ? ((await prisma.contactCustomFieldValue.findMany({
        where: { organizationId: orgId, contactId: deal.contactId, customFieldId: { in: ids } },
        select: sel,
      })) as Array<{ customFieldId: string; value: string }>)
    : [];
  const comCampo = (v: { customFieldId: string; value: string }): Valor | null => {
    const customField = porId.get(v.customFieldId);
    return customField ? { ...v, customField } : null;
  };
  return [
    ...doNegocio.map(comCampo).filter((v): v is Valor => !!v).map((v) => ({ origem: "negocio" as const, v })),
    ...doContato.map(comCampo).filter((v): v is Valor => !!v).map((v) => ({ origem: "contato" as const, v })),
  ];
}

type Encontrado = { resumo: Omit<DocumentoResumo, "tamanhoBytes">; ref: StorageRef };

async function encontrados(orgId: string, deal: { id: string; contactId: string | null }): Promise<Encontrado[]> {
  const out: Encontrado[] = [];
  for (const { origem, v } of await camposDeDocumento(orgId, deal)) {
    parseDocumentos(v.value).forEach((item, i) => {
      const ref = resolveAnexoRef(item.url, orgId);
      if (!ref) return;
      out.push({
        resumo: {
          id: `${origem === "negocio" ? "n" : "c"}-${v.customFieldId}-${i}`,
          origem,
          campo: { id: v.customField.id, nome: v.customField.name, rotulo: v.customField.label },
          nome: item.nome,
          mimeType: ref.mimeType,
        },
        ref,
      });
    });
  }
  return out;
}

/** Arquivos (foto/PDF) dos campos de documento do negócio e do contato dele. */
export async function listDocumentos(
  orgId: string,
  idOrNumber: string,
): Promise<{ dealId: string; documentos: DocumentoResumo[] }> {
  const deal = await loadDeal(orgId, idOrNumber);
  const documentos: DocumentoResumo[] = [];
  for (const d of await encontrados(orgId, deal)) {
    const stat = await statStoredFile(d.ref.orgId, d.ref.bucket, d.ref.fileName).catch(() => null);
    documentos.push({ ...d.resumo, tamanhoBytes: stat ? stat.size : null });
  }
  return { dealId: deal.id, documentos };
}

/** Bytes de um documento listado; 404 se não for de um campo do negócio/contato, 413 acima de 15 MB. */
export async function readDocumento(
  orgId: string,
  idOrNumber: string,
  documentoId: string,
): Promise<{ buffer: Buffer; mimeType: string }> {
  const deal = await loadDeal(orgId, idOrNumber);
  const naoEncontrado = new AnexoError("NOT_FOUND", 404, "Documento não encontrado.");
  const d = (await encontrados(orgId, deal)).find((x) => x.resumo.id === documentoId);
  if (!d) throw naoEncontrado;

  const tooLarge = new AnexoError("TOO_LARGE", 413, "Arquivo excede o limite de 15 MB.");
  const stat = await statStoredFile(d.ref.orgId, d.ref.bucket, d.ref.fileName);
  if (stat && stat.size > ANEXO_MAX_BYTES) throw tooLarge;
  const file = await readStoredFile(d.ref.orgId, d.ref.bucket, d.ref.fileName);
  if (!file) throw naoEncontrado;
  if (file.buffer.length > ANEXO_MAX_BYTES) throw tooLarge;

  const actor = getActorContext();
  // Sem dado pessoal: só ids internos, tipo e tamanho.
  await logAudit({
    entity: "deal_document",
    action: "download",
    entityId: deal.id,
    organizationId: orgId,
    metadata: {
      source: DOCUMENTO_AUDIT_SOURCE,
      documentoId,
      campoId: d.resumo.campo.id,
      origem: d.resumo.origem,
      mimeType: d.ref.mimeType,
      sizeBytes: file.buffer.length,
      ...(actor ? { actorType: actor.type, actorLabel: actor.label } : {}),
    },
  });
  return { buffer: file.buffer, mimeType: d.ref.mimeType };
}
