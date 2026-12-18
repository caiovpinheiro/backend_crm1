/**
 * Trava de última milha contra rajada: duplicata, teto por conversa e
 * disjuntor automático. Nenhum envio real: provedor simulado, banco
 * simulado, armazenamento em memória (mesma interface atômica do Redis).
 */
import * as bullmq from "bullmq";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  settings: new Map<string, string>(),
  upserts: [] as Array<{ key: string; value: string }>,
  audits: [] as Array<Record<string, unknown>>,
  admins: [{ id: "adm-1", email: "a1@x.test" }, { id: "adm-2", email: "a2@x.test" }] as Array<{ id: string; email: string }>,
  push: vi.fn(async (_ids: string[], _p: unknown) => ({ delivered: 0, targetedUsers: 0 })),
  mail: vi.fn(async (_i: unknown) => ({ sent: true as const })),
  bumps: [] as string[],
}));

const k = (org: string, key: string) => `${org}|${key}`;
vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    organizationSetting: {
      findFirst: vi.fn(async (a: { where: { organizationId: string; key: string } }) => {
        const v = h.settings.get(k(a.where.organizationId, a.where.key));
        return v === undefined ? null : { value: v, updatedAt: new Date() };
      }),
      upsert: vi.fn(async (a: { where: { organizationId_key: { organizationId: string; key: string } }; update: { value: string } }) => {
        const { organizationId, key } = a.where.organizationId_key;
        h.settings.set(k(organizationId, key), a.update.value);
        h.upserts.push({ key, value: a.update.value });
        return {};
      }),
    },
    user: { findMany: vi.fn(async () => h.admins) },
    organization: { findUnique: vi.fn(async () => ({ name: "Org Teste" })) },
  },
}));
vi.mock("@/lib/audit/log", () => ({ logAudit: vi.fn(async (a: Record<string, unknown>) => void h.audits.push(a)) }));
vi.mock("@/lib/cache/versions", () => ({
  bumpCacheVersion: vi.fn(async (n: string) => void h.bumps.push(n)),
  cacheVersionName: (a: string, b: string) => `${a}:${b}`,
}));
vi.mock("@/lib/web-push", () => ({ sendPushToUsers: h.push }));
vi.mock("@/lib/mail/send", () => ({ sendOutboundGuardTrippedEmail: h.mail }));
vi.mock("@/lib/webhook-context", () => ({ withSystemContext: (_o: string, fn: () => unknown) => fn() }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));

import {
  __resetOutboundGuardForTests,
  __setOutboundGuardStoreForTests,
  createMemoryGuardStore,
  fingerprintBaileysContent,
  fingerprintMetaBody,
  guardedOutboundSend,
  isDefinitiveSendRejection,
  isOutboundGuardBlockedError,
  noteInboundFromContact,
  OutboundGuardBlockedError,
  parseOutboundGuardConfig,
  reserveOutbound,
  withOutboundGuardScope,
} from "./outbound-guard";
import { withProactiveSendScope } from "./proactive-send-guard";
import { runWithContext } from "./request-context";

const text = (to: string, body: string) => JSON.stringify({ messaging_product: "whatsapp", to, type: "text", text: { body } });

type Actor = "HUMAN" | "AI" | "AUTOMATION" | "SYSTEM";
const as = <T>(org: string, actor: Actor, fn: () => Promise<T>) =>
  runWithContext({ organizationId: org, userId: "u", isSuperAdmin: false, actor: { type: actor } }, fn) as Promise<T>;

/** "Envia" uma mensagem de texto pelo último passo; conta o que chegou ao provedor. */
function makeSender() {
  const sent: string[] = [];
  const send = (org: string, actor: Actor, to: string, body: string, channel = "chan-1") =>
    as(org, actor, () =>
      guardedOutboundSend({ point: "meta", channelKey: channel, fingerprint: fingerprintMetaBody(text(to, body)) }, async () => {
        sent.push(`${org}|${to}|${body}`);
      }),
    );
  return { sent, send };
}

const settle = <T>(ps: Array<Promise<T>>) => Promise.allSettled(ps);
const blockedOf = (rs: PromiseSettledResult<unknown>[]) => rs.filter((r) => r.status === "rejected" && isOutboundGuardBlockedError(r.reason));

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv("OUTBOUND_GUARD_DISABLED", "");
  h.settings.clear();
  h.upserts.length = 0;
  h.audits.length = 0;
  h.bumps.length = 0;
  h.push.mockClear();
  h.mail.mockClear();
  __resetOutboundGuardForTests();
  __setOutboundGuardStoreForTests(createMemoryGuardStore());
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  __resetOutboundGuardForTests();
});

