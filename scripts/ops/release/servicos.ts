import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { ErroBanco, type Banco } from "./banco";
import { lintSql } from "./consultas";
import { pior } from "./regras";
import type { Estado, ItemServico, Row } from "./tipos";

/**
 * Verificação de serviços (somente GET e SELECT). Fonte: servicos_e_workers.md.
 * Workers não têm HTTP; o sinal de vida vem de atividade recente por tabela.
 */

export type Fetcher = (url: string, init?: { signal?: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>;

export const URL_API_PADRAO = "https://api.bwipo.com";
export const URL_FRONTEND_PADRAO = "https://bwipo.com";

/** Alarme destacado quando a API não pôde ser lida (timeout, rede, HTTP sem JSON de saúde): o veredito nunca é "seguir". */
export const ALARME_API_NAO_RESPONDEU = "API não respondeu: verificar agora";

/**
 * Alarme destacado do worker-whatsapp: saída do robô pendente há mais de 5 min sem externalId. A contagem NÃO distingue fila parada
 * de envio retido de propósito: o freio de envio proativo devolve o job para a fila sem marcar falha (src/lib/proactive-send-queue.ts),
 * e a linha fica "pending" por até 24 h. O papel de leitura não lê organization_settings, então não dá para descontar as empresas
 * com o freio ligado. Por isso é alarme para pessoa, nunca falha técnica (nunca "voltar").
 */
export const ALARME_ENVIO_PENDENTE =
  "Saídas do robô pendentes há mais de 5 min: consumidor parado OU envio retido pelo freio de envio proativo (a contagem não distingue). Conferir se o worker-whatsapp está de pé no painel/log e se alguma empresa está com o freio de envio proativo ligado (docs/runbook-kill-switch-proativo.md); retido pelo freio é intencional e sai sozinho quando o freio for retirado";

/** Alarme destacado: API lida como "degraded" (ou sem causa de banco atribuível à aplicação). A resposta pública não diz qual dependência falhou. */
export const ALARME_API_DEGRADADA = "API degradada: dependência externa; voltar a publicação pode não resolver";

/** Alarme destacado: API em parada graciosa ("draining"). Não é falha de publicação. */
export const ALARME_API_DRENANDO = "API em parada graciosa (draining): conferir se alguém está reiniciando ou publicando; não é falha técnica de publicação";

/** Alarme destacado: fila da Meta com eventos sem processar que a ferramenta não consegue atribuir à publicação. */
export const ALARME_META_SEM_PROCESSAR =
  "eventos da Meta sem processar: podem ser órfãos de uma queda anterior à publicação (a API grava o evento antes de enfileirar e nada o recoloca na fila), ou o worker está processando com atraso. Conferir o worker-meta-webhook no painel/log; a ferramenta só dá voltar com 100 ou mais eventos recebidos depois do início da publicação, nenhum processado em 20 min e a API saudável";

/** Alarme destacado: fila da Meta parada, mas a API não está saudável na mesma leitura (Redis fora derruba os dois). */
export const ALARME_META_COM_API_RUIM =
  "eventos da Meta sem processar com a API degradada ou ilegível na mesma leitura: dependência externa (Redis ou banco) pode ser a causa; voltar a publicação pode não resolver";

/** Mesmo cálculo de `opaqueRevision` do frontend (scripts/generate-app-revision.mjs). */
export function revisaoOpaca(sha: string): string {
  return createHash("sha256").update(`app-revision:${sha}`).digest("hex").slice(0, 12);
}

// ---------------------------------------------------------------------------
// Leitura de data (uma única função, usada em todos os pontos que dependem de data)
// ---------------------------------------------------------------------------

/** Margem PROPOSTA entre a data lida e o "agora" do banco: o relógio de uma máquina de log pode adiantar um pouco. */
export const MARGEM_RELOGIO_MIN_PADRAO = 2;

export type LeituraData = { ok: true; data: Date } | { ok: false; motivo: string };

export interface ContextoData {
  /** Relógio do BANCO (nunca o da máquina). Null = não foi possível ler: nenhuma data pode ser conferida contra o futuro. */
  agoraBanco: Date | null;
  margemMin: number;
}

const FORMATO_DATA = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Lê um instante em ISO 8601 com FUSO EXPLÍCITO (Z ou ±hh:mm) e data de calendário real. Nunca usa `Date.parse` nem o fuso da máquina:
 * sem fuso o mesmo texto vale instantes diferentes em máquinas diferentes, e `Date.parse` aceita 30 de fevereiro.
 */
export function lerInstante(texto: unknown): LeituraData {
  if (typeof texto !== "string" || !texto.trim()) return { ok: false, motivo: "data ausente ou não é texto" };
  const m = FORMATO_DATA.exec(texto.trim());
  if (!m) return { ok: false, motivo: `data ilegível ou sem fuso explícito (use AAAA-MM-DDThh:mm:ssZ ou com ±hh:mm): "${texto.trim().slice(0, 40)}"` };
  const [ano, mes, dia, hora, min] = [m[1], m[2], m[3], m[4], m[5]].map(Number);
  const seg = m[6] === undefined ? 0 : Number(m[6]);
  const ms = m[7] === undefined ? 0 : Number(`${m[7]}00`.slice(0, 3));
  let deslocamentoMin = 0;
  if (m[8] !== "Z") {
    const [oh, om] = m[8].slice(1).split(":").map(Number);
    if (oh > 23 || om > 59) return { ok: false, motivo: `data ilegível: fuso fora da faixa "${m[8]}"` };
    deslocamentoMin = (m[8][0] === "-" ? -1 : 1) * (oh * 60 + om);
  }
  const base = Date.UTC(ano, mes - 1, dia, hora, min, seg, ms);
  const d = new Date(base);
  if (hora > 23 || min > 59 || seg > 59 || d.getUTCFullYear() !== ano || d.getUTCMonth() !== mes - 1 || d.getUTCDate() !== dia) {
    return { ok: false, motivo: `data ilegível: inexistente no calendário "${texto.trim().slice(0, 40)}"` };
  }
  return { ok: true, data: new Date(base - deslocamentoMin * 60_000) };
}

/** Data de evidência (boot de um serviço): legível, com fuso, e NÃO posterior ao "agora" do banco mais a margem. */
export function lerDataDeEvidencia(texto: unknown, ctx: ContextoData): LeituraData {
  const l = lerInstante(texto);
  if (!l.ok) return l;
  if (!ctx.agoraBanco) return { ok: false, motivo: "relógio do banco indisponível: não dá para conferir se a data está no futuro" };
  const teto = ctx.agoraBanco.getTime() + ctx.margemMin * 60_000;
  if (l.data.getTime() > teto) return { ok: false, motivo: `data no futuro (${l.data.toISOString()} é depois do agora do banco ${ctx.agoraBanco.toISOString()} mais a margem de ${ctx.margemMin} min)` };
  return l;
}

async function obter(fetcher: Fetcher, url: string, timeoutMs = 10_000): Promise<{ status: number; corpo: string }> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetcher(url, { signal: ac.signal });
    return { status: r.status, corpo: await r.text() };
  } finally {
    clearTimeout(t);
  }
}

