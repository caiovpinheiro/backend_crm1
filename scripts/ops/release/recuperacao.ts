/**
 * Lista de candidatos à recuperação de mensagens (SOMENTE LEITURA).
 *
 * Classifica as mensagens de saída que falharam numa janela e sugere uma decisão por item. Não envia, não
 * reenvia e não tem modo de envio: só SELECT via crm_leitura. Procedimento completo: seção "Recuperação de
 * mensagens" de docs/operacao/verificacao-da-publicacao.md. Quem reenvia é uma pessoa, com autorização
 * expressa do dono, depois de revisar a lista.
 *
 * Privacidade: nunca lê conteúdo de mensagem, nome, telefone, e-mail nem waJid. O único texto livre que entra
 * numa condição é sendError, e só por igualdade de prefixo constante (LIKE '...'), copiado do código.
 */
import { ErroBanco, garantirLeitura, type Banco } from "./banco";
import { lintSql } from "./consultas";
import type { Row } from "./tipos";

// ---------------------------------------------------------------------------------------------------------
// Classes de falha
// ---------------------------------------------------------------------------------------------------------

export const CLASSES = [
  "C1_no_org_channel",
  "C2_fila_indisponivel",
  "C3_pendente_sem_desfecho",
  "C3_job_travado",
  "C4_ambiguo_trava",
  "C4_ambiguo_timeout",
  "C4_ambiguo_transitorio",
  "C5_trava_atuou",
  "C6_freio",
  "C7_meta_aceitou_e_recusou",
  "C7_meta_definitivo",
  "C10_outros",
] as const;
export type Classe = (typeof CLASSES)[number];

/** Só estas duas classes comprovam que a Meta não recebeu o pedido: são as únicas que podem ser candidatas. */
export const CLASSES_CANDIDATAS: ReadonlySet<Classe> = new Set<Classe>(["C1_no_org_channel", "C2_fila_indisponivel"]);
/** Ambíguas: nunca automáticas, padrão não reenviar. */
export const CLASSES_AMBIGUAS: ReadonlySet<Classe> = new Set<Classe>([
  "C3_pendente_sem_desfecho",
  "C3_job_travado",
  "C4_ambiguo_trava",
  "C4_ambiguo_timeout",
  "C4_ambiguo_transitorio",
  "C10_outros",
]);
/** Fora da recuperação: política do dono (freio) ou recusa definitiva da Meta. */
export const CLASSES_FORA: ReadonlySet<Classe> = new Set<Classe>(["C6_freio", "C7_meta_aceitou_e_recusou", "C7_meta_definitivo"]);

const CODIGOS_TRANSITORIOS = ["1", "2", "131000", "131016", "133004"];

interface RegraClasse {
  classe: Classe;
  /** Padrões LIKE sobre sendError (prefixos constantes copiados do código; % só no fim ou no meio). */
  padroes?: string[];
  /** sendStatus = 'pending' (a idade mínima de 10 min está no filtro de seleção). */
  pendente?: boolean;
  /** externalId preenchido (a Meta aceitou e depois recusou). */
  comExternalId?: boolean;
  /** Sem condição: classe de sobra. */
  resto?: boolean;
}

/**
 * Ordem importa: a primeira regra que casa vence (mesma ordem da consulta Q1 da análise).
 * Fonte dos prefixos: outbound-guard.ts, meta-outbound.job.ts, outbound-messaging.ts, proactive-send-queue.ts.
 */
export const REGRAS_CLASSE: RegraClasse[] = [
  { classe: "C3_pendente_sem_desfecho", pendente: true },
  { classe: "C1_no_org_channel", padroes: ["no_org_channel%"] },
  { classe: "C2_fila_indisponivel", padroes: ["Fila de envio indisponível%"] },
  { classe: "C3_job_travado", padroes: ["job stalled%"] },
  {
    classe: "C4_ambiguo_trava",
    padroes: ["Retida pela trava de envio: o envio anterior desta mesma mensagem não teve confirmação%"],
  },
  { classe: "C4_ambiguo_timeout", padroes: ["Tempo limite ao comunicar com a Meta%"] },
  {
    classe: "C4_ambiguo_transitorio",
    padroes: CODIGOS_TRANSITORIOS.flatMap((c) => [",", ")", "/"].map((t) => `%(code ${c}${t}%`)),
  },
  { classe: "C5_trava_atuou", padroes: ["Retida pela trava de envio:%"] },
  { classe: "C6_freio", padroes: ["Não enviada: ficou retida pelo kill switch%"] },
  { classe: "C7_meta_aceitou_e_recusou", comExternalId: true },
  { classe: "C7_meta_definitivo", padroes: Array.from({ length: 10 }, (_, d) => `%(code ${d}%`) },
  { classe: "C10_outros", resto: true },
];

/** Converte um padrão LIKE em RegExp (só % e _ são especiais), para o classificador de referência. */
export function likeParaRegExp(padrao: string): RegExp {
  const esc = padrao.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*").replace(/_/g, ".");
  return new RegExp(`^${esc}$`, "s");
}

/**
 * Classificador de referência em TypeScript, com as MESMAS regras que geram o CASE do SQL.
 * Os testes o usam para provar o mapeamento de cada classe; em produção quem classifica é o SQL.
 */
export function classeDe(m: { sendStatus: string | null; sendError: string | null; externalId: string | null }): Classe {
  for (const r of REGRAS_CLASSE) {
    if (r.pendente) {
      if (m.sendStatus === "pending") return r.classe;
    } else if (r.comExternalId) {
      if (m.externalId !== null) return r.classe;
    } else if (r.padroes) {
      if (m.sendError !== null && r.padroes.some((p) => likeParaRegExp(p).test(m.sendError as string))) return r.classe;
    } else if (r.resto) return r.classe;
  }
  return "C10_outros";
}

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** CASE do SQL, gerado da mesma tabela. */
export function casoClasseSql(alias = "m"): string {
  const ramos = REGRAS_CLASSE.map((r) => {
    if (r.pendente) return `WHEN ${alias}."sendStatus"::text = 'pending' THEN ${lit(r.classe)}`;
    if (r.comExternalId) return `WHEN ${alias}."externalId" IS NOT NULL THEN ${lit(r.classe)}`;
    if (r.padroes) return `WHEN ${r.padroes.map((p) => `${alias}."sendError" LIKE ${lit(p)}`).join(" OR ")} THEN ${lit(r.classe)}`;
    return `ELSE ${lit(r.classe)}`;
  });
  return `CASE ${ramos.join(" ")} END`;
}

