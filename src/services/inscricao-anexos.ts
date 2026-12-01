/**
 * Anexos de um negócio para o serviço de inscrição (somente leitura).
 *
 * O candidato manda o boletim do ENEM como foto ou PDF no WhatsApp. O
 * webhook (Meta/Baileys) já regrava essa mídia no storage da organização
 * (`/api/storage/<org>/inbound-media/<arquivo>`) e guarda o caminho em
 * `Message.mediaUrl`. Estas funções só LEEM essas mensagens e entregam os
 * bytes pelo mesmo módulo de storage (`@/lib/storage/local`). Nunca se
 * segue uma URL arbitrária: só caminhos de storage da PRÓPRIA organização,
 * no bucket `inbound-media`.
 *
 * `Message` não tem `mediaType`/`mediaName`: o MIME sai da extensão do
 * arquivo gravado (`inboundFileExt` a escolhe pelo MIME recebido) e o nome
 * original não é guardado (`nome` sai `null`).
 */
import { getActorContext } from "@/lib/request-context";
import { logAudit } from "@/lib/audit/log";
import { prisma } from "@/lib/prisma";
import {
  mimeFromFilename,
  parseStoragePath,
  readStoredFile,
  statStoredFile,
  type StorageBucket,
} from "@/lib/storage/local";

export const ANEXO_MIMES: ReadonlySet<string> = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "application/pdf",
]);
export const ANEXO_MAX_BYTES = 15 * 1024 * 1024;
export const ANEXO_DIAS_PADRAO = 7;
export const ANEXO_LIMITE_PADRAO = 10;
export const ANEXO_AUDIT_SOURCE = "integration:inscricao-anexos";
/** Teto de mensagens lidas por consulta (o filtro de MIME é depois da leitura). */
const SCAN_MAX = 500;
const BUCKET: StorageBucket = "inbound-media";

export class AnexoError extends Error {
  constructor(
    readonly code: "NOT_FOUND" | "TOO_LARGE",
    readonly httpStatus: number,
    message: string,
  ) {
    super(message);
  }
}

export type StorageRef = { orgId: string; bucket: StorageBucket; fileName: string; mimeType: string };

/** Só mídia recebida da própria org, no bucket de mídia recebida, com MIME permitido. */
export function resolveAnexoRef(mediaUrl: string | null, orgId: string): StorageRef | null {
  if (!mediaUrl) return null;
  const parsed = parseStoragePath(mediaUrl);
  if (!parsed || parsed.orgId !== orgId || parsed.bucket !== BUCKET) return null;
  const mimeType = mimeFromFilename(parsed.fileName);
  if (!ANEXO_MIMES.has(mimeType)) return null;
  return { ...parsed, mimeType };
}

