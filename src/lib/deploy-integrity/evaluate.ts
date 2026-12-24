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
 *                   nenhuma instância ASSENTADA (viva e com pelo menos uma
 *                   renovação do sinal: não subiu, travou no boot, está em
 *                   loop de quedas, ou roda um código antigo sem sinal)
 *   INSTAVEL        todas as instâncias assentadas estão no SHA esperado, mas
 *                   há mais instâncias vivas do que réplicas no manifesto
 *                   (reinícios em sequência deixam uma chave nova a cada boot),
 *                   ou o modo teve mais de 2 × réplicas boots em 10 min (loop
 *                   lento: a chave expira, o membro do índice não)
 *   NAO_VERIFICAVEL o manifesto marca que o serviço não declara sinal
 *
 * "SEM GATILHO" (serviço obrigatório sem Deploy Hook) não vem daqui: quem
 * sabe disso é o workflow, que tem a lista de secrets (ver
 * `.github/scripts/check-required-webhooks.sh`).
 */
import type { DeployManifest, ManifestService } from "./manifest";
import type { RuntimeInstance } from "./heartbeat";

export type ServiceState =
  | "OK"
  | "DIVERGENTE"
  | "PARCIAL"
  | "SEM_SINAL"
  | "INSTAVEL"
  | "NAO_VERIFICAVEL";

export const DEFAULT_STALE_MS = 90_000;
/**
 * Só conta como "assentada" a instância que já renovou o sinal ao menos uma vez
 * (intervalo de 30 s; 25 s dá folga ao atraso do timer). O sinal nasce no boot:
 * sem esta regra, um processo em loop de quedas deixaria uma chave nova, com o
 * SHA certo, a cada reinício e o relatório diria OK.
 */
export const MIN_SURVIVAL_MS = 25_000;

/**
 * Boots do modo na janela do índice (10 min) acima de `2 × réplicas` = reinícios
 * em sequência. O dobro absorve a troca normal (réplicas velhas + novas) e um
 * reinício isolado. O membro do índice sobrevive à chave (90 s), então isto pega
 * o loop lento (queda a cada 30 s ou mais) que a regra de instâncias vivas não vê.
 */
export const BOOT_LOOP_FACTOR = 2;

export type InstanceView = {
  instanceId: string;
  gitSha: string | null;
  startedAt: string;
  lastSeenAt: string;
  matchesExpected: boolean;
  /** Já renovou o sinal ao menos uma vez (sobreviveu a `MIN_SURVIVAL_MS`). */
  settled: boolean;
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
  /** Boots do modo na janela do índice (inclui os que já expiraram). */
  recentBoots?: number;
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

function hasSettled(inst: RuntimeInstance): boolean {
  const started = Date.parse(inst.startedAt);
  const seen = Date.parse(inst.lastSeenAt);
  if (!Number.isFinite(started) || !Number.isFinite(seen)) return false;
  return seen - started >= MIN_SURVIVAL_MS;
}

function view(inst: RuntimeInstance, expected: string | null): InstanceView {
  return {
    instanceId: inst.instanceId,
    gitSha: inst.gitSha,
    startedAt: inst.startedAt,
    lastSeenAt: inst.lastSeenAt,
    matchesExpected: shaMatches(inst.gitSha, expected),
    settled: hasSettled(inst),
  };
}

function short(sha: string | null): string {
  return sha ? sha.slice(0, 8) : "desconhecido";
}

function evaluateService(
  svc: ManifestService,
  live: RuntimeInstance[],
  expected: string | null,
  recentBoots: number,
): ServiceReport {
  const base = { name: svc.name, appMode: svc.appMode, wave: svc.wave, recentBoots };
  if (!svc.heartbeat) {
    return {
      ...base,
      state: "NAO_VERIFICAVEL",
      blocking: false,
      instances: [],
      detail: "o serviço não declara sinal de vida; confira o log de boot (GIT_SHA=)",
    };
  }
  const all = live.map((i) => view(i, expected));
  if (live.length === 0) {
    return {
      ...base,
      state: "SEM_SINAL",
      blocking: true,
      instances: all,
      detail:
        "nenhuma instância com sinal de vida nos últimos 90 s (não subiu, travou no boot, ou roda código antigo sem sinal)",
    };
  }
  const instances = all.filter((i) => i.settled);
  if (instances.length === 0) {
    return {
      ...base,
      state: "SEM_SINAL",
      blocking: true,
      instances: all,
      detail: `${all.length} instância(s) subiram há pouco e nenhuma renovou o sinal (30 s): boot em andamento ou reinícios em sequência (loop de quedas)`,
    };
  }
  if (!expected) {
    return {
      ...base,
      state: "NAO_VERIFICAVEL",
      blocking: false,
      instances: all,
      detail: "sem versão esperada para comparar",
    };
  }
  const matching = instances.filter((i) => i.matchesExpected);
  if (matching.length === instances.length) {
    if (recentBoots > svc.replicas * BOOT_LOOP_FACTOR) {
      return {
        ...base,
        state: "INSTAVEL",
        blocking: true,
        instances: all,
        detail: `${recentBoots} boots em 10 min para ${svc.replicas} réplica(s) no manifesto: reinícios em sequência (loop de quedas lento, a instância atual pode cair de novo)`,
      };
    }
    if (live.length > svc.replicas) {
      return {
        ...base,
        state: "INSTAVEL",
        blocking: true,
        instances: all,
        detail: `${live.length} instâncias vivas para ${svc.replicas} réplica(s) no manifesto, todas em ${short(expected)}: reinícios em sequência (loop de quedas) ou atualização ainda em curso`,
      };
    }
    return { ...base, state: "OK", blocking: false, instances: all, detail: `${instances.length} instância(s) em ${short(expected)}` };
  }
  if (matching.length === 0) {
    const seen = [...new Set(instances.map((i) => short(i.gitSha)))].join(", ");
    return {
      ...base,
      state: "DIVERGENTE",
      blocking: true,
      instances: all,
      detail: `rodando ${seen}; esperado ${short(expected)} (código desatualizado)`,
    };
  }
  return {
    ...base,
    state: "PARCIAL",
    blocking: true,
    instances: all,
    detail: `${matching.length} de ${instances.length} instâncias em ${short(expected)}; as demais em outro SHA (publicação parcial)`,
  };
}

export function evaluateFleet(args: {
  manifest: DeployManifest;
  instances: RuntimeInstance[];
  /** Boots por modo na janela do índice (ver `readFleetSignals`). */
  bootsByMode?: Record<string, number>;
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
        args.bootsByMode?.[svc.appMode] ?? 0,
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
