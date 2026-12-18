/**
 * Manifesto único de serviços do backend (`deploy/services.json`).
 *
 * Fonte da verdade de "quais serviços existem, em qual modo, com qual gatilho
 * de publicação". Só nomes de secrets; nenhum valor. O mesmo arquivo é lido
 * pelos scripts de `.github/scripts` (jq) e por este módulo.
 */
import manifestJson from "../../../deploy/services.json";

export type ServiceEnvTrigger = {
  /** Nome do secret do Deploy Hook do Easypanel (nunca o valor). */
  webhookSecret: string;
  /** O serviço existe nesse ambiente e deve ter gatilho. */
  required: boolean;
};

export type ManifestService = {
  /** Nome do serviço no Easypanel. */
  name: string;
  /** Valor de APP_MODE (docker-entrypoint.sh). */
  appMode: string;
  wave: number;
  queues: string[];
  /** O processo declara versão e sinal de vida. */
  heartbeat: boolean;
  replicas: number;
  stopGraceSec: number;
  prod: ServiceEnvTrigger;
  dev: ServiceEnvTrigger;
};

export type DeployManifest = {
  version: number;
  repo: string;
  services: ManifestService[];
};

export const DEPLOY_MANIFEST = manifestJson as unknown as DeployManifest;

export function manifestServiceByAppMode(
  appMode: string,
  manifest: DeployManifest = DEPLOY_MANIFEST,
): ManifestService | undefined {
  return manifest.services.find((s) => s.appMode === appMode);
}
