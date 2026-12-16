/**
 * Ferramentas dos testes da decisão central de envio: banco em memória
 * (`outbound-world`), `prisma-base` mínimo e o cliente REAL da Meta com `fetch`
 * simulado (a decisão roda no ponto de saída de verdade; só a rede é simulada).
 */
import { vi } from "vitest";

import type { MetaWhatsAppClient } from "@/lib/meta-whatsapp/client";
import { __resetOutboundIdentityCache } from "@/lib/outbound-points";
import { __setOutboundFactsReaderForTest } from "@/lib/outbound-decision";
import { runWithContext } from "@/lib/request-context";
import { harnessState } from "@/test-setup/outbound-prisma-mock";
import { createOutboundWorld, type OutboundWorld } from "@/test-setup/outbound-world";

export { harnessState, prismaBaseMock } from "@/test-setup/outbound-prisma-mock";

export function installWorld(now?: Date): OutboundWorld {
  const world = createOutboundWorld(now);
  // O relógio do código sob teste é o do mundo (as mensagens são relativas a ele); só `Date` é congelado.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(world.w.now);
  __setOutboundFactsReaderForTest(world.reader);
  harnessState.channels = { "phone-1": { id: "ch-1", organizationId: "org-1" } };
  harnessState.settings = {};
  harnessState.optOutRead = async (where) => {
    if (world.w.fail.has("lookup")) throw Object.assign(new Error("falha injetada: lookup"), { code: "P2021" });
    const r = world.w.optouts.find((o) => o.organizationId === where.organizationId && o.contactId === where.contactId && o.active);
    return r ? { optedOutAt: r.optedOutAt, source: r.source, channel: null } : null;
  };
  __resetOutboundIdentityCache();
  world.channel({ id: "ch-1", organizationId: "org-1" });
  return world;
}

export function uninstallWorld(): void {
  vi.useRealTimers();
  harnessState.optOutRead = null;
  __setOutboundFactsReaderForTest(null);
}

/** Roda `fn` como pessoa/sessão da organização (contexto de requisição, sem escopo proativo). */
export const inOrg = <T>(fn: () => Promise<T>, organizationId = "org-1") =>
  runWithContext({ organizationId, userId: "u1", isSuperAdmin: false }, fn) as Promise<T>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export type MetaHarness = {
  client: MetaWhatsAppClient;
  fetchMock: ReturnType<typeof vi.fn>;
  /** Chamadas a POST /messages (o que de fato chegaria à Meta). */
  providerCalls: () => number;
  /** Chamadas de leitura de categoria ao Graph. */
  categoryLookups: () => number;
  setCategories: (c: Record<string, string>) => void;
  graphDown: (v: boolean) => void;
};

/** Cliente real da Meta, rede simulada. `categories`: categoria que a Graph devolve por nome do modelo. */
export async function metaHarness(categories: Record<string, string> = {}): Promise<MetaHarness> {
  // Import dinâmico: testes de rota que mockam o cliente não precisam dele (nem do ciclo com a decisão).
  const { MetaWhatsAppClient: Client, __resetTemplateCategoryCache } = await import("@/lib/meta-whatsapp/client");
  __resetTemplateCategoryCache();
  let cats = categories;
  let down = false;
  const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
    const u = String(url);
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "GET" && u.includes("/message_templates")) {
      if (down) throw new Error("graph fora do ar");
      const name = new URL(u).searchParams.get("name") ?? "";
      const cat = cats[name];
      return json({ data: cat ? [{ name, language: "pt_BR", category: cat }] : [] });
    }
    return json({ messages: [{ id: "wamid.ok" }] });
  });
  vi.stubGlobal("fetch", fetchMock);
  const client = new Client("token", "phone-1", "waba-1");
  return {
    client,
    fetchMock,
    providerCalls: () => fetchMock.mock.calls.filter(([u, i]) => (((i as RequestInit | undefined)?.method ?? "GET").toUpperCase() === "POST") && /messages$/.test(String(u).split("?")[0] ?? "")).length,
    categoryLookups: () => fetchMock.mock.calls.filter(([u]) => String(u).includes("/message_templates")).length,
    setCategories: (c) => {
      cats = c;
    },
    graphDown: (v) => {
      down = v;
    },
  };
}