// ---------------------------------------------------------------------------------------------------------
// Decisão
// ---------------------------------------------------------------------------------------------------------

export type Decisao = "CANDIDATO" | "REVISAR_AMBIGUO" | "NAO_REENVIAR" | "FORA_DO_ESCOPO";
export const IDADE_MAXIMA_MIN = 120;

export interface Flags {
  cliente_escreveu_depois: boolean;
  saida_parecida_depois: boolean;
  evento_atendimento_depois: boolean;
  conversa_encerrada: boolean;
  humano_ativo: boolean;
  janela_24h_aberta: boolean;
  sinal_optout: boolean;
  /** Só calculado para C3 (envio que pode ter saído sem ser gravado): null nas outras classes. */
  status_orfao_no_canal: boolean | null;
  /** A mensagem já tem externalId ou deixou de estar falha/pendente (só relevante na reconferência). */
  mensagem_ja_saiu: boolean;
  /** Resposta de agente de IA (messages.aiAgentUserId preenchido). Resposta de IA que não saiu não se reenvia (runbook). */
  resposta_ia?: boolean;
  /**
   * Existe falha (ou pendência) MAIS NOVA do mesmo tipo, autor e modelo na mesma conversa: esta é uma tentativa anterior da
   * mesma mensagem. Só a última tentativa pode ser candidata, senão a lista pede 3 reenvios para 1 mensagem.
   */
  tentativa_mais_nova_na_conversa?: boolean;
  /**
   * Qualquer saída aceita pela Meta (externalId) depois da falha, de QUALQUER tipo ou autor, fora eventos de sistema e notas
   * privadas: a conversa já foi atendida por outro caminho.
   */
  saida_qualquer_depois?: boolean;
}

export interface LinhaBruta extends Flags {
  classe: Classe;
  org: string;
  conversation_id: string;
  message_id: string;
  criada_utc: string;
  autor: string;
  tipo: string;
  e_template: boolean;
  idade_min: number;
}

export interface LinhaDecidida extends LinhaBruta {
  org_com_freio: boolean;
  decisao: Decisao;
  /** Códigos fixos dos motivos (nunca texto livre). */
  motivos: string[];
  /** Só para CANDIDATO. */
  forma: "template_pelo_seletor" | "texto" | "somente_template" | "-";
}

export interface Politica {
  /** Nomes de empresa com o freio de proativos ligado (informados pelo dono: crm_leitura não lê as configurações). */
  orgsComFreio: ReadonlySet<string>;
  idadeMaximaMin: number;
}

/** Sem informação do dono, o freio vale para a Cruzeiro EaD: crm_leitura não lê a configuração, então o padrão é o lado seguro. */
export const ORGS_COM_FREIO_PADRAO = ["Cruzeiro EaD"];
export const POLITICA_PADRAO: Politica = { orgsComFreio: new Set(ORGS_COM_FREIO_PADRAO.map((n) => n.trim().toLowerCase())), idadeMaximaMin: IDADE_MAXIMA_MIN };

export const normalizarOrg = (n: string) => n.trim().toLowerCase();
const origemAutomatica = (autor: string) => autor !== "human";

export function decidir(l: LinhaBruta, pol: Politica = POLITICA_PADRAO): LinhaDecidida {
  const automatica = origemAutomatica(l.autor);
  const orgComFreio = pol.orgsComFreio.has(normalizarOrg(l.org));
  const base = { ...l, org_com_freio: orgComFreio };

  if (CLASSES_FORA.has(l.classe)) return { ...base, decisao: "FORA_DO_ESCOPO", motivos: [l.classe.startsWith("C6") ? "FREIO_VENCIDO" : "RECUSA_DA_META"], forma: "-" };

  const imped: string[] = [];
  if (l.classe === "C5_trava_atuou") imped.push("TRAVA_ATUOU");
  if (l.mensagem_ja_saiu) imped.push("MENSAGEM_JA_SAIU");
  if (l.resposta_ia) imped.push("RESPOSTA_DE_IA_NAO_SE_REENVIA");
  if (l.cliente_escreveu_depois) imped.push("CLIENTE_ESCREVEU_DEPOIS");
  if (l.tentativa_mais_nova_na_conversa) imped.push("TENTATIVA_MAIS_NOVA_NA_CONVERSA");
  if (l.saida_parecida_depois) imped.push("SAIDA_PARECIDA_DEPOIS");
  if (l.saida_qualquer_depois && !l.saida_parecida_depois) imped.push("CONVERSA_JA_ATENDIDA_POR_OUTRA_SAIDA");
  if (l.evento_atendimento_depois) imped.push("EVENTO_DE_ATENDIMENTO_DEPOIS");
  if (l.conversa_encerrada) imped.push("CONVERSA_ENCERRADA");
  if (automatica && l.humano_ativo) imped.push("HUMANO_ATIVO");
  if (l.sinal_optout) imped.push("SINAL_DE_OPTOUT");
  if (automatica && orgComFreio) imped.push("ORG_COM_FREIO");
  if (l.idade_min > pol.idadeMaximaMin) imped.push("IDADE_ACIMA_DO_LIMITE");
  if (imped.length) return { ...base, decisao: "NAO_REENVIAR", motivos: imped, forma: "-" };

  // Sem impedimento. Ambíguas nunca viram candidatas: ficam para decisão humana, caso a caso.
  if (CLASSES_AMBIGUAS.has(l.classe)) {
    const info = ["AMBIGUO_NAO_REENVIAR_POR_PADRAO"];
    if (l.status_orfao_no_canal === true) info.push("STATUS_ORFAO_NO_CANAL");
    return { ...base, decisao: "REVISAR_AMBIGUO", motivos: info, forma: "-" };
  }
  if (CLASSES_CANDIDATAS.has(l.classe)) {
    const forma = l.e_template ? "template_pelo_seletor" : l.janela_24h_aberta ? "texto" : "somente_template";
    return { ...base, decisao: "CANDIDATO", motivos: l.janela_24h_aberta ? [] : ["JANELA_24H_FECHADA_SO_TEMPLATE"], forma };
  }
  // Classe desconhecida: na dúvida, não reenviar.
  return { ...base, decisao: "NAO_REENVIAR", motivos: ["CLASSE_DESCONHECIDA"], forma: "-" };
}