export async function verificarHttp(
  fetcher: Fetcher,
  opts: { urlApi: string; urlFrontend: string; shaFrontend: string | null; bancoAlcancado?: boolean },
): Promise<ItemServico[]> {
  const itens: ItemServico[] = [];

  // API: /api/health é público; sem token só devolve {"status":"ok"|"degraded"|"draining"} (src/app/api/health/route.ts). O detalhe
  // por dependência ({db:{ok}, redis:{ok}}) só sai com o token do monitor ou sessão de super-admin, que esta ferramenta NÃO usa.
  // LEITURA VÁLIDA: HTTP 200 ou 503 com JSON legível e status reconhecido. Qualquer outra coisa (timeout, erro de rede, 502, 504,
  // 503 sem JSON, corpo ilegível, status desconhecido, "ok" com HTTP diferente de 200) é FALHA DE MONITORAMENTO: nunca VOLTAR,
  // nunca SEGUIR (a API não pôde ser lida), e sai o alarme destacado ALARME_API_NAO_RESPONDEU.
  // - "draining" é parada graciosa: alarme em destaque, NUNCA falha técnica.
  // - "degraded" vem de SELECT 1 no banco ou PING no Redis, ambos com limite de 2 s e gerenciados fora da aplicação (src/lib/health-check.ts).
  //   Só é falha técnica quando o detalhe identifica o BANCO (e só ele) E a própria ferramenta alcançou o banco na MESMA leitura
  //   (então o problema é da aplicação). Redis, banco e Redis juntos, ou sem causa identificada: alarme em destaque, nunca voltar.
  const falhaApi = (detalhe: string): ItemServico => ({ servico: "api", verificacao: "GET /api/health", estado: "nao_verificavel", dominio: "saude", falhaDeLeitura: true, alarmeDestacado: ALARME_API_NAO_RESPONDEU, detalhe: `falha de monitoramento: ${detalhe}` });
  try {
    const r = await obter(fetcher, `${opts.urlApi}/api/health`);
    let status = "";
    let dependencias: { db: boolean | null; redis: boolean | null } = { db: null, redis: null };
    try {
      const j = JSON.parse(r.corpo) as { status?: unknown; db?: { ok?: unknown } | null; redis?: { ok?: unknown } | null };
      status = typeof j.status === "string" ? j.status : "";
      const ok = (d: { ok?: unknown } | null | undefined) => (d && typeof d === "object" && typeof d.ok === "boolean" ? d.ok : null);
      dependencias = { db: ok(j.db), redis: ok(j.redis) };
    } catch {
      /* corpo não é JSON */
    }
    const reconhecido = status === "ok" || status === "degraded" || status === "draining";
    if (status === "ok" && r.status === 200) {
      itens.push({ servico: "api", verificacao: "GET /api/health", estado: "ok", dominio: "saude", detalhe: `HTTP ${r.status}, status=${status}` });
    } else if (status === "draining" && (r.status === 200 || r.status === 503)) {
      itens.push({ servico: "api", verificacao: "GET /api/health", estado: "alarme", dominio: "saude", alarmeDestacado: ALARME_API_DRENANDO, detalhe: `HTTP ${r.status}, status=draining (parada graciosa: alarme para uma pessoa avaliar, não é falha técnica de publicação)` });
    } else if (status === "degraded" && (r.status === 200 || r.status === 503)) {
      const soBanco = dependencias.db === false && dependencias.redis === true;
      if (soBanco && opts.bancoAlcancado === true) {
        itens.push({ servico: "api", verificacao: "GET /api/health", estado: "alarme", dominio: "saude", tecnica: true, detalhe: `HTTP ${r.status}, status=degraded por BANCO, e as consultas da ferramenta ao banco responderam normalmente na mesma leitura (problema da aplicação)` });
      } else {
        const causa = dependencias.db === false && dependencias.redis === false ? "banco e Redis" : dependencias.redis === false ? "Redis" : soBanco ? "banco, mas a ferramenta também não alcançou o banco na mesma leitura" : "causa não identificada (a resposta pública não diz qual dependência falhou)";
        itens.push({ servico: "api", verificacao: "GET /api/health", estado: "alarme", dominio: "saude", alarmeDestacado: ALARME_API_DEGRADADA, detalhe: `HTTP ${r.status}, status=degraded; ${causa}: dependência externa, alarme para uma pessoa avaliar, não é falha técnica de publicação` });
      }
    } else {
      itens.push(falhaApi(`HTTP ${r.status}, status=${reconhecido ? `${status} (HTTP inesperado)` : status ? "desconhecido" : "ilegível"}`));
    }
  } catch (e) {
    itens.push(falhaApi(`sem resposta: ${(e as Error).message}`));
  }

  // Frontend: revisão pública comparada com o SHA esperado.
  try {
    const r = await obter(fetcher, `${opts.urlFrontend}/api/app-revision`);
    let revisao = "";
    try {
      revisao = String((JSON.parse(r.corpo) as { revision?: unknown }).revision ?? "");
    } catch {
      /* corpo não é JSON */
    }
    if (r.status !== 200 || !revisao) {
      itens.push({ servico: "frontend", verificacao: "GET /api/app-revision", estado: "nao_verificavel", dominio: "versao", falhaDeLeitura: true, detalhe: `falha de monitoramento: HTTP ${r.status}, revisão ilegível` });
    } else if (!opts.shaFrontend) {
      itens.push({ servico: "frontend", verificacao: "revisão pública", estado: "nao_verificavel", dominio: "versao", detalhe: `revisão ${revisao}; faltou informar o SHA esperado do frontend (--sha-frontend)`, bloqueiaSeguir: true });
    } else {
      const esperada = revisaoOpaca(opts.shaFrontend);
      const confere = revisao === esperada;
      itens.push({
        servico: "frontend",
        verificacao: "revisão pública = SHA esperado",
        // Revisão do frontend diferente é alarme para uma pessoa, NÃO falha técnica do backend: nunca dá "voltar" por si só.
        estado: confere ? "ok" : "alarme",
        dominio: "versao",
        detalhe: confere ? `revisão ${revisao} confere com o SHA esperado` : `revisão ${revisao}, esperada ${esperada} (alarme para uma pessoa avaliar; não é rollback do backend)`,
        bloqueiaSeguir: true,
      });
    }
  } catch (e) {
    itens.push({ servico: "frontend", verificacao: "GET /api/app-revision", estado: "nao_verificavel", dominio: "versao", falhaDeLeitura: true, detalhe: `falha de monitoramento: sem resposta: ${(e as Error).message}` });
  }

  // Sem endpoint público documentado.
  for (const s of ["api-public", "crm-mcp"]) {
    itens.push({ servico: s, verificacao: "endpoint público de saúde", estado: "nao_verificavel", dominio: "saude", semMedicao: true, detalhe: "sem endpoint público documentado em servicos_e_workers.md" });
  }
  return itens;
}

