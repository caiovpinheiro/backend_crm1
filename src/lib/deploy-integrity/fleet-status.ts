/**
 * Monta o relatório de integridade da frota a partir do Redis e do manifesto.
 * Separado da rota para o teste não depender do Next.
 */
import IORedis from "ioredis";

import { evaluateFleet, type DeployEnv, type FleetReport } from "./evaluate";
import {
  normalizeGitSha,
  readFleetSignals,
  type HeartbeatRedis,
} from "./heartbeat";
import { DEPLOY_MANIFEST, type DeployManifest } from "./manifest";

const globalForFleet = globalThis as unknown as { __fleetStatusRedis?: IORedis };

function getRedis(): IORedis | null {
  const url = process.env.REDIS_URL;
  if (!url) return null;
  if (!globalForFleet.__fleetStatusRedis) {
    const client = new IORedis(url, {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      connectTimeout: 3_000,
      commandTimeout: 3_000,
      enableOfflineQueue: false,
      reconnectOnError: () => false,
    });
    client.on("error", () => {
      // silencia: a rota devolve 503 quando não consegue ler.
    });
    globalForFleet.__fleetStatusRedis = client;
  }
  return globalForFleet.__fleetStatusRedis;
}

export type FleetStatusResult =
  | { ok: true; report: FleetReport }
  | { ok: false; error: string };

/**
 * `expectedParam`: SHA esperado informado por quem chama (o workflow sabe qual
 * commit acabou de publicar). Sem ele, a referência é o SHA desta própria API,
 * e o relatório diz isso em `expectedSource`.
 */
export async function getFleetStatus(args: {
  expectedParam: string | null;
  deployEnv?: DeployEnv | null;
  manifest?: DeployManifest;
  redis?: HeartbeatRedis;
  now?: number;
  env?: Record<string, string | undefined>;
}): Promise<FleetStatusResult> {
  const env = args.env ?? process.env;
  const redis = args.redis ?? (getRedis() as unknown as HeartbeatRedis | null);
  if (!redis) return { ok: false, error: "REDIS_URL não configurado" };
  let instances;
  let bootsByMode: Record<string, number> = {};
  try {
    if (!args.redis) {
      const real = redis as unknown as IORedis;
      if (real.status === "wait") await real.connect();
    }
    ({ instances, bootsByMode } = await readFleetSignals(redis, args.now));
  } catch {
    return { ok: false, error: "não consegui ler o sinal de vida no Redis" };
  }
  const fromParam = normalizeGitSha(args.expectedParam);
  const self = normalizeGitSha(env.GIT_SHA);
  const expectedSha = fromParam ?? self;
  const expectedSource = fromParam ? "param" : self ? "api-self" : "none";
  return {
    ok: true,
    report: evaluateFleet({
      manifest: args.manifest ?? DEPLOY_MANIFEST,
      instances,
      bootsByMode,
      expectedSha,
      expectedSource,
      env: args.deployEnv ?? null,
      now: args.now,
    }),
  };
}
