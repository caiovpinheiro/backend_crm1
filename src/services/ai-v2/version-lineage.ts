/**
 * Linhagem do turno (E1.1): qual versão publicada da configuração o turno
 * carregou e usou, e se o turno é de produção ou de teste.
 *
 * O `versionId` antigo do log é o id do agente, preso ao estado da conversa:
 * depois de uma transferência entre agentes ele continuava com o do primeiro,
 * e nenhum turno casava com `ai_agent_config_versions`. Aqui a versão sai da
 * configuração lida no próprio turno, comparada com as versões publicadas do
 * agente que respondeu. Nada vem do estado da conversa.
 *
 * Só observação: nada aqui muda o que o turno faz.
 * Nenhum domínio de cliente.
 */

import { prisma } from "@/lib/prisma";
import type { V2AgentConfig } from "@/lib/ai-v2/types";

/** Versão do formato das chaves `loadedVersion` e `source` no registro de fatos. */
export const LINEAGE_SCHEMA_VERSION = 1;

/** Quantas versões publicadas mais recentes entram na comparação. */
export const LINEAGE_RECENT_VERSIONS = 5;

/**
 * Resultado da comparação entre a configuração lida e as versões publicadas.
 * - `exact`: a configuração lida é idêntica a uma das versões publicadas recentes.
 * - `mismatch`: há versões publicadas, mas nenhuma recente é idêntica à
 *   configuração lida (escrita fora da publicação ou versão antiga demais).
 * - `no_published_version`: o agente nunca publicou.
 * - `lookup_failed`: a consulta das versões falhou; o turno seguiu.
 */
export type V2LineageMatch = "exact" | "mismatch" | "no_published_version" | "lookup_failed";

/**
 * Onde a versão foi resolvida.
 * - `loaded_in_turn`: na carga da configuração pelo motor, no próprio turno.
 * - `resolved_at_log`: na gravação do log, para registros que não passam pela
 *   carga do motor (inatividade, agenda, limpeza). Evidência mais fraca: a
 *   configuração comparada é a vigente na gravação.
 */
export type V2LineageBasis = "loaded_in_turn" | "resolved_at_log";

export type V2LoadedVersion = {
  schemaVersion: number;
  /** Agente cuja configuração foi carregada (quem respondeu o turno). */
  agentId: string;
  /** `ai_agent_config_versions.id`, quando `match` é `exact`. */
  versionId: string | null;
  versionNumber: number | null;
  match: V2LineageMatch;
  /** Maior número de versão publicado no momento da leitura. */
  latestVersionNumber: number | null;
  basis: V2LineageBasis;
};

/** Rótulo obrigatório do turno. */
export type V2TurnSource = "production" | "test";

/**
 * Como o rótulo foi obtido.
 * - `turn`: anotado pelo motor no turno, com a configuração carregada.
 * - `agent_config_at_log`: lido da configuração do agente na gravação.
 * - `fallback_unresolved`: não deu para ler a configuração. O turno fica como
 *   teste, para nunca entrar como produção num aprendizado, e o relatório de
 *   linhagem abre achado.
 */
export type V2TurnSourceBasis = "turn" | "agent_config_at_log" | "fallback_unresolved";

/**
 * Mesma regra que o motor já usava: agente com lista de números de teste está
 * em fase de teste; sem lista, é produção.
 */
export function turnSourceOf(config: Pick<V2AgentConfig, "allowedPhoneNumbers"> | null | undefined): V2TurnSource {
  return (config?.allowedPhoneNumbers ?? []).length > 0 ? "test" : "production";
}

type VersionDb = {
  aIAgentConfigVersion: {
    findFirst: (args: {
      where: Record<string, unknown>;
      orderBy: { versionNumber: "desc" };
      select: { id?: true; versionNumber: true };
    }) => Promise<{ id?: string; versionNumber: number } | null>;
  };
};

/**
 * Compara a configuração lida (`rawConfig`, o JSON como veio do banco, antes
 * da normalização) com as versões publicadas mais recentes do agente. A
 * igualdade é feita pelo banco (jsonb), sem trazer as configurações de volta.
 * Duas consultas pequenas, pelo índice único (agente, número da versão).
 *
 * Por que as últimas cinco e não só a última: uma publicação que acontece
 * entre a leitura da configuração e esta consulta deixa a última versão
 * diferente da que o turno usou; a anterior continua casando.
 *
 * Nunca lança: falha vira `lookup_failed`.
 */
export async function resolveLoadedVersion(args: {
  agentId: string;
  organizationId: string | null | undefined;
  rawConfig: unknown;
  basis: V2LineageBasis;
  db?: unknown;
}): Promise<V2LoadedVersion> {
  const base = { schemaVersion: LINEAGE_SCHEMA_VERSION, agentId: args.agentId, basis: args.basis };
  const db = (args.db ?? prisma) as unknown as VersionDb;
  try {
    if (!args.organizationId) throw new Error("organizationId ausente");
    const scope = { agentId: args.agentId, organizationId: args.organizationId };
    const latest = await db.aIAgentConfigVersion.findFirst({
      where: scope,
      orderBy: { versionNumber: "desc" },
      select: { versionNumber: true },
    });
    if (!latest) {
      return { ...base, versionId: null, versionNumber: null, match: "no_published_version", latestVersionNumber: null };
    }
    if (args.rawConfig === null || args.rawConfig === undefined) {
      return { ...base, versionId: null, versionNumber: null, match: "mismatch", latestVersionNumber: latest.versionNumber };
    }
    const hit = await db.aIAgentConfigVersion.findFirst({
      where: {
        ...scope,
        versionNumber: { gte: latest.versionNumber - (LINEAGE_RECENT_VERSIONS - 1) },
        config: { equals: args.rawConfig },
      },
      orderBy: { versionNumber: "desc" },
      select: { id: true, versionNumber: true },
    });
    if (!hit?.id) {
      return { ...base, versionId: null, versionNumber: null, match: "mismatch", latestVersionNumber: latest.versionNumber };
    }
    return { ...base, versionId: hit.id, versionNumber: hit.versionNumber, match: "exact", latestVersionNumber: latest.versionNumber };
  } catch {
    return { ...base, versionId: null, versionNumber: null, match: "lookup_failed", latestVersionNumber: null };
  }
}

/** A chave gravada tem o formato esperado? (o relatório usa para separar registro antigo de quebrado) */
export function isLoadedVersion(value: unknown): value is V2LoadedVersion {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.schemaVersion === "number" &&
    typeof v.agentId === "string" &&
    (v.match === "exact" || v.match === "mismatch" || v.match === "no_published_version" || v.match === "lookup_failed") &&
    (v.basis === "loaded_in_turn" || v.basis === "resolved_at_log")
  );
}