// ---------------------------------------------------------------------------
// Sinal de vida dos workers pelo banco
// ---------------------------------------------------------------------------

/** O que a leitura sabe do momento da publicação, em segundos pelo relógio do BANCO. Null = sem relógio ou sem publicação (linha de base). */
export interface ContextoSinal {
  /** Segundos entre o limite (início da publicação menos a tolerância) e o "agora" do banco. */
  segundosDesdeLimite: number | null;
}

/** Minutos sem processar a partir dos quais um evento da Meta conta como atrasado. */
export const ATRASO_META_MIN = 15;
/** Eventos atrasados (recebidos depois do limite) a partir dos quais a fila é candidata a "parada" (PROPOSTO). */
export const ATRASADOS_META_LIMITE = 100;

export interface SinalWorker {
  worker: string;
  sinal: string;
  /** direto: atividade zero prova parada. indireto: atividade prova vida, ausência não prova parada. */
  tipo: "direto" | "indireto";
  ociosoMin: number;
  sql: string | ((c: ContextoSinal) => string);
  /**
   * Leitura complementar (fila). `tecnica` = PROVA DE FILA PARADA: só ela torna o alarme uma falha técnica de publicação.
   * Zero atividade sozinho nunca é técnico (provedor de IA fora, interruptor geral da IA e 20 min sem eventos da Meta também zeram).
   * Hoje só o atraso do webhook da Meta é prova; pendentes do robô podem ser envio retido de propósito (`alarmeDestacado`, sem `tecnica`).
   */
  extra?: (r: Row) => { estado: Estado; detalhe: string; tecnica?: boolean; alarmeDestacado?: string } | null;
}

export const sqlDoSinal = (s: SinalWorker, c: ContextoSinal): string => (typeof s.sql === "function" ? s.sql(c) : s.sql);

const ativ = (tabela: string, coluna: string, filtro: string, ociosoMin: number) => `SELECT
  count(*) FILTER (WHERE ${coluna} > now() - interval '${ociosoMin} minutes') AS recente,
  count(*) FILTER (WHERE ${coluna} > now() - interval '1 hour') AS n_1h,
  count(*) AS n_24h,
  max(${coluna}) AS ultimo
FROM ${tabela}
WHERE ${coluna} > now() - interval '24 hours' ${filtro}`;

