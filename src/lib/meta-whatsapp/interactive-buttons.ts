/**
 * Peças da mensagem interativa com botões (Meta Cloud API) usadas pelo envio
 * manual do produto (`sendInteractiveButtonsToConversation`) e pelo cartão de
 * produto do agente de IA: limite do corpo, registro na conversa e imagem do
 * cabeçalho.
 */

import { getLogger } from "@/lib/logger";

const log = getLogger("meta-interactive-header");

/** Limite do corpo da mensagem interativa da Meta. */
export const INTERACTIVE_BUTTONS_BODY_MAX = 1024;

/** Como a mensagem com botões fica registrada na conversa (inbox e histórico). */
export function interactiveButtonsDisplayContent(body: string, titles: string[]): string {
  return `${body}\n[Botões: ${titles.join(", ")}]`;
}

export type InteractiveHeaderImage = { imageMediaId: string } | { imageLink: string };

/**
 * Storage da org: lê e sobe na Meta (media id). Link https externo que passa
 * no filtro SSRF: vai como `image.link` — salvo com `orgStorageOnly` (envio
 * da IA, que só manda imagem do storage da organização). Storage de outra org
 * ou qualquer outra coisa: sem cabeçalho. Qualquer falha → `null` (envia sem
 * cabeçalho).
 */
export async function resolveInteractiveHeaderImage(args: {
  metaClient: { uploadMedia: (buffer: Buffer, mimeType: string, filename: string) => Promise<string> };
  headerImageUrl: string | null | undefined;
  organizationId: string | null | undefined;
  orgStorageOnly?: boolean;
}): Promise<InteractiveHeaderImage | null> {
  const headerImageUrl = args.headerImageUrl?.trim() || null;
  if (!headerImageUrl) return null;
  try {
    const { readStoredMediaForSend, isStorageUrlOfOrg, isOrgOwnedStorageUrl } = await import(
      "@/lib/storage/read-for-send"
    );
    if (isOrgOwnedStorageUrl(headerImageUrl)) {
      if (!args.organizationId || !isStorageUrlOfOrg(headerImageUrl, args.organizationId)) {
        throw new Error("imagem não pertence à organização da conversa");
      }
      const stored = await readStoredMediaForSend(headerImageUrl);
      if (!stored) throw new Error("arquivo não encontrado no storage");
      const mediaId = await args.metaClient.uploadMedia(stored.buffer, stored.mimeType, stored.fileName);
      return { imageMediaId: mediaId };
    }
    if (args.orgStorageOnly) return null;
    if (/^https:\/\//i.test(headerImageUrl)) {
      const { assertSafeOutboundUrl } = await import("@/lib/safe-outbound-url");
      await assertSafeOutboundUrl(headerImageUrl);
      return { imageLink: headerImageUrl };
    }
    throw new Error("imagem do cabeçalho não é do storage da org nem link https");
  } catch (e: unknown) {
    log.warn({ err: e, headerImageUrl }, "[meta-send-interactive] imagem do cabeçalho indisponível; enviando sem cabeçalho");
    return null;
  }
}
