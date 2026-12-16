/**
 * Configuração leve da soltura de conversa órfã (sem dependência do motor de
 * distribuição ou da IA), para o webhook e o registro de skip poderem consultá-la.
 *
 * Padrão DESLIGADO (0): sem a chave, o comportamento é o do principal. A regra
 * definitiva de soltura será definida pelo ciclo de vida da conversa, em desenho
 * separado; até lá, só org que grava um valor maior que zero usa o mecanismo.
 */
import { getOrgSettingOrDefault } from "@/lib/org-settings";
import { getLogger } from "@/lib/logger";
import { withSystemContext } from "@/lib/webhook-context";

const log = getLogger("automation.silent-release-config");

export const SILENT_RELEASE_MINUTES_KEY = "automation.silentReleaseMinutes";
/** Padrão 0 (desligada): a soltura só age quando a organização define um valor maior que zero. */
export const DEFAULT_SILENT_RELEASE_MINUTES = 0;
export const MAX_SILENT_RELEASE_MINUTES = 24 * 60;

/** Ausente, vazio ou inválido = 0 (desligada); teto de 24 h. */
export function parseSilentReleaseMinutes(raw: unknown): number {
  if (raw === null || raw === undefined) return DEFAULT_SILENT_RELEASE_MINUTES;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) return DEFAULT_SILENT_RELEASE_MINUTES;
  return Math.min(Number(text), MAX_SILENT_RELEASE_MINUTES);
}

/** Lê o valor da organização; falha de leitura = desligada. */
export async function readSilentReleaseMinutes(organizationId: string): Promise<number> {
  try {
    return await withSystemContext(organizationId, async () =>
      parseSilentReleaseMinutes(await getOrgSettingOrDefault(SILENT_RELEASE_MINUTES_KEY, "")),
    );
  } catch (err) {
    log.warn(
      { organizationId, err: err instanceof Error ? err.message : String(err) },
      "[silent-release] configuração não lida; soltura desligada",
    );
    return DEFAULT_SILENT_RELEASE_MINUTES;
  }
}

export async function isSilentReleaseEnabled(organizationId: string): Promise<boolean> {
  return (await readSilentReleaseMinutes(organizationId)) > 0;
}
