/**
 * Histórico de mudanças das automações contra Postgres REAL e descartável
 * (`INTEGRATION_PG=1`, banco local terminado em `_test`). Cobre o que o banco
 * em memória não prova: a extensão de organização de verdade (inclusive id
 * numérico na URL), a paginação e o isolamento de `audit_logs`. Sem o banco,
 * é pulado.
 */
import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runWithContext } from "@/lib/request-context";
import { isIntegrationPgSafeUrl } from "@/test-setup/integration-pg-env";

const ON = process.env.INTEGRATION_PG === "1" && isIntegrationPgSafeUrl(process.env.DATABASE_URL);
const sfx = randomBytes(4).toString("hex");

describe.skipIf(!ON)("histórico de automações (Postgres real)", () => {
  const ids = { orgA: "", orgB: "", ana: "", bia: "" };

  const db = async () => (await import("@/lib/prisma-base")).prismaBase;
  const svc = () => import("@/services/automations");
  const hist = () => import("@/services/automation-history");
  const as = <T>(org: string, user: string, label: string, fn: () => Promise<T>) =>
    runWithContext(
      { organizationId: org, userId: user, isSuperAdmin: false, actor: { type: "HUMAN", label } },
      fn,
    ) as Promise<T>;

  beforeAll(async () => {
    const p = await db();
    for (const k of ["A", "B"] as const) {
      const org = await p.organization.create({ data: { name: `Hist ${k} ${sfx}`, slug: `hist-${k.toLowerCase()}-${sfx}` } });
      ids[`org${k}`] = org.id;
    }
    ids.ana = (await p.user.create({ data: { name: "Ana", email: `ana-${sfx}@test.local`, hashedPassword: "x", organizationId: ids.orgA } })).id;
    ids.bia = (await p.user.create({ data: { name: "Bia", email: `bia-${sfx}@test.local`, hashedPassword: "x", organizationId: ids.orgB } })).id;
  });

  afterAll(async () => {
    const p = await db();
    await p.auditLog.deleteMany({ where: { organizationId: { in: [ids.orgA, ids.orgB] } } });
    await p.user.deleteMany({ where: { id: { in: [ids.ana, ids.bia] } } });
    await p.organization.deleteMany({ where: { id: { in: [ids.orgA, ids.orgB] } } });
  });

  it("grava o ciclo de vida, pagina e não mistura organizações", async () => {
    const { createAutomation, updateAutomation, toggleAutomation, deleteAutomation } = await svc();
    const { listAutomationHistory } = await hist();
    const base = {
      name: "Fluxo",
      triggerType: "tag_added",
      triggerConfig: {},
      steps: [
        { type: "add_tag", config: { tagName: "x" } },
        { type: "finish", config: {} },
      ],
    };

    const a = await as(ids.orgA, ids.ana, "Ana", async () => {
      const created = await createAutomation(base);
      await updateAutomation(created.id, {
        steps: created.steps.map((s) => ({
          id: s.id,
          type: s.type,
          config: s.type === "add_tag" ? { tagName: "y" } : {},
        })),
      });
      await toggleAutomation(String(created.number));
      return created;
    });
    const b = await as(ids.orgB, ids.bia, "Bia", () => createAutomation(base));
    expect(b.number).toBe(a.number);

    const list = (org: string, user: string, id: string, params = {}) =>
      as(org, user, "x", () => listAutomationHistory(org, id, params));

    const byId = await list(ids.orgA, ids.ana, a.id);
    expect(byId?.items.map((i) => i.summary)).toEqual([
      "Ligou a automação",
      "Alterou o passo 1 (Adicionar tag): tag",
      "Criou a automação com 2 passos",
    ]);
    expect(byId?.items.every((i) => i.actor.name === "Ana" && i.actor.id === ids.ana)).toBe(true);

    // Mesmo número nas duas organizações: cada uma lê só o seu.
    expect((await list(ids.orgA, ids.ana, String(a.number)))?.total).toBe(3);
    const other = await list(ids.orgB, ids.bia, String(a.number));
    expect(other?.items.map((i) => i.actor.name)).toEqual(["Bia"]);
    expect(await list(ids.orgB, ids.bia, a.id)).toBeNull();

    const p2 = await list(ids.orgA, ids.ana, a.id, { page: 2, perPage: 2 });
    expect(p2).toMatchObject({ total: 3, page: 2, perPage: 2 });
    expect(p2?.items.map((i) => i.action)).toEqual(["create"]);

    await as(ids.orgA, ids.ana, "Ana", () => deleteAutomation(a.id));
    const gone = await list(ids.orgA, ids.ana, a.id);
    expect(gone?.items[0]).toMatchObject({ action: "delete", summary: "Excluiu a automação “Fluxo”" });
    expect(await list(ids.orgB, ids.bia, a.id)).toBeNull();
  });

  it("versões: salvamentos simultâneos não se perdem nem repetem número", async () => {
    const { createAutomation, updateAutomation, deleteAutomation } = await svc();
    const { listAutomationVersions, getAutomationVersion } = await import("@/services/automation-versions");
    const p = await db();

    await as(ids.orgA, ids.ana, "Ana", async () => {
      const a = await createAutomation({
        name: "V",
        triggerType: "tag_added",
        triggerConfig: { b: 1, a: { z: 1, c: null } },
        steps: [{ type: "finish", config: {} }],
      });
      // Salvar igual não cria versão, mesmo com o jsonb reordenando as chaves.
      await updateAutomation(a.id, { triggerConfig: { a: { c: null, z: 1 }, b: 1 } });
      expect((await listAutomationVersions(ids.orgA, a.id))?.total).toBe(1);

      await Promise.all(
        [1, 2, 3, 4].map((n) => updateAutomation(a.id, { name: `V${n}`, steps: [{ type: "delay", config: { waitMs: n } }] })),
      );
      const all = (await listAutomationVersions(ids.orgA, a.id))!;
      const numbers = all.items.map((v) => v.versionNumber);
      expect(numbers).toEqual([...numbers.keys()].map((i) => numbers.length - i));
      // A última versão é o que está no ar.
      const live = await p.automation.findUniqueOrThrow({ where: { id: a.id }, include: { steps: true } });
      const last = (await getAutomationVersion(ids.orgA, String(a.number), numbers[0]))!;
      expect(last.isCurrent).toBe(true);
      expect(last.config).toMatchObject({ name: live.name, steps: [{ id: live.steps[0].id, config: live.steps[0].config }] });

      expect(await as(ids.orgB, ids.bia, "Bia", () => getAutomationVersion(ids.orgB, a.id, 1))).toBeNull();

      await deleteAutomation(a.id);
      expect(await p.automationVersion.count({ where: { automationId: a.id } })).toBe(0);
    });
  });
});