/** `dias` 1..30 e `limite` 1..20; vazio usa o padrão; inválido devolve `null`. */
export function parseIntParam(raw: string | null, def: number, min: number, max: number): number | null {
  if (raw === null || raw.trim() === "") return def;
  if (!/^\d+$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return n >= min && n <= max ? n : null;
}

type DealScope = { dealId: string; contatoId: string; conversationIds: string[] };

/** Negócio (CUID ou número público) da org + conversas do contato dele. */
export async function loadDealScope(orgId: string, idOrNumber: string): Promise<DealScope> {
  const isNumeric = /^\d+$/.test(idOrNumber);
  const deal = await prisma.deal.findFirst({
    where: isNumeric
      ? { organizationId: orgId, number: parseInt(idOrNumber, 10) }
      : { organizationId: orgId, id: idOrNumber },
    select: { id: true, contactId: true },
  });
  if (!deal || !deal.contactId) throw new AnexoError("NOT_FOUND", 404, "Negócio não encontrado.");
  const conversations = await prisma.conversation.findMany({
    where: { organizationId: orgId, contactId: deal.contactId },
    select: { id: true },
  });
  return {
    dealId: deal.id,
    contatoId: deal.contactId,
    conversationIds: conversations.map((c: { id: string }) => c.id),
  };
}

export type AnexoResumo = {
  id: string;
  conversaId: string;
  recebidoEm: string;
  mimeType: string;
  nome: string | null;
  tamanhoBytes: number | null;
};

export async function listAnexos(
  orgId: string,
  idOrNumber: string,
  opts: { dias: number; limite: number },
): Promise<{ dealId: string; contatoId: string; anexos: AnexoResumo[] }> {
  const scope = await loadDealScope(orgId, idOrNumber);
  if (scope.conversationIds.length === 0) {
    return { dealId: scope.dealId, contatoId: scope.contatoId, anexos: [] };
  }
  const desde = new Date(Date.now() - opts.dias * 24 * 60 * 60 * 1000);
  const rows = (await prisma.message.findMany({
    where: {
      organizationId: orgId,
      conversationId: { in: scope.conversationIds },
      direction: "in",
      isPrivate: false,
      mediaUrl: { not: null },
      createdAt: { gte: desde },
    },
    orderBy: { createdAt: "desc" },
    take: SCAN_MAX,
    select: { id: true, conversationId: true, mediaUrl: true, createdAt: true },
  })) as { id: string; conversationId: string; mediaUrl: string | null; createdAt: Date }[];

  const anexos: AnexoResumo[] = [];
  for (const row of rows) {
    if (anexos.length >= opts.limite) break;
    const ref = resolveAnexoRef(row.mediaUrl, orgId);
    if (!ref) continue;
    const stat = await statStoredFile(ref.orgId, ref.bucket, ref.fileName).catch(() => null);
    anexos.push({
      id: row.id,
      conversaId: row.conversationId,
      recebidoEm: row.createdAt.toISOString(),
      mimeType: ref.mimeType,
      nome: null,
      tamanhoBytes: stat ? stat.size : null,
    });
  }
  return { dealId: scope.dealId, contatoId: scope.contatoId, anexos };
}

export type AnexoArquivo = { buffer: Buffer; mimeType: string };

/** Bytes do anexo; 404 se a mensagem não é do contato do negócio, recebida, com MIME permitido. */
export async function readAnexo(orgId: string, idOrNumber: string, messageId: string): Promise<AnexoArquivo> {
  const scope = await loadDealScope(orgId, idOrNumber);
  const naoEncontrado = new AnexoError("NOT_FOUND", 404, "Anexo não encontrado.");
  if (scope.conversationIds.length === 0) throw naoEncontrado;
  const msg = (await prisma.message.findFirst({
    where: {
      id: messageId,
      organizationId: orgId,
      conversationId: { in: scope.conversationIds },
      direction: "in",
      isPrivate: false,
    },
    select: { id: true, mediaUrl: true },
  })) as { id: string; mediaUrl: string | null } | null;
  const ref = msg ? resolveAnexoRef(msg.mediaUrl, orgId) : null;
  if (!msg || !ref) throw naoEncontrado;

  const tooLarge = new AnexoError("TOO_LARGE", 413, "Arquivo excede o limite de 15 MB.");
  const stat = await statStoredFile(ref.orgId, ref.bucket, ref.fileName);
  if (stat && stat.size > ANEXO_MAX_BYTES) throw tooLarge;
  const file = await readStoredFile(ref.orgId, ref.bucket, ref.fileName);
  if (!file) throw naoEncontrado;
  if (file.buffer.length > ANEXO_MAX_BYTES) throw tooLarge;

  const actor = getActorContext();
  // Sem dado pessoal: só ids internos, tipo e tamanho.
  await logAudit({
    entity: "message_attachment",
    action: "download",
    entityId: msg.id,
    organizationId: orgId,
    metadata: {
      source: ANEXO_AUDIT_SOURCE,
      dealId: scope.dealId,
      mimeType: ref.mimeType,
      sizeBytes: file.buffer.length,
      ...(actor ? { actorType: actor.type, actorLabel: actor.label } : {}),
    },
  });
  return { buffer: file.buffer, mimeType: ref.mimeType };
}
