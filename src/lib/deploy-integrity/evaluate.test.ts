import { describe, expect, it } from "vitest";

import { evaluateFleet, shaMatches } from "./evaluate";
import type { RuntimeInstance } from "./heartbeat";
import type { DeployManifest } from "./manifest";

const NEW = "f4fd2c96ef23aaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OLD = "2b5f61d2aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const NOW = Date.parse("2026-12-11T20:00:00Z");

const manifest: DeployManifest = {
  version: 1,
  repo: "x/y",
  services: [
    { name: "api", appMode: "api", wave: 1, queues: [], heartbeat: true, replicas: 1, stopGraceSec: 35, prod: { webhookSecret: "A", required: true }, dev: { webhookSecret: "B", required: true } },
    { name: "worker-campaigns", appMode: "worker-campaigns", wave: 4, queues: ["campaign-send"], heartbeat: true, replicas: 1, stopGraceSec: 35, prod: { webhookSecret: "C", required: true }, dev: { webhookSecret: "D", required: true } },
    { name: "worker-distribution", appMode: "worker-distribution", wave: 4, queues: [], heartbeat: true, replicas: 1, stopGraceSec: 35, prod: { webhookSecret: "E", required: true }, dev: { webhookSecret: "F", required: true } },
    { name: "crm-mcp", appMode: "mcp", wave: 2, queues: [], heartbeat: false, replicas: 1, stopGraceSec: 35, prod: { webhookSecret: "G", required: true }, dev: { webhookSecret: "H", required: true } },
  ],
};

function inst(
  appMode: string,
  gitSha: string | null,
  id = "h:1",
  ageMs = 10_000,
  uptimeMs = 3_600_000,
): RuntimeInstance {
  return {
    appMode,
    gitSha,
    instanceId: id,
    // `uptimeMs` = tempo entre o boot e o último sinal.
    startedAt: new Date(NOW - ageMs - uptimeMs).toISOString(),
    lastSeenAt: new Date(NOW - ageMs).toISOString(),
  };
}

function run(instances: RuntimeInstance[], expectedSha: string | null = NEW) {
  return evaluateFleet({ manifest, instances, expectedSha, expectedSource: "param", now: NOW });
}
const state = (r: ReturnType<typeof run>, name: string) => r.services.find((s) => s.name === name)!;

describe("evaluateFleet", () => {
  it("tudo no SHA esperado: ok", () => {
    const r = run([inst("api", NEW), inst("worker-campaigns", NEW), inst("worker-distribution", NEW)]);
    expect(r.ok).toBe(true);
    expect(r.summary).toMatchObject({ total: 4, ok: 3, blocking: 0, notVerifiable: 1 });
    expect(state(r, "crm-mcp").state).toBe("NAO_VERIFICAVEL");
  });

  it("worker desatualizado: DIVERGENTE e bloqueia", () => {
    const r = run([inst("api", NEW), inst("worker-campaigns", OLD), inst("worker-distribution", NEW)]);
    expect(r.ok).toBe(false);
    const s = state(r, "worker-campaigns");
    expect(s.state).toBe("DIVERGENTE");
    expect(s.blocking).toBe(true);
    expect(s.detail).toContain("2b5f61d2");
    expect(s.detail).toContain("f4fd2c96");
  });

  it("sinal de vida ausente: SEM_SINAL", () => {
    const r = run([inst("api", NEW), inst("worker-campaigns", NEW)]);
    expect(state(r, "worker-distribution").state).toBe("SEM_SINAL");
    expect(r.ok).toBe(false);
  });

  it("sinal vencido (mais de 90 s) conta como sem sinal", () => {
    const r = run([inst("api", NEW), inst("worker-campaigns", NEW), inst("worker-distribution", NEW, "h:2", 120_000)]);
    expect(state(r, "worker-distribution").state).toBe("SEM_SINAL");
  });

  it("publicação parcial: réplica nova e réplica velha", () => {
    const r = run([
      inst("api", NEW),
      inst("worker-campaigns", NEW, "a:1"),
      inst("worker-campaigns", OLD, "b:1"),
      inst("worker-distribution", NEW),
    ]);
    const s = state(r, "worker-campaigns");
    expect(s.state).toBe("PARCIAL");
    expect(s.blocking).toBe(true);
    expect(s.instances.filter((i) => i.matchesExpected)).toHaveLength(1);
    expect(r.ok).toBe(false);
  });

  it("API velha: a própria api com SHA antigo diverge", () => {
    const r = run([inst("api", OLD), inst("worker-campaigns", NEW), inst("worker-distribution", NEW)]);
    expect(state(r, "api").state).toBe("DIVERGENTE");
  });

  it("instância sem SHA conhecido diverge (imagem sem BUILD_SHA)", () => {
    const r = run([inst("api", NEW), inst("worker-campaigns", null), inst("worker-distribution", NEW)]);
    expect(state(r, "worker-campaigns").state).toBe("DIVERGENTE");
  });

  it("SHA curto casa com o completo", () => {
    expect(shaMatches("f4fd2c96", NEW)).toBe(true);
    expect(shaMatches(NEW, "f4fd2c96")).toBe(true);
    expect(shaMatches("f4fd2c9", OLD)).toBe(false);
    expect(shaMatches("f4fd", NEW)).toBe(false);
    expect(shaMatches(null, NEW)).toBe(false);
  });

  it("sem SHA esperado nunca confirma", () => {
    const r = run([inst("api", NEW), inst("worker-campaigns", NEW), inst("worker-distribution", NEW)], null);
    expect(r.ok).toBe(false);
  });

  it("instância de modo desconhecido (pilha paralela) aparece à parte, sem bloquear", () => {
    const r = run([
      inst("api", NEW),
      inst("worker-campaigns", NEW),
      inst("worker-distribution", NEW),
      inst("worker-fantasma", OLD),
    ]);
    expect(r.ok).toBe(true);
    expect(r.unknownInstances).toHaveLength(1);
  });

  it("ordena por onda: api primeiro, campaigns/distribution por último", () => {
    const r = run([]);
    expect(r.services.map((s) => s.name)).toEqual([
      "api",
      "crm-mcp",
      "worker-campaigns",
      "worker-distribution",
    ]);
  });
});