export const SINAIS_WORKERS: SinalWorker[] = [
  {
    worker: "worker-meta-webhook",
    sinal: "v_meta_status_events.receivedAt (eventos de status da Meta) e fila sem atraso",
    tipo: "direto",
    ociosoMin: 20,
    // A API grava o evento ANTES de enfileirar (src/lib/meta-webhook/handler.ts) e, com Redis fora ou sem organização, responde 503 sem
    // enfileirar: nada recoloca esse evento, então uma queda ANTERIOR à publicação deixa linhas órfãs. Por isso a prova de fila parada
    // conta só os eventos recebidos DEPOIS do limite e exige que nenhum evento recebido nos últimos 20 min tenha sido processado.
    // A view não tem data de processamento: "processados_20min" são os recebidos nos últimos 20 min que já constam processados.
    sql: (c) => `SELECT
  count(*) FILTER (WHERE "receivedAt" > now() - interval '20 minutes') AS recente,
  count(*) FILTER (WHERE "receivedAt" > now() - interval '1 hour') AS n_1h,
  count(*) AS n_24h,
  max("receivedAt") AS ultimo,
  count(*) FILTER (WHERE NOT processed AND "receivedAt" < now() - interval '${ATRASO_META_MIN} minutes') AS atrasados,
  ${c.segundosDesdeLimite === null ? "0" : `count(*) FILTER (WHERE NOT processed AND "receivedAt" < now() - interval '${ATRASO_META_MIN} minutes' AND "receivedAt" >= now() - interval '${Math.max(0, Math.ceil(c.segundosDesdeLimite))} seconds')`} AS atrasados_pos_limite,
  count(*) FILTER (WHERE processed AND "receivedAt" > now() - interval '20 minutes') AS processados_20min,
  count(*) FILTER (WHERE "receivedAt" > now() - interval '20 minutes' AND "receivedAt" < now() - interval '2 minutes') AS maduros_20min
FROM v_meta_status_events
WHERE "receivedAt" > now() - interval '24 hours'`,
    extra: (r) => {
      const atrasados = Number(r.atrasados ?? 0);
      const posLimite = Number(r.atrasados_pos_limite ?? 0);
      const processados = Number(r.processados_20min ?? 0);
      const maduros = Number(r.maduros_20min ?? 0);
      if (atrasados >= ATRASADOS_META_LIMITE) {
        // Falha técnica só com prova positiva, datada e atribuível: (a) 100 ou mais recebidos DEPOIS do limite e sem processar há mais de
        // 15 min, E (b) nenhum processado entre os recebidos nos últimos 20 min, havendo recebidos maduros (com mais de 2 min) que o worker
        // já deveria ter processado. Atrasados antigos ou com o worker processando: alarme para pessoa, nunca voltar.
        if (posLimite >= ATRASADOS_META_LIMITE && processados === 0 && maduros > 0) {
          return { estado: "alarme", tecnica: true, detalhe: `${posLimite} eventos recebidos depois do início da publicação sem processar há mais de ${ATRASO_META_MIN} min e nenhum dos ${maduros} recebidos maduros nos últimos 20 min foi processado: fila parada (PROPOSTO: >= ${ATRASADOS_META_LIMITE})` };
        }
        const porque = posLimite < ATRASADOS_META_LIMITE ? `só ${posLimite} deles foram recebidos depois do início da publicação (o resto é anterior: sem prova de que é desta publicação)` : processados > 0 ? `o worker processou ${processados} evento(s) recebido(s) nos últimos 20 min` : "não há evento recente para provar que o worker parou";
        return { estado: "alarme", alarmeDestacado: ALARME_META_SEM_PROCESSAR, detalhe: `${atrasados} eventos sem processar há mais de ${ATRASO_META_MIN} min; ${porque}: alarme para uma pessoa avaliar, não é falha técnica` };
      }
      if (atrasados > 0) return { estado: "atencao", detalhe: `${atrasados} evento(s) sem processar há mais de ${ATRASO_META_MIN} min (referência: 0 em 7 dias)` };
      return null;
    },
  },
  {
    worker: "worker-whatsapp",
    sinal: "messages direction=out, authorType=bot, com externalId (saída que o consumidor realmente enviou) e sem fila parada",
    tipo: "direto",
    ociosoMin: 20,
    // A linha é criada pelo produtor antes de enfileirar: só o externalId (gravado no envio) prova o consumidor.
    sql: `SELECT
  count(*) FILTER (WHERE "externalId" IS NOT NULL AND "createdAt" > now() - interval '20 minutes') AS recente,
  count(*) FILTER (WHERE "externalId" IS NOT NULL AND "createdAt" > now() - interval '1 hour') AS n_1h,
  count(*) FILTER (WHERE "externalId" IS NOT NULL) AS n_24h,
  max("createdAt") FILTER (WHERE "externalId" IS NOT NULL) AS ultimo,
  count(*) FILTER (WHERE "externalId" IS NULL AND "sendStatus"::text = 'pending' AND "createdAt" < now() - interval '5 minutes' AND "createdAt" > now() - interval '2 hours') AS pendentes_antigas
FROM messages
WHERE "createdAt" > now() - interval '24 hours' AND direction = 'out' AND "authorType" = 'bot'`,
    extra: (r) => {
      const p = Number(r.pendentes_antigas ?? 0);
      // 20 ou mais pendentes antigas, com ou sem saída recente: ALARME destacado para pessoa, NUNCA falha técnica. A contagem não
      // distingue consumidor parado de envio retido de propósito pelo freio de envio proativo (ver ALARME_ENVIO_PENDENTE).
      if (p >= 20) return { estado: "alarme", alarmeDestacado: ALARME_ENVIO_PENDENTE, detalhe: `${p} saída(s) pendente(s) há mais de 5 min sem externalId (PROPOSTO: >= 20); ${Number(r.recente ?? 0) === 0 ? "nenhuma saída enviada em 20 min" : "há saída enviada nos últimos 20 min"}; causa possível: consumidor parado ou envio retido pelo freio` };
      if (p > 0) return { estado: "atencao", detalhe: `${p} saída(s) pendente(s) há mais de 5 min sem externalId` };
      return null;
    },
  },
  {
    worker: "worker-automations",
    sinal: "automation_logs.executedAt",
    tipo: "direto",
    ociosoMin: 20,
    sql: ativ("automation_logs", `"executedAt"`, "", 20),
  },
  {
    worker: "worker-campaigns",
    sinal: "messages.createdAt, messageType=template, authorType=bot, direction=out (indireto: também vem de automação)",
    tipo: "indireto",
    ociosoMin: 60,
    sql: ativ("messages", `"createdAt"`, `AND direction = 'out' AND "messageType" = 'template' AND "authorType" = 'bot'`, 60),
  },
  {
    worker: "worker-distribution",
    sinal: "messages.createdAt, messageType=event:distribuicao (indireto)",
    tipo: "indireto",
    ociosoMin: 60,
    sql: ativ("messages", `"createdAt"`, `AND "messageType" = 'event:distribuicao'`, 60),
  },
  {
    worker: "worker-etl",
    sinal: "contacts.createdAt, source começando com CSV (indireto: contato nasce por outros caminhos)",
    tipo: "indireto",
    ociosoMin: 180,
    sql: ativ("contacts", `"createdAt"`, `AND source LIKE 'CSV%'`, 180),
  },
];

