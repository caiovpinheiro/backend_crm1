import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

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
const baseVerifyEnv = {
  BASE_URL: "https://api.exemplo.test",
  HEALTH_TOKEN: "token-falso",
  EXPECTED_SHA: SHA,
  DEADLINE_SEC: "0",
  INTERVAL_SEC: "0",
  DEPLOY_ENV: "prod",
  SLEEP: "true",
};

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
  it("tudo no SHA esperado: confirma e sai 0 mesmo no modo exige", () => {
    const curl = fakeCurl("vf-ok", [{ code: 200, body: okReport }]);
    const r = runScript("verify-fleet.sh", { ...baseVerifyEnv, MODE: "enforce", CURL: curl }, "vf-ok");
    expect(r.status).toBe(0);
    expect(r.out).not.toContain("::error");
    expect(r.summary).toContain("f4fd2c96");
  });

  it("consulta o relatório do ambiente (env=) para não cobrar serviço que o DEV não tem", () => {
    const curl = fakeCurl("vf-env", [{ code: 200, body: okReport }]);
    runScript("verify-fleet.sh", { ...baseVerifyEnv, DEPLOY_ENV: "dev", CURL: curl }, "vf-env");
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
    const report1 = runScript("verify-fleet.sh", { ...baseVerifyEnv, MODE: "report", CURL: curl }, "vf-old-r");
    expect(report1.status).toBe(0);
    expect(report1.out).toContain("::error title=DIVERGENTE (só relata)::worker-campaigns (prod)");
    expect(report1.out).toContain("Publicação NÃO confirmada");
    const curl2 = fakeCurl("vf-old2", [{ code: 200, body }]);
    const enforce = runScript("verify-fleet.sh", { ...baseVerifyEnv, MODE: "enforce", CURL: curl2 }, "vf-old-e");
    expect(enforce.status).toBe(1);
    expect(enforce.summary).toContain("DIVERGENTE");
  });

  it("sinal de vida ausente: acusa SEM_SINAL", () => {
    const body = report(
      { api: ["OK", false, "ok"], "worker-distribution": ["SEM_SINAL", true, "nenhuma instância com sinal"] },
      false,
    );
    const curl = fakeCurl("vf-nosig", [{ code: 200, body }]);
    const r = runScript("verify-fleet.sh", { ...baseVerifyEnv, MODE: "enforce", CURL: curl }, "vf-nosig");
    expect(r.status).toBe(1);
    expect(r.out).toContain("SEM_SINAL (exige)::worker-distribution");
  });

  it("publicação parcial: acusa PARCIAL", () => {
    const body = report(
      { "worker-campaigns": ["PARCIAL", true, "1 de 2 instâncias em f4fd2c96 (publicação parcial)"] },
      false,
    );
    const curl = fakeCurl("vf-part", [{ code: 200, body }]);
    const r = runScript("verify-fleet.sh", { ...baseVerifyEnv, MODE: "enforce", CURL: curl }, "vf-part");
    expect(r.status).toBe(1);
    expect(r.out).toContain("PARCIAL (exige)::worker-campaigns");
  });

  it("serviço obrigatório sem gatilho entra no relatório", () => {
    const body = report({ "worker-campaigns": ["DIVERGENTE", true, "velho"] }, false);
    const curl = fakeCurl("vf-nohook", [{ code: 200, body }]);
    const r = runScript(
      "verify-fleet.sh",
      { ...baseVerifyEnv, MODE: "report", CURL: curl, SKIPPED: "worker-campaigns worker-distribution" },
      "vf-nohook",
    );
    expect(r.status).toBe(0);
    expect(r.out).toContain("SEM GATILHO (só relata)::worker-distribution (prod)");
    expect(r.summary).toContain("worker-distribution");
  });

  it("serviço sem gatilho não segura o prazo: confirma na 1ª consulta e relata a versão dele", () => {
    const body = report(
      {
        api: ["OK", false, "ok"],
        "worker-campaigns": ["DIVERGENTE", true, "rodando 2b5f61d2; esperado f4fd2c96"],
        "worker-distribution": ["SEM_SINAL", true, "nenhuma instância"],
      },
      false,
    );
    const curl = fakeCurl("vf-skip", [{ code: 200, body }]);
    const r = runScript(
      "verify-fleet.sh",
      { ...baseVerifyEnv, DEADLINE_SEC: "600", MODE: "enforce", CURL: curl, SKIPPED: "worker-campaigns worker-distribution" },
      "vf-skip",
    );
    expect(r.status).toBe(0);
    expect(r.out).not.toContain("Nova tentativa");
    expect(r.out).toContain("SEM GATILHO (exige)::worker-campaigns (prod)");
    expect(r.out).toContain("Agora: DIVERGENTE");
  });

  it("serviço COM gatilho em loop de quedas (INSTAVEL) continua bloqueando", () => {
    const body = report({ api: ["OK", false, "ok"], "worker-baileys": ["INSTAVEL", true, "3 instâncias vivas para 1 réplica(s)"] }, false);
    const curl = fakeCurl("vf-inst", [{ code: 200, body }]);
    const r = runScript("verify-fleet.sh", { ...baseVerifyEnv, MODE: "enforce", CURL: curl }, "vf-inst");
    expect(r.status).toBe(1);
    expect(r.out).toContain("INSTAVEL (exige)::worker-baileys");
  });

  it("saúde da API degradada (503) é relatada, sem mudar o resultado da versão", () => {
    const curl = fakeCurl("vf-health", [
      { code: 200, body: okReport },
      { code: 503, body: "{}" },
    ]);
    const r = runScript("verify-fleet.sh", { ...baseVerifyEnv, MODE: "enforce", CURL: curl }, "vf-health");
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
    const r = runScript(
      "verify-fleet.sh",
      { ...baseVerifyEnv, DEADLINE_SEC: "600", MODE: "enforce", CURL: curl },
      "vf-retry",
    );
    expect(r.status).toBe(0);
    expect(r.out).toContain("Nova tentativa");
    expect(r.out).not.toContain("::error");
  });

  it("API ainda sem o endpoint (404) até o prazo: não confirmado", () => {
    const curl = fakeCurl("vf-404", [{ code: 404, body: "" }]);
    const r = runScript("verify-fleet.sh", { ...baseVerifyEnv, MODE: "enforce", CURL: curl }, "vf-404");
    expect(r.status).toBe(1);
    expect(r.out).toContain("ainda não tem o endpoint");
  });

  it("prazo estourado sem resposta (curl falha): não confirmado", () => {
    const curl = fakeCurl("vf-000", [{ code: 0, body: "" }]);
    const r = runScript("verify-fleet.sh", { ...baseVerifyEnv, MODE: "enforce", CURL: curl }, "vf-000");
    expect(r.status).toBe(1);
    expect(r.out).toContain("Prazo de 0s esgotado");
  });

  it("token recusado (401): para na hora, sem esperar o prazo", () => {
    const curl = fakeCurl("vf-401", [{ code: 401, body: "{}" }]);
    const r = runScript(
      "verify-fleet.sh",
      { ...baseVerifyEnv, DEADLINE_SEC: "600", MODE: "enforce", CURL: curl },
      "vf-401",
    );
    expect(r.status).toBe(1);
    expect(r.out).toContain("recusou o token");
    expect(r.out).not.toContain("Nova tentativa");
  });

  it("sem token: modo só relata não falha o run", () => {
    const r = runScript(
      "verify-fleet.sh",
      { ...baseVerifyEnv, HEALTH_TOKEN: "", MODE: "report", CURL: "false" },
      "vf-notoken",
    );
    expect(r.status).toBe(0);
    expect(r.out).toContain("::error");
    expect(r.summary).toContain("NÃO EXECUTADA");
  });

  it("nunca imprime o token", () => {
    const curl = fakeCurl("vf-tok", [{ code: 401, body: "{}" }]);
    const r = runScript("verify-fleet.sh", { ...baseVerifyEnv, MODE: "enforce", CURL: curl }, "vf-tok");
    expect(r.out + r.summary).not.toContain("token-falso");
  });
});