describe("ambiente", () => {
  it("env=dev não cobra serviço opcional no DEV (sem falso SEM_SINAL)", () => {
    const m: DeployManifest = {
      ...manifest,
      services: manifest.services.map((s) =>
        s.name === "worker-distribution" ? { ...s, dev: { ...s.dev, required: false } } : s,
      ),
    };
    const args = { manifest: m, instances: [inst("api", NEW), inst("worker-campaigns", NEW)], expectedSha: NEW, expectedSource: "param" as const, now: NOW };
    const dev = evaluateFleet({ ...args, env: "dev" });
    expect(dev.env).toBe("dev");
    expect(dev.services.map((s) => s.name)).not.toContain("worker-distribution");
    expect(dev.summary.blocking).toBe(0);
    const prod = evaluateFleet({ ...args, env: "prod" });
    expect(prod.services.find((s) => s.name === "worker-distribution")?.state).toBe("SEM_SINAL");
    expect(evaluateFleet(args).env).toBeNull();
  });
});

describe("loop de quedas e excesso de réplicas", () => {
  const rest = [inst("api", NEW), inst("worker-distribution", NEW)];

  it("3 boots em 60 s, todos no SHA novo e nenhum renovou o sinal: SEM_SINAL (não OK)", () => {
    const r = run([
      ...rest,
      inst("worker-campaigns", NEW, "h:a", 50_000, 0),
      inst("worker-campaigns", NEW, "h:b", 30_000, 0),
      inst("worker-campaigns", NEW, "h:c", 5_000, 0),
    ]);
    const s = state(r, "worker-campaigns");
    expect(s.state).toBe("SEM_SINAL");
    expect(s.blocking).toBe(true);
    expect(s.detail).toContain("loop de quedas");
    expect(s.instances.every((i) => !i.settled)).toBe(true);
    expect(r.ok).toBe(false);
  });

  it("boot recente (menos de 25 s) ainda não conta; depois de uma renovação conta", () => {
    expect(state(run([...rest, inst("worker-campaigns", NEW, "h:a", 5_000, 10_000)]), "worker-campaigns").state).toBe("SEM_SINAL");
    expect(state(run([...rest, inst("worker-campaigns", NEW, "h:a", 5_000, 30_000)]), "worker-campaigns").state).toBe("OK");
  });

  it("loop lento: uma instância assentada no SHA certo, mas boots demais na janela: INSTAVEL", () => {
    const r = evaluateFleet({
      manifest,
      instances: [inst("worker-campaigns", NEW)],
      bootsByMode: { "worker-campaigns": 3 },
      expectedSha: NEW,
      expectedSource: "param",
      now: NOW,
    });
    const s = r.services.find((x) => x.name === "worker-campaigns")!;
    expect(s.state).toBe("INSTAVEL");
    expect(s.detail).toContain("3 boots em 10 min");
    expect(r.ok).toBe(false);
  });

  it("troca normal (réplica velha + nova = 2 boots para 1 réplica) não é INSTAVEL", () => {
    const r = evaluateFleet({
      manifest,
      instances: [inst("worker-campaigns", NEW)],
      bootsByMode: { "worker-campaigns": 2 },
      expectedSha: NEW,
      expectedSource: "param",
      now: NOW,
    });
    expect(r.services.find((x) => x.name === "worker-campaigns")!.state).toBe("OK");
  });

  it("mais instâncias do que réplicas, todas no SHA novo e assentadas: INSTAVEL", () => {
    const r = run([
      ...rest,
      inst("worker-campaigns", NEW, "h:a", 40_000, 35_000),
      inst("worker-campaigns", NEW, "h:b", 5_000, 35_000),
    ]);
    const s = state(r, "worker-campaigns");
    expect(s.state).toBe("INSTAVEL");
    expect(s.blocking).toBe(true);
    expect(s.detail).toContain("2 instâncias vivas para 1 réplica");
    expect(r.ok).toBe(false);
  });

  it("instância velha assentada e nova ainda em boot: DIVERGENTE, não OK", () => {
    const r = run([
      ...rest,
      inst("worker-campaigns", OLD, "h:old", 5_000),
      inst("worker-campaigns", NEW, "h:new", 5_000, 0),
    ]);
    expect(state(r, "worker-campaigns").state).toBe("DIVERGENTE");
  });

  it("duas réplicas no manifesto com duas instâncias assentadas: OK", () => {
    const m: DeployManifest = {
      ...manifest,
      services: manifest.services.map((s) => (s.name === "api" ? { ...s, replicas: 2 } : s)),
    };
    const r = evaluateFleet({
      manifest: m,
      instances: [inst("api", NEW, "a:1"), inst("api", NEW, "b:1"), inst("worker-campaigns", NEW), inst("worker-distribution", NEW)],
      expectedSha: NEW,
      expectedSource: "param",
      now: NOW,
    });
    expect(r.services.find((s) => s.name === "api")?.state).toBe("OK");
  });
});
