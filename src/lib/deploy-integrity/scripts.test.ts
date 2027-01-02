import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { evaluateFleet } from "./evaluate";
import { HEARTBEAT_INDEX_KEY, HEARTBEAT_KEY_PREFIX, readFleetSignals, type HeartbeatRedis } from "./heartbeat";
import { DEPLOY_MANIFEST } from "./manifest";

/**
 * Simula, com `curl` falso, os scripts que o workflow usa:
 *   - check-required-webhooks.sh: serviço obrigatório sem gatilho
 *   - verify-fleet.sh: worker desatualizado, sinal de vida ausente,
 *     publicação parcial, API sem o endpoint, token recusado e prazo estourado
 */
const root = process.cwd();
const hasBash = spawnSync("bash", ["-c", "exit 0"]).status === 0;
const hasJq = spawnSync("jq", ["--version"]).status === 0;
const tmp = mkdtempSync(join(tmpdir(), "deploy-integrity-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const SHA = "f4fd2c96ef23aaaaaaaaaaaaaaaaaaaaaaaaaaaa";

type Run = { status: number; out: string; summary: string; gh: string };

function runScript(
  script: string,
  env: Record<string, string>,
  tag: string,
): Run {
  const summary = join(tmp, `${tag}.summary`);
  const output = join(tmp, `${tag}.output`);
  writeFileSync(summary, "");
  writeFileSync(output, "");
  const r = spawnSync("bash", [resolve(root, ".github/scripts", script)], {
    cwd: root,
    encoding: "utf8",
    env: {
      NODE_ENV: "test",
      PATH: process.env.PATH ?? "",
      GITHUB_STEP_SUMMARY: summary,
      GITHUB_OUTPUT: output,
      ...env,
    },
  });
  return {
    status: r.status ?? -1,
    out: `${r.stdout}\n${r.stderr}`,
    summary: readFileSync(summary, "utf8"),
    gh: readFileSync(output, "utf8"),
  };
}

/** curl falso: devolve respostas em sequência (a última se repete). */
function fakeCurl(tag: string, responses: Array<{ code: number; body: string }>): string {
  const dir = join(tmp, `${tag}-curl`);
  spawnSync("mkdir", ["-p", dir]);
  responses.forEach((r, i) => writeFileSync(join(dir, `${i}.body`), r.body));
  writeFileSync(join(dir, "codes"), responses.map((r) => r.code).join("\n"));
  const script = join(tmp, `${tag}-curl.sh`);
  writeFileSync(
    script,
    `#!/usr/bin/env bash
D="${dir}"
N=$(cat "$D/n" 2>/dev/null || echo 0)
TOTAL=$(wc -l < "$D/codes" | tr -d ' ')
TOTAL=$((TOTAL+1))
I=$N; [ "$I" -ge "$TOTAL" ] && I=$((TOTAL-1))
echo $((N+1)) > "$D/n"
echo "$@" >> "$D/args"
printf '%s' "$(cat "$D/$I.body")"
printf '\\n%s' "$(sed -n "$((I+1))p" "$D/codes")"
`,
  );
  chmodSync(script, 0o755);
  return script;
}

function report(states: Record<string, [string, boolean, string]>, ok: boolean) {
  return JSON.stringify({
    ok,
    expectedSha: SHA,
    expectedSource: "param",
    summary: { total: 3, ok: 1, blocking: 1, notVerifiable: 0 },
    services: Object.entries(states).map(([name, [state, blocking, detail]]) => ({
      name,
      state,
      blocking,
      detail,
    })),
  });
}

const okReport = report({ api: ["OK", false, "ok"], "worker-campaigns": ["OK", false, "ok"] }, true);
/**
 * Relógio virtual: o SLEEP falso soma ao relógio e o CLOCK falso o lê, então o
 * script anda 600 s de prazo sem esperar. Cada consulta ao curl falso avança a
 * sequência de respostas (uma por consulta).
 */
function virtualClock(tag: string): { SLEEP: string; CLOCK: string; file: string } {
  const file = join(tmp, `${tag}.clock`);
  writeFileSync(file, "1000");
  const sleep = join(tmp, `${tag}-sleep.sh`);
  writeFileSync(sleep, `#!/usr/bin/env bash\necho $(( $(cat "${file}") + $1 )) > "${file}"\n`);
  const clock = join(tmp, `${tag}-clock.sh`);
  writeFileSync(clock, `#!/usr/bin/env bash\ncat "${file}"\n`);
  chmodSync(sleep, 0o755);
  chmodSync(clock, 0o755);
  return { SLEEP: sleep, CLOCK: clock, file };
}

/** Ambiente padrão: prazo 0 (só uma consulta), sem espera real. */
function base(tag: string, extra: Record<string, string> = {}) {
  const c = virtualClock(tag);
  return {
    BASE_URL: "https://api.exemplo.test",
    HEALTH_TOKEN: "token-falso",
    EXPECTED_SHA: SHA,
    DEADLINE_SEC: "0",
    INTERVAL_SEC: "15",
    CONFIRM_GAP_SEC: "210",
    DEPLOY_ENV: "prod",
    SLEEP: c.SLEEP,
    CLOCK: c.CLOCK,
    ...extra,
  };
}
/** Prazo cheio: precisa de duas consultas OK com 210 s de distância. */
const FULL = { DEADLINE_SEC: "600" };

describe.skipIf(!hasBash || !hasJq)("check-required-webhooks.sh", () => {
  const base = { DEPLOY_ENV: "prod", MANIFEST: "deploy/services.json" };

  it("todos com gatilho: sem erro, sai 0", () => {
    const r = runScript("check-required-webhooks.sh", { ...base, SKIPPED: "" }, "cw-ok");
    expect(r.status).toBe(0);
    expect(r.out).not.toContain("::error");
    expect(r.gh).toContain("missing=");
  });

  it("serviço obrigatório sem gatilho: erro VISÍVEL, mas só relata (exit 0) por padrão", () => {
    const r = runScript(
      "check-required-webhooks.sh",
      { ...base, SKIPPED: "worker-campaigns worker-distribution" },
      "cw-report",
    );
    expect(r.status).toBe(0);
    expect(r.out).toContain("::error title=SEM GATILHO (só relata)::worker-campaigns (prod)");
    expect(r.out).toContain("worker-distribution (prod)");
    expect(r.out).toContain("EASYPANEL_WEBHOOK_DO_WORKER_CAMPAIGNS");
    expect(r.gh).toContain("missing=worker-campaigns worker-distribution");
    expect(r.summary).toContain("SEM GATILHO");
  });

  it("STRICT=1: falha antes de reapontar as tags", () => {
    const r = runScript(
      "check-required-webhooks.sh",
      { ...base, STRICT: "1", SKIPPED: "worker-campaigns" },
      "cw-strict",
    );
    expect(r.status).toBe(1);
    expect(r.out).toContain("Publicação bloqueada");
  });

  it("no DEV usa os secrets do DEV", () => {
    const r = runScript(
      "check-required-webhooks.sh",
      { DEPLOY_ENV: "dev", MANIFEST: "deploy/services.json", SKIPPED: "worker-campaigns api-public" },
      "cw-dev",
    );
    expect(r.status).toBe(0);
    expect(r.out).toContain("EASYPANEL_WEBHOOK_DEV_WORKER_CAMPAIGNS");
    // api-public é opcional no DEV: pulado não é erro
    expect(r.out).not.toContain("EASYPANEL_WEBHOOK_DEV_API_PUBLIC");
  });

  it("serviço fora do manifesto é acusado", () => {
    const r = runScript("check-required-webhooks.sh", { ...base, SKIPPED: "worker-novo" }, "cw-unknown");
    expect(r.out).toContain("Serviço fora do manifesto");
  });

  it("manifesto ilegível: só relata e não muda o resultado da publicação", () => {
    const r = runScript(
      "check-required-webhooks.sh",
      { ...base, MANIFEST: "nao-existe.json", SKIPPED: "x" },
      "cw-bad",
    );
    expect(r.status).toBe(0);
    expect(r.out).toContain("::warning");
  });

  it("nunca imprime valor de secret", () => {
    const r = runScript(
      "check-required-webhooks.sh",
      { ...base, SKIPPED: "worker-campaigns", WH_WORKER_CAMPAIGNS: "https://painel/hook?token=SEGREDO" },
      "cw-secret",
    );
    expect(r.out + r.summary + r.gh).not.toContain("SEGREDO");
  });
});

describe.skipIf(!hasBash || !hasJq)("verify-fleet.sh", () => {
  it("tudo no SHA esperado: confirma (duas consultas OK, 210 s) e sai 0 mesmo no modo exige", () => {
    const curl = fakeCurl("vf-ok", [{ code: 200, body: okReport }]);
    const r = runScript("verify-fleet.sh", { ...base("vf-ok", FULL), MODE: "enforce", CURL: curl }, "vf-ok");
    expect(r.status).toBe(0);
    expect(r.out).not.toContain("::error");
    expect(r.out).toContain("falta estabilidade");
    expect(r.summary).toContain("f4fd2c96");
  });

  it("uma única consulta OK não confirma: se a seguinte já não está OK, reprova no modo exige", () => {
    const bad = report({ "worker-campaigns": ["INSTAVEL", true, "reinício"] }, false);
    const curl = fakeCurl("vf-once", [
      { code: 200, body: okReport },
      { code: 200, body: bad },
    ]);
    const r = runScript("verify-fleet.sh", { ...base("vf-once"), MODE: "enforce", CURL: curl }, "vf-once");
    expect(r.status).toBe(1);
    expect(r.out).toContain("Publicação NÃO confirmada");
  });

  it("consulta o relatório do ambiente (env=) para não cobrar serviço que o DEV não tem", () => {
    const curl = fakeCurl("vf-env", [{ code: 200, body: okReport }]);
    runScript("verify-fleet.sh", { ...base("vf-env", FULL), DEPLOY_ENV: "dev", CURL: curl }, "vf-env");
    const args = readFileSync(join(tmp, "vf-env-curl", "args"), "utf8");
    expect(args).toContain("&env=dev");
    expect(args).not.toContain("SEGREDO");
  });

  it("worker desatualizado: erro visível; exit 1 só no modo exige", () => {
    const body = report(
      {
        api: ["OK", false, "ok"],
        "worker-campaigns": ["DIVERGENTE", true, "rodando 2b5f61d2; esperado f4fd2c96 (código desatualizado)"],
      },
      false,
    );
    const curl = fakeCurl("vf-old", [{ code: 200, body }]);
    const report1 = runScript("verify-fleet.sh", { ...base("vf-old-r"), MODE: "report", CURL: curl }, "vf-old-r");
    expect(report1.status).toBe(0);
    expect(report1.out).toContain("::error title=DIVERGENTE (só relata)::worker-campaigns (prod)");
    expect(report1.out).toContain("Publicação NÃO confirmada");
    const curl2 = fakeCurl("vf-old2", [{ code: 200, body }]);
    const enforce = runScript("verify-fleet.sh", { ...base("vf-old-e"), MODE: "enforce", CURL: curl2 }, "vf-old-e");
    expect(enforce.status).toBe(1);
    expect(enforce.summary).toContain("DIVERGENTE");
  });

  it("sinal de vida ausente: acusa SEM_SINAL", () => {
    const body = report(
      { api: ["OK", false, "ok"], "worker-distribution": ["SEM_SINAL", true, "nenhuma instância com sinal"] },
      false,
    );
    const curl = fakeCurl("vf-nosig", [{ code: 200, body }]);
    const r = runScript("verify-fleet.sh", { ...base("vf-nosig"), MODE: "enforce", CURL: curl }, "vf-nosig");
    expect(r.status).toBe(1);
    expect(r.out).toContain("SEM_SINAL (exige)::worker-distribution");
  });

  it("publicação parcial: acusa PARCIAL", () => {
    const body = report(
      { "worker-campaigns": ["PARCIAL", true, "1 de 2 instâncias em f4fd2c96 (publicação parcial)"] },
      false,
    );
    const curl = fakeCurl("vf-part", [{ code: 200, body }]);
    const r = runScript("verify-fleet.sh", { ...base("vf-part"), MODE: "enforce", CURL: curl }, "vf-part");
    expect(r.status).toBe(1);
    expect(r.out).toContain("PARCIAL (exige)::worker-campaigns");
  });

  it("serviço obrigatório sem gatilho entra no relatório, com cabeçalho de tabela no resumo", () => {
    const body = report({ "worker-campaigns": ["DIVERGENTE", true, "velho"] }, false);
    const curl = fakeCurl("vf-nohook", [{ code: 200, body }]);
    const r = runScript(
      "verify-fleet.sh",
      { ...base("vf-nohook"), MODE: "report", CURL: curl, SKIPPED: "worker-campaigns worker-distribution" },
      "vf-nohook",
    );
    expect(r.status).toBe(0);
    expect(r.out).toContain("SEM GATILHO (só relata)::worker-distribution (prod)");
    expect(r.summary).toContain("worker-distribution");
    expect(r.summary.match(/\| Serviço \| Estado \| Detalhe \|/g)?.length).toBe(1);
    expect(r.summary.indexOf("| Serviço |")).toBeLessThan(r.summary.indexOf("SEM GATILHO"));
    expect(r.out).not.toContain("command not found");
  });

  const skipBody = report(
    {
      api: ["OK", false, "ok"],
      "worker-campaigns": ["DIVERGENTE", true, "rodando 2b5f61d2; esperado f4fd2c96"],
      "worker-distribution": ["SEM_SINAL", true, "nenhuma instância"],
    },
    false,
  );
  const skipEnv = { SKIPPED: "worker-campaigns worker-distribution" };

  it("enforce: serviço sem gatilho desatualizado NÃO deixa o passo verde, e não segura o prazo", () => {
    const curl = fakeCurl("vf-skip", [{ code: 200, body: skipBody }]);
    const c = base("vf-skip", FULL);
    const r = runScript("verify-fleet.sh", { ...c, MODE: "enforce", CURL: curl, ...skipEnv }, "vf-skip");
    expect(r.status).toBe(1);
    expect(r.out).toContain("SEM GATILHO (exige)::worker-campaigns (prod)");
    expect(r.out).toContain("Agora: DIVERGENTE");
    expect(r.out).toContain("Publicação NÃO confirmada (exige)::2 serviço(s) obrigatório(s) sem gatilho");
    expect(r.summary).toContain("sem gatilho desatualizado");
    // esperou só a janela de estabilidade (210 s), não os 600 s do prazo
    expect(Number(readFileSync(c.CLOCK.replace("-clock.sh", ".clock"), "utf8"))).toBeLessThanOrEqual(1000 + 210);
  });

  it("report: o mesmo caso só anota (exit 0)", () => {
    const curl = fakeCurl("vf-skip-r", [{ code: 200, body: skipBody }]);
    const r = runScript(
      "verify-fleet.sh",
      { ...base("vf-skip-r", FULL), MODE: "report", CURL: curl, ...skipEnv },
      "vf-skip-r",
    );
    expect(r.status).toBe(0);
    expect(r.out).toContain("SEM GATILHO (só relata)::worker-campaigns (prod)");
  });

  it("enforce: serviço sem gatilho que já roda o SHA esperado (Deploy manual feito) não reprova", () => {
    const body = report({ api: ["OK", false, "ok"], "worker-campaigns": ["OK", false, "1 instância em f4fd2c96"] }, true);
    const curl = fakeCurl("vf-skip-ok", [{ code: 200, body }]);
    const r = runScript(
      "verify-fleet.sh",
      { ...base("vf-skip-ok", FULL), MODE: "enforce", CURL: curl, SKIPPED: "worker-campaigns" },
      "vf-skip-ok",
    );
    expect(r.status).toBe(0);
  });

  it("serviço COM gatilho em loop de quedas (INSTAVEL) continua bloqueando", () => {
    const body = report({ api: ["OK", false, "ok"], "worker-baileys": ["INSTAVEL", true, "3 instâncias vivas para 1 réplica(s)"] }, false);
    const curl = fakeCurl("vf-inst", [{ code: 200, body }]);
    const r = runScript("verify-fleet.sh", { ...base("vf-inst"), MODE: "enforce", CURL: curl }, "vf-inst");
    expect(r.status).toBe(1);
    expect(r.out).toContain("INSTAVEL (exige)::worker-baileys");
  });

  it("saúde da API degradada (503) é relatada, sem mudar o resultado da versão", () => {
    // 15 consultas OK (t=0..210, de 15 em 15 s) até confirmar, depois 1 de saúde
    const curl = fakeCurl("vf-health", [
      ...Array.from({ length: 15 }, () => ({ code: 200, body: okReport })),
      { code: 503, body: "{}" },
    ]);
    const r = runScript("verify-fleet.sh", { ...base("vf-health", FULL), MODE: "enforce", CURL: curl }, "vf-health");
    expect(r.status).toBe(0);
    expect(r.out).toContain("::warning title=Saúde da API (exige)::/api/health respondeu HTTP 503");
    expect(r.summary).toContain("consumo de fila");
    const args = readFileSync(join(tmp, "vf-health-curl", "args"), "utf8");
    expect(args).toContain("/api/health");
  });

  it("espera a atualização terminar: reprova e depois confirma dentro do prazo", () => {
    const bad = report({ "worker-campaigns": ["PARCIAL", true, "rolando"] }, false);
    const curl = fakeCurl("vf-retry", [
      { code: 200, body: bad },
      { code: 200, body: bad },
      { code: 200, body: okReport },
    ]);
    const r = runScript("verify-fleet.sh", { ...base("vf-retry", FULL), MODE: "enforce", CURL: curl }, "vf-retry");
    expect(r.status).toBe(0);
    expect(r.out).toContain("Nova tentativa");
    expect(r.out).not.toContain("::error");
  });

  it("API ainda sem o endpoint (404) até o prazo: não confirmado", () => {
    const curl = fakeCurl("vf-404", [{ code: 404, body: "" }]);
    const r = runScript("verify-fleet.sh", { ...base("vf-404"), MODE: "enforce", CURL: curl }, "vf-404");
    expect(r.status).toBe(1);
    expect(r.out).toContain("ainda não tem o endpoint");
  });

  it("prazo estourado sem resposta (curl falha): não confirmado", () => {
    const curl = fakeCurl("vf-000", [{ code: 0, body: "" }]);
    const r = runScript("verify-fleet.sh", { ...base("vf-000"), MODE: "enforce", CURL: curl }, "vf-000");
    expect(r.status).toBe(1);
    expect(r.out).toContain("Prazo de 0s esgotado");
  });

  it("token recusado (401): para na hora, sem esperar o prazo", () => {
    const curl = fakeCurl("vf-401", [{ code: 401, body: "{}" }]);
    const r = runScript("verify-fleet.sh", { ...base("vf-401", FULL), MODE: "enforce", CURL: curl }, "vf-401");
    expect(r.status).toBe(1);
    expect(r.out).toContain("recusou o token");
    expect(r.out).not.toContain("Nova tentativa");
  });

  it("sem token: modo só relata não falha o run", () => {
    const r = runScript(
      "verify-fleet.sh",
      { ...base("vf-notoken"), HEALTH_TOKEN: "", MODE: "report", CURL: "false" },
      "vf-notoken",
    );
    expect(r.status).toBe(0);
    expect(r.out).toContain("::error");
    expect(r.summary).toContain("NÃO EXECUTADA");
  });

  it("nunca imprime o token", () => {
    const curl = fakeCurl("vf-tok", [{ code: 401, body: "{}" }]);
    const r = runScript("verify-fleet.sh", { ...base("vf-tok"), MODE: "enforce", CURL: curl }, "vf-tok");
    expect(r.out + r.summary).not.toContain("token-falso");
  });
});

/**
 * Simulação de linha do tempo (a sonda da segunda revisão): o sinal de vida de
 * cada instância (batida a cada 30 s, chave com validade de 90 s, membro do
 * índice que sobrevive à chave) vira o relatório REAL de `evaluateFleet`, uma
 * consulta a cada 15 s, e o verify-fleet.sh de verdade decide.
 */
const T0 = Date.parse("2026-12-11T12:00:00Z");
type Boot = { id: string; sha: string; bootAt: number; endAt?: number; graceful?: boolean };

function simManifest(replicas: number) {
  return {
    ...DEPLOY_MANIFEST,
    services: DEPLOY_MANIFEST.services
      .filter((svc) => svc.appMode === "worker-campaigns")
      .map((svc) => ({ ...svc, replicas })),
  };
}

/** Relatório que a API devolveria no instante `t` (segundos desde a 1ª consulta). */
async function reportAt(boots: Boot[], t: number, replicas = 1): Promise<string> {
  const store = new Map<string, string>();
  const index = new Map<string, number>();
  for (const b of boots) {
    if (b.bootAt > t) continue;
    if (b.endAt !== undefined && b.endAt <= t && b.graceful) continue; // del + zrem no shutdown
    const stop = b.endAt !== undefined ? Math.min(b.endAt, t) : t;
    const lastBeat = b.bootAt + Math.floor((stop - b.bootAt) / 30) * 30;
    const key = `${HEARTBEAT_KEY_PREFIX}worker-campaigns:${b.id}`;
    index.set(key, T0 + lastBeat * 1000);
    if (t - lastBeat <= 90) {
      store.set(
        key,
        JSON.stringify({
          appMode: "worker-campaigns",
          gitSha: b.sha,
          instanceId: b.id,
          startedAt: new Date(T0 + b.bootAt * 1000).toISOString(),
          lastSeenAt: new Date(T0 + lastBeat * 1000).toISOString(),
        }),
      );
    }
  }
  const redis = {
    zrangebyscore: async (_k: string, min: string | number) =>
      [...index].filter(([, sc]) => sc >= Number(min)).map(([m]) => m),
    mget: async (...keys: string[]) => keys.map((k) => store.get(k) ?? null),
  } as unknown as HeartbeatRedis;
  const nowMs = T0 + t * 1000;
  const { instances, bootsByMode } = await readFleetSignals(redis, nowMs);
  return JSON.stringify(
    evaluateFleet({
      manifest: simManifest(replicas),
      instances,
      bootsByMode,
      expectedSha: SHA,
      expectedSource: "param",
      env: "prod",
      now: nowMs,
    }),
  );
}

/** Roda o verify-fleet.sh (enforce, prazo 600 s, consulta a cada 15 s) sobre a linha do tempo. */
async function simulate(
  tag: string,
  boots: Boot[],
  replicas = 1,
): Promise<{ status: number; confirmedAt: number; out: string }> {
  const responses: Array<{ code: number; body: string }> = [];
  for (let q = 0; q <= 60; q++) responses.push({ code: 200, body: await reportAt(boots, q * 15, replicas) });
  const curl = fakeCurl(tag, responses);
  const c = base(tag, { DEADLINE_SEC: "600" });
  const r = runScript("verify-fleet.sh", { ...c, MODE: "enforce", CURL: curl }, tag);
  return { status: r.status, confirmedAt: Number(readFileSync(c.CLOCK.replace("-clock.sh", ".clock"), "utf8")) - 1000, out: r.out };
}

/** Quedas a cada `period` s, a partir de `first` (negativo = já vinha caindo antes da 1ª consulta). */
function loop(period: number, first = 0): Boot[] {
  const boots: Boot[] = [];
  for (let at = first, n = 0; at <= 800; at += period, n++) {
    boots.push({ id: `h:1:${n}`, sha: SHA, bootAt: at, endAt: at + period });
  }
  return boots;
}

describe.skipIf(!hasBash || !hasJq)("verify-fleet.sh: simulação de linha do tempo (loop de quedas)", () => {
  for (const period of [20, 40, 60, 100]) {
    it(`queda a cada ${period} s nunca confirma`, async () => {
      const r = await simulate(`sim-loop-${period}`, loop(period));
      expect(r.status).toBe(1);
      expect(r.out).toContain("Publicação NÃO confirmada");
    });
  }

  it("queda a cada 200 s (loop que já vinha acontecendo) nunca confirma", async () => {
    // 3 boots do modo em 10 min para 1 réplica: INSTAVEL pelo índice, mesmo com a
    // chave do boot anterior já expirada e uma instância "assentada" no ar.
    const r = await simulate("sim-loop-200", loop(200, -400));
    expect(r.status).toBe(1);
    expect(r.out).toContain("INSTAVEL (exige)::worker-campaigns");
  });

  it("instância saudável confirma dentro do prazo (troca a velha pela nova)", async () => {
    const boots: Boot[] = [
      { id: "velha", sha: "2b5f61d2aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", bootAt: -3600, endAt: 25, graceful: true },
      { id: "nova", sha: SHA, bootAt: 20 },
    ];
    const r = await simulate("sim-saudavel", boots);
    expect(r.status).toBe(0);
    // 1ª consulta OK assentada em t=60 (batidas em 20 e 50); 210 s depois = 270
    expect(r.confirmedAt).toBe(270);
    expect(r.confirmedAt).toBeLessThanOrEqual(600);
  });

  it("redeploy do mesmo SHA: só confirma depois da troca de instância", async () => {
    const boots: Boot[] = [
      { id: "antiga", sha: SHA, bootAt: -3600, endAt: 40, graceful: true },
      { id: "nova", sha: SHA, bootAt: 20 },
    ];
    const r = await simulate("sim-redeploy", boots);
    expect(r.status).toBe(0);
    // a antiga (mesmo SHA) daria OK em t=0; a confirmação exige a instância nova
    expect(r.confirmedAt).toBeGreaterThanOrEqual(40 + 210);
    expect(r.confirmedAt).toBe(270);
  });
});

describe.skipIf(!hasBash || !hasJq)("verify-fleet.sh: serviço sem gatilho filtrado pelo manifesto (DEV)", () => {
  // Relatório do DEV (env=dev): só traz os serviços exigidos no DEV; api-public,
  // crm-mcp e worker-distribution (dev.required=false) não aparecem.
  const devOk = report({ api: ["OK", false, "ok"], "worker-campaigns": ["OK", false, "ok"] }, true);
  const devSkipped = "api-public worker-distribution";

  it("DEV + enforce: serviço sem gatilho que o DEV não exige NÃO reprova (só anota)", () => {
    const curl = fakeCurl("n1-dev", [{ code: 200, body: devOk }]);
    const r = runScript(
      "verify-fleet.sh",
      { ...base("n1-dev", FULL), DEPLOY_ENV: "dev", MODE: "enforce", CURL: curl, SKIPPED: devSkipped },
      "n1-dev",
    );
    expect(r.status).toBe(0);
    expect(r.out).not.toContain("::error");
    expect(r.out).toContain("::notice title=Sem gatilho, não exigido (exige)::api-public (dev)");
    expect(r.out).toContain("worker-distribution (dev)");
    expect(r.summary).toContain("não exigido");
    expect(r.out).not.toContain("SEM GATILHO (exige)");
  });

  it("PROD não mudou: os mesmos serviços, exigidos em prod e ausentes do relatório, reprovam em enforce", () => {
    const curl = fakeCurl("n1-prod", [{ code: 200, body: devOk }]);
    const r = runScript(
      "verify-fleet.sh",
      { ...base("n1-prod", FULL), DEPLOY_ENV: "prod", MODE: "enforce", CURL: curl, SKIPPED: devSkipped },
      "n1-prod",
    );
    expect(r.status).toBe(1);
    expect(r.out).toContain("SEM GATILHO (exige)::api-public (prod)");
    expect(r.out).toContain("2 serviço(s) obrigatório(s) sem gatilho");
  });

  it("PROD: obrigatório sem gatilho e divergente continua reprovando em enforce", () => {
    const body = report({ api: ["OK", false, "ok"], "worker-distribution": ["DIVERGENTE", true, "velho"] }, false);
    const curl = fakeCurl("n1-prod-div", [{ code: 200, body }]);
    const r = runScript(
      "verify-fleet.sh",
      { ...base("n1-prod-div", FULL), DEPLOY_ENV: "prod", MODE: "enforce", CURL: curl, SKIPPED: "worker-distribution" },
      "n1-prod-div",
    );
    expect(r.status).toBe(1);
    expect(r.out).toContain("Agora: DIVERGENTE");
  });

  it("DEV: serviço EXIGIDO no DEV sem gatilho e divergente continua reprovando, mesmo com um não exigido junto", () => {
    const body = report({ api: ["OK", false, "ok"], "worker-campaigns": ["DIVERGENTE", true, "velho"] }, false);
    const curl = fakeCurl("n1-dev-req", [{ code: 200, body }]);
    const r = runScript(
      "verify-fleet.sh",
      { ...base("n1-dev-req", FULL), DEPLOY_ENV: "dev", MODE: "enforce", CURL: curl, SKIPPED: "worker-campaigns worker-distribution" },
      "n1-dev-req",
    );
    expect(r.status).toBe(1);
    expect(r.out).toContain("SEM GATILHO (exige)::worker-campaigns (dev)");
    expect(r.out).toContain("1 serviço(s) obrigatório(s) sem gatilho");
    expect(r.out).toContain("::notice title=Sem gatilho, não exigido (exige)::worker-distribution (dev)");
  });

  it("manifesto ilegível: comportamento conservador (nada é filtrado)", () => {
    const curl = fakeCurl("n1-nomf", [{ code: 200, body: devOk }]);
    const r = runScript(
      "verify-fleet.sh",
      { ...base("n1-nomf", FULL), DEPLOY_ENV: "dev", MODE: "enforce", CURL: curl, SKIPPED: devSkipped, MANIFEST: "nao/existe.json" },
      "n1-nomf",
    );
    expect(r.status).toBe(1);
    expect(r.out).toContain("SEM GATILHO (exige)::api-public (dev)");
  });
});

describe.skipIf(!hasBash || !hasJq)("verify-fleet.sh: falha da consulta zera a confirmação", () => {
  const confirmedAtOf = (c: { CLOCK: string }) =>
    Number(readFileSync(c.CLOCK.replace("-clock.sh", ".clock"), "utf8")) - 1000;

  for (const [label, failure] of [
    ["HTTP 404", { code: 404, body: "" }],
    ["HTTP 503", { code: 503, body: "{}" }],
    ["timeout do curl", { code: 0, body: "" }],
  ] as const) {
    it(`OK, ${label}, OK: a falha zera; só confirma 210 s depois da consulta OK posterior`, () => {
      const tag = `d1-${label.replace(/\W+/g, "")}`;
      const curl = fakeCurl(tag, [
        { code: 200, body: okReport }, // t=0: candidata
        failure, // t=15: zera
        { code: 200, body: okReport }, // t=30: nova candidata (a velha não vale mais)
      ]);
      const c = base(tag, FULL);
      const r = runScript("verify-fleet.sh", { ...c, MODE: "enforce", CURL: curl }, tag);
      expect(r.status).toBe(0);
      // sem o zeramento confirmaria em t=210 (0 + 210); com ele, em t=240 (30 + 210)
      expect(confirmedAtOf(c)).toBe(240);
    });
  }
});

describe.skipIf(!hasBash || !hasJq)("verify-fleet.sh: pior caso de tempo", () => {
  it("curl lento (20 s por consulta) e instâncias sempre mudando: relata o resumo dentro do timeout do passo", () => {
    const tag = "worst";
    const mk = (n: number) =>
      JSON.stringify({
        ok: true,
        expectedSha: SHA,
        expectedSource: "param",
        summary: { total: 1, ok: 1, blocking: 0, notVerifiable: 0 },
        services: [
          {
            name: "worker-campaigns",
            state: "OK",
            blocking: false,
            detail: "ok",
            instances: [{ instanceId: `h:1:${n}`, settled: true }],
          },
        ],
      });
    const responses = Array.from({ length: 80 }, (_, n) => ({ code: 200, body: mk(n) }));
    const inner = fakeCurl(tag, responses);
    const c = base(tag, { DEADLINE_SEC: "600" });
    const slow = join(tmp, `${tag}-slowcurl.sh`);
    // cada chamada ao curl (consulta ou saúde) gasta os 20 s do --max-time
    writeFileSync(
      slow,
      `#!/usr/bin/env bash\necho $(( $(cat "${c.CLOCK.replace("-clock.sh", ".clock")}") + 20 )) > "${c.CLOCK.replace("-clock.sh", ".clock")}"\nexec "${inner}" "$@"\n`,
    );
    chmodSync(slow, 0o755);
    const r = runScript("verify-fleet.sh", { ...c, MODE: "enforce", CURL: slow }, tag);
    const total = Number(readFileSync(c.CLOCK.replace("-clock.sh", ".clock"), "utf8")) - 1000;
    expect(r.status).toBe(1);
    expect(r.summary).toContain("Referência de versão");
    expect(r.summary).toContain("Saúde da API");
    // 810 (prazo + janela) + 15 (espera) + 20 (consulta) + 20 (saúde) = 865
    expect(total).toBeLessThanOrEqual(865);
    // o passo tem timeout-minutes: 16 nos dois workflows
    expect(total).toBeLessThan(16 * 60 - 60);
  });

  it("os dois workflows dão ao passo e ao job tempo para o pior caso", () => {
    const need = 865; // s, o teste acima
    for (const [file, jobMin] of [
      ["build-and-deploy.yml", 40],
      ["promote-production.yml", 40],
    ] as const) {
      const text = readFileSync(resolve(root, ".github/workflows", file), "utf8");
      const verify = text.slice(text.indexOf("Verificar versão em execução"));
      const stepMin = Number(/timeout-minutes:\s*(\d+)/.exec(verify)![1]);
      expect(stepMin * 60).toBeGreaterThanOrEqual(need + 60);
      const jobs = [...text.matchAll(/^ {4}timeout-minutes:\s*(\d+)/gm)].map((m) => Number(m[1]));
      expect(Math.max(...jobs)).toBeGreaterThanOrEqual(jobMin);
      // redeploy (15) + verificação + folga cabem no job
      expect(Math.max(...jobs)).toBeGreaterThanOrEqual(15 + stepMin + 5);
    }
  });

  it("o redeploy vem ANTES da verificação (a verificação nunca atrasa o rollback em si)", () => {
    for (const [file, redeploy] of [
      ["build-and-deploy.yml", "Trigger Easypanel redeploy (DEV)"],
      ["promote-production.yml", "Trigger Easypanel redeploy (PRODUÇÃO)"],
    ] as const) {
      const text = readFileSync(resolve(root, ".github/workflows", file), "utf8");
      expect(text.indexOf(redeploy)).toBeGreaterThan(-1);
      expect(text.indexOf(redeploy)).toBeLessThan(text.indexOf("Verificar versão em execução"));
    }
  });
});

describe.skipIf(!hasBash || !hasJq)("verify-fleet.sh: simulação com janela de 210 s", () => {
  it("loop que começa JUNTO com a publicação (200 s, 0 s) nunca confirma", async () => {
    const r = await simulate("sim-loop-200-0", loop(200, 0));
    expect(r.status).toBe(1);
    expect(r.out).toContain("Publicação NÃO confirmada");
  });

  it("limite medido: loop de até 240 s que começa na publicação é pego; 250 s passa (limite conhecido)", async () => {
    const pego = await simulate("sim-loop-240", loop(240, 0));
    expect(pego.status).toBe(1);
    const passa = await simulate("sim-loop-250", loop(250, 0));
    // a 1ª instância fica 250 s no ar: a 2ª consulta OK (t=240) ainda vê a mesma
    expect(passa.status).toBe(0);
    expect(passa.confirmedAt).toBe(240);
  });

  it("2 réplicas saudáveis (as duas trocadas): confirma", async () => {
    const boots: Boot[] = [
      { id: "velhaA", sha: "2b5f61d2aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", bootAt: -3600, endAt: 20, graceful: true },
      { id: "velhaB", sha: "2b5f61d2aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", bootAt: -3600, endAt: 40, graceful: true },
      { id: "novaA", sha: SHA, bootAt: 15 },
      { id: "novaB", sha: SHA, bootAt: 35 },
    ];
    const r = await simulate("sim-2rep", boots, 2);
    expect(r.status).toBe(0);
    // novaB assenta em t=65 (batida em 65), 1ª consulta OK em t=75 (grade de 15 s); +210
    expect(r.confirmedAt).toBe(285);
  });

  it("migração longa da API: o serviço só sobe em t=300 e ainda confirma dentro do prazo", async () => {
    const boots: Boot[] = [
      { id: "velha", sha: "2b5f61d2aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", bootAt: -3600, endAt: 20, graceful: true },
      { id: "nova", sha: SHA, bootAt: 300 },
    ];
    const r = await simulate("sim-migracao", boots);
    expect(r.status).toBe(0);
    // assenta em t=330, 1ª consulta OK em t=330; +210
    expect(r.confirmedAt).toBe(540);
    expect(r.confirmedAt).toBeLessThanOrEqual(810);
  });
});