describe("trava de duplicata", () => {
  it("10 envios idênticos simultâneos para a mesma conversa: 1 enviado, 9 retidos", async () => {
    const { sent, send } = makeSender();
    const rs = await settle(Array.from({ length: 10 }, () => send("org-1", "AUTOMATION", "5511900000001", "Olá, tudo bem?")));
    expect(sent).toHaveLength(1);
    expect(blockedOf(rs)).toHaveLength(9);
    const err = (blockedOf(rs)[0] as PromiseRejectedResult).reason as OutboundGuardBlockedError;
    expect(err.reason).toBe("duplicate");
    expect(err.message).toMatch(/Retida pela trava de envio/);
  });

  it("a mesma mensagem para conversas diferentes: todas enviadas", async () => {
    const { sent, send } = makeSender();
    const rs = await settle(Array.from({ length: 10 }, (_, i) => send("org-1", "AI", `55119000000${10 + i}`, "Olá, tudo bem?")));
    expect(blockedOf(rs)).toHaveLength(0);
    expect(sent).toHaveLength(10);
  });

  it("resposta em 3 balões diferentes: 3 enviadas", async () => {
    const { sent, send } = makeSender();
    for (const b of ["Oi!", "Tenho duas opções para você.", "Qual prefere?"]) await send("org-1", "AI", "5511900000002", b);
    expect(sent).toHaveLength(3);
  });

  it("normaliza espaços: mesmo texto com espaçamento diferente é duplicata", async () => {
    const { sent, send } = makeSender();
    await send("org-1", "AI", "5511900000003", "Olá   mundo ");
    await expect(send("org-1", "AI", "5511900000003", " Olá mundo")).rejects.toBeInstanceOf(OutboundGuardBlockedError);
    expect(sent).toHaveLength(1);
  });

  it("depois da janela de 10 min a mesma mensagem volta a sair", async () => {
    vi.useFakeTimers();
    const { sent, send } = makeSender();
    await send("org-1", "AI", "5511900000004", "lembrete");
    await expect(send("org-1", "AI", "5511900000004", "lembrete")).rejects.toBeInstanceOf(OutboundGuardBlockedError);
    vi.setSystemTime(Date.now() + 601_000);
    await send("org-1", "AI", "5511900000004", "lembrete");
    expect(sent).toHaveLength(2);
  });

  it("template: nome + parâmetros; mídia: id", () => {
    const tpl = (name: string, v: string) =>
      JSON.stringify({ to: "5511900000005", type: "template", template: { name, language: { code: "pt_BR" }, components: [{ type: "body", parameters: [{ type: "text", text: v }] }] } });
    expect(fingerprintMetaBody(tpl("a", "x"))?.hash).toBe(fingerprintMetaBody(tpl("a", "x"))?.hash);
    expect(fingerprintMetaBody(tpl("a", "x"))?.hash).not.toBe(fingerprintMetaBody(tpl("a", "y"))?.hash);
    expect(fingerprintMetaBody(tpl("a", "x"))?.hash).not.toBe(fingerprintMetaBody(tpl("b", "x"))?.hash);
    const img = (id: string) => JSON.stringify({ to: "5511900000005", type: "image", image: { id } });
    expect(fingerprintMetaBody(img("m1"))?.hash).not.toBe(fingerprintMetaBody(img("m2"))?.hash);
  });

  it("reação e leitura não são mensagem: fora da trava", () => {
    expect(fingerprintMetaBody(JSON.stringify({ to: "5511", type: "reaction", reaction: { emoji: "x" } }))).toBeNull();
    expect(fingerprintBaileysContent("5511@s.whatsapp.net", { react: { text: "x", key: {} } })).toBeNull();
  });
});

describe("teto por conversa", () => {
  it("a 7ª mensagem não humana em 60 s é retida; a janela desliza", async () => {
    vi.useFakeTimers();
    const { sent, send } = makeSender();
    for (let i = 1; i <= 6; i++) await send("org-1", "AUTOMATION", "5511900000010", `balão ${i}`);
    const err = await send("org-1", "AUTOMATION", "5511900000010", "balão 7").catch((e) => e);
    expect(err).toMatchObject({ reason: "conversation_cap" });
    expect(sent).toHaveLength(6);
    vi.setSystemTime(Date.now() + 61_000);
    await send("org-1", "AUTOMATION", "5511900000010", "balão 8");
    expect(sent).toHaveLength(7);
  });

  it("o 3º envio proativo em 10 min é retido (e o excedente nunca sai depois)", async () => {
    const { sent, send } = makeSender();
    const proactive = (body: string) =>
      withProactiveSendScope("inactivity", () => send("org-1", "SYSTEM", "5511900000011", body), "org-1");
    await proactive("lembrete 1");
    await proactive("lembrete 2");
    const err = await proactive("lembrete 3").catch((e) => e);
    expect(err).toMatchObject({ reason: "proactive_cap" });
    expect(sent).toHaveLength(2);
    // Retido não é reenfileirado: o erro é terminal para o BullMQ.
    expect(err.name).toBe(new bullmq.UnrecoverableError().name);
  });

  it("bloqueado por teto libera a chave de duplicata (a mensagem não foi enviada)", async () => {
    const { sent, send } = makeSender();
    for (let i = 1; i <= 6; i++) await send("org-1", "AI", "5511900000012", `m${i}`);
    await expect(send("org-1", "AI", "5511900000012", "m7")).rejects.toMatchObject({ reason: "conversation_cap" });
    // Sem a liberação, o m7 ficaria preso como "duplicata" depois do teto.
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 61_000);
    await send("org-1", "AI", "5511900000012", "m7");
    expect(sent).toHaveLength(7);
  });
});