// ---------------------------------------------------------------------------------------------------------
// SQL (só SELECT)
// ---------------------------------------------------------------------------------------------------------

const COLUNAS_FLAGS = `
  EXISTS (SELECT 1 FROM messages i WHERE i."conversationId" = f.conversation_id AND i.direction = 'in' AND i."createdAt" > f.criada) AS cliente_escreveu_depois,
  EXISTS (SELECT 1 FROM messages s WHERE s."conversationId" = f.conversation_id AND s.direction = 'out' AND s."isPrivate" = false
            AND s."createdAt" > f.criada AND s."sendStatus"::text IN ('sent', 'delivered', 'read') AND s."externalId" IS NOT NULL
            AND s."messageType" = f.tipo AND s."authorType"::text = f.autor
            AND (f.template_id IS NULL OR s.template_config_id = f.template_id)) AS saida_parecida_depois,
  EXISTS (SELECT 1 FROM messages e WHERE e."conversationId" = f.conversation_id AND e."createdAt" > f.criada
            AND e."messageType" IN ('event:atribuicao', 'event:transferencia', 'event:saida', 'event:tabulacao')) AS evento_atendimento_depois,
  EXISTS (SELECT 1 FROM messages p WHERE p."conversationId" = f.conversation_id AND p.direction = 'out' AND p."isPrivate" = false
            AND p.id <> f.message_id AND p."externalId" IS NULL AND p."sendStatus"::text IN ('failed', 'pending')
            AND p."messageType" = f.tipo AND p."authorType"::text = f.autor
            AND (f.template_id IS NULL OR p.template_config_id = f.template_id)
            AND (p."createdAt" > f.criada OR (p."createdAt" = f.criada AND p.id > f.message_id))) AS tentativa_mais_nova_na_conversa,
  EXISTS (SELECT 1 FROM messages q WHERE q."conversationId" = f.conversation_id AND q.direction = 'out' AND q."isPrivate" = false
            AND q."createdAt" > f.criada AND q."externalId" IS NOT NULL AND q."messageType" NOT LIKE 'event:%') AS saida_qualquer_depois,
  coalesce(c.status::text = 'RESOLVED' OR (c."closedAt" IS NOT NULL AND c."closedAt" > f.criada), false) AS conversa_encerrada,
  coalesce(st."humanActive", false) AS humano_ativo,
  coalesce(c."lastInboundAt" > now() - interval '23 hours 30 minutes', false) AS janela_24h_aberta,
  (EXISTS (SELECT 1 FROM messages x JOIN conversations cx ON cx.id = x."conversationId"
             WHERE cx."contactId" = c."contactId" AND x."sendError" LIKE '%code 131050%')
   OR EXISTS (SELECT 1 FROM conversation_csat q WHERE q."contactId" = c."contactId" AND q.status = 'opted_out')) AS sinal_optout,
  CASE WHEN f.classe LIKE 'C3%' THEN
    EXISTS (SELECT 1 FROM v_meta_status_events ev
             WHERE ev."organizationId" = f.org_id AND ev."channelId" = f.channel_id AND ev.status = 'sent'
               AND ev."receivedAt" >= f.criada - interval '2 minutes' AND ev."receivedAt" < f.criada + interval '5 minutes'
               AND NOT EXISTS (SELECT 1 FROM messages mx WHERE mx."externalId" = ev.wamid))
  ELSE NULL END AS status_orfao_no_canal,
  (f.external_id IS NOT NULL OR f.status_atual NOT IN ('failed', 'pending')) AS mensagem_ja_saiu,
  f.resposta_ia`;

function sqlFlags(selecaoFalhas: string): string {
  return `-- id: LISTA
WITH falhas AS (
  SELECT m.id AS message_id, m."conversationId" AS conversation_id, m."organizationId" AS org_id, m."channelId" AS channel_id,
         m."createdAt" AS criada, m."authorType"::text AS autor, m."messageType" AS tipo,
         m.template_config_id AS template_id, m."externalId" AS external_id, m."sendStatus"::text AS status_atual,
         (m."aiAgentUserId" IS NOT NULL) AS resposta_ia,
         ${casoClasseSql("m")} AS classe
  FROM messages m
  WHERE m.direction = 'out' AND m."isPrivate" = false
    AND ${selecaoFalhas}
)
SELECT f.classe, o.name AS org, f.conversation_id, f.message_id, f.criada AS criada_utc, f.autor, f.tipo,
  (f.template_id IS NOT NULL) AS e_template,
  round(extract(epoch FROM now() - f.criada) / 60)::int AS idade_min,${COLUNAS_FLAGS}
FROM falhas f
JOIN organizations o ON o.id = f.org_id
JOIN conversations c ON c.id = f.conversation_id
LEFT JOIN ai_simple_conversation_states st ON st."conversationId" = f.conversation_id
ORDER BY f.classe, o.name, f.criada`;
}

/** Modo listar: falhas da janela (e pendentes há mais de 10 min) sem externalId. */
export function sqlListar(): string {
  return sqlFlags(`m."createdAt" >= (:'ini')::timestamp AND m."createdAt" < (:'fim')::timestamp
    AND (:'org' = '' OR EXISTS (SELECT 1 FROM organizations o WHERE o.id = m."organizationId" AND o.name = :'org'))
    AND (m."sendStatus"::text = 'failed' OR (m."sendStatus"::text = 'pending' AND m."createdAt" < now() - interval '10 minutes'))
    AND m."externalId" IS NULL`);
}

/** Modo reconferir: os mesmos sinais, recalculados agora para os ids da lista aprovada. */
export function sqlReconferir(): string {
  return sqlFlags(`m.id = ANY(string_to_array(:'ids', ','))`);
}

