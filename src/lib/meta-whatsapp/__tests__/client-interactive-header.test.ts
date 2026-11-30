/**
 * `sendInteractiveButtons`: formatos de cabeçalho (texto, imagem por media id, imagem por link).
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { MetaWhatsAppClient } from "@/lib/meta-whatsapp/client";

function sentInteractive(spy: ReturnType<typeof vi.spyOn>): Record<string, unknown> {
  const init = spy.mock.calls[0]![1] as { body: string };
  return JSON.parse(init.body).interactive;
}

describe("MetaWhatsAppClient.sendInteractiveButtons — cabeçalho", () => {
  afterEach(() => vi.restoreAllMocks());

  function setup() {
    const client = new MetaWhatsAppClient("tok", "pn1", "waba1");
    const spy = vi
      .spyOn(client as unknown as { graphFetch: (...a: unknown[]) => Promise<unknown> }, "graphFetch")
      .mockResolvedValue({ messages: [{ id: "wamid.1" }] });
    return { client, spy };
  }

  it("imagem por link → { type: image, image: { link } }", async () => {
    const { client, spy } = setup();
    await client.sendInteractiveButtons("5511987654321", "Corpo", [{ id: "b1", title: "Ok" }], {
      imageLink: "https://cdn.example.com/p.jpg",
    });
    expect(sentInteractive(spy).header).toEqual({ type: "image", image: { link: "https://cdn.example.com/p.jpg" } });
  });

  it("imagem por media id continua → { type: image, image: { id } }", async () => {
    const { client, spy } = setup();
    await client.sendInteractiveButtons("5511987654321", "Corpo", [{ id: "b1", title: "Ok" }], { imageMediaId: "m1" });
    expect(sentInteractive(spy).header).toEqual({ type: "image", image: { id: "m1" } });
  });

  it("texto continua → { type: text }", async () => {
    const { client, spy } = setup();
    await client.sendInteractiveButtons("5511987654321", "Corpo", [{ id: "b1", title: "Ok" }], "Título");
    expect(sentInteractive(spy).header).toEqual({ type: "text", text: "Título" });
  });
});