describe("humano fora da trava", () => {
  it("atendente mandando igual 2x: 2 enviadas; e passa do teto", async () => {
    const { sent, send } = makeSender();
    await send("org-1", "HUMAN", "5511900000020", "ok");
    await send("org-1", "HUMAN", "5511900000020", "ok");
    for (let i = 0; i < 10; i++) await send("org-1", "HUMAN", "5511900000020", `msg ${i}`);
    expect(sent).toHaveLength(12);
  });

  it("job de fila carimbado como humano (sem ator no contexto) também é isento", async () => {
    const { sent } = makeSender();
    const go = () =>
      withOutboundGuardScope({ sender: "human", organizationId: "org-1" }, () =>
        guardedOutboundSend({ point: "baileys", channelKey: "c", fingerprint: fingerprintBaileysContent("5511900000021@s.whatsapp.net", { text: "oi" }) }, async () => void sent.push("x")),
      );
    await go();
    await go();
    expect(sent).toHaveLength(2);
  });
});

describe("falha de envio e retry", () => {
  it("envio falho libera a chave: a nova tentativa passa", async () => {
    const { sent } = makeSender();
    const attempt = (fail: boolean) =>
      as("org-1", "AI", () =>
        guardedOutboundSend({ point: "meta", channelKey: "c", fingerprint: fingerprintMetaBody(text("5511900000030", "oi")) }, async () => {
          if (fail) throw new Error("Meta fora do ar");
          sent.push("ok");
        }),
      );
    await expect(attempt(true)).rejects.toThrow("Meta fora do ar");
    await attempt(false);
    expect(sent).toEqual(["ok"]);
  });

  it("retido é terminal (UnrecoverableError): nunca vira retry em loop", async () => {
    const { send } = makeSender();
    await send("org-1", "AI", "5511900000031", "x");
    const err = await send("org-1", "AI", "5511900000031", "x").catch((e) => e);
    expect(err.name).toBe(new bullmq.UnrecoverableError().name);
    expect(err.code).toBe("OUTBOUND_GUARD_BLOCKED");
  });
});

describe("configuração e emergência", () => {
  it("OUTBOUND_GUARD_DISABLED=1: nada bloqueia", async () => {
    vi.stubEnv("OUTBOUND_GUARD_DISABLED", "1");
    const { sent, send } = makeSender();
    for (let i = 0; i < 10; i++) await send("org-1", "AUTOMATION", "5511900000040", "igual");
    expect(sent).toHaveLength(10);
  });

  it("desligada por org: só aquela org passa", async () => {
    h.settings.set(k("org-off", "outbound.guard"), JSON.stringify({ enabled: false }));
    const { sent, send } = makeSender();
    await send("org-off", "AI", "5511900000041", "igual");
    await send("org-off", "AI", "5511900000041", "igual");
    await send("org-on", "AI", "5511900000041", "igual");
    await expect(send("org-on", "AI", "5511900000041", "igual")).rejects.toBeInstanceOf(OutboundGuardBlockedError);
    expect(sent).toHaveLength(3);
  });

  it("limites ajustáveis por org; valor inválido volta ao padrão e a trava segue LIGADA", async () => {
    h.settings.set(k("org-1", "outbound.guard"), JSON.stringify({ convMax: 2, convWindowSec: 60 }));
    const { sent, send } = makeSender();
    await send("org-1", "AI", "5511900000042", "a");
    await send("org-1", "AI", "5511900000042", "b");
    await expect(send("org-1", "AI", "5511900000042", "c")).rejects.toMatchObject({ reason: "conversation_cap" });
    expect(sent).toHaveLength(2);
    expect(parseOutboundGuardConfig(null)).toMatchObject({ enabled: true, dupWindowSec: 600, convMax: 6, convWindowSec: 60, proactiveMax: 2, proactiveWindowSec: 600, breakerBlocks: 20, breakerWindowSec: 300, breakerConversations: 10, releaseOnAmbiguousError: false, holdCampaignOnAmbiguousError: false });
    expect(parseOutboundGuardConfig("lixo")).toMatchObject({ enabled: true, convMax: 6 });
    expect(parseOutboundGuardConfig(JSON.stringify({ convMax: -3, enabled: "nao" }))).toMatchObject({ enabled: true, convMax: 6 });
  });

  it("isolamento entre orgs: mesmo destinatário e conteúdo em orgs diferentes não se bloqueiam", async () => {
    const { sent, send } = makeSender();
    await send("org-A", "AI", "5511900000043", "igual");
    await send("org-B", "AI", "5511900000043", "igual");
    expect(sent).toHaveLength(2);
    // e o teto é por org: esgotar a A não toca a B
    for (let i = 0; i < 5; i++) await send("org-A", "AI", "5511900000043", `x${i}`);
    await expect(send("org-A", "AI", "5511900000043", "y")).rejects.toMatchObject({ reason: "conversation_cap" });
    await send("org-B", "AI", "5511900000043", "y");
  });
});

describe("falha do Redis", () => {
  it("fail-open: o envio sai; erro interno da trava não derruba o atendimento", async () => {
    __setOutboundGuardStoreForTests({
      claim: async () => { throw new Error("redis caiu"); },
      release: async () => undefined,
      slide: async () => true,
      record: async () => [],
      get: async () => null,
      bump: async () => 1,
    });
    const { sent, send } = makeSender();
    await send("org-1", "AI", "5511900000050", "oi");
    expect(sent).toEqual(["org-1|5511900000050|oi"]);
  });
});