/** Modo conferir: para cada id original, as saídas novas depois do reenvio. */
export function sqlConferir(): string {
  return `-- id: CONFERIR
SELECT o0.id AS message_id, o0."conversationId" AS conversation_id, o.name AS org, o0."messageType" AS tipo,
  (o0.template_config_id IS NOT NULL) AS e_template,
  count(n.id) FILTER (WHERE n."messageType" = o0."messageType" AND (o0.template_config_id IS NULL OR n.template_config_id = o0.template_config_id)
                            AND n."externalId" IS NOT NULL AND n."sendStatus"::text <> 'failed') AS saidas_novas_ok,
  count(n.id) FILTER (WHERE n."messageType" = o0."messageType" AND (o0.template_config_id IS NULL OR n.template_config_id = o0.template_config_id)
                            AND n."sendStatus"::text = 'failed') AS saidas_novas_falhas,
  count(n.id) FILTER (WHERE n."messageType" <> o0."messageType" AND n."messageType" NOT LIKE 'event:%'
                            AND n."externalId" IS NOT NULL) AS saidas_novas_de_outro_tipo
FROM messages o0
JOIN organizations o ON o.id = o0."organizationId"
LEFT JOIN messages n ON n."conversationId" = o0."conversationId" AND n.direction = 'out' AND n."isPrivate" = false
     AND n."createdAt" > (:'reenviado')::timestamp AND n.id <> o0.id
WHERE o0.id = ANY(string_to_array(:'ids', ','))
GROUP BY o0.id, o.name
ORDER BY o.name, o0."createdAt"`;
}

/** Resumo de Q2 a Q5 (só contagens). Q6 (campanha) é do dono, no pgAdmin. */
export const SQL_RESUMO: Array<{ id: string; titulo: string; sql: string; lenta?: boolean }> = [
  {
    id: "Q2",
    titulo: "IA: turnos que não responderam por falha de envio ou retomada",
    sql: `-- id: Q2
SELECT o.name AS org,
  count(*) FILTER (WHERE t.error = 'send_failed') AS send_failed,
  count(*) FILTER (WHERE t.error = 'turn_resumed') AS turn_resumed,
  count(*) FILTER (WHERE t.error = 'media_failed') AS media_failed,
  count(*) FILTER (WHERE t.error = 'handoff_failed') AS handoff_failed,
  count(DISTINCT t."conversationId") FILTER (WHERE t.error IN ('send_failed', 'turn_resumed', 'media_failed', 'handoff_failed')) AS conversas
FROM ai_simple_turn_logs t JOIN organizations o ON o.id = t."organizationId"
WHERE t."createdAt" >= (:'ini')::timestamp AND t."createdAt" < (:'fim')::timestamp
GROUP BY 1
HAVING count(*) FILTER (WHERE t.error IN ('send_failed', 'turn_resumed', 'media_failed', 'handoff_failed')) > 0
ORDER BY 1`,
  },
  {
    id: "Q3",
    titulo: "IA: rascunhos privados criados na janela (inclui o #405 sem canal)",
    sql: `-- id: Q3
SELECT o.name AS org, count(*) AS rascunhos, count(DISTINCT m."conversationId") AS conversas
FROM messages m JOIN organizations o ON o.id = m."organizationId"
WHERE m."messageType" = 'ai_draft' AND m."sendStatus"::text = 'draft'
  AND m."createdAt" >= (:'ini')::timestamp AND m."createdAt" < (:'fim')::timestamp
GROUP BY 1 ORDER BY 1`,
  },
  {
    id: "Q4",
    titulo: "Automação: passos com falha",
    sql: `-- id: Q4
SELECT o.name AS org, a.status::text AS status, a."stepType"::text AS passo, count(*) AS n
FROM automation_logs a JOIN organizations o ON o.id = a."organizationId"
WHERE a."executedAt" >= (:'ini')::timestamp AND a."executedAt" < (:'fim')::timestamp
  AND a.status::text IN ('FAILED', 'FAILED_HANDLED', 'COMPLETED_WITH_ERRORS', 'HELD_EXPIRED')
GROUP BY 1, 2, 3 ORDER BY 4 DESC`,
  },
  {
    id: "Q5",
    titulo: "Status órfão: wamid confirmado pela Meta que não está em nenhuma mensagem (envio que saiu e não foi gravado)",
    lenta: true,
    sql: `-- id: Q5
SELECT o.name AS org, left(md5(coalesce(e."channelId", '')), 6) AS canal_marca, count(DISTINCT e.wamid) AS wamid_sem_mensagem
FROM v_meta_status_events e JOIN organizations o ON o.id = e."organizationId"
WHERE e."receivedAt" >= (:'ini')::timestamp AND e."receivedAt" < ((:'fim')::timestamp + interval '30 minutes')
  AND e.status = 'sent'
  AND NOT EXISTS (SELECT 1 FROM messages m WHERE m."externalId" = e.wamid)
GROUP BY 1, 2 ORDER BY 1, 2`,
  },
];

/**
 * Lint das consultas deste script. Usa o lint do verificador (só leitura, sem coluna proibida) e libera
 * SOMENTE a comparação de ai_simple_turn_logs.error com os 4 códigos fechados da análise (nunca o texto).
 */
export function lintRecuperacao(sql: string): string[] {
  const liberado = sql
    .replace(/\b(\w+)\.error\s*=\s*'(?:send_failed|turn_resumed|media_failed|handoff_failed)'/g, "TRUE")
    .replace(/\b(\w+)\.error\s+IN\s*\(\s*'send_failed'\s*,\s*'turn_resumed'\s*,\s*'media_failed'\s*,\s*'handoff_failed'\s*\)/g, "TRUE");
  return lintSql(liberado);
}

export function todasAsConsultas(): Array<{ id: string; sql: string }> {
  return [
    { id: "LISTA", sql: sqlListar() },
    { id: "RECONFERIR", sql: sqlReconferir() },
    { id: "CONFERIR", sql: sqlConferir() },
    ...SQL_RESUMO.map((q) => ({ id: q.id, sql: q.sql })),
  ];
}

