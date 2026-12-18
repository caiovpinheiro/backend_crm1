/**
 * Rascunho, publicação e volta de versão contra Postgres REAL e descartável
 * (`INTEGRATION_PG=1`, banco local terminado em `_test`). Sem o banco, é pulado.
 */
import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runWithContext } from "@/lib/request-context";
import { isIntegrationPgSafeUrl } from "@/test-setup/integration-pg-env";

const ON = process.env.INTEGRATION_PG === "1" && isIntegrationPgSafeUrl(process.env.DATABASE_URL);
const sfx = randomBytes(4).toString("hex");

describe.skipIf(!ON)("rascunho e publicação de automações (Postgres real)", () => {
  const ids = { orgA: "", orgB: "", ana: "" };
  let seq = 0;

  const db = async () => (await import("@/lib/prisma-base")).prismaBase;
  const svc = async () => ({
    ...(await import("@/services/automations")),
    ...(await import("@/services/automation-drafts")),
    ...(await import("@/services/automation-versions")),
    ...(await import("@/services/automation-history")),
  });
  const as = <T>(fn: () => Promise<T>, org = ids.orgA) =>
    runWithContext(
      { organizationId: org, userId: ids.ana, isSuperAdmin: false, actor: { type: "HUMAN", label: "Ana" } },
      fn,
    ) as Promise<T>;
  const steps = (t: string, text: string) => [
    { id: `${t}-1`, type: "add_tag", config: { tagName: text, nextStepId: `${t}-2` } },
    { id: `${t}-2`, type: "finish", config: {} },
  ];
  async function automation(active = true) {
    const t = `s${++seq}${sfx}`;
    const s = await svc();
    const a = await as(() =>
      s.createAutomation({ name: "Fluxo", triggerType: "tag_added", triggerConfig: {}, active, steps: steps(t, "v1") }),
    );
    return { ...s, id: a.id, number: a.number, t };
  }
  const live = async (id: string) =>
    (await db()).automation.findUniqueOrThrow({ where: { id }, include: { steps: { orderBy: { position: "asc" } } } });
  const tagOf = (a: { steps: { config: unknown }[] }) => (a.steps[0].config as { tagName: string }).tagName;
  const code = (p: Promise<unknown>) =>
    p.then(
      () => "ok",
      (e: { code?: string }) => e.code,
    );

  beforeAll(async () => {
    const p = await db();
    ids.orgA = (await p.organization.create({ data: { name: `Rasc A ${sfx}`, slug: `rasc-a-${sfx}` } })).id;
    ids.orgB = (await p.organization.create({ data: { name: `Rasc B ${sfx}`, slug: `rasc-b-${sfx}` } })).id;
    ids.ana = (
      await p.user.create({
        data: { name: "Ana", email: `ana-r-${sfx}@test.local`, hashedPassword: "x", organizationId: ids.orgA },
      })
    ).id;
    await svc(); // carregar os serviços conta aqui, não no primeiro teste
  }, 60_000);
  afterAll(async () => {
    const p = await db();
    await p.auditLog.deleteMany({ where: { organizationId: { in: [ids.orgA, ids.orgB] } } });
    await p.user.deleteMany({ where: { id: ids.ana } });
    await p.organization.deleteMany({ where: { id: { in: [ids.orgA, ids.orgB] } } });
  });

  it("rascunho não mexe no ar; publicar cria a versão, esvazia o rascunho e mantém ligada", async () => {
    const a = await automation();
    expect(await as(() => a.getAutomationDraft(ids.orgA, a.id))).toMatchObject({ revision: 0, draft: null });

    const d = await as(() => a.saveAutomationDraft(ids.orgA, String(a.number), { steps: steps(a.t, "v2") }, 0));
    expect(d).toMatchObject({
      revision: 1,
      liveChanged: false,
      draft: { baseVersionNumber: 1, updatedBy: { name: "Ana" }, content: { name: "Fluxo" } },
    });
    expect(tagOf(await live(a.id))).toBe("v1");
    expect((await as(() => a.listAutomationVersions(ids.orgA, a.id)))!.total).toBe(1);

    const r = await as(() => a.publishAutomationDraft(ids.orgA, a.id, { expectedRevision: 1 }));
    expect(r).toMatchObject({ changed: true, versionNumber: 2, revision: 2 });
    const now = await live(a.id);
    expect([tagOf(now), now.active]).toEqual(["v2", true]);
    expect(await as(() => a.getAutomationDraft(ids.orgA, a.id))).toMatchObject({ revision: 2, draft: null });
    const [last] = (await as(() => a.listAutomationHistory(ids.orgA, a.id)))!.items;
    expect(last).toMatchObject({ action: "publish", summary: "Publicou o rascunho", versionNumber: 2 });
    expect(last.changes).not.toHaveLength(0);
  });

  it("publicar não liga automação desligada", async () => {
    const a = await automation(false);
    await as(() => a.saveAutomationDraft(ids.orgA, a.id, { name: "Outro" }, 0));
    await as(() => a.publishAutomationDraft(ids.orgA, a.id, { expectedRevision: 1 }));
    expect(await live(a.id)).toMatchObject({ name: "Outro", active: false });
  });

  it("duas pessoas: quem está com a tela velha não salva, não publica e não descarta", async () => {
    const a = await automation();
    await as(() => a.saveAutomationDraft(ids.orgA, a.id, { name: "A" }, 0));
    expect(await code(as(() => a.saveAutomationDraft(ids.orgA, a.id, { name: "B" }, 0)))).toBe("DRAFT_CHANGED");
    await as(() => a.saveAutomationDraft(ids.orgA, a.id, { name: "C" }, 1));
    expect(await code(as(() => a.publishAutomationDraft(ids.orgA, a.id, { expectedRevision: 1 })))).toBe("DRAFT_CHANGED");
    expect(await code(as(() => a.discardAutomationDraft(ids.orgA, a.id, 1)))).toBe("DRAFT_CHANGED");
    // Descartar e abrir outro não reaproveita número: a tela de antes continua barrada.
    await as(() => a.discardAutomationDraft(ids.orgA, a.id, 2));
    await as(() => a.saveAutomationDraft(ids.orgA, a.id, { name: "D" }, 3));
    expect(await code(as(() => a.saveAutomationDraft(ids.orgA, a.id, { name: "E" }, 2)))).toBe("DRAFT_CHANGED");
    expect(await live(a.id)).toMatchObject({ name: "Fluxo" });
  });

  it("salvar na clássica mantém o rascunho; publicar avisa e só passa por cima do que a pessoa viu", async () => {
    const a = await automation();
    await as(() => a.saveAutomationDraft(ids.orgA, a.id, { steps: steps(a.t, "rascunho") }, 0));
    await as(() => a.updateAutomation(a.id, { steps: steps(a.t, "classica") }));
    const seen = (await as(() => a.getAutomationDraft(ids.orgA, a.id)))!;
    expect(seen).toMatchObject({ liveChanged: true, live: { versionNumber: 2 }, draft: { baseVersionNumber: 1 } });
    const publish = (overwriteLive?: string) =>
      as(() => a.publishAutomationDraft(ids.orgA, a.id, { expectedRevision: 1, overwriteLive }));
    expect(await code(publish())).toBe("LIVE_CHANGED");
    expect(tagOf(await live(a.id))).toBe("classica");

    await as(() => a.updateAutomation(a.id, { name: "Mudou de novo" }));
    expect(await code(publish(seen.live.token))).toBe("LIVE_CHANGED");
    const again = (await as(() => a.getAutomationDraft(ids.orgA, a.id)))!;
    expect(await publish(again.live.token)).toMatchObject({ versionNumber: 4 });
    expect(tagOf(await live(a.id))).toBe("rascunho");
  });

  it("ligar e desligar não conta como mudança do que está no ar", async () => {
    const a = await automation();
    await as(() => a.saveAutomationDraft(ids.orgA, a.id, { name: "X" }, 0));
    await as(() => a.toggleAutomation(a.id));
    expect(await as(() => a.getAutomationDraft(ids.orgA, a.id))).toMatchObject({ liveChanged: false });
  });

  it("caminho para passo apagado impede; passo solto com o mesmo problema só avisa", async () => {
    const a = await automation();
    const broken = [{ id: `${a.t}-1`, type: "add_tag", config: { tagName: "x", nextStepId: "sumiu" } }];
    const d = (await as(() => a.saveAutomationDraft(ids.orgA, a.id, { steps: broken }, 0)))!;
    expect(d.issues).toContainEqual(expect.objectContaining({ code: "broken_reference", blocking: true }));
    expect(await code(as(() => a.publishAutomationDraft(ids.orgA, a.id, { expectedRevision: 1 })))).toBe("PUBLISH_BLOCKED");
    expect(tagOf(await live(a.id))).toBe("v1");

    const loose = [...steps(a.t, "ok"), { id: `${a.t}-solto`, type: "add_tag", config: { tagName: "x", nextStepId: "sumiu" } }];
    const d2 = (await as(() => a.saveAutomationDraft(ids.orgA, a.id, { steps: loose }, 1)))!;
    expect(d2.issues.filter((i) => i.blocking)).toEqual([]);
    expect(d2.issues.length).toBeGreaterThan(0);
    expect(await code(as(() => a.publishAutomationDraft(ids.orgA, a.id, { expectedRevision: 2 })))).toBe("ok");
  });

  it("primeiro envio sem canal impede quando há mais de um canal conectado", async () => {
    const a = await automation(false);
    const p = await db();
    for (const n of [1, 2])
      await p.channel.create({
        data: { organizationId: ids.orgA, name: `W${n}`, number: n, type: "WHATSAPP", provider: "META_CLOUD_API", status: "CONNECTED", config: {} },
      });
    const msg = [{ id: `${a.t}-1`, type: "send_whatsapp_message", config: { content: "oi" } }];
    const d = (await as(() => a.saveAutomationDraft(ids.orgA, a.id, { steps: msg }, 0)))!;
    await p.channel.deleteMany({ where: { organizationId: ids.orgA } });
    expect(d.issues[0]).toMatchObject({ code: "MISSING_CHANNEL_ON_FIRST_MESSAGE_STEP", blocking: true });
  });

  it("voltar cria versão nova com o conteúdo antigo e deixa o rascunho aberto", async () => {
    const a = await automation();
    await as(() => a.updateAutomation(a.id, { name: "Segundo", steps: steps(a.t, "v2") }));
    await as(() => a.saveAutomationDraft(ids.orgA, a.id, { name: "Em obras" }, 0));
    const r = await as(() => a.restoreAutomationVersion(ids.orgA, a.id, 1));
    expect(r).toMatchObject({ changed: true, versionNumber: 3 });
    const now = await live(a.id);
    expect([now.name, tagOf(now), now.steps.map((s) => s.id)]).toEqual(["Fluxo", "v1", [`${a.t}-1`, `${a.t}-2`]]);
    expect(await as(() => a.getAutomationDraft(ids.orgA, a.id))).toMatchObject({
      liveChanged: true,
      draft: { content: { name: "Em obras" } },
    });
    expect((await as(() => a.listAutomationHistory(ids.orgA, a.id)))!.items[0]).toMatchObject({
      action: "restore",
      summary: "Voltou para a versão 1",
      versionNumber: 3,
    });
    // De novo a mesma: já está no ar, nada novo.
    expect(await as(() => a.restoreAutomationVersion(ids.orgA, a.id, 1))).toMatchObject({ changed: false, versionNumber: 3 });
    expect(await as(() => a.restoreAutomationVersion(ids.orgA, a.id, 99))).toBeNull();
  });

  it("dois cliques em publicar: um publica, o outro é recusado", async () => {
    const a = await automation();
    await as(() => a.saveAutomationDraft(ids.orgA, a.id, { steps: steps(a.t, "v2") }, 0));
    const go = () => code(as(() => a.publishAutomationDraft(ids.orgA, a.id, { expectedRevision: 1 })));
    const out = await Promise.all([go(), go(), go()]);
    expect(out.filter((c) => c === "ok")).toHaveLength(1);
    expect(out.filter((c) => c === "DRAFT_CHANGED" || c === "NO_DRAFT" || c === "LIVE_CHANGED")).toHaveLength(2);
    expect((await as(() => a.listAutomationVersions(ids.orgA, a.id)))!.total).toBe(2);
  });

  it("várias voltas ao mesmo tempo: a última versão é sempre a que está no ar", async () => {
    const a = await automation();
    for (const v of ["v2", "v3", "v4"]) await as(() => a.updateAutomation(a.id, { steps: steps(a.t, v) }));
    await Promise.all([1, 2, 3].map((n) => as(() => a.restoreAutomationVersion(ids.orgA, a.id, n))));
    const latest = await as(() => a.latestNumber(a.id));
    const v = (await as(() => a.getAutomationVersion(ids.orgA, a.id, latest)))!;
    expect(tagOf(v.config as never)).toBe(tagOf(await live(a.id)));
    expect((await live(a.id)).steps).toHaveLength(2);
  });

  it("falha no meio da publicação não deixa nada pela metade", async () => {
    const a = await automation();
    await as(() => a.saveAutomationDraft(ids.orgA, a.id, { steps: steps(a.t, "v2") }, 0));
    const p = await db();
    const fn = `falha_${sfx}`;
    await p.$executeRawUnsafe(
      `CREATE FUNCTION ${fn}() RETURNS trigger AS $$ BEGIN IF NEW."automationId" = '${a.id}' THEN RAISE EXCEPTION 'falha de teste'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`,
    );
    await p.$executeRawUnsafe(`CREATE TRIGGER ${fn} BEFORE INSERT ON automation_versions FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
    try {
      await expect(as(() => a.publishAutomationDraft(ids.orgA, a.id, { expectedRevision: 1 }))).rejects.toThrow();
    } finally {
      await p.$executeRawUnsafe(`DROP TRIGGER ${fn} ON automation_versions`);
      await p.$executeRawUnsafe(`DROP FUNCTION ${fn}()`);
    }
    expect(tagOf(await live(a.id))).toBe("v1");
    expect(await as(() => a.getAutomationDraft(ids.orgA, a.id))).toMatchObject({ revision: 1, draft: { content: {} } });
  });

  it("outra organização não vê, não salva, não publica e não volta versão; excluir leva o rascunho junto", async () => {
    const a = await automation();
    await as(() => a.saveAutomationDraft(ids.orgA, a.id, { name: "X" }, 0));
    const b = <T>(fn: () => Promise<T>) => as(fn, ids.orgB);
    expect(await b(() => a.getAutomationDraft(ids.orgB, a.id))).toBeNull();
    expect(await b(() => a.saveAutomationDraft(ids.orgB, a.id, { name: "Y" }, 1))).toBeNull();
    expect(await b(() => a.discardAutomationDraft(ids.orgB, a.id, 1))).toBeNull();
    expect(await b(() => a.publishAutomationDraft(ids.orgB, a.id, { expectedRevision: 1 }))).toBeNull();
    expect(await b(() => a.restoreAutomationVersion(ids.orgB, a.id, 1))).toBeNull();
    await as(() => a.deleteAutomation(a.id));
    expect(await (await db()).automationDraft.count({ where: { automationId: a.id } })).toBe(0);
  });
});
