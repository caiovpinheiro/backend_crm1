/**
 * Chaves de proteção da PLATAFORMA guardadas por empresa (piloto externo):
 * o ADMIN da empresa não grava nem apaga pela rota genérica
 * `/api/settings/org`. Hoje: a trava antispam de envio (`outbound.guard`) —
 * `enabled:false` ou tetos altos desligariam a proteção do número. Ajuste só
 * pela equipe da plataforma (banco, com registro). O prefixo `platform.`
 * fica reservado para o mesmo fim.
 */
import { OUTBOUND_GUARD_CONFIG_KEY } from "@/lib/outbound-guard";

export const PLATFORM_PROTECTED_ORG_KEY_MESSAGE =
  "Configuração de proteção da plataforma: não pode ser alterada pela empresa.";

export function isPlatformProtectedOrgKey(key: string): boolean {
  const k = key.trim();
  return k === OUTBOUND_GUARD_CONFIG_KEY || k.startsWith("platform.");
}
