/**
 * Política de retorno entre agentes de IA (por organização).
 *
 * O marcador `receivedFromAgentId` impede o ping-pong A → B → A, mas nunca
 * caía: depois da primeira troca, B não conseguia mais devolver a conversa a
 * A, mesmo quando o cliente pedia algo do assunto de A. Esta política deixa o
 * marcador cair depois de N mensagens novas do cliente no agente atual, põe um
 * teto de saltos entre agentes por janela de tempo e, opcionalmente, descarta o
 * assunto do agente anterior na troca.
 *
 * Chave `ai.v2.agentReturn` em `organization_settings` (JSON). Chave ausente,
 * JSON inválido ou erro de leitura = padrão = comportamento anterior: o
 * marcador nunca cai, sem teto de saltos e o assunto antigo permanece.
 *
 * O ciclo dentro da mesma mensagem (A → B → A) segue barrado pela cadeia
 * (`chainAgentIds`) com qualquer configuração.
 *
 * Nada aqui grava ou loga texto de cliente: só ids e números.
 */
import { getLogger } from "@/lib/logger";
import { getOrgSettingFor } from "@/lib/org-settings";

const log = getLogger("ai-v2.agent-return-policy");

export const AGENT_RETURN_POLICY_KEY = "ai.v2.agentReturn";

export type AgentReturnPolicy = {
  /** Mensagens novas do cliente no agente atual para o marcador cair; `null` = nunca (atual). */
  returnAfterClientTurns: number | null;
  /** Teto de saltos IA → IA por janela; `0` = sem teto (atual). */
  maxHopsPerWindow: number;
  /** Janela do teto, em minutos (1 a 1440). */
  hopWindowMinutes: number;
  /** Descarta o assunto do agente anterior ao receber a conversa. */
  clearPreviousTheme: boolean;
};

export const LEGACY_AGENT_RETURN_POLICY: AgentReturnPolicy = Object.freeze({
  returnAfterClientTurns: null,
  maxHopsPerWindow: 0,
  hopWindowMinutes: 60,
  clearPreviousTheme: false,
});

function isInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v);
}

/** Pura: valida campo a campo; campo inválido recebe o padrão. */
export function parseAgentReturnPolicy(raw: string | null | undefined): AgentReturnPolicy {
  const legacy = { ...LEGACY_AGENT_RETURN_POLICY };
  if (!raw) return legacy;
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return legacy;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return legacy;
  const r = obj as Record<string, unknown>;
  return {
    returnAfterClientTurns: isInt(r.returnAfterClientTurns) && r.returnAfterClientTurns >= 1 ? r.returnAfterClientTurns : legacy.returnAfterClientTurns,
    maxHopsPerWindow: isInt(r.maxHopsPerWindow) && r.maxHopsPerWindow >= 0 ? r.maxHopsPerWindow : legacy.maxHopsPerWindow,
    hopWindowMinutes: isInt(r.hopWindowMinutes) && r.hopWindowMinutes >= 1 && r.hopWindowMinutes <= 1440 ? r.hopWindowMinutes : legacy.hopWindowMinutes,
    clearPreviousTheme: r.clearPreviousTheme === true,
  };
}

/** Lê a política da organização do turno. Qualquer erro = comportamento atual. */
export async function loadAgentReturnPolicy(orgId: string): Promise<AgentReturnPolicy> {
  try {
    return parseAgentReturnPolicy(await getOrgSettingFor(orgId, AGENT_RETURN_POLICY_KEY));
  } catch (err) {
    log.warn({ orgId, err: err instanceof Error ? err.message : String(err) }, "agent-return policy read failed; using legacy behavior");
    return { ...LEGACY_AGENT_RETURN_POLICY };
  }
}