describe("disjuntor automático por org", () => {
  const burst = async (org: string, n: number, perConversation = false) => {
    const { sent, send: rawSend } = makeSender();
    // Inatividade: origem do incidente, duplicata conta desde a 1ª.
    const send: typeof rawSend = (o, ...rest) => withProactiveSendScope("inactivity", () => rawSend(o, ...rest), o);
    await send(org, "AUTOMATION", "5511900000060", "rajada");
    const results: unknown[] = [];
    for (let i = 0; i < n; i++) {
      results.push(await send(org, "AUTOMATION", perConversation ? `55119100000${String(i).padStart(2, "0")}` : "5511900000060", perConversation ? "rajada" : "rajada").catch((e) => e));
      if (perConversation) await send(org, "AUTOMATION", `55119100000${String(i).padStart(2, "0")}`, "rajada").catch(() => undefined);
    }
    return { sent, results };
  };

  it("20 bloqueios em 5 min: aciona o kill switch UMA vez, grava a trilha e avisa os admins", async () => {
    await burst("org-1", 30);
    const stops = h.upserts.filter((u) => u.key === "proactive.sendsStopped");
    expect(stops).toEqual([{ key: "proactive.sendsStopped", value: "true" }]);
    expect(h.upserts.filter((u) => u.key === "proactive.holdMaxHours")).toEqual([{ key: "proactive.holdMaxHours", value: "1" }]);
    expect(h.bumps).toEqual(["org_settings:org-1"]);
    expect(h.audits).toHaveLength(1);
    expect(h.audits[0]).toMatchObject({
      entity: "settings",
      entityId: "proactive.sendsStopped",
      action: "proactive_sends_stop",
      organizationId: "org-1",
      actorId: null,
      actorEmail: "sistema — disjuntor automático",
      after: { stopped: true, holdMaxHours: 1 },
    });
    expect((h.audits[0].metadata as { reason: string }).reason).toMatch(/Disjuntor automático/);
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(h.push.mock.calls[0][0]).toEqual(["adm-1", "adm-2"]);
    expect(h.mail).toHaveBeenCalledTimes(2);
  });

  it("abaixo do limiar não aciona", async () => {
    await burst("org-1", 5);
    expect(h.upserts).toHaveLength(0);
    expect(h.audits).toHaveLength(0);
  });

  it("10 conversas distintas bloqueadas também aciona", async () => {
    await burst("org-1", 10, true);
    expect(h.upserts.filter((u) => u.key === "proactive.sendsStopped")).toHaveLength(1);
    expect(h.audits).toHaveLength(1);
  });

  it("já acionado (por humano): não regrava, não duplica trilha nem aviso", async () => {
    h.settings.set(k("org-1", "proactive.sendsStopped"), "true");
    await burst("org-1", 30);
    expect(h.upserts).toHaveLength(0);
    expect(h.audits).toHaveLength(0);
    expect(h.push).not.toHaveBeenCalled();
  });

  it("o disjuntor de uma org não aciona outra", async () => {
    await burst("org-1", 30);
    expect(h.audits.every((a) => a.organizationId === "org-1")).toBe(true);
    expect(h.settings.get(k("org-2", "proactive.sendsStopped"))).toBeUndefined();
  });

  it("o aviso sai mesmo quando nasce dentro de um envio proativo (escopo não o retém)", async () => {
    const { send } = makeSender();
    await withProactiveSendScope("inactivity", async () => {
      await send("org-1", "SYSTEM", "5511900000070", "rajada");
      for (let i = 0; i < 25; i++) await send("org-1", "SYSTEM", "5511900000070", "rajada").catch(() => undefined);
    }, "org-1");
    expect(h.audits).toHaveLength(1);
    expect(h.mail).toHaveBeenCalledTimes(2);
  });
});

describe("falso disparo: tráfego legítimo não retém nem aciona o disjuntor", () => {
  it("boas-vindas de 3 mensagens (automação proativa) para 10 leads: tudo sai, sem kill switch", async () => {
    const { sent, send } = makeSender();
    for (let i = 0; i < 10; i++) {
      const to = `55119200000${String(i).padStart(2, "0")}`;
      await withProactiveSendScope("automation", async () => {
        await send("org-1", "AUTOMATION", to, "Olá, bem-vindo");
        await send("org-1", "AUTOMATION", to, "Catálogo");
        await send("org-1", "AUTOMATION", to, "Aviso");
      }, "org-1");
    }
    expect(sent).toHaveLength(30);
    expect(h.audits).toHaveLength(0);
    expect(h.upserts).toHaveLength(0);
  });

  it("grupo/stakeholder/api_external: o teto proativo não vale, só duplicata e teto por conversa", async () => {
    const { sent, send } = makeSender();
    for (const origin of ["group_send", "stakeholder_notify", "api_external"] as const) {
      await withProactiveSendScope(origin, async () => {
        for (let i = 1; i <= 3; i++) await send("org-1", "AUTOMATION", `5511930000${origin.length}`, `${origin} ${i}`);
      }, "org-1");
    }
    expect(sent).toHaveLength(9);
  });

  it("só bloqueio de teto, mesmo em massa e em muitas conversas, não aciona o disjuntor", async () => {
    const { send } = makeSender();
    for (let c = 0; c < 15; c++) {
      const to = `55119400000${String(c).padStart(2, "0")}`;
      for (let i = 1; i <= 8; i++) await send("org-1", "AUTOMATION", to, `m${i}`).catch(() => undefined);
    }
    expect(h.audits).toHaveLength(0);
    expect(h.upserts).toHaveLength(0);
    expect(h.push).not.toHaveBeenCalled();
  });

  it("inatividade segue com teto de 2 em 10 min", async () => {
    const { sent, send } = makeSender();
    const p = (b: string) => withProactiveSendScope("inactivity", () => send("org-1", "SYSTEM", "5511950000001", b), "org-1");
    await p("a");
    await p("b");
    await expect(p("c")).rejects.toMatchObject({ reason: "proactive_cap" });
    expect(sent).toHaveLength(2);
  });
});