/** Workers sem sinal legível (tabelas sem permissão para o papel de leitura). */
export const SEM_SINAL: Array<{ worker: string; tabela: string; sondagem: string }> = [
  { worker: "worker-leads", tabela: "bulk_operations", sondagem: "SELECT 1 AS ok FROM bulk_operations LIMIT 0" },
  { worker: "worker-baileys", tabela: "baileys_auth_keys", sondagem: "SELECT 1 AS ok FROM baileys_auth_keys LIMIT 0" },
];

/** Confere em tempo de execução que os SQLs de sinal passam nas mesmas regras de privacidade. */
export function lintSinais(): string[] {
  return [...SINAIS_WORKERS.flatMap((s) => [{ n: s.worker, sql: sqlDoSinal(s, { segundosDesdeLimite: null }) }, { n: s.worker, sql: sqlDoSinal(s, { segundosDesdeLimite: 3000 }) }]), ...SEM_SINAL.map((s) => ({ n: s.worker, sql: s.sondagem }))].flatMap(
    ({ n, sql }) => lintSql(sql).map((e) => `${n}: ${e}`),
  );
}

export async function verificarWorkers(banco: Banco, ctx: ContextoSinal = { segundosDesdeLimite: null }): Promise<ItemServico[]> {
  const itens: ItemServico[] = [];
  for (const s of SINAIS_WORKERS) {
    try {
      const [r] = await banco.consultar(sqlDoSinal(s, ctx));
      const recente = Number(r?.recente ?? 0);
      const n24 = Number(r?.n_24h ?? 0);
      const detalhes = { recente, n_1h: Number(r?.n_1h ?? 0), n_24h: n24, ultimo: r?.ultimo === null || r?.ultimo === undefined ? null : String(r.ultimo) };
      let estado: Estado;
      let detalhe: string;
      let tecnica = false;
      let alarmeDestacado: string | undefined;
      let semMedicao = false;
      if (recente > 0) {
        estado = "ok";
        detalhe = `vivo${s.tipo === "indireto" ? " (sinal indireto)" : ""}: ${recente} em ${s.ociosoMin} min, ${detalhes.n_1h} em 1 h, último ${detalhes.ultimo}`;
      } else if (s.tipo === "direto") {
        // Zero atividade sozinho é ALARME para pessoa, nunca falha técnica: a causa pode ser provedor de IA fora, IA desligada pelo
        // interruptor geral ou 20 min sem eventos da Meta. Falha técnica só com prova de fila parada (extra abaixo).
        estado = "alarme";
        detalhe = `sem atividade: nenhuma em ${s.ociosoMin} min (${n24} em 24 h); alarme para uma pessoa avaliar (não prova fila parada)`;
      } else {
        estado = "nao_verificavel";
        // Sinal indireto sem atividade é inconclusivo por desenho: não há medição que prove parada, só declaração de pessoa.
        semMedicao = true;
        detalhe = `sem atividade em ${s.ociosoMin} min; sinal indireto não prova parada (${n24} em 24 h)`;
      }
      const extra = s.extra ? s.extra(r ?? {}) : null;
      if (extra) {
        estado = pior([estado, extra.estado]);
        detalhe += `; ${extra.detalhe}`;
        if (extra.tecnica) tecnica = true;
        alarmeDestacado = extra.alarmeDestacado;
      }
      itens.push({ servico: s.worker, verificacao: s.sinal, estado, detalhe, detalhes, dominio: "sinal_de_vida", ...(tecnica ? { tecnica: true } : {}), ...(alarmeDestacado ? { alarmeDestacado } : {}), ...(semMedicao ? { semMedicao: true } : {}) });
    } catch (e) {
      // Worker com sinal definido: consulta que falha (inclusive por permissão) é falha de leitura, não "sem medição possível".
      itens.push({ ...erroDeConsulta(s.worker, s.sinal, e), dominio: "sinal_de_vida" });
    }
  }
  for (const s of SEM_SINAL) {
    try {
      await banco.consultar(s.sondagem);
      itens.push({ servico: s.worker, verificacao: `leitura de ${s.tabela}`, estado: "nao_verificavel", dominio: "sinal_de_vida", semMedicao: true, detalhe: `a tabela ${s.tabela} passou a ser legível, mas ainda não há sinal de vida definido para este worker` });
    } catch (e) {
      // Worker sem sinal definido: não há medição possível, e a declaração de pessoa pode provar a saúde.
      itens.push({ ...erroDeConsulta(s.worker, `leitura de ${s.tabela}`, e, true), dominio: "sinal_de_vida" });
    }
  }
  return itens;
}

