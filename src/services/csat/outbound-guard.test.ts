import { describe, expect, it } from "vitest";

import { PROACTIVE_CAP_ORIGINS, WEAK_DUPLICATE_ORIGINS } from "@/lib/outbound-guard";
import { resolveOutboundOrigin, resolveOutboundSender } from "@/lib/outbound-guard-scope";
import { withProactiveSendScope } from "@/lib/proactive-send-guard";

/**
 * A origem `csat` na trava de última milha (#396): 1 envio por conversa, nunca
 * repete lembrete, então não entra no teto proativo por destinatário
 * (`inactivity`, `agenda`) e a duplicata é FORTE (fora da lista de envio em massa).
 */
describe("origem csat na trava de última milha", () => {
  it("fica fora do teto proativo e fora das origens de duplicata fraca", () => {
    expect(PROACTIVE_CAP_ORIGINS.has("csat")).toBe(false);
    expect(WEAK_DUPLICATE_ORIGINS.has("csat")).toBe(false);
  });

  it("o envio dentro do escopo csat é de origem csat e de autor não humano", async () => {
    await withProactiveSendScope(
      "csat",
      () => {
        expect(resolveOutboundOrigin()).toBe("csat");
        expect(resolveOutboundSender()).toBe("nonhuman");
      },
      "org-a",
    );
  });
});