describe("disjuntor conta teto no escopo proativo (laço de texto variável)", () => {
  it("inatividade com texto diferente a cada passada: teto proativo em 10 conversas aciona o disjuntor", async () => {
    const { send } = makeSender();
    for (let c = 0; c < 10; c++) {
      const to = `55119600000${String(c).padStart(2, "0")}`;
      for (let i = 1; i <= 3; i++) {
        await withProactiveSendScope("inactivity", () => send("org-1", "SYSTEM", to, `texto de LLM ${c}-${i}`), "org-1").catch(() => undefined);
      }
    }
    expect(h.audits).toHaveLength(1);
    expect(h.push).toHaveBeenCalledTimes(1);
  });

  it("26 alertas diferentes para o mesmo grupo/gestor: uma conversa só nunca aciona o disjuntor", async () => {
    const { sent, send } = makeSender();
    for (const origin of ["group_send", "stakeholder_notify"] as const) {
      for (let i = 0; i < 26; i++) {
        await withProactiveSendScope(origin, () => send("org-1", "AUTOMATION", `5511990000${origin.length}`, `novo lead ${origin} ${i}`), "org-1").catch(() => undefined);
      }
    }
    expect(sent).toHaveLength(12);
    expect(h.audits).toHaveLength(0);
    expect(h.upserts).toHaveLength(0);
    expect(h.push).not.toHaveBeenCalled();
  });

  it("origem proativa sem teto proativo (agent_flow): teto por conversa dentro do escopo também conta", async () => {
    const { send } = makeSender();
    for (let c = 0; c < 10; c++) {
      const to = `55119700000${String(c).padStart(2, "0")}`;
      for (let i = 1; i <= 8; i++) {
        await withProactiveSendScope("agent_flow", () => send("org-1", "AI", to, `v${c}-${i}`), "org-1").catch(() => undefined);
      }
    }
    expect(h.audits).toHaveLength(1);
  });
});

describe("época do contato (mensagem recebida zera a duplicata)", () => {
  it("menu reenviado depois que o contato respondeu sai; sem resposta continua retido", async () => {
    const { sent, send } = makeSender();
    await send("org-1", "AUTOMATION", "5511980000001", "Escolha uma opção");
    await expect(send("org-1", "AUTOMATION", "5511980000001", "Escolha uma opção")).rejects.toMatchObject({ reason: "duplicate" });
    await noteInboundFromContact({ organizationId: "org-1", recipients: ["+55 (11) 98000-0001"] });
    await send("org-1", "AUTOMATION", "5511980000001", "Escolha uma opção");
    expect(sent).toHaveLength(2);
    await expect(send("org-1", "AUTOMATION", "5511980000001", "Escolha uma opção")).rejects.toMatchObject({ reason: "duplicate" });
  });

  it("não afeta outra conversa; a mensagem do contato abre janela nova do teto por conversa", async () => {
    const { send } = makeSender();
    await send("org-1", "AUTOMATION", "5511980000002", "oi");
    await noteInboundFromContact({ organizationId: "org-1", recipients: ["5511980000003"] });
    await expect(send("org-1", "AUTOMATION", "5511980000002", "oi")).rejects.toMatchObject({ reason: "duplicate" });
    await noteInboundFromContact({ organizationId: "org-1", recipients: ["5511980000002"] });
    for (let i = 0; i < 6; i++) await send("org-1", "AUTOMATION", "5511980000002", `x${i}`);
    await expect(send("org-1", "AUTOMATION", "5511980000002", "y")).rejects.toMatchObject({ reason: "conversation_cap" });
  });

  it("robô conversando (contato responde entre os balões) não para no teto; rajada sem resposta para", async () => {
    const { sent, send } = makeSender();
    const to = "5511980000004";
    // Boas-vindas + botões + "para continuar" + botões: 4 balões.
    for (const b of ["boas-vindas", "botões", "para continuar", "botões de novo"]) await send("org-1", "AUTOMATION", to, b);
    await noteInboundFromContact({ organizationId: "org-1", recipients: [to] });
    await send("org-1", "AUTOMATION", to, "digite o curso");
    await noteInboundFromContact({ organizationId: "org-1", recipients: [to] });
    await send("org-1", "AUTOMATION", to, "aguarde");
    await send("org-1", "AUTOMATION", to, "curso encontrado");
    expect(sent).toHaveLength(7);
    // Sem o contato no meio, a 7ª da mesma janela é retida e diz quando tentar de novo.
    for (let i = 0; i < 4; i++) await send("org-1", "AUTOMATION", to, `rajada ${i}`);
    const err = await send("org-1", "AUTOMATION", to, "rajada 4").catch((e) => e);
    expect(err).toMatchObject({ reason: "conversation_cap", retryAfterMs: 60_000 });
  });

  it("a mensagem do contato não zera o teto proativo", async () => {
    const { send } = makeSender();
    const to = "5511980000005";
    const proactive = (body: string) =>
      withProactiveSendScope("inactivity", () => send("org-1", "SYSTEM", to, body), "org-1");
    await proactive("lembrete 1");
    await proactive("lembrete 2");
    await noteInboundFromContact({ organizationId: "org-1", recipients: [to] });
    await expect(proactive("lembrete 3")).rejects.toMatchObject({ reason: "proactive_cap" });
  });
});