export function erroDeConsulta(servico: string, verificacao: string, e: unknown, semSinalDefinido = false): ItemServico {
  if (e instanceof ErroBanco && e.tipo === "permissao") {
    return { servico, verificacao, estado: "nao_verificavel", ...(semSinalDefinido ? { semMedicao: true } : { falhaDeLeitura: true }), detalhe: "sem permissão de leitura para o papel crm_leitura" };
  }
  return { servico, verificacao, estado: "erro", detalhe: `consulta falhou: ${(e as Error).message}` };
}

// ---------------------------------------------------------------------------
// Declaração de versão por serviço (ponto de extensão)
// ---------------------------------------------------------------------------

export const SERVICOS_DO_BACKEND = [
  "api",
  "api-public",
  "crm-mcp",
  "worker-whatsapp",
  "worker-meta-webhook",
  "worker-automations",
  "worker-leads",
  "worker-etl",
  "worker-baileys",
  "worker-campaigns",
  "worker-distribution",
];

/** Reinício manual no Easypanel: a versão só se confirma pelo log de boot `[entrypoint] build: GIT_SHA=`. */
export const SERVICOS_REINICIO_MANUAL = ["worker-campaigns", "worker-distribution"];

export interface DeclaracaoVersao {
  sha: string;
  fonte: string;
  /** Hora (ISO 8601) do boot que o log mostra. Se vier e for anterior à publicação, a declaração não prova a versão nova. */
  bootEm?: string;
  /**
   * Declaração de saúde: "ok" = o serviço foi visto de pé (ex.: sem reinício em loop) depois do boot. Só vale quando a
   * verificação automática de saúde do serviço é nao_verificavel; nunca troca um alarme medido por ok.
   * "ciclo_de_quedas" = o log mostra reinícios em loop: falha técnica inequívoca (vale sempre, em qualquer estado medido).
   */
  saude?: "ok" | "ciclo_de_quedas";
}

/**
 * Ponto de extensão: a frente de integridade das publicações vai declarar a versão de cada serviço
 * (por exemplo, um endpoint ou uma linha em tabela). Quando existir, implemente um ProvedorVersao
 * que devolva a declaração e passe-o ao executor. Hoje o único provedor embutido lê um arquivo JSON
 * conferido à mão (--declaracoes-versao): { "worker-campaigns": { "sha": "...", "fonte": "log de boot" } }.
 */
export type ProvedorVersao = (servico: string) => Promise<DeclaracaoVersao | null>;

type DeclaracaoBruta = string | { sha: string; fonte?: string; bootEm?: string; saude?: string };

function declaracaoDe(bruto: Record<string, DeclaracaoBruta>, servico: string): DeclaracaoVersao | null {
  const v = bruto[servico];
  if (!v) return null;
  if (typeof v === "string") return { sha: v, fonte: "arquivo de declaração" };
  return { sha: v.sha, fonte: v.fonte || "arquivo de declaração", ...(v.bootEm ? { bootEm: v.bootEm } : {}), ...(v.saude === "ok" || v.saude === "ciclo_de_quedas" ? { saude: v.saude } : {}) };
}

/** Provedor de um conteúdo JSON já lido (testes e uso pontual). A releitura devolve sempre os mesmos dados. */
export function provedorDeArquivo(conteudo: string): ProvedorVersao {
  const bruto = JSON.parse(conteudo) as Record<string, DeclaracaoBruta>;
  return async (servico) => declaracaoDe(bruto, servico);
}

/**
 * Provedor de um arquivo no disco, RELIDO a cada consulta: a segunda leitura da confirmação pede uma releitura real (quem
 * corrigiu o arquivo no intervalo desfaz a falha). A prova continua sendo DECLARADA por pessoa e não medida; o relatório diz isso.
 */
export function provedorDeCaminho(caminho: string, ler: (c: string) => string = (c) => readFileSync(c, "utf8")): ProvedorVersao {
  provedorDeArquivo(ler(caminho)); // falha cedo se o arquivo não for JSON
  return async (servico) => declaracaoDe(JSON.parse(ler(caminho)) as Record<string, DeclaracaoBruta>, servico);
}

/** Tolerância padrão (PROPOSTO) entre o boot declarado e o INÍCIO da publicação: boot até 10 min antes ainda vale. */
export const TOLERANCIA_BOOT_MIN_PADRAO = 10;

/**
 * Momento mínimo do boot para a declaração provar o reinício: INÍCIO da publicação (ou, sem ele, o `publicadoEm`, que o runbook
 * define como o fim do workflow) menos a tolerância. Serviços da primeira rodada sobem antes do fim do workflow.
 */