// ---------------------------------------------------------------------------------------------------------
// Entradas
// ---------------------------------------------------------------------------------------------------------

export class UsoInvalidoRecuperacaoError extends Error {}

const RE_ID = /^[A-Za-z0-9_-]{6,64}$/;

export function validarIds(ids: string[]): string[] {
  const unicos = [...new Set(ids.map((i) => i.trim()).filter(Boolean))];
  if (!unicos.length) throw new UsoInvalidoRecuperacaoError("a lista de ids está vazia");
  const ruins = unicos.filter((i) => !RE_ID.test(i));
  if (ruins.length) throw new UsoInvalidoRecuperacaoError(`id inválido (${ruins.length}): só letras, números, _ e - (6 a 64 caracteres)`);
  if (unicos.length > 2000) throw new UsoInvalidoRecuperacaoError("lista com mais de 2000 ids: divida em partes");
  return unicos;
}

/** Aceita um id por linha, ou um CSV com a coluna message_id. Linhas com # são ignoradas. */
export function lerIds(texto: string): string[] {
  const linhas = texto.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  if (!linhas.length) return validarIds([]);
  const cab = linhas[0].split(",").map((c) => c.trim().replace(/^"|"$/g, ""));
  const col = cab.indexOf("message_id");
  if (col >= 0) return validarIds(linhas.slice(1).map((l) => (l.split(",")[col] ?? "").trim().replace(/^"|"$/g, "")));
  return validarIds(linhas.map((l) => l.split(",")[0].trim().replace(/^"|"$/g, "")));
}