describe("e-mail ao contato", () => {
  it("duplicata de e-mail automático é retida; humano é isento; outro assunto passa", async () => {
    const { fingerprintEmail } = await import("./outbound-guard");
    const mail = (subject: string) => ({ to: "Cliente@X.test", subject, text: "corpo" });
    const sent: string[] = [];
    const go = (actor: Actor, subject: string) =>
      as("org-1", actor, () =>
        guardedOutboundSend({ point: "email", channelKey: "email:conta@x.test", fingerprint: fingerprintEmail(mail(subject)) }, async () => {
          sent.push(subject);
        }),
      );
    await go("SYSTEM", "Recebemos");
    await expect(go("SYSTEM", "Recebemos")).rejects.toMatchObject({ reason: "duplicate" });
    await go("SYSTEM", "Outro assunto");
    await go("HUMAN", "Recebemos");
    expect(sent).toEqual(["Recebemos", "Outro assunto", "Recebemos"]);
  });
});

describe("reserva sem conteúdo", () => {
  it("sem impressão digital (reação, leitura): reserva nula, sem tocar o armazenamento", async () => {
    const r = await reserveOutbound({ point: "meta", channelKey: "c", fingerprint: null });
    await r.release();
  });
});

describe("duplicata por telefone repetido no público não aciona o disjuntor", () => {
  const campaignRepeated = async (pairs: number) => {
    const { sent, send } = makeSender();
    const rejected: unknown[] = [];
    for (let i = 0; i < pairs; i++) {
      const to = `55119800000${String(i).padStart(2, "0")}`;
      for (let copy = 0; copy < 2; copy++) {
        await withProactiveSendScope("campaign", () => send("org-1", "AUTOMATION", to, "Lembrete de pagamento"), "org-1").catch((e) => rejected.push(e));
      }
    }
    return { sent, rejected };
  };

  for (const n of [10, 20]) {
    it(`campanha com ${n} telefones repetidos: cópias retidas, kill switch não aciona`, async () => {
      const { sent, rejected } = await campaignRepeated(n);
      expect(sent).toHaveLength(n);
      expect(rejected).toHaveLength(n);
      expect(rejected[0]).toMatchObject({ reason: "duplicate" });
      expect(h.audits).toHaveLength(0);
      expect(h.upserts).toHaveLength(0);
      expect(h.push).not.toHaveBeenCalled();
    });
  }

  it("automação com 15 contatos de telefone repetido (2 cópias cada): não aciona", async () => {
    const { sent, send } = makeSender();
    for (let i = 0; i < 15; i++) {
      const to = `55119810000${String(i).padStart(2, "0")}`;
      for (let copy = 0; copy < 2; copy++) {
        await withProactiveSendScope("automation", () => send("org-1", "AUTOMATION", to, "Oferta"), "org-1").catch(() => undefined);
      }
    }
    expect(sent).toHaveLength(15);
    expect(h.audits).toHaveLength(0);
    expect(h.push).not.toHaveBeenCalled();
  });

  it("automação com o mesmo assunto em laço (4 cópias) em 10 conversas: aciona", async () => {
    const { send } = makeSender();
    for (let i = 0; i < 10; i++) {
      const to = `55119820000${String(i).padStart(2, "0")}`;
      for (let copy = 0; copy < 4; copy++) {
        await withProactiveSendScope("automation", () => send("org-1", "AUTOMATION", to, "Oferta"), "org-1").catch(() => undefined);
      }
    }
    expect(h.audits).toHaveLength(1);
    expect(h.push).toHaveBeenCalledTimes(1);
  });

  it("inatividade com 1 duplicata em 10 conversas continua acionando", async () => {
    const { send } = makeSender();
    for (let i = 0; i < 10; i++) {
      const to = `55119830000${String(i).padStart(2, "0")}`;
      for (let copy = 0; copy < 2; copy++) {
        await withProactiveSendScope("inactivity", () => send("org-1", "SYSTEM", to, "Ainda precisa de ajuda?"), "org-1").catch(() => undefined);
      }
    }
    expect(h.audits).toHaveLength(1);
  });

  it("aviso a gestor com texto fixo repetido 26 vezes numa conversa só: cópias retidas, kill switch da org não aciona", async () => {
    const { sent, send } = makeSender();
    for (const origin of ["stakeholder_notify", "api_external"] as const) {
      const to = `5511984000${origin.length}`;
      for (let i = 0; i < 26; i++) {
        await withProactiveSendScope(origin, () => send("org-1", "AUTOMATION", to, "Novo lead aguardando"), "org-1").catch(() => undefined);
      }
    }
    expect(sent).toHaveLength(2);
    expect(h.audits).toHaveLength(0);
    expect(h.upserts).toHaveLength(0);
    expect(h.push).not.toHaveBeenCalled();
  });
});

