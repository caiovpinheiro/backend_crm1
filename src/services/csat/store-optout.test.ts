/**
 * Pesquisa de satisfação (CSAT): contato com pedido de não receber mensagens
 * proativas gravado no contato não recebe a pesquisa, e o ponto respeita as
 * mesmas chaves de desligamento dos outros (`enforce: false` na organização e
 * CONTACT_OPTOUT_ENFORCE_DISABLED).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  setting: null as unknown,
  csatFindFirst: vi.fn(async (): Promise<unknown> => null),
}));

vi.mock("@/lib/prisma-base", async () => ({
  prismaBase: {
    contactProactiveOptOut: (await import("@/test-setup/contact-optout-fake")).installOptOutFake(),
    conversationCsat: { findFirst: h.csatFindFirst },
    organizationSetting: { findFirst: vi.fn(async () => (h.setting === null ? null : { value: h.setting })) },
  },
}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));

import { __resetContactOptOutConfigCache } from "@/lib/contact-optout";
import { getOptOutFake, resetOptOutFake } from "@/test-setup/contact-optout-fake";

import { prismaCsatStore } from "./store";

const record = (org = "org-a") =>
  getOptOutFake().rows.push({
    id: "oo-1", organizationId: org, contactId: "contact-1", active: true, optedOutAt: new Date("2026-12-01T00:00:00Z"),
    source: "human", channel: null, originConversationId: null, actorUserId: null, aiAgentId: null, automationId: null,
    revokedAt: null, revokedSource: null, revokedByUserId: null,
  });

beforeEach(() => {
  h.setting = null;
  h.csatFindFirst.mockResolvedValue(null);
  resetOptOutFake();
  __resetContactOptOutConfigCache();
  delete process.env.CONTACT_OPTOUT_ENFORCE_DISABLED;
});
afterEach(() => {
  delete process.env.CONTACT_OPTOUT_ENFORCE_DISABLED;
});

describe("CSAT: contactOptedOut e o opt-out gravado no contato", () => {
  it("contato bloqueado: não recebe a pesquisa", async () => {
    record();
    expect(await prismaCsatStore.contactOptedOut("org-a", "contact-1")).toBe(true);
  });

  it("sem registro, ou registro de outra organização: recebe", async () => {
    expect(await prismaCsatStore.contactOptedOut("org-a", "contact-1")).toBe(false);
    record("org-b");
    expect(await prismaCsatStore.contactOptedOut("org-a", "contact-1")).toBe(false);
  });

  it("opt-out próprio da pesquisa (status opted_out) continua valendo sem consultar o contato", async () => {
    h.csatFindFirst.mockResolvedValue({ id: "x" });
    expect(await prismaCsatStore.contactOptedOut("org-a", "contact-1")).toBe(true);
    expect(getOptOutFake().state.reads).toBe(0);
  });

  it("enforce:false na organização solta a pesquisa (a gravação continua)", async () => {
    record();
    h.setting = JSON.stringify({ enforce: false });
    expect(await prismaCsatStore.contactOptedOut("org-a", "contact-1")).toBe(false);
  });

  it("CONTACT_OPTOUT_ENFORCE_DISABLED=1 solta a pesquisa", async () => {
    record();
    process.env.CONTACT_OPTOUT_ENFORCE_DISABLED = "1";
    expect(await prismaCsatStore.contactOptedOut("org-a", "contact-1")).toBe(false);
  });

  it("falha ao ler o registro: lança (a pesquisa não sai), nunca vira liberado", async () => {
    record();
    getOptOutFake().state.failReads = true;
    await expect(prismaCsatStore.contactOptedOut("org-a", "contact-1")).rejects.toThrow("contact_optout_read_failed");
  });
});