/** Normaliza para 'YYYY-MM-DD HH:MM:SS' (UTC). Aceita 'YYYY-MM-DD HH:MM', com T e com Z. */
export function normalizarMomento(s: string, nome: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?Z?$/.exec(s.trim());
  if (!m || Number.isNaN(Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4] ?? "00"}Z`))) {
    throw new UsoInvalidoRecuperacaoError(`${nome} inválido (use UTC, ex.: 2026-12-11 15:00)`);
  }
  return `${m[1]} ${m[2]}:${m[3]}:${m[4] ?? "00"}`;
}

const emMs = (s: string) => Date.parse(`${s.replace(" ", "T")}Z`);

export function validarJanela(ini: string, fim: string): { ini: string; fim: string } {
  const a = normalizarMomento(ini, "--ini");
  const b = normalizarMomento(fim, "--fim");
  if (emMs(b) <= emMs(a)) throw new UsoInvalidoRecuperacaoError("--fim deve ser depois de --ini");
  if (emMs(b) - emMs(a) > 14 * 24 * 3600 * 1000) throw new UsoInvalidoRecuperacaoError("janela acima de 14 dias: reduza");
  return { ini: a, fim: b };
}

/**
 * Sem o parâmetro (undefined), vale o padrão seguro (Cruzeiro EaD com freio). Para abrir o freio de
 * propósito, informe --orgs-com-freio nenhuma (ou "-"). String vazia também significa "nenhuma".
 */
export function politicaDe(orgsComFreio: string | undefined): Politica {
  if (orgsComFreio === undefined) return POLITICA_PADRAO;
  const nomes = (orgsComFreio ?? "").split(",").map(normalizarOrg).filter((n) => n && n !== "nenhuma" && n !== "-");
  return { orgsComFreio: new Set(nomes), idadeMaximaMin: IDADE_MAXIMA_MIN };
}

// ---------------------------------------------------------------------------------------------------------
// Execução (só leitura)
// ---------------------------------------------------------------------------------------------------------

const bool = (v: unknown) => v === true || v === "t" || v === "true";
const texto = (v: unknown) => (v === null || v === undefined ? "" : String(v));

/** Só campos conhecidos: qualquer coluna a mais que o banco devolva é descartada. */
export function linhaBruta(r: Row): LinhaBruta {
  const classe = texto(r.classe) as Classe;
  return {
    classe: (CLASSES as readonly string[]).includes(classe) ? classe : "C10_outros",
    org: texto(r.org),
    conversation_id: texto(r.conversation_id),
    message_id: texto(r.message_id),
    criada_utc: texto(r.criada_utc),
    autor: texto(r.autor),
    tipo: texto(r.tipo),
    e_template: bool(r.e_template),
    idade_min: Number(r.idade_min ?? 0),
    cliente_escreveu_depois: bool(r.cliente_escreveu_depois),
    saida_parecida_depois: bool(r.saida_parecida_depois),
    tentativa_mais_nova_na_conversa: bool(r.tentativa_mais_nova_na_conversa),
    saida_qualquer_depois: bool(r.saida_qualquer_depois),
    evento_atendimento_depois: bool(r.evento_atendimento_depois),
    conversa_encerrada: bool(r.conversa_encerrada),
    humano_ativo: bool(r.humano_ativo),
    janela_24h_aberta: bool(r.janela_24h_aberta),
    sinal_optout: bool(r.sinal_optout),
    status_orfao_no_canal: r.status_orfao_no_canal === null || r.status_orfao_no_canal === undefined ? null : bool(r.status_orfao_no_canal),
    mensagem_ja_saiu: bool(r.mensagem_ja_saiu),
    resposta_ia: bool(r.resposta_ia),
  };
}

export interface ResumoLinha {
  id: string;
  titulo: string;
  estado: "ok" | "nao_verificavel" | "erro";
  linhas: Array<Record<string, string | number | null>>;
  nota?: string;
}

export interface RelatorioLista {
  modo: "listar";
  geradoEm: string;
  ini: string;
  fim: string;
  org: string | null;
  orgsComFreio: string[];
  linhas: LinhaDecidida[];
  porClasse: Record<string, number>;
  porDecisao: Record<Decisao, number>;
  resumo: ResumoLinha[];
  avisos: string[];
}

export interface ItemReconferido extends LinhaDecidida {
  ainda_elegivel: boolean;
  /** Código do motivo (SEM_IMPEDIMENTO ou os motivos de impedimento). */
  motivo_elegibilidade: string;
  exige_decisao_humana: boolean;
}

export interface RelatorioReconferir {
  modo: "reconferir";
  geradoEm: string;
  itens: ItemReconferido[];
  naoEncontrados: string[];
  totais: { solicitados: number; elegiveis: number; caem: number };
  avisos: string[];
}

export type Veredito = "OK" | "DUPLICOU" | "NAO_SAIU";
export interface ItemConferido {
  message_id: string;
  conversation_id: string;
  org: string;
  tipo: string;
  e_template: boolean;
  esperado: number;
  saidas_novas_ok: number;
  saidas_novas_falhas: number;
  saidas_novas_de_outro_tipo: number;
  veredito: Veredito;
  aviso: string | null;
}
export interface RelatorioConferir {
  modo: "conferir";
  geradoEm: string;
  reenviadoEm: string;
  itens: ItemConferido[];
  naoEncontrados: string[];
  totais: Record<Veredito, number>;
  avisos: string[];
}

async function prepararBanco(banco: Banco, extras: Array<{ id: string; sql: string }>): Promise<void> {
  // 1. Recusa se a conexão não for de leitura. Nenhuma consulta de dados roda antes disto.
  await garantirLeitura(banco);
  // 2. Recusa se alguma consulta fugir das regras.
  const violacoes = extras.flatMap((q) => lintRecuperacao(q.sql).map((e) => `${q.id}: ${e}`));
  if (violacoes.length) throw new UsoInvalidoRecuperacaoError(`consultas fora das regras de privacidade/leitura:\n- ${violacoes.join("\n- ")}`);
}

async function agoraDoBanco(banco: Banco): Promise<string> {
  try {
    const [r] = await banco.consultar("SELECT now() AS agora");
    if (r?.agora) return new Date(String(r.agora)).toISOString();
  } catch {
    /* segue com o relógio local */
  }
  return new Date().toISOString();
}

export interface OpcoesListar {
  banco: Banco;
  ini: string;
  fim: string;
  org?: string;
  politica: Politica;
  incluirQ5?: boolean;
}

function contar<T extends string>(itens: T[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const i of itens) out[i] = (out[i] ?? 0) + 1;
  return out;
}

export async function listar(o: OpcoesListar): Promise<RelatorioLista> {
  const { ini, fim } = validarJanela(o.ini, o.fim);
  const resumoQ = SQL_RESUMO.filter((q) => o.incluirQ5 !== false || q.id !== "Q5");
  await prepararBanco(o.banco, [{ id: "LISTA", sql: sqlListar() }, ...resumoQ.map((q) => ({ id: q.id, sql: q.sql }))]);
  const geradoEm = await agoraDoBanco(o.banco);
  const vars = { ini, fim, org: o.org ?? "" };

  const rows = await o.banco.consultar(sqlListar(), vars);
  const linhas = rows.map((r) => decidir(linhaBruta(r), o.politica));

  const resumo: ResumoLinha[] = [];
  for (const q of resumoQ) {
    try {
      const r = await o.banco.consultar(q.sql, vars);
      resumo.push({ id: q.id, titulo: q.titulo, estado: "ok", linhas: r.map(somenteEscalares) });
    } catch (e) {
      const perm = e instanceof ErroBanco && e.tipo === "permissao";
      resumo.push({ id: q.id, titulo: q.titulo, estado: perm ? "nao_verificavel" : "erro", linhas: [], nota: (e as Error).message });
    }
  }

  const avisos: string[] = [
    "Q6 (campanha) não é lida aqui: crm_leitura não lê campaign_recipients. O dono roda a Q6 no pgAdmin (procedimento, passo 1).",
    "Opt-out não tem campo estruturado: sinal_optout é só um indício. A decisão final é do revisor, lendo a conversa.",
    "Mensagens que já têm externalId (a Meta aceitou e depois recusou) não entram na lista por definição.",
  ];
  const semFreio = o.politica.orgsComFreio.size === 0;
  if (semFreio) avisos.push("--orgs-com-freio foi informado como 'nenhuma': nenhuma empresa tratada como 'com freio'. Só use com ordem expressa do dono (Cruzeiro EaD está com o freio ligado).");

  return {
    modo: "listar",
    geradoEm,
    ini,
    fim,
    org: o.org ?? null,
    orgsComFreio: [...o.politica.orgsComFreio].sort(),
    linhas,
    porClasse: contar(linhas.map((l) => l.classe)),
    porDecisao: { CANDIDATO: 0, REVISAR_AMBIGUO: 0, NAO_REENVIAR: 0, FORA_DO_ESCOPO: 0, ...contar(linhas.map((l) => l.decisao)) },
    resumo,
    avisos,
  };
}

function somenteEscalares(r: Row): Record<string, string | number | null> {
  const out: Record<string, string | number | null> = {};
  for (const [k, v] of Object.entries(r)) out[k] = v === null || v === undefined ? null : typeof v === "number" ? v : String(v);
  return out;
}

export async function reconferir(o: { banco: Banco; ids: string[]; politica: Politica }): Promise<RelatorioReconferir> {
  const ids = validarIds(o.ids);
  await prepararBanco(o.banco, [{ id: "RECONFERIR", sql: sqlReconferir() }]);
  const geradoEm = await agoraDoBanco(o.banco);
  const rows = await o.banco.consultar(sqlReconferir(), { ids: ids.join(",") });
  const itens: ItemReconferido[] = rows.map((r) => {
    const d = decidir(linhaBruta(r), o.politica);
    const elegivel = d.decisao === "CANDIDATO" || d.decisao === "REVISAR_AMBIGUO";
    return {
      ...d,
      ainda_elegivel: elegivel,
      motivo_elegibilidade: elegivel ? "SEM_IMPEDIMENTO" : d.motivos.join("+"),
      exige_decisao_humana: d.decisao === "REVISAR_AMBIGUO",
    };
  });
  const achados = new Set(itens.map((i) => i.message_id));
  const naoEncontrados = ids.filter((i) => !achados.has(i));
  const elegiveis = itens.filter((i) => i.ainda_elegivel).length;
  return {
    modo: "reconferir",
    geradoEm,
    itens,
    naoEncontrados,
    totais: { solicitados: ids.length, elegiveis, caem: ids.length - elegiveis },
    avisos: [
      "Reconferir vale por até 15 minutos: reenvie logo depois e, passado esse prazo, rode de novo.",
      "SEM_IMPEDIMENTO em item ambíguo não autoriza reenvio: só a decisão do dono, caso a caso.",
    ],
  };
}

export function veredito(esperado: number, ok: number): Veredito {
  if (ok > esperado) return "DUPLICOU";
  if (ok < esperado) return "NAO_SAIU";
  return "OK";
}

export async function conferir(o: { banco: Banco; ids: string[]; reenviadoEm: string }): Promise<RelatorioConferir> {
  const ids = validarIds(o.ids);
  const reenviado = normalizarMomento(o.reenviadoEm, "--reenviado-em");
  await prepararBanco(o.banco, [{ id: "CONFERIR", sql: sqlConferir() }]);
  const geradoEm = await agoraDoBanco(o.banco);
  const rows = await o.banco.consultar(sqlConferir(), { ids: ids.join(","), reenviado });

  // Originais da mesma conversa, do mesmo tipo (e modelo) disputam as mesmas saídas novas: esperado = tamanho do grupo.
  const grupo = new Map<string, number>();
  const chave = (r: Row) => `${texto(r.conversation_id)}|${texto(r.tipo)}|${bool(r.e_template) ? "t" : "x"}`;
  for (const r of rows) grupo.set(chave(r), (grupo.get(chave(r)) ?? 0) + 1);

  const itens: ItemConferido[] = rows.map((r) => {
    const esperado = grupo.get(chave(r)) ?? 1;
    const ok = Number(r.saidas_novas_ok ?? 0);
    const falhas = Number(r.saidas_novas_falhas ?? 0);
    const outro = Number(r.saidas_novas_de_outro_tipo ?? 0);
    const v = veredito(esperado, ok);
    let aviso: string | null = null;
    if (v === "NAO_SAIU" && outro > 0) aviso = "há saída nova de outro tipo na conversa: confira na tela se o reenvio foi feito em outro formato";
    else if (v === "NAO_SAIU" && falhas > 0) aviso = "o reenvio falhou de novo: o item não volta para a lista sem nova revisão";
    else if (v === "DUPLICOU") aviso = "duplicidade: avisar o dono";
    return {
      message_id: texto(r.message_id),
      conversation_id: texto(r.conversation_id),
      org: texto(r.org),
      tipo: texto(r.tipo),
      e_template: bool(r.e_template),
      esperado,
      saidas_novas_ok: ok,
      saidas_novas_falhas: falhas,
      saidas_novas_de_outro_tipo: outro,
      veredito: v,
      aviso,
    };
  });
  const achados = new Set(itens.map((i) => i.message_id));
  const totais: Record<Veredito, number> = { OK: 0, DUPLICOU: 0, NAO_SAIU: 0 };
  for (const i of itens) totais[i.veredito]++;
  return {
    modo: "conferir",
    geradoEm,
    reenviadoEm: reenviado,
    itens,
    naoEncontrados: ids.filter((i) => !achados.has(i)),
    totais,
    avisos: [],
  };
}

// ---------------------------------------------------------------------------------------------------------
// Saída: Markdown, CSV e JSON (só ids, classes, flags e contagens)
// ---------------------------------------------------------------------------------------------------------

const cel = (v: string | number | boolean | null | undefined) => String(v ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
const simNao = (b: boolean | null) => (b === null ? "n/a" : b ? "sim" : "não");

export const COLUNAS_CSV = [
  "classe", "decisao_sugerida", "forma", "motivos", "org", "conversation_id", "message_id", "criada_utc", "autor", "tipo", "e_template",
  "idade_min", "cliente_escreveu_depois", "saida_parecida_depois", "saida_qualquer_depois", "tentativa_mais_nova_na_conversa", "evento_atendimento_depois", "conversa_encerrada", "humano_ativo",
  "janela_24h_aberta", "sinal_optout", "org_com_freio", "status_orfao_no_canal",
] as const;

const csvCel = (v: unknown) => {
  const s = String(v ?? "");
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function listaParaCsv(linhas: LinhaDecidida[]): string {
  const cab = COLUNAS_CSV.join(",");
  const corpo = linhas.map((l) =>
    [l.classe, l.decisao, l.forma, l.motivos.join("+"), l.org, l.conversation_id, l.message_id, l.criada_utc, l.autor, l.tipo, l.e_template,
      l.idade_min, l.cliente_escreveu_depois, l.saida_parecida_depois, l.saida_qualquer_depois ?? false, l.tentativa_mais_nova_na_conversa ?? false, l.evento_atendimento_depois, l.conversa_encerrada, l.humano_ativo,
      l.janela_24h_aberta, l.sinal_optout, l.org_com_freio, l.status_orfao_no_canal ?? ""].map(csvCel).join(","),
  );
  return `${[cab, ...corpo].join("\n")}\n`;
}

const ROTULO_DECISAO: Record<Decisao, string> = {
  CANDIDATO: "CANDIDATO",
  REVISAR_AMBIGUO: "REVISAR (ambíguo, padrão não reenviar)",
  NAO_REENVIAR: "NÃO REENVIAR",
  FORA_DO_ESCOPO: "fora do escopo",
};

export function listaParaMarkdown(r: RelatorioLista): string {
  const o: string[] = [];
  o.push("# Lista de candidatos à recuperação de mensagens", "");
  o.push("Somente leitura. Este relatório **não envia nem reenvia nada**. Reenvio exige autorização expressa do dono, com a lista final em mãos.", "");
  o.push(`- Gerado em (UTC): ${r.geradoEm}`, `- Janela (UTC): ${r.ini} a ${r.fim}`, `- Empresa: ${r.org ?? "todas"}`);
  o.push(`- Empresas com freio informado: ${r.orgsComFreio.length ? r.orgsComFreio.join(", ") : "nenhuma informada"}`);
  o.push(`- Total de linhas: ${r.linhas.length}`, "");

  o.push("## Resumo por decisão", "", "| Decisão | Quantidade |", "|---|---|");
  for (const d of ["CANDIDATO", "REVISAR_AMBIGUO", "NAO_REENVIAR", "FORA_DO_ESCOPO"] as Decisao[]) o.push(`| ${ROTULO_DECISAO[d]} | ${r.porDecisao[d]} |`);
  o.push("");

  o.push("## Resumo por classe", "", "| Classe | Quantidade | Candidato | Revisar | Não reenviar | Fora |", "|---|---|---|---|---|---|");
  for (const c of CLASSES) {
    const doGrupo = r.linhas.filter((l) => l.classe === c);
    if (!doGrupo.length) continue;
    const n = (d: Decisao) => doGrupo.filter((l) => l.decisao === d).length;
    o.push(`| ${c} | ${doGrupo.length} | ${n("CANDIDATO")} | ${n("REVISAR_AMBIGUO")} | ${n("NAO_REENVIAR")} | ${n("FORA_DO_ESCOPO")} |`);
  }
  o.push("");

  o.push("## Itens por classe (ids, sem conteúdo)", "");
  for (const c of CLASSES) {
    const doGrupo = r.linhas.filter((l) => l.classe === c);
    if (!doGrupo.length) continue;
    o.push(`### ${c} (${doGrupo.length})`, "");
    if (CLASSES_FORA.has(c)) {
      o.push("Fora da recuperação (política do dono ou recusa definitiva da Meta). Ids no CSV e no JSON.", "");
      continue;
    }
    o.push("| Decisão | Forma | Motivos | Empresa | Conversa | Mensagem | Criada (UTC) | Autor | Idade (min) |", "|---|---|---|---|---|---|---|---|---|");
    for (const l of doGrupo) {
      o.push(`| ${cel(l.decisao)} | ${cel(l.forma)} | ${cel(l.motivos.join("+") || "-")} | ${cel(l.org)} | ${cel(l.conversation_id)} | ${cel(l.message_id)} | ${cel(l.criada_utc)} | ${cel(l.autor)} | ${l.idade_min} |`);
    }
    o.push("");
  }

  o.push("## Resumo Q2 a Q5 (contagens)", "");
  for (const q of r.resumo) {
    o.push(`### ${q.id}: ${q.titulo}`, "");
    if (q.estado !== "ok") {
      o.push(`Estado: **${q.estado === "nao_verificavel" ? "não verificável (sem permissão)" : "ERRO"}**. ${cel(q.nota)}`, "");
      continue;
    }
    if (!q.linhas.length) {
      o.push("Nenhuma linha.", "");
      continue;
    }
    const cols = Object.keys(q.linhas[0]);
    o.push(`| ${cols.join(" | ")} |`, `|${cols.map(() => "---").join("|")}|`);
    for (const l of q.linhas) o.push(`| ${cols.map((c) => cel(l[c])).join(" | ")} |`);
    o.push("");
  }

  o.push("## Avisos", "", ...r.avisos.map((a) => `- ${a}`), "");
  o.push(`Decisão final sobre a sugestão: nenhuma ${simNao(false)} é automática. ${r.porDecisao.CANDIDATO + r.porDecisao.REVISAR_AMBIGUO === 0 ? "Sem CANDIDATO nem REVISAR_AMBIGUO: nada a recuperar." : "Há itens para o passo de revisão (supervisor de cada empresa)."}`, "");
  return o.join("\n");
}