describe("origem restaurada na fila e origens desconhecidas", () => {
  const dupInTenConversations = async (run: (to: string, copy: number, sent: string[]) => Promise<unknown>) => {
    const sent: string[] = [];
    for (let i = 0; i < 10; i++) {
      const to = `55119850000${String(i).padStart(2, "0")}`;
      for (let copy = 0; copy < 2; copy++) await run(to, copy, sent).catch(() => undefined);
    }
    return sent;
  };
  const raw = (to: string, sent: string[]) =>
    guardedOutboundSend({ point: "baileys", channelKey: "chan-1", fingerprint: fingerprintMetaBody(text(to, "Oi, posso ajudar?")) }, async () => {
      sent.push(to);
    });

  it("resposta de IA via fila Baileys (sem contexto de ator, origem carimbada) com 1 duplicata em 10 conversas aciona", async () => {
    await dupInTenConversations((to, _c, sent) =>
      withOutboundGuardScope({ sender: "nonhuman", organizationId: "org-1", origin: "ai" }, () => raw(to, sent)),
    );
    expect(h.audits).toHaveLength(1);
    expect(h.push).toHaveBeenCalledTimes(1);
  });

  it("31 cópias numa conversa via fila Baileys voltam a contar como antes (aciona)", async () => {
    for (let i = 0; i < 31; i++) {
      await withOutboundGuardScope({ sender: "nonhuman", organizationId: "org-1", origin: "ai" }, () => raw("5511985100001", [])).catch(() => undefined);
    }
    expect(h.audits).toHaveLength(1);
  });

  it("origem unknown (job sem carimbo, sem ator) é forte: 1 duplicata em 10 conversas aciona", async () => {
    await dupInTenConversations((to, _c, sent) =>
      withOutboundGuardScope({ sender: "nonhuman", organizationId: "org-1" }, () => raw(to, sent)),
    );
    expect(h.audits).toHaveLength(1);
  });

  it("origem system (consumidor Meta em withSystemContext) é forte: 1 duplicata em 10 conversas aciona", async () => {
    const { send } = makeSender();
    await dupInTenConversations((to) => send("org-1", "SYSTEM", to, "Oi, posso ajudar?"));
    expect(h.audits).toHaveLength(1);
  });

  it("agent_template, agent_flow e missed_call_offer são fortes", async () => {
    const { send } = makeSender();
    for (const origin of ["agent_template", "agent_flow", "missed_call_offer"] as const) {
      __resetOutboundGuardForTests();
      __setOutboundGuardStoreForTests(createMemoryGuardStore());
      h.audits.length = 0;
      h.settings.clear();
      await dupInTenConversations((to) => withProactiveSendScope(origin, () => send("org-1", "AI", to, `Oi ${origin}`), "org-1"));
      expect(h.audits, origin).toHaveLength(1);
    }
  });

  it("campanha AUTOMATION (campaign_trigger): 10 telefones x 3 cópias não aciona e as cópias são retidas", async () => {
    const { sent, send } = makeSender();
    const rejected: unknown[] = [];
    for (let i = 0; i < 10; i++) {
      const to = `55119860000${String(i).padStart(2, "0")}`;
      for (let copy = 0; copy < 3; copy++) {
        await withOutboundGuardScope({ campaignTrigger: true }, () =>
          withProactiveSendScope("automation", () => send("org-1", "AUTOMATION", to, "Promoção"), "org-1"),
        ).catch((e) => rejected.push(e));
      }
    }
    expect(sent).toHaveLength(10);
    expect(rejected).toHaveLength(20);
    expect(rejected[0]).toMatchObject({ reason: "duplicate", origin: "campaign" });
    expect(h.audits).toHaveLength(0);
    expect(h.push).not.toHaveBeenCalled();
  });

  it("origem carimbada vence o ator do consumidor; campanha por automação carimba campaign", async () => {
    const { outboundOriginMark } = await import("./outbound-guard-scope");
    await as("org-1", "SYSTEM", () => withOutboundGuardScope({ origin: "ai" }, async () => expect(outboundOriginMark()).toBe("ai")));
    await as("org-1", "AUTOMATION", () =>
      withOutboundGuardScope({ campaignTrigger: true }, () =>
        withProactiveSendScope("automation", async () => expect(outboundOriginMark()).toBe("campaign"), "org-1"),
      ),
    );
    await as("org-1", "AI", async () => expect(outboundOriginMark()).toBe("ai"));
  });
  it("o escopo mais interno vence a origem declarada herdada; humano segue isento", async () => {
    const { outboundOriginMark, resolveOutboundSender } = await import("./outbound-guard-scope");
    // externa "campaign" + proativo interno "inactivity"
    await withOutboundGuardScope({ sender: "nonhuman", origin: "campaign" }, () =>
      withProactiveSendScope("inactivity", async () => expect(outboundOriginMark()).toBe("inactivity"), "org-1"),
    );
    // externa "ai" + automação interna
    await withOutboundGuardScope({ sender: "nonhuman", origin: "ai" }, () =>
      withProactiveSendScope("automation", async () => expect(outboundOriginMark()).toBe("automation"), "org-1"),
    );
    // sem escopo interno, a declarada vale; proativo externo + declarada interna: declarada vale
    await withOutboundGuardScope({ origin: "campaign" }, async () => expect(outboundOriginMark()).toBe("campaign"));
    await withProactiveSendScope("inactivity", () =>
      withOutboundGuardScope({ origin: "ai" }, async () => expect(outboundOriginMark()).toBe("ai")), "org-1");
    // campaignTrigger interno vence origem externa
    await withOutboundGuardScope({ origin: "ai" }, () =>
      withOutboundGuardScope({ campaignTrigger: true }, () =>
        withProactiveSendScope("automation", async () => expect(outboundOriginMark()).toBe("campaign"), "org-1"),
      ),
    );
    // autor: mesma regra do escopo mais interno; proativo/campaignTrigger aberto depois força nonhuman
    await withOutboundGuardScope({ sender: "human", origin: "campaign" }, () =>
      withProactiveSendScope("inactivity", async () => expect(resolveOutboundSender()).toBe("nonhuman"), "org-1"),
    );
    await withOutboundGuardScope({ sender: "human", origin: "ai" }, () =>
      withOutboundGuardScope({ campaignTrigger: true }, async () => expect(resolveOutboundSender()).toBe("nonhuman")),
    );
    // humano direto, sem escopo interno, segue human; proativo externo + declaração interna: human vale
    await withOutboundGuardScope({ sender: "human", origin: "ai" }, async () => expect(resolveOutboundSender()).toBe("human"));
    await withProactiveSendScope("api_external", () =>
      withOutboundGuardScope({ sender: "human" }, async () => expect(resolveOutboundSender()).toBe("human")), "org-1");
  });

  it("humano declarado + automação interna: nonhuman, duplicata retida e carimbo do enfileiramento nonhuman", async () => {
    const { outboundSenderMark } = await import("./outbound-guard-scope");
    const sent: string[] = [];
    const rejected: unknown[] = [];
    await withOutboundGuardScope({ sender: "human", organizationId: "org-1" }, async () => {
      for (let copy = 0; copy < 2; copy++) {
        await withProactiveSendScope("automation", () => raw("5511987100001", sent), "org-1").catch((e) => rejected.push(e));
      }
      await withProactiveSendScope("automation", async () => expect(outboundSenderMark()).toBe("nonhuman"), "org-1");
      expect(outboundSenderMark()).toBe("human");
    });
    expect(sent).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(isOutboundGuardBlockedError(rejected[0])).toBe(true);
  });

  it("Promise.all: ramo humano e ramo de automação não vazam entre si", async () => {
    const { resolveOutboundSender } = await import("./outbound-guard-scope");
    const seen: string[] = [];
    await withOutboundGuardScope({ sender: "human", organizationId: "org-1" }, () =>
      Promise.all([
        (async () => {
          await new Promise((r) => setTimeout(r, 5));
          seen.push(`h:${resolveOutboundSender()}`);
        })(),
        withProactiveSendScope("automation", async () => {
          await new Promise((r) => setTimeout(r, 1));
          seen.push(`a:${resolveOutboundSender()}`);
        }, "org-1"),
      ]),
    );
    expect(seen.sort()).toEqual(["a:nonhuman", "h:human"]);
  });

  it("humano direto (sem proativo interno) é isento mesmo com origem declarada, inclusive 20 duplicatas", async () => {
    const sent: string[] = [];
    for (let i = 0; i < 10; i++) {
      const to = `55119870000${String(i).padStart(2, "0")}`;
      for (let copy = 0; copy < 2; copy++) {
        await withOutboundGuardScope({ sender: "human", organizationId: "org-1", origin: "ai" }, () => raw(to, sent));
      }
    }
    expect(sent).toHaveLength(20);
    expect(h.audits).toHaveLength(0);
  });
});

describe("isDefinitiveSendRejection: falha de conexão antes do envio (Messenger, TypeError cru)", () => {
  const raw = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code }) });
  it("DNS/recusada/TLS são definitivas; reset e timeout seguem ambíguos", () => {
    for (const c of ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT", "CERT_HAS_EXPIRED"]) {
      expect(isDefinitiveSendRejection(raw(c))).toBe(true);
    }
    for (const c of ["ECONNRESET", "UND_ERR_SOCKET"]) expect(isDefinitiveSendRejection(raw(c))).toBe(false);
    expect(isDefinitiveSendRejection(new Error("socket hang up"))).toBe(false);
    expect(isDefinitiveSendRejection(Object.assign(new Error("t"), { name: "TimeoutError", cause: { code: "ENOTFOUND" } }))).toBe(false);
  });
  it("AggregateError: só definitivo se todos os endereços falharam antes do envio", () => {
    const agg = (...codes: string[]) =>
      Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("agg"), { errors: codes.map((code) => ({ code })) }) });
    expect(isDefinitiveSendRejection(agg("ECONNREFUSED", "ECONNREFUSED"))).toBe(true);
    expect(isDefinitiveSendRejection(agg("ECONNREFUSED", "ECONNRESET"))).toBe(false);
  });
});
