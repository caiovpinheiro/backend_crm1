/**
 * Bytes da mídia de exemplo do HEADER (IMAGE/VIDEO/DOCUMENT) ao CRIAR um
 * template na Meta (`POST /api/meta/whatsapp/message-templates`).
 *
 * Etapa 1 / B7 — o resolvedor antigo, inline na rota:
 *   - `/uploads/...` virava `join(cwd, "public", url)`: `/uploads/../../x`
 *     saía da pasta pública e lia qualquer arquivo do servidor, que então
 *     subia para a Meta como "exemplo" do template;
 *   - `/api/storage/<orgId>/...` lia arquivo de QUALQUER org;
 *   - `https://...` era baixado sem trava de SSRF (rede interna/metadata).
 * Agora: storage só da org da sessão; legado confinado a `public/uploads`;
 * HTTPS pelo `safeFetchBytes` (IP público, redirects revalidados, teto de
 * bytes e de tempo).
 */
import path from "node:path";

import { MEDIA_PROCESS_MAX_BYTES } from "@/lib/media-byte-limits";
import { safeFetchBytes, SafeFetchError } from "@/lib/safe-fetch";

const FETCH_TIMEOUT_MS = 20_000;

export class TemplateExampleMediaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TemplateExampleMediaError";
  }
}

export type TemplateExampleMedia = { buffer: Buffer; mimeType: string; fileName: string };

/** Pasta pública dos uploads legados; o caminho resolvido precisa ficar dentro dela. */
function legacyUploadsRoot(): string {
  return path.resolve(process.cwd(), "public", "uploads");
}

/**
 * Resolve `/uploads/<...>` para um caminho absoluto DENTRO de
 * `public/uploads`, ou `null` se sair dela (`..`, `%2e%2e`, barra dupla…).
 */
export function resolveLegacyUploadPath(url: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(url.split("?")[0]?.split("#")[0] ?? "");
  } catch {
    return null;
  }
  if (!decoded.startsWith("/uploads/") || decoded.includes("\0")) return null;
  const root = legacyUploadsRoot();
  const resolved = path.resolve(root, `.${decoded.slice("/uploads".length)}`);
  if (!resolved.startsWith(root + path.sep)) return null;
  return resolved;
}

export async function resolveTemplateExampleMedia(
  mediaUrl: string,
  organizationId: string,
): Promise<TemplateExampleMedia> {
  const trimmed = mediaUrl.trim();
  const { parseStoragePath, readStoredFile, mimeFromFilename } = await import(
    "@/lib/storage/local"
  );

  const parsedStorage = parseStoragePath(trimmed);
  if (parsedStorage) {
    // Arquivo de outra org responde como inexistente (não revela nada).
    const stored =
      parsedStorage.orgId === organizationId
        ? await readStoredFile(parsedStorage.orgId, parsedStorage.bucket, parsedStorage.fileName)
        : null;
    if (!stored) {
      throw new TemplateExampleMediaError(
        `Arquivo da mídia de exemplo não encontrado em storage (${trimmed}).`,
      );
    }
    return { buffer: stored.buffer, mimeType: stored.mimeType, fileName: parsedStorage.fileName };
  }

  if (trimmed.startsWith("/uploads/")) {
    const filePath = resolveLegacyUploadPath(trimmed);
    if (!filePath) {
      throw new TemplateExampleMediaError(`Caminho de upload inválido: ${trimmed}`);
    }
    const { readFile } = await import("node:fs/promises");
    let buffer: Buffer;
    try {
      buffer = await readFile(filePath);
    } catch {
      throw new TemplateExampleMediaError(
        `Arquivo da mídia de exemplo não encontrado (${trimmed}).`,
      );
    }
    const fileName = path.basename(filePath);
    return { buffer, mimeType: mimeFromFilename(fileName), fileName };
  }

  if (trimmed.startsWith("https://")) {
    let result: Awaited<ReturnType<typeof safeFetchBytes>>;
    try {
      result = await safeFetchBytes(
        trimmed,
        { cache: "no-store" },
        { maxBytes: MEDIA_PROCESS_MAX_BYTES, timeoutMs: FETCH_TIMEOUT_MS, maxRedirects: 3 },
      );
    } catch (err) {
      if (err instanceof SafeFetchError) {
        throw new TemplateExampleMediaError(
          `Mídia de exemplo recusada (${err.code}): use uma URL HTTPS pública ou faça upload do arquivo.`,
        );
      }
      throw new TemplateExampleMediaError(
        `Falha ao baixar a mídia de exemplo do cabeçalho (${trimmed}): ${err instanceof Error ? err.message : err}`,
      );
    }
    const { response, buffer } = result;
    if (!response.ok) {
      throw new TemplateExampleMediaError(
        `Falha ao baixar a mídia de exemplo do cabeçalho (HTTP ${response.status}): ${trimmed}`,
      );
    }
    const contentType = response.headers.get("content-type")?.split(";")[0]?.trim();
    const fileName = trimmed.split("?")[0].split("/").pop() || "header-media";
    return { buffer, mimeType: contentType || mimeFromFilename(fileName), fileName };
  }

  throw new TemplateExampleMediaError(
    `URL da mídia de exemplo inválida — use uma URL HTTPS pública ou um caminho de upload interno (/api/storage/... ou /uploads/...): ${trimmed}`,
  );
}
