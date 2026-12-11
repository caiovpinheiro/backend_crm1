/**
 * Opt-out do contato na última milha e na fila (mesmo ponto do kill switch):
 * escopo com contactId, job enfileirado antes do pedido, falha de leitura que
 * retém, mensagem receptiva que não consulta nada e disjuntor que não aciona.
 */
import { DelayedError } from "bullmq";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  fake: null as null | ReturnType<typeof import("@/test-setup/contact-optout-fake").createOptOutFake>,
  settingWrites: 0,
  config: null as string | null,
}));

vi.mock("@/lib/prisma-base", async () => {
  const { createOptOutFake } = await import("@/test-setup/contact-optout-fake");
  h.fake = createOptOutFake();
  return {
    prismaBase: {
      contactProactiveOptOut: h.fake.model,
      organizationSetting: {
        findFirst: vi.fn(async (a: { where: { key: string } }) => (a.where.key === "contact.optOut" && h.config !== null ? { value: h.config } : null)),
        upsert: vi.fn(async () => void h.settingWrites++),
        create: vi.fn(async () => void h.settingWrites++),
        update: vi.fn(async () => void h.settingWrites++),
      },
    },
  };
});
vi.mock("@/lib/audit/log", () => ({ logAudit: vi.fn(async () => undefined) }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));

import { recordContactOptOut } from "@/lib/contact-optout";
import { OutboundGuardBlockedError } from "@/lib/outbound-guard";
import {
  assertProactiveScopeAllowed,
  checkContactProactiveOptOut,
  isProactiveSendHeldError,
  proactivePayloadMark,
  withProactiveSendScope,
} from "@/lib/proactive-send-guard";
import { guardQueueJob, runProactiveAwareJob, type QueueGuardInput } from "@/lib/proactive-send-queue";

const T0 = new Date("2026-12-11T10:00:00Z");
const NOW = 1_800_000_000_000;
const block = (org = "org-1", contact = "ct-1") => recordContactOptOut({ organizationId: org, contactId: contact, source: "human", eventAt: T0 });
const job = () => ({ id: "job-1", moveToDelayed: vi.fn(async () => undefined) });
const input = (proactive: unknown, onOptedOut?: QueueGuardInput["onOptedOut"]): QueueGuardInput => ({
  queue: "meta-outbound",
  payload: { guardVersion: 1, proactive: proactive as never },
  resolveOrganizationId: async () => "org-1",
  onOptedOut,
});

beforeEach(() => {
  h.fake!.rows.length = 0;
  h.fake!.state.failReads = false;
  h.fake!.state.reads = 0;
  h.settingWrites = 0;
  h.config = null;
  delete process.env.CONTACT_OPTOUT_ENFORCE_DISABLED;
});

