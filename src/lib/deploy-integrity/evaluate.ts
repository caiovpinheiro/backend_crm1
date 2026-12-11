/**
 * Versão esperada × versão executada, por serviço do manifesto.
 *
 * Função pura: recebe o manifesto, o SHA esperado e as instâncias com sinal de
 * vida, e devolve o estado de cada serviço. Usada pelo endpoint
 * `/api/health/deploy-integrity` e coberta por testes que simulam worker
 * desatualizado, sinal de vida ausente e publicação parcial.
 *
 * Estados:
 *   OK              todas as instâncias vivas estão no SHA esperado
 *   DIVERGENTE      há instância viva e nenhuma está no SHA esperado
 *                   (worker rodando código desatualizado)
 *   PARCIAL         instâncias vivas em SHAs diferentes (publicação parcial,
 *                   ou atualização interrompida)
 *   SEM_SINAL       serviço que deveria declarar sinal de vida e não há
 *                   nenhuma instância viva (não subiu, travou no boot, ou
 *                   roda um código antigo que ainda não declara sinal)
 *   NAO_VERIFICAVEL o manifesto marca que o serviço não declara sinal
 *
 * "SEM GATILHO" (serviço obrigatório sem Deploy Hook) não vem daqui: quem
 * sabe disso é o workflow, que tem a lista de secrets (ver
 * `.github/scripts/check-required-webhooks.sh`).
 */
import type { DeployManifest, ManifestService } from "./manifest";
import type { RuntimeInstance } from "./heartbeat";

export type ServiceState = "OK" | "DIVERGENTE" | "PARCIAL" | "SEM_SINAL" | "NAO_VERIFICAVEL";

export const DEFAULT_STALE_MS = 90_000;

export type InstanceView = {
  instanceId: string;
  gitSha: string | null;
  startedAt: string;
  lastSeenAt: string;
  matchesExpected: boolean;
};

export type ServiceReport = {
  name: string;
  appMode: string;
  wave: number;
  state: ServiceState;
  /** Quando o serviço bloqueia a verificação (estado diferente de OK e NAO_VERIFICAVEL). */
  blocking: boolean;
  instances: InstanceView[];
  detail: string;
};

export type DeployEnv = "prod" | "dev";

export type FleetReport = {
  /** Ambiente avaliado; `null` = todos os serviços do manifesto. */
  env: DeployEnv | null;
  expectedSha: string | null;
  expectedSource: "param" | "api-self" | "none";
  ok: boolean;
  summary: { total: number; ok: number; blocking: number; notVerifiable: number };
  services: ServiceReport[];
  /** Instâncias vivas de um modo que o manifesto não conhece (ex.: pilha paralela). */
  unknownInstances: InstanceView[];
};

/** SHA curto (>= 7) casa com o completo, em qualquer direção. */
export function shaMatches(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  if (x.length < 7 || y.length < 7) return false;
  return x.startsWith(y) || y.startsWith(x);
}

function isLive(inst: RuntimeInstance, now: number, staleMs: number): boolean {
  const seen = Date.parse(inst.lastSeenAt);
  if (!Number.isFinite(seen)) return false;
  return now - seen <= staleMs;
}

function view(inst: RuntimeInstance, expected: string | null): InstanceView {
  return {
    instanceId: inst.instanceId,
    gitSha: inst.gitSha,
    startedAt: inst.startedAt,
    lastSeenAt: inst.lastSeenAt,
    matchesExpected: shaMatches(inst.gitSha, expected),
  };
}

function short(sha: string | null): string {
  return sha ? sha.slice(0, 8) : "desconhecido";
}

function evaluateService(
  svc: ManifestService,
  live: RuntimeInstance[],
  expected: string | null,
): ServiceReport {
  const base = { name: svc.name, appMode: svc.appMode, wave: svc.wave };
  if (!svc.heartbeat) {
    return {
      ...base,
      state: "NAO_VERIFICAVEL",
      blocking: false,
      instances: [],
      detail: "o serviço não declara sinal de vida; confira o log de boot (GIT_SHA=)",
    };
  }
  const instances = live.map((i) => view(i, expected));
  if (live.length === 0) {
    return {
      ...base,
      state: "SEM_SINAL",
      blocking: true,
      instances,
      detail:
        "nenhuma instância com sinal de vida nos últimos 90 s (não subiu, travou no boot, ou roda código antigo sem sinal)",
    };
  }
  if (!expected) {
    return {
      ...base,
      state: "NAO_VERIFICAVEL",
      blocking: false,
      instances,
      detail: "sem versão esperada para comparar",
    };
  }
  const matching = instances.filter((i) => i.matchesExpected);
  if (matching.length === instances.length) {
    return { ...base, state: "OK", blocking: false, instances, detail: `${instances.length} instância(s) em ${short(expected)}` };
  }
  if (matching.length === 0) {
    const seen = [...new Set(instances.map((i) => short(i.gitSha)))].join(", ");
    return {
      ...base,
      state: "DIVERGENTE",
      blocking: true,
      instances,
      detail: `rodando ${seen}; esperado ${short(expected)} (código desatualizado)`,
    };
  }
  return {
    ...base,
    state: "PARCIAL",
    blocking: true,
    instances,
    detail: `${matching.length} de ${instances.length} instâncias em ${short(expected)}; as demais em outro SHA (publicação parcial)`,
  };
}

export function evaluateFleet(args: {
  manifest: DeployManifest;
  instances: RuntimeInstance[];
  expectedSha: string | null;
  expectedSource: FleetReport["expectedSource"];
  /** Só cobra os serviços com `[env].required` (ex.: api-public não existe no DEV). */
  env?: DeployEnv | null;
  now?: number;
  staleMs?: number;
}): FleetReport {
  const now = args.now ?? Date.now();
  const staleMs = args.staleMs ?? DEFAULT_STALE_MS;
  const live = args.instances.filter((i) => isLive(i, now, staleMs));
  const known = new Set(args.manifest.services.map((s) => s.appMode));
  const env = args.env ?? null;
  const services = args.manifest.services
    .filter((svc) => env === null || svc[env].required)
    .map((svc) =>
      evaluateService(
        svc,
        live.filter((i) => i.appMode === svc.appMode),
        args.expectedSha,
      ),
    )
    .sort((a, b) => a.wave - b.wave || a.name.localeCompare(b.name));
  const unknownInstances = live
    .filter((i) => !known.has(i.appMode))
    .map((i) => view(i, args.expectedSha));
  const blocking = services.filter((s) => s.blocking).length;
  return {
    env,
    expectedSha: args.expectedSha,
    expectedSource: args.expectedSource,
    ok: blocking === 0 && args.expectedSha !== null,
    summary: {
      total: services.length,
      ok: services.filter((s) => s.state === "OK").length,
      blocking,
      notVerifiable: services.filter((s) => s.state === "NAO_VERIFICAVEL").length,
    },
    services,
    unknownInstances,
  };
}