export function reconferirParaMarkdown(r: RelatorioReconferir): string {
  const o: string[] = ["# Reconferência da lista aprovada", ""];
  o.push("Somente leitura. Não reenvia nada.", "", `- Gerado em (UTC): ${r.geradoEm}`);
  o.push(`- Solicitados: ${r.totais.solicitados}; ainda elegíveis: ${r.totais.elegiveis}; caem da lista: ${r.totais.caem}`, "");
  o.push("| Elegível | Motivo | Exige decisão humana | Classe | Decisão | Forma | Empresa | Conversa | Mensagem | Idade (min) |", "|---|---|---|---|---|---|---|---|---|---|");
  for (const i of r.itens) {
    o.push(`| ${i.ainda_elegivel ? "sim" : "NÃO"} | ${cel(i.motivo_elegibilidade)} | ${simNao(i.exige_decisao_humana)} | ${i.classe} | ${i.decisao} | ${cel(i.forma)} | ${cel(i.org)} | ${cel(i.conversation_id)} | ${cel(i.message_id)} | ${i.idade_min} |`);
  }
  o.push("");
  if (r.naoEncontrados.length) o.push("## Ids não encontrados (caem da lista: ID_NAO_ENCONTRADO)", "", ...r.naoEncontrados.map((i) => `- ${i}`), "");
  o.push("## Avisos", "", ...r.avisos.map((a) => `- ${a}`), "");
  return o.join("\n");
}

