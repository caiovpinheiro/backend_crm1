/**
 * Imagem do cabeçalho da mensagem com botões: com `orgStorageOnly` (envio da
 * IA) link externo fica sem cabeçalho; o envio manual continua aceitando.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  readStoredMediaForSend: vi.fn(),
  assertSafeOutboundUrl: vi.fn(async () => {}),
}));

vi.mock("@/lib/storage/read-for-send", async (orig) => ({
  ...(await orig<typeof import("@/lib/storage/read-for-send")>()),
  readStoredMediaForSend: h.readStoredMediaForSend,
}));
vi.mock("@/lib/safe-outbound-url", () => ({ assertSafeOutboundUrl: h.assertSafeOutboundUrl }));

import { interactiveButtonsDisplayContent, resolveInteractiveHeaderImage } from "../interactive-buttons";

const metaClient = { uploadMedia: vi.fn(async () => "media-1") };

beforeEach(() => {
  vi.clearAllMocks();
  h.readStoredMediaForSend.mockResolvedValue({ buffer: Buffer.from("x"), mimeType: "image/png", fileName: "a.png" });
});

describe("resolveInteractiveHeaderImage", () => {
  it("storage da organização: sobe na Meta, com ou sem orgStorageOnly", async () => {
    const url = "/api/storage/org-a/attachments/a.png";
    await expect(resolveInteractiveHeaderImage({ metaClient, headerImageUrl: url, organizationId: "org-a", orgStorageOnly: true })).resolves.toEqual({ imageMediaId: "media-1" });
    await expect(resolveInteractiveHeaderImage({ metaClient, headerImageUrl: url, organizationId: "org-a" })).resolves.toEqual({ imageMediaId: "media-1" });
  });

  it("link externo: sem cabeçalho com orgStorageOnly; o envio manual manda como link", async () => {
    const url = "https://cdn.example.com/p.jpg";
    await expect(resolveInteractiveHeaderImage({ metaClient, headerImageUrl: url, organizationId: "org-a", orgStorageOnly: true })).resolves.toBeNull();
    expect(h.assertSafeOutboundUrl).not.toHaveBeenCalled();
    await expect(resolveInteractiveHeaderImage({ metaClient, headerImageUrl: url, organizationId: "org-a" })).resolves.toEqual({ imageLink: url });
  });

  it("storage de outra organização: sem cabeçalho", async () => {
    await expect(
      resolveInteractiveHeaderImage({ metaClient, headerImageUrl: "/api/storage/org-b/attachments/a.png", organizationId: "org-a", orgStorageOnly: true }),
    ).resolves.toBeNull();
    expect(metaClient.uploadMedia).not.toHaveBeenCalled();
  });
});

it("registro na conversa no formato do envio manual", () => {
  expect(interactiveButtonsDisplayContent("Curso", ["Ver grade curricular", "Outro"])).toBe("Curso\n[Botões: Ver grade curricular, Outro]");
});