export function limiteDeBoot(publicadoEm: Date | null, inicioPublicacao: Date | null, toleranciaMin: number): Date | null {
  const ref = inicioPublicacao ?? publicadoEm;
  return ref ? new Date(ref.getTime() - toleranciaMin * 60_000) : null;
}

/**
 * Ciclo de quedas declarado (`saude: "ciclo_de_quedas"`). A evidência de data é o `bootEm` do log.
 * - Chave que não é serviço do backend (ex.: "frontend"): ALARME para pessoa; ciclo no frontend não é rollback do backend.
 * - Serviço do backend, sem limite de boot (linha de base, sem momento de publicação): ALARME para pessoa; não há como provar que a
 *   evidência é posterior à publicação.
 * - Serviço do backend com `bootEm` ausente, ilegível ou anterior ao limite: "sem prova" (não verificável, observar), nunca técnica.
 *   Não troca um alarme ou erro medido por não verificável (o pior estado prevalece).
 * - Serviço do backend com `bootEm` legível e posterior ao limite: falha técnica inequívoca (a confirmação em duas leituras vale).
 */
function aplicarCicloDeQuedas(s: ItemServico, dec: DeclaracaoVersao, limiteBoot: Date | null, ctx: ContextoData): void {
  const leitura = s.detalhe;
  const fonte = `fonte: ${dec.fonte}`;
  if (!SERVICOS_DO_BACKEND.includes(s.servico)) {
    s.estado = pior([s.estado, "alarme"]);
    s.declaradoPorPessoa = true;
    s.detalhe = `ciclo de quedas declarado em "${s.servico}", que não é serviço do backend (${fonte}): alarme para uma pessoa avaliar, não é rollback do backend; leitura automática: ${leitura}`;
    return;
  }
  if (!limiteBoot) {
    s.estado = pior([s.estado, "alarme"]);
    s.declaradoPorPessoa = true;
    s.detalhe = `ciclo de quedas declarado (${fonte}); sem momento da publicação para comparar a data da evidência: alarme para uma pessoa avaliar; leitura automática: ${leitura}`;
    return;
  }
  const boot = lerDataDeEvidencia(dec.bootEm, ctx);
  if (!boot.ok || boot.data.getTime() < limiteBoot.getTime()) {
    const motivo = !boot.ok ? `data da evidência (bootEm) sem prova: ${boot.motivo}` : `evidência (${dec.bootEm}) anterior ao limite ${limiteBoot.toISOString()}`;
    s.estado = pior([s.estado, "nao_verificavel"]);
    s.bloqueiaSeguir = true;
    s.declaradoPorPessoa = true;
    s.detalhe = `sem prova de ciclo de quedas: ${motivo} (início da publicação menos a tolerância); não é falha técnica; observar (${fonte}); leitura automática: ${leitura}`;
    return;
  }
  s.estado = "alarme";
  s.dominio = "saude";
  s.tecnica = true;
  s.declaradoPorPessoa = true;
  s.detalhe = `ciclo de quedas declarado (${fonte}); leitura automática: ${leitura}`;
}

/**
 * Saúde sem medição possível (semMedicao: api-public, crm-mcp, workers sem sinal definido, sinal indireto sem atividade) só vira
 * ok com declaração explícita de saúde por serviço, marcada como "declarada por pessoa". Sem ela, o veredito não passa de
 * OBSERVAR (a declaração de versão prova a imagem, não que o contêiner ficou de pé). Uma medição (boa, ruim ou que falhou:
 * API sem resposta, frontend ilegível, consulta com erro ou sem permissão em worker com sinal) nunca é trocada por ok. Declaração com boot anterior à publicação vira alarme: o log é da versão antiga.
 */
export async function aplicarDeclaracoesDeSaude(servicos: ItemServico[], provedor: ProvedorVersao | null, limiteBoot: Date | null, ctx: ContextoData): Promise<void> {
  if (!provedor) return;
  const jaMarcados = new Set<string>();
  for (const s of servicos) {
    if (s.verificacao.startsWith("versão")) continue;
    const dec = await provedor(s.servico);
    // Ciclo de quedas declarado, uma vez por serviço. Só é falha técnica inequívoca quando o serviço é do backend E a evidência é
    // datada e posterior ao limite (início da publicação menos a tolerância). Vale mesmo que a medição automática diga ok.
    if (dec?.saude === "ciclo_de_quedas" && !jaMarcados.has(s.servico)) {
      jaMarcados.add(s.servico);
      aplicarCicloDeQuedas(s, dec, limiteBoot, ctx);
      continue;
    }
    if (s.estado !== "nao_verificavel") continue;
    // A declaração nunca troca uma medição (boa, ruim ou falha de leitura) por ok: só vale para serviço SEM medição possível.
    if (!s.semMedicao) continue;
    if (!dec || dec.saude !== "ok") continue;
    if (dec.bootEm) {
      const boot = lerDataDeEvidencia(dec.bootEm, ctx);
      if (!boot.ok) {
        s.detalhe += `; declaração de saúde ignorada: bootEm sem prova (${boot.motivo})`;
        continue;
      }
      if (limiteBoot && boot.data.getTime() < limiteBoot.getTime()) {
        // Sem prova de reinício (log de antes da publicação): continua não verificável (observar), nunca falha técnica.
        s.detalhe += `; declaração de saúde ignorada: boot (${dec.bootEm}) anterior à publicação (limite ${limiteBoot.toISOString()}): sem prova de reinício`;
        continue;
      }
    }
    s.estado = "ok";
    s.declaradoPorPessoa = true;
    s.detalhe = `saúde declarada por pessoa (fonte: ${dec.fonte}), não medida; medição automática indisponível: ${s.detalhe}`;
  }
}

