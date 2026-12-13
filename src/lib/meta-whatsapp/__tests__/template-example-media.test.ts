/**
 * Etapa 1 / B7 — mídia de exemplo do HEADER ao criar template na Meta.
 * Regressões: path traversal em `/uploads`, leitura de storage de outra
 * org e download HTTPS sem trava de SSRF.
 */
import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

const { readStoredFile, readFile, safeFetchBytes } = vi.hoisted(() => ({
  readStoredFile: vi.fn(),
  readFile: vi.fn(),
  safeFetchBytes: vi.fn(),
}));

vi.mock("@/lib/storage/local", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/storage/local")>();
  return { ...actual, readStoredFile };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readFile, default: { ...actual, readFile } };
});

vi.mock("@/lib/safe-fetch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/safe-fetch")>();
  return { ...actual, safeFetchBytes };
});

import { SafeFetchError } from "@/lib/safe-fetch";
import {
  resolveLegacyUploadPath,
  resolveTemplateExampleMedia,
  TemplateExampleMediaError,
} from "@/lib/meta-whatsapp/template-example-media";

const ORG_A = "org-a";
const ORG_B = "org-b";

beforeEach(() => {
  readStoredFile.mockReset();
  readFile.mockReset();
  safeFetchBytes.mockReset();
});

describe("resolveLegacyUploadPath", () => {
  const root = path.resolve(process.cwd(), "public", "uploads");

  it("aceita arquivo dentro de public/uploads", () => {
    expect(resolveLegacyUploadPath("/uploads/logo.png")).toBe(path.join(root, "logo.png"));
    expect(resolveLegacyUploadPath("/uploads/sub/x.jpg?v=1")).toBe(path.join(root, "sub", "x.jpg"));
  });

  it.each([
    "/uploads/../../etc/passwd",
    "/uploads/..%2f..%2fetc%2fpasswd",
    "/uploads/%2e%2e/%2e%2e/.env",
    "/uploads/../.env",
    "/uploads/",
    "/uploads/a%00.png",
    "/uploads/%E0%A4%A",
  ])("recusa %s", (url) => {
    expect(resolveLegacyUploadPath(url)).toBeNull();
  });
});

describe("resolveTemplateExampleMedia", () => {
  it("lê storage da própria org", async () => {
    readStoredFile.mockResolvedValue({ buffer: Buffer.from("img"), mimeType: "image/png" });
    const out = await resolveTemplateExampleMedia(`/api/storage/${ORG_A}/attachments/a.png`, ORG_A);
    expect(readStoredFile).toHaveBeenCalledWith(ORG_A, "attachments", "a.png");
    expect(out).toEqual({ buffer: Buffer.from("img"), mimeType: "image/png", fileName: "a.png" });
  });

  it("storage de OUTRA org responde como inexistente e não lê o arquivo", async () => {
    readStoredFile.mockResolvedValue({ buffer: Buffer.from("segredo"), mimeType: "image/png" });
    await expect(
      resolveTemplateExampleMedia(`/api/storage/${ORG_B}/attachments/a.png`, ORG_A),
    ).rejects.toBeInstanceOf(TemplateExampleMediaError);
    expect(readStoredFile).not.toHaveBeenCalled();
  });

  it("sem org na sessão não lê storage nenhum", async () => {
    await expect(
      resolveTemplateExampleMedia(`/api/storage/${ORG_A}/attachments/a.png`, ""),
    ).rejects.toBeInstanceOf(TemplateExampleMediaError);
    expect(readStoredFile).not.toHaveBeenCalled();
  });

  it("path traversal em /uploads é recusado sem tocar no disco", async () => {
    await expect(
      resolveTemplateExampleMedia("/uploads/../../etc/passwd", ORG_A),
    ).rejects.toThrow(/inválido/);
    await expect(
      resolveTemplateExampleMedia("/uploads/%2e%2e/%2e%2e/.env", ORG_A),
    ).rejects.toThrow(/inválido/);
    expect(readFile).not.toHaveBeenCalled();
  });

  it("upload legado válido é lido de public/uploads", async () => {
    readFile.mockResolvedValue(Buffer.from("legacy"));
    const out = await resolveTemplateExampleMedia("/uploads/banner.jpg", ORG_A);
    expect(readFile).toHaveBeenCalledWith(path.resolve(process.cwd(), "public", "uploads", "banner.jpg"));
    expect(out.fileName).toBe("banner.jpg");
    expect(out.mimeType).toBe("image/jpeg");
  });

  it("HTTPS passa pelo safeFetchBytes com teto de bytes e tempo", async () => {
    safeFetchBytes.mockResolvedValue({
      response: new Response(null, { status: 200, headers: { "content-type": "image/png; x=1" } }),
      buffer: Buffer.from("png"),
    });
    const out = await resolveTemplateExampleMedia("https://cdn.example.com/a/b.png?x=1", ORG_A);
    expect(safeFetchBytes).toHaveBeenCalledTimes(1);
    const [url, , opts] = safeFetchBytes.mock.calls[0];
    expect(url).toBe("https://cdn.example.com/a/b.png?x=1");
    expect(opts).toMatchObject({ timeoutMs: 20_000, maxRedirects: 3 });
    expect(opts.maxBytes).toBeGreaterThan(0);
    expect(out).toEqual({ buffer: Buffer.from("png"), mimeType: "image/png", fileName: "b.png" });
  });

  it("HTTPS para rede interna (bloqueado pelo safe-fetch) vira erro amigável", async () => {
    safeFetchBytes.mockRejectedValue(new SafeFetchError("blocked_url", "private ip"));
    await expect(
      resolveTemplateExampleMedia("https://169.254.169.254/latest/meta-data", ORG_A),
    ).rejects.toThrow(/recusada \(blocked_url\)/);
  });

  it("HTTP não-ok vira erro", async () => {
    safeFetchBytes.mockResolvedValue({ response: new Response(null, { status: 404 }), buffer: Buffer.alloc(0) });
    await expect(
      resolveTemplateExampleMedia("https://cdn.example.com/x.png", ORG_A),
    ).rejects.toThrow(/HTTP 404/);
  });

  it.each(["http://cdn.example.com/x.png", "file:///etc/passwd", "/etc/passwd", "ftp://x/y"])(
    "esquema/caminho fora da lista é recusado: %s",
    async (url) => {
      await expect(resolveTemplateExampleMedia(url, ORG_A)).rejects.toThrow(/inválida/);
      expect(safeFetchBytes).not.toHaveBeenCalled();
      expect(readFile).not.toHaveBeenCalled();
    },
  );
});
