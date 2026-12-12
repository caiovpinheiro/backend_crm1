/**
 * Decisão central de envio (PR 421): classificador puro (tabela completa) e a
 * decisão na última etapa (consulta tri-estado, falha segura, resolução pelo
 * destino, kill switch, configuração).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma-base", async () => (await import("@/test-setup/outbound-prisma-mock")).prismaBaseMock());

import { OutboundGuardBlockedError } from "@/lib/outbound-guard";
import {
  assertOutboundAllowed,
  classifyOutbound,
  decideOutbound,
  precheckOutbound,
  purposeFromScope,
  type ClassifyFacts,
  type OutboundClass,
  type OutboundPurpose,
  type TemplateCategory,
} from "@/lib/outbound-decision";
import { isProactiveSendHeldError, withProactiveSendScope } from "@/lib/proactive-send-guard";
import { harnessState, inOrg, installWorld, uninstallWorld } from "@/test-setup/outbound-harness";
import type { OutboundWorld } from "@/test-setup/outbound-world";

describe("classifyOutbound: tabela completa", () => {
  const purposes: OutboundPurpose[] = ["resposta_possivel", "proativa", "massa"];
  const categories: TemplateCategory[] = ["MARKETING", "UTILITY", "AUTHENTICATION", "UNKNOWN"];
  const contents: ClassifyFacts["content"][] = [
    { kind: "livre" },
    { kind: "nao_comunicacao" },
    ...categories.map((category) => ({ kind: "modelo" as const, category })),
  ];
  const bools = [false, true];
  const all: Array<{ f: ClassifyFacts; c: OutboundClass }> = [];
  for (const purpose of purposes) for (const content of contents) for (const replyContext of bools) for (const operationalLink of bools) for (const authenticationProcess of bools) {
    const f = { purpose, content, replyContext, operationalLink, authenticationProcess };
    all.push({ f, c: classifyOutbound(f) });
  }

  it("toda combinação devolve uma classe conhecida", () => {
    expect(all.length).toBe(3 * 6 * 8);
    for (const { c } of all) expect(["RESPOSTA", "OPERACIONAL", "PROATIVA", "NAO_COMUNICACAO"]).toContain(c);
  });

  it("o ator nunca é entrada: o tipo não tem o campo e a função ignora qualquer um", () => {
    const base: ClassifyFacts = { purpose: "resposta_possivel", content: { kind: "livre" }, replyContext: true, operationalLink: false, authenticationProcess: false };
    // @ts-expect-error o ator não faz parte dos fatos
    const withActor: ClassifyFacts = { ...base, actor: "HUMAN" };
    expect(classifyOutbound(withActor)).toBe(classifyOutbound({ ...base, ...({ actor: "AI" } as object) } as ClassifyFacts));
    expect(classifyOutbound(base)).toBe("RESPOSTA");
  });

  it("reação, leitura e digitando nunca são comunicação nova, qualquer finalidade", () => {
    for (const { f, c } of all.filter((x) => x.f.content.kind === "nao_comunicacao")) expect(c, JSON.stringify(f)).toBe("NAO_COMUNICACAO");
  });

  it("envio em massa é sempre comercial, qualquer categoria, contexto ou vínculo (decisão 4)", () => {
    for (const { f, c } of all.filter((x) => x.f.purpose === "massa" && x.f.content.kind !== "nao_comunicacao")) expect(c, JSON.stringify(f)).toBe("PROATIVA");
  });

  it("MARKETING e categoria desconhecida respeitam o bloqueio, até no contexto de resposta (decisão 1, regra 2)", () => {
    for (const { f, c } of all.filter((x) => x.f.content.kind === "modelo" && (x.f.content.category === "MARKETING" || x.f.content.category === "UNKNOWN"))) {
      expect(c, JSON.stringify(f)).toBe("PROATIVA");
    }
  });

  it("AUTHENTICATION só passa com processo de autenticação do sistema; hoje nenhum existe", () => {
    for (const { f, c } of all.filter((x) => x.f.content.kind === "modelo" && x.f.content.category === "AUTHENTICATION" && x.f.purpose !== "massa")) {
      expect(c, JSON.stringify(f)).toBe(f.authenticationProcess ? "OPERACIONAL" : "PROATIVA");
    }
  });

  it("UTILITY: a categoria sozinha não autoriza; precisa de vínculo ou de contexto de resposta", () => {
    const util = (purpose: OutboundPurpose, replyContext: boolean, operationalLink: boolean) =>
      classifyOutbound({ purpose, content: { kind: "modelo", category: "UTILITY" }, replyContext, operationalLink, authenticationProcess: false });
    expect(util("proativa", false, false)).toBe("PROATIVA");
    expect(util("proativa", true, false)).toBe("PROATIVA");
    expect(util("proativa", false, true)).toBe("OPERACIONAL");
    expect(util("resposta_possivel", false, false)).toBe("PROATIVA");
    expect(util("resposta_possivel", true, false)).toBe("RESPOSTA");
    expect(util("resposta_possivel", false, true)).toBe("OPERACIONAL");
  });

  it("texto livre só é resposta com finalidade de resposta E contexto verificado", () => {
    const free = (purpose: OutboundPurpose, replyContext: boolean) =>
      classifyOutbound({ purpose, content: { kind: "livre" }, replyContext, operationalLink: true, authenticationProcess: false });
    expect(free("resposta_possivel", true)).toBe("RESPOSTA");
    expect(free("resposta_possivel", false)).toBe("PROATIVA");
    expect(free("proativa", true)).toBe("PROATIVA");
  });

  it("finalidade vem da origem do escopo (código do sistema), não do que o emissor declara", () => {
    expect(purposeFromScope(undefined)).toBe("resposta_possivel");
    expect(purposeFromScope({ origin: "campaign" })).toBe("massa");
    expect(purposeFromScope({ origin: "automation", massa: true })).toBe("massa");
    for (const origin of ["automation", "automation_email", "scheduled_message", "inactivity", "csat", "api_external", "stakeholder_notify", "email_rule_forward", "legacy_queue_job", "group_send"] as const) {
      expect(purposeFromScope({ origin }), origin).toBe("proativa");
    }
    for (const origin of ["agent_template", "agent_flow", "missed_call_offer"] as const) expect(purposeFromScope({ origin }), origin).toBe("resposta_possivel");
    expect(purposeFromScope({ origin: "agenda" })).toBe("proativa");
    expect(purposeFromScope({ origin: "agenda", requestRef: { kind: "agenda_scheduled", id: "x" } })).toBe("resposta_possivel");
  });
});

describe("decideOutbound / assertOutboundAllowed", () => {
  let world: OutboundWorld;
  beforeEach(() => {
    world = installWorld();
    delete process.env.CONTACT_OPTOUT_ENFORCE_DISABLED;
  });
  afterEach(() => uninstallWorld());

  const phone = "+5511987654321";
  const text = { kind: "livre" } as const;
  const dest = (extra: object = {}) => ({ phones: [phone], ...extra });
  const send = (content: object = text, extra: object = {}) =>
    inOrg(() => assertOutboundAllowed({ point: "meta", destination: dest(), content: content as never, channelId: "ch-1", ...extra }));

  it("contato sem registro: passa, com exatamente 1 leitura e nenhuma de contexto", async () => {
    world.contact({ id: "ct", phone });
    await expect(send()).resolves.toBeUndefined();
    expect(world.w.reads).toEqual({ lookup: 1, resolve: 0, context: 0, link: 0, agents: 0 });
  });

  it("reação e leitura: não são comunicação, não leem o bloqueio", async () => {
    const c = world.contact({ phone });
    world.block(c.id);
    await expect(send({ kind: "nao_comunicacao" })).resolves.toBeUndefined();
    expect(world.w.reads.lookup).toBe(0);
  });

  it("grupo e e-mail transacional são NAO_CONTATO: decisão explícita, sem leitura", async () => {
    const c = world.contact({ phone });
    world.block(c.id);
    await expect(send(text, { nonContact: true })).resolves.toBeUndefined();
    expect(world.w.reads.lookup).toBe(0);
  });

  it("bloqueado sem contexto: bloqueia (terminal, motivo contact_opted_out)", async () => {
    const c = world.contact({ phone });
    world.block(c.id);
    const err = await send().catch((e) => e);
    expect(err).toBeInstanceOf(OutboundGuardBlockedError);
    expect(err).toMatchObject({ reason: "contact_opted_out", name: "UnrecoverableError" });
    expect(err.message).toContain("CONTACT_OPTED_OUT");
  });

  it("bloqueado com o cliente escrevendo há 1 h na conversa ativa do mesmo canal: resposta, passa", async () => {
    const c = world.contact({ phone });
    world.block(c.id);
    world.inbound(world.conversation({ contactId: c.id }).id, { hoursAgo: 1 });
    await expect(send()).resolves.toBeUndefined();
  });

  it("consulta do bloqueio indisponível: texto em contexto sai; abertura de contato é retida (read_failed)", async () => {
    const c = world.contact({ phone });
    world.inbound(world.conversation({ contactId: c.id }).id, { hoursAgo: 1 });
    world.w.fail.add("lookup");
    await expect(send()).resolves.toBeUndefined();
    const other = world.contact({ phone: "+5521955554444" });
    const err = await inOrg(() => assertOutboundAllowed({ point: "meta", destination: { phones: [other.phone!] }, content: text, channelId: "ch-1" })).catch((e) => e);
    expect(isProactiveSendHeldError(err)).toBe(true);
    expect(err).toMatchObject({ reason: "read_failed" });
  });

  it("falha de consulta NÃO é ausência comprovada: sem identificador do destino, retém", async () => {
    const err = await inOrg(() => assertOutboundAllowed({ point: "meta", destination: {}, content: text })).catch((e) => e);
    expect(isProactiveSendHeldError(err)).toBe(true);
    expect(err).toMatchObject({ reason: "read_failed" });
  });

  it("sem organização resolvível e sem escopo: retém (no_org), nunca passa em silêncio", async () => {
    const err = await assertOutboundAllowed({ point: "meta", destination: dest(), content: text }).catch((e) => e);
    expect(isProactiveSendHeldError(err)).toBe(true);
    expect(err).toMatchObject({ reason: "no_org" });
  });

  it("organização vem do dono do canal quando faltam escopo e contexto", async () => {
    const c = world.contact({ phone });
    world.block(c.id);
    const err = await assertOutboundAllowed({
      point: "meta", destination: dest(), content: text,
      resolveChannel: async () => ({ organizationId: "org-1", channelId: "ch-1" }),
    }).catch((e) => e);
    expect(err).toBeInstanceOf(OutboundGuardBlockedError);
  });

  it("outra organização com o mesmo telefone não é barrada", async () => {
    const c = world.contact({ phone, organizationId: "org-2" });
    world.block(c.id, { organizationId: "org-2" });
    await expect(send()).resolves.toBeUndefined();
  });

  it("falha na leitura de um fato de que o envio dependia: retém, não decide", async () => {
    const c = world.contact({ phone });
    world.block(c.id);
    world.w.fail.add("context");
    const err = await send().catch((e) => e);
    expect(isProactiveSendHeldError(err)).toBe(true);
    expect(err).toMatchObject({ reason: "read_failed" });
  });

  it("kill switch vem primeiro e continua valendo dentro de escopo proativo", async () => {
    harnessState.settings["proactive.sendsStopped"] = "true";
    const err = await inOrg(() => withProactiveSendScope("campaign", () => assertOutboundAllowed({ point: "meta", destination: dest(), content: text }), "org-1")).catch((e) => e);
    expect(err).toMatchObject({ code: "PROACTIVE_SENDS_STOPPED", reason: "stopped" });
    expect(world.w.reads.lookup).toBe(0);
  });

  it("contactId do escopo é só mais um sinal: some do escopo e o destino ainda barra", async () => {
    const c = world.contact({ phone });
    world.block(c.id);
    const err = await inOrg(() => withProactiveSendScope("campaign", () => assertOutboundAllowed({ point: "meta", destination: dest(), content: text }), "org-1")).catch((e) => e);
    expect(err).toBeInstanceOf(OutboundGuardBlockedError);
    expect(err).toMatchObject({ origin: "campaign" });
  });

  it("N5: nem `enforce:false` na organização nem a variável CONTACT_OPTOUT_ENFORCE_DISABLED desligam a proteção (proteção essencial)", async () => {
    const c = world.contact({ phone });
    world.block(c.id);
    harnessState.settings["contact.optOut"] = JSON.stringify({ enforce: false });
    await expect(send()).rejects.toMatchObject({ reason: "contact_opted_out" });
    harnessState.settings["contact.optOut"] = null;
    process.env.CONTACT_OPTOUT_ENFORCE_DISABLED = "1";
    await expect(send()).rejects.toMatchObject({ reason: "contact_opted_out" });
    await expect(send({ kind: "modelo", category: async () => "MARKETING" })).rejects.toMatchObject({ reason: "contact_opted_out" });
  });

  it("escopo com org canônica (consumidor de fila) lê essa org mesmo sem contexto de requisição", async () => {
    harnessState.settings["proactive.sendsStopped"] = "true";
    const err = await withProactiveSendScope("automation", () => assertOutboundAllowed({ point: "baileys", destination: dest(), content: text }), "org-1").catch((e) => e);
    expect(err).toMatchObject({ reason: "stopped", origin: "automation" });
  });

  it("escopo proativo sem organização: retém (no_org), como o kill switch sempre fez", async () => {
    const err = await withProactiveSendScope("campaign", () => assertOutboundAllowed({ point: "baileys", destination: dest(), content: text })).catch((e) => e);
    expect(err).toMatchObject({ reason: "no_org" });
  });

  it("decideOutbound devolve o veredito e a classe", async () => {
    const c = world.contact({ phone });
    world.block(c.id);
    const v = await decideOutbound({ point: "meta", destination: dest(), content: text, organizationId: "org-1", channelId: "ch-1" });
    expect(v).toMatchObject({ verdict: "block", klass: "PROATIVA" });
  });

  it("precheckOutbound devolve 409 / 423 com os códigos das rotas", async () => {
    const c = world.contact({ phone });
    world.block(c.id);
    const blocked = await precheckOutbound({ point: "manual", destination: dest(), content: text, organizationId: "org-1", channelId: "ch-1" });
    expect(blocked).toMatchObject({ ok: false, status: 409, code: "CONTACT_OPTED_OUT" });
    world.w.fail.add("context");
    const held = await precheckOutbound({ point: "manual", destination: dest(), content: text, organizationId: "org-1", channelId: "ch-1" });
    expect(held).toMatchObject({ ok: false, status: 423, code: "PROACTIVE_SENDS_STOPPED" });
    world.w.fail.clear();
    world.block("outro-sem-contato");
    const ok = await precheckOutbound({ point: "manual", destination: { phones: ["+5531933332222"] }, content: text, organizationId: "org-1" });
    expect(ok).toEqual({ ok: true });
  });
});
