import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: {} }));
import { adArrivalNote } from "../turn";

describe("anúncio pelo qual a pessoa chegou", () => {
  it("só título e texto: nada de id, link, clid; links dentro do texto saem", () => {
    const note = adArrivalNote({ sourceId: "ID-1", ctwaClid: "CLID-1", sourceUrl: "https://x.test/a?utm_source=z", imageUrl: "https://x.test/i.png", headline: "Manutenção de jardim", body: "Agende\nhoje https://x.test/b?utm=1 ou wa.me/123" });
    expect(note).toContain("título «Manutenção de jardim»; texto «Agende hoje ou»");
    for (const x of ["ID-1", "CLID-1", "x.test", "wa.me", "utm"]) expect(note).not.toContain(x);
  });
  it("campos ausentes ou longos", () => {
    expect(adArrivalNote({ headline: "Só título" })).toContain("título «Só título».");
    expect(adArrivalNote({ body: "a".repeat(2000) })).toContain(`texto «${"a".repeat(500)}»`);
    for (const x of [null, undefined, "x", [], {}, { sourceId: "1" }, { headline: "  ", body: 3 }]) expect(adArrivalNote(x)).toBe("");
  });
});