describe("última milha: escopo com contactId", () => {
  it("contato bloqueado: lança o erro terminal da trava (UnrecoverableError, sem nova tentativa) com motivo próprio", async () => {
    await block();
    const err = await withProactiveSendScope("campaign", () => assertProactiveScopeAllowed("meta"), "org-1", "ct-1").catch((e) => e);
    expect(err).toBeInstanceOf(OutboundGuardBlockedError);
    expect(err).toMatchObject({ reason: "contact_opted_out", origin: "campaign", name: "UnrecoverableError" });
    expect(err.message).toContain("CONTACT_OPTED_OUT");
  });

  it("vale para agenda, inatividade, automação, e-mail de automação, agendada, API e pesquisa", async () => {
    await block();
    for (const origin of ["agenda", "inactivity", "automation", "automation_email", "scheduled_message", "api_external", "csat"] as const) {
      const err = await withProactiveSendScope(origin, () => assertProactiveScopeAllowed("meta"), "org-1", "ct-1").catch((e) => e);
      expect(err, origin).toMatchObject({ reason: "contact_opted_out" });
    }
  });

  it("resposta ao cliente (agente em turno, chamada perdida, aviso a terceiro) não é barrada", async () => {
    await block();
    for (const origin of ["agent_template", "agent_flow", "missed_call_offer", "stakeholder_notify", "group_send"] as const) {
      await expect(withProactiveSendScope(origin, () => assertProactiveScopeAllowed("meta"), "org-1", "ct-1")).resolves.toBeUndefined();
    }
  });

  it("mensagem receptiva (sem escopo) e humano no inbox: nem leem a tabela", async () => {
    await block();
    h.fake!.state.reads = 0;
    await expect(assertProactiveScopeAllowed("meta")).resolves.toBeUndefined();
    expect(h.fake!.state.reads).toBe(0);
  });

  it("contato sem registro e escopo sem contactId: inalterados, sem leitura da tabela quando não há contato", async () => {
    await expect(withProactiveSendScope("campaign", () => assertProactiveScopeAllowed("meta"), "org-1", "ct-sem-registro")).resolves.toBeUndefined();
    h.fake!.state.reads = 0;
    await expect(withProactiveSendScope("campaign", () => assertProactiveScopeAllowed("meta"), "org-1")).resolves.toBeUndefined();
    expect(h.fake!.state.reads).toBe(0);
  });

  it("outra organização com o mesmo contato não é barrada", async () => {
    await block("org-ead", "ct-1");
    await expect(withProactiveSendScope("campaign", () => assertProactiveScopeAllowed("meta"), "org-dna", "ct-1")).resolves.toBeUndefined();
  });

  it("falha de leitura RETÉM (ProactiveSendHeldError), não bloqueia nem envia", async () => {
    await block();
    h.fake!.state.failReads = true;
    const err = await withProactiveSendScope("campaign", () => assertProactiveScopeAllowed("meta"), "org-1", "ct-1").catch((e) => e);
    expect(isProactiveSendHeldError(err)).toBe(true);
    expect(err).toMatchObject({ reason: "read_failed" });
  });

  it("enforce=false na organização e a variável de emergência soltam; a gravação continua", async () => {
    await block();
    h.config = JSON.stringify({ enforce: false });
    expect(await checkContactProactiveOptOut({ organizationId: "org-1", contactId: "ct-1", origin: "campaign" })).toEqual({ allowed: true });
    h.config = null;
    process.env.CONTACT_OPTOUT_ENFORCE_DISABLED = "1";
    expect(await checkContactProactiveOptOut({ organizationId: "org-1", contactId: "ct-1", origin: "campaign" })).toEqual({ allowed: true });
    expect(h.fake!.rows).toHaveLength(1);
  });

  it("50 bloqueios por opt-out não acionam o kill switch nem o disjuntor da organização", async () => {
    await block();
    for (let i = 0; i < 50; i++) {
      await withProactiveSendScope("campaign", () => assertProactiveScopeAllowed("meta"), "org-1", "ct-1").catch(() => undefined);
    }
    expect(h.settingWrites).toBe(0);
  });
});

describe("fila: carimbo com contactId", () => {
  it("o enfileiramento carimba o contactId do escopo", async () => {
    const mark = await withProactiveSendScope("campaign", async () => proactivePayloadMark("org-1"), "org-1", "ct-1");
    expect(mark).toEqual({ origin: "campaign", organizationId: "org-1", contactId: "ct-1" });
    const none = await withProactiveSendScope("campaign", async () => proactivePayloadMark("org-1"), "org-1");
    expect(none).toEqual({ origin: "campaign", organizationId: "org-1" });
  });

  it("job enfileirado antes do pedido: descartado sem nova tentativa, mensagem marcada com o motivo", async () => {
    await block();
    const onOptedOut = vi.fn(async () => undefined);
    const j = job();
    const r = await guardQueueJob(j, "tok", input({ origin: "campaign", organizationId: "org-1", contactId: "ct-1" }, onOptedOut), () => NOW);
    expect(r).toEqual({ action: "discard" });
    expect(onOptedOut).toHaveBeenCalledWith(expect.objectContaining({ origin: "campaign", message: expect.stringContaining("CONTACT_OPTED_OUT") }));
    expect(j.moveToDelayed).not.toHaveBeenCalled();
  });

  it("runProactiveAwareJob não chama o provedor para contato bloqueado", async () => {
    await block();
    const fn = vi.fn(async () => "sent");
    await runProactiveAwareJob(job(), "tok", input({ origin: "campaign", organizationId: "org-1", contactId: "ct-1" }), fn, () => NOW);
    expect(fn).not.toHaveBeenCalled();
  });

  it("falha de leitura na fila: retém (DelayedError), nem descarta nem envia", async () => {
    await block();
    h.fake!.state.failReads = true;
    const j = job();
    await expect(guardQueueJob(j, "tok", input({ origin: "campaign", organizationId: "org-1", contactId: "ct-1" }), () => NOW)).rejects.toBeInstanceOf(DelayedError);
  });

  it("contato livre: segue e o escopo do consumidor leva o contactId", async () => {
    const r = await guardQueueJob(job(), "tok", input({ origin: "campaign", organizationId: "org-1", contactId: "ct-1" }), () => NOW);
    expect(r).toEqual({ action: "proceed", mark: { origin: "campaign", organizationId: "org-1", contactId: "ct-1" } });
  });
});
