import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { DEPLOY_MANIFEST } from "./manifest";

/**
 * O manifesto `deploy/services.json` tem que bater com o que o repositório
 * realmente faz: modos do entrypoint, entradas do build dos workers, compose e
 * os SERVICE_VARS/secrets dos dois workflows. Adicionar um modo sem registrar
 * no manifesto (ou o contrário) quebra este teste.
 */
const root = process.cwd();
const read = (p: string) => readFileSync(resolve(root, p), "utf8").replace(/\r\n/g, "\n");

const entrypoint = read("docker-entrypoint.sh");
const buildWorkers = read("scripts/build-workers.mjs");
const promote = read(".github/workflows/promote-production.yml");
const buildDeploy = read(".github/workflows/build-and-deploy.yml");
const compose = read("deploy/digitalocean/docker-compose.yml");

function entrypointModes(): string[] {
  const m = entrypoint.match(/Valores válidos: ([^\n]+)/);
  if (!m) throw new Error("lista de modos não encontrada no docker-entrypoint.sh");
  return m[1]
    .split("|")
    .map((s) => s.replace(/["']/g, "").trim())
    .filter(Boolean);
}

/** `serviço:VAR` e `VAR: ${{ secrets.NOME }}` do step "hooks" de um workflow. */
function workflowTriggers(yml: string): Map<string, string> {
  const block = yml.slice(yml.indexOf("SERVICE_VARS: >-"));
  const pairs = [...block.matchAll(/^\s+([a-z][a-z0-9-]*):(WH_[A-Z0-9_]+)\s*$/gm)];
  const secrets = new Map(
    [...block.matchAll(/^\s+(WH_[A-Z0-9_]+): \$\{\{ secrets\.([A-Z0-9_]+) \}\}/gm)].map((m) => [
      m[1],
      m[2],
    ]),
  );
  const out = new Map<string, string>();
  for (const [, name, variable] of pairs) {
    const secret = secrets.get(variable);
    if (secret) out.set(name, secret);
  }
  return out;
}

describe("deploy/services.json", () => {
  const services = DEPLOY_MANIFEST.services;

  it("nomes e modos são únicos", () => {
    expect(new Set(services.map((s) => s.name)).size).toBe(services.length);
    expect(new Set(services.map((s) => s.appMode)).size).toBe(services.length);
  });

  it("cobre exatamente os modos aceitos pelo docker-entrypoint.sh", () => {
    expect(services.map((s) => s.appMode).sort()).toEqual(entrypointModes().sort());
  });

  it("todo modo de worker tem entrada no build dos workers e o arquivo existe", () => {
    for (const svc of services.filter((s) => s.appMode.startsWith("worker-"))) {
      const exec = entrypoint.match(
        new RegExp(`${svc.appMode}\\)[\\s\\S]*?exec node dist/workers/([\\w/-]+)\\.js`),
      );
      expect(exec, `${svc.appMode} sem exec no entrypoint`).not.toBeNull();
      const src = `src/workers/${exec![1]}.ts`;
      expect(buildWorkers, `${src} fora do build-workers.mjs`).toContain(`"${src}"`);
      expect(existsSync(resolve(root, src)), `${src} não existe`).toBe(true);
    }
  });

  it("os modos do compose paralelo estão no manifesto", () => {
    const modes = [...compose.matchAll(/APP_MODE: ([a-z-]+)/g)].map((m) => m[1]);
    expect(modes.length).toBeGreaterThan(0);
    for (const mode of modes) {
      expect(services.some((s) => s.appMode === mode), `modo ${mode} fora do manifesto`).toBe(true);
    }
  });

  it("os serviços e secrets de produção batem com o promote-production.yml", () => {
    const wf = workflowTriggers(promote);
    expect([...wf.keys()].sort()).toEqual(services.map((s) => s.name).sort());
    for (const svc of services) {
      expect(wf.get(svc.name), `secret de prod de ${svc.name}`).toBe(svc.prod.webhookSecret);
    }
  });

  it("os serviços e secrets do DEV batem com o build-and-deploy.yml", () => {
    const wf = workflowTriggers(buildDeploy);
    expect([...wf.keys()].sort()).toEqual(services.map((s) => s.name).sort());
    for (const svc of services) {
      expect(wf.get(svc.name), `secret de dev de ${svc.name}`).toBe(svc.dev.webhookSecret);
    }
  });

  it("a api migra primeiro e worker-campaigns/distribution vão por último", () => {
    const wave = (n: string) => services.find((s) => s.name === n)!.wave;
    expect(Math.min(...services.map((s) => s.wave))).toBe(wave("api"));
    expect(wave("worker-campaigns")).toBe(Math.max(...services.map((s) => s.wave)));
    expect(wave("worker-distribution")).toBe(wave("worker-campaigns"));
  });

  it("só guarda nomes de secrets, nunca valores (URL ou token)", () => {
    const raw = read("deploy/services.json");
    expect(raw).not.toMatch(/https?:\/\//i);
    for (const svc of services) {
      for (const env of [svc.prod, svc.dev]) {
        expect(env.webhookSecret).toMatch(/^[A-Z][A-Z0-9_]+$/);
      }
    }
  });

  it("os workers de job longo exigem stop grace de pelo menos 120 s", () => {
    for (const n of ["worker-automations", "worker-leads", "worker-etl"]) {
      expect(services.find((s) => s.name === n)!.stopGraceSec).toBeGreaterThanOrEqual(120);
    }
  });
});