const SHA_DECLARADO_VALIDO = /^[0-9a-f]{8,40}$/;

export async function verificarVersoes(provedor: ProvedorVersao | null, shaEsperado: string, limiteBoot: Date | null, ctx: ContextoData): Promise<ItemServico[]> {
  const itens: ItemServico[] = [];
  const esperado = shaEsperado.trim().toLowerCase();
  const esperadoValido = SHA_DECLARADO_VALIDO.test(esperado);
  for (const s of SERVICOS_DO_BACKEND) {
    const manual = SERVICOS_REINICIO_MANUAL.includes(s);
    const dec = provedor ? await provedor(s) : null;
    if (!dec) {
      itens.push({
        servico: s,
        verificacao: "versão executada (SHA)",
        estado: "nao_verificavel",
        dominio: "versao",
        bloqueiaSeguir: true,
        detalhe: manual
          ? "sem declaração; reinício manual, a versão só se prova pelo log de boot (GIT_SHA) ou por declaração"
          : "sem declaração; o aceite do webhook (HTTP 200) não prova que o contêiner novo subiu: declarar o GIT_SHA do log de boot",
      });
      continue;
    }
    const base = { servico: s, verificacao: "versão executada (SHA)", dominio: "versao" as const, bloqueiaSeguir: true, declaradoPorPessoa: true };
    const declarado = typeof dec.sha === "string" ? dec.sha.trim().toLowerCase() : "";
    // SHA que não seja hexadecimal de 8 a 40 caracteres (digitação, 7 caracteres, "latest") não prova nada: não verificável, nunca falha técnica.
    if (!SHA_DECLARADO_VALIDO.test(declarado)) {
      itens.push({ ...base, estado: "nao_verificavel", detalhe: `SHA declarado inválido (precisa ser hexadecimal de 8 a 40 caracteres; veio ${String(dec.sha ?? "").length} caractere(s)): não prova a versão (fonte: ${dec.fonte})` });
      continue;
    }
    // O SHA esperado digitado errado (menos de 8 caracteres) faria QUALQUER declaração parecer "diferente": não prova nada.
    if (!esperadoValido) {
      itens.push({ ...base, estado: "nao_verificavel", detalhe: `SHA esperado inválido (precisa ser hexadecimal de 8 a 40 caracteres): não dá para comparar com o declarado ${declarado.slice(0, 8)} (fonte: ${dec.fonte})` });
      continue;
    }
    const confere = esperado.startsWith(declarado) || declarado.startsWith(esperado);
    // Data de boot: se vier, precisa ser legível, com fuso, não no futuro e não anterior ao limite; senão a declaração não prova a versão
    // nova (arquivo antigo, relógio errado, digitação). Boot declarado sem data só vale para o SHA que CONFERE.
    if (dec.bootEm !== undefined && dec.bootEm !== null && String(dec.bootEm).trim() !== "") {
      const boot = lerDataDeEvidencia(dec.bootEm, ctx);
      if (!boot.ok) {
        itens.push({ ...base, estado: "nao_verificavel", detalhe: `sem prova de reinício: data de boot (bootEm) sem prova (${boot.motivo}); não prova a versão nem a falha (fonte: ${dec.fonte})` });
        continue;
      }
      if (limiteBoot && boot.data.getTime() < limiteBoot.getTime()) {
        // Boot de antes do início da publicação (com tolerância): o log é da versão antiga ou a hora foi digitada errada.
        itens.push({ ...base, estado: "nao_verificavel", detalhe: `sem prova de reinício: declaração com boot (${dec.bootEm}) anterior ao limite ${limiteBoot.toISOString()} (início da publicação menos a tolerância); não prova a versão nova (fonte: ${dec.fonte})` });
        continue;
      }
      if (!confere && !limiteBoot) {
        itens.push({ ...base, estado: "nao_verificavel", detalhe: `sem prova: sem momento da publicação para comparar a data de boot (${dec.bootEm}); SHA declarado ${declarado.slice(0, 8)}, esperado ${esperado.slice(0, 8)} (fonte: ${dec.fonte})` });
        continue;
      }
    } else if (!confere) {
      // SHA diferente SEM data de boot: um arquivo de declarações antigo é indistinguível de um serviço que não atualizou.
      itens.push({ ...base, estado: "nao_verificavel", detalhe: `sem prova: SHA declarado ${declarado.slice(0, 8)} difere do esperado ${esperado.slice(0, 8)}, mas a declaração está sem data de boot (bootEm): pode ser arquivo antigo; só é falha técnica com data de boot legível e posterior ao início da publicação (fonte: ${dec.fonte})` });
      continue;
    }
    itens.push({
      ...base,
      estado: confere ? "ok" : "alarme",
      ...(confere ? {} : { tecnica: true }),
      detalhe: confere ? `declarou ${declarado.slice(0, 8)} (fonte: ${dec.fonte}); prova declarada por pessoa, não medida` : `declarou ${declarado.slice(0, 8)}, esperado ${esperado.slice(0, 8)}, boot ${dec.bootEm} (fonte: ${dec.fonte}); prova declarada por pessoa, não medida`,
    });
  }
  return itens;
}