export function conferirParaMarkdown(r: RelatorioConferir): string {
  const o: string[] = ["# Conferência depois do reenvio", ""];
  o.push("Somente leitura. Não reenvia nada.", "", `- Gerado em (UTC): ${r.geradoEm}`, `- Reenvio a partir de (UTC): ${r.reenviadoEm}`);
  o.push(`- OK: ${r.totais.OK}; DUPLICOU: ${r.totais.DUPLICOU}; NAO_SAIU: ${r.totais.NAO_SAIU}`, "");
  o.push("| Veredito | Esperado | Saídas novas OK | Saídas novas com falha | Saídas de outro tipo | Empresa | Conversa | Mensagem original | Aviso |", "|---|---|---|---|---|---|---|---|---|");
  for (const i of r.itens) {
    o.push(`| ${i.veredito} | ${i.esperado} | ${i.saidas_novas_ok} | ${i.saidas_novas_falhas} | ${i.saidas_novas_de_outro_tipo} | ${cel(i.org)} | ${cel(i.conversation_id)} | ${cel(i.message_id)} | ${cel(i.aviso ?? "")} |`);
  }
  o.push("");
  if (r.naoEncontrados.length) o.push("## Ids não encontrados", "", ...r.naoEncontrados.map((i) => `- ${i}`), "");
  if (r.totais.DUPLICOU > 0) o.push("**Há duplicidade: avisar o dono.**", "");
  return o.join("\n");
}
