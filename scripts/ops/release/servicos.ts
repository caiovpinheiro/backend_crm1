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
export const ALARME_API_DEGRADADA = "API degradada: dependência externa; voltar a publicação pode não resolver; conferir banco e Redis no provedor e o log da API";

/** Alarme destacado: API em parada graciosa ("draining"). Não é falha de publicação. */
export const ALARME_API_DRENANDO = "API em parada graciosa (draining): conferir se alguém está reiniciando ou publicando; não é falha técnica de publicação";

/**
 * Alarme destacado: fila da Meta sem processar DEPOIS da publicação (100 ou mais eventos com organização recebidos depois do limite, nenhum
 * processado entre os recebidos em 20 min). A causa pode ser o worker parado OU a API que gravou o evento e não conseguiu enfileirá-lo
 * (Redis em manutenção, ou respondendo ao PING e recusando escrita): o banco não distingue as duas. Por isso é SEMPRE alarme para uma pessoa,
 * nunca falha técnica e nunca "voltar". A frase inicial é a do dono; os números medidos vão no fim.
 */
export const ALARME_META_PARADA_TEXTO = "fila da Meta sem processar depois da publicação: worker parado OU a API não conseguiu enfileirar (Redis); a ferramenta não distingue; conferir o worker-meta-webhook e o Redis agora";
export function alarmeMetaParada(m: { posLimite: number; processados: number; maduros: number }): string {
  return `${ALARME_META_PARADA_TEXTO} (medido: ${m.posLimite} eventos com organização recebidos depois do início da publicação sem processar há mais de ${ATRASO_META_MIN} min; ${m.processados} processados entre os ${m.maduros} recebidos maduros nos últimos 20 min)`;
}

/** Alarme destacado: fila da Meta com eventos sem processar que a ferramenta não consegue atribuir à publicação. */
export const ALARME_META_SEM_PROCESSAR =
  "eventos da Meta sem processar: podem ser órfãos de uma queda anterior à publicação (a API grava o evento antes de enfileirar e nada o recoloca na fila), ou o worker está processando com atraso. Conferir o worker-meta-webhook e o Redis no painel/log";

/** Alarme destacado: eventos da Meta SEM organização acumulados (não entram na fila: não são fila parada). */
export const ALARME_META_SEM_ORG =
  "eventos da Meta SEM organização acumulados (worker-meta-webhook): a API os grava e responde 503 sem enfileirar, então não são fila parada nem prova de falha da publicação; conferir com uma pessoa se há canal sem organização cadastrada e se o Redis ou o banco estavam fora no recebimento (painel e log da API e do worker-meta-webhook)";

/**
 * Alarme destacado: a ferramenta não conseguiu fixar ou conferir o fuso UTC na transação de leitura. As consultas comparam colunas de
 * data sem fuso (gravadas em UTC) com `now()`; numa sessão em outro fuso as janelas deslocam. As leituras que dependem de data ficam
 * "não verificável" (nunca ok).
 */
export const ALARME_FUSO_NAO_CONFERIDO = "fuso UTC da sessão do banco não fixado ou não conferido (SHOW timezone): as leituras que dependem de data estão NÃO VERIFICÁVEIS; conferir a conexão crm_leitura antes de confiar neste relatório";

/**
 * Alarme destacado: a leitura do relógio do banco (`SELECT now()`) falhou. Sem ele nenhuma data de evidência (boot declarado) pode ser
 * conferida contra o futuro, o limite da publicação não chega à fila da Meta e o tempo decorrido só existe como aproximação. A ferramenta
 * NUNCA troca o relógio do banco pelo da máquina em silêncio: o veredito não passa de "observar".
 */
export const ALARME_RELOGIO_BANCO = "relógio do banco indisponível: conferir a conexão de leitura";

/**
 * Anotação que acompanha QUALQUER declaração digitada por pessoa (decisão do dono de 12/12/2026): declaração nunca muda o estado de um
 * serviço nem de uma verificação, em nenhum sentido, e nunca libera "seguir". Só a medição prova.
 */
export const ANOTACAO_DECLARADO = "declarado por pessoa: não é prova medida";

/** Nome do item de serviço que carrega a falha de leitura do relógio do banco (aparece na tabela de serviços do relatório). */
export const SERVICO_RELOGIO = "relógio do banco";

export type LeituraRelogio = { ok: true; data: Date } | { ok: false; motivo: string; fuso: boolean };

/**
 * Lê o relógio do BANCO. Falha de conexão, resposta vazia ou hora ilegível são falhas de leitura (nunca um relógio inventado).
 * A hora passa pela MESMA função de leitura de data de todo o resto (`lerInstante`, definida mais abaixo): fuso explícito (Z ou ±hh:mm)
 * e data de calendário real. Hora sem fuso é ilegível, porque `new Date` a leria no fuso da máquina.
 */
export async function lerRelogioDoBanco(banco: Banco): Promise<LeituraRelogio> {
  try {
    const [r] = await banco.consultar("SELECT now() AS agora");
    const bruto = r?.agora;
    if (bruto === null || bruto === undefined || String(bruto).trim() === "") return { ok: false, motivo: "o banco não devolveu a hora", fuso: false };
    const l = lerInstante(bruto);
    return l.ok ? { ok: true, data: l.data } : { ok: false, motivo: `o banco devolveu uma hora ilegível: ${l.motivo}`, fuso: false };
  } catch (e) {
    return { ok: false, motivo: String((e as Error).message).slice(0, 200), fuso: e instanceof ErroBanco && e.tipo === "fuso" };
  }
}

/** Item "não verificável" (falha de leitura: nunca "seguir") para uma leitura do relógio do banco que falhou. */
export function itemRelogioIndisponivel(etapa: string, falha: { motivo: string; fuso: boolean }, consequencia: string): ItemServico {
  return {
    servico: SERVICO_RELOGIO,
    verificacao: `SELECT now() (${etapa})`,
    estado: "nao_verificavel",
    dominio: "saude",
    falhaDeLeitura: true,
    alarmeDestacado: falha.fuso ? juntarAlarmes(ALARME_RELOGIO_BANCO, ALARME_FUSO_NAO_CONFERIDO) : ALARME_RELOGIO_BANCO,
    detalhe: `falha de monitoramento: ${falha.motivo}; ${consequencia}`,
  };
}

/**
 * Alarme destacado de worker DIRETO sem nenhuma atividade no período. Zero atividade sozinho não prova falha da publicação: pode ser pouco
 * tráfego, provedor de IA fora, IA desligada pelo interruptor geral ou worker parado, e a leitura não distingue (nunca "voltar").
 */
export function alarmeSemAtividade(worker: string, ociosoMin: number): string {
  return `${worker} sem atividade em ${ociosoMin} min: pode ser pouco tráfego no período, provedor de IA fora, IA desligada pelo interruptor geral ou worker parado; a ferramenta não distingue as causas e isto não prova falha da publicação; conferir o painel/log do ${worker}, se há tráfego no período e o estado do provedor de IA e do interruptor geral`;
}

/** Alarme destacado: a leitura do sinal de vida de um worker falhou (erro comum ou sem permissão): sem resultado, nada se afirma sobre ele. */
export function alarmeLeituraDeWorkerFalhou(servico: string, motivo: "erro" | "permissao"): string {
  return `leitura do sinal de vida de ${servico} ${motivo === "permissao" ? "sem permissão para o papel crm_leitura" : "falhou"}: sem resultado não dá para dizer se o serviço está de pé; conferir ${motivo === "permissao" ? "os privilégios do papel de leitura na tabela do sinal" : "a conexão de leitura (crm_leitura) e o erro no detalhe do serviço"} e o painel/log de ${servico}`;
}

/** Alarme destacado: a leitura da revisão pública do frontend falhou (HTTP, rede, corpo ilegível). */
export function alarmeFrontendSemLeitura(motivo: string): string {
  return `frontend: leitura da revisão pública (/api/app-revision) falhou (${motivo}): sem ela não dá para dizer qual versão do frontend está no ar; conferir se o frontend responde em /api/app-revision e o painel/log do frontend`;
}

/** Alarme destacado: revisão pública do frontend diferente da esperada (alarme para uma pessoa; não é rollback do backend). */
export function alarmeFrontendRevisaoDiferente(revisao: string, esperada: string): string {
  return `frontend: revisão pública ${revisao} difere da esperada ${esperada}: alarme para uma pessoa avaliar, não é rollback do backend; conferir se o frontend publicou (revisão em /api/app-revision) e se o --sha-frontend foi digitado certo`;
}

/** Alarme destacado: SHA esperado inválido, com arquivo de declarações presente (nada pode ser comparado). */
export function alarmeShaEsperadoInvalido(servico: string, declarado: string): string {
  return `versão em "${servico}": o SHA esperado informado é inválido (precisa ser hexadecimal de 8 a 40 caracteres), então não dá para comparar com o declarado ${declarado.slice(0, 8)}; conferir o --sha informado`;
}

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
  opts: { urlApi: string; urlFrontend: string; shaFrontend: string | null },
): Promise<ItemServico[]> {
  const itens: ItemServico[] = [];

  // API: /api/health é público; sem token só devolve {"status":"ok"|"degraded"|"draining"} (src/app/api/health/route.ts). O detalhe
  // por dependência ({db:{ok}, redis:{ok}}) só sai com o token do monitor ou sessão de super-admin, que esta ferramenta NÃO usa.
  // LEITURA VÁLIDA: HTTP 200 ou 503 com JSON legível e status reconhecido. Qualquer outra coisa (timeout, erro de rede, 502, 504,
  // 503 sem JSON, corpo ilegível, status desconhecido, "ok" com HTTP diferente de 200) é FALHA DE MONITORAMENTO: nunca VOLTAR,
  // nunca SEGUIR (a API não pôde ser lida), e sai o alarme destacado ALARME_API_NAO_RESPONDEU.
  // - "draining" é parada graciosa: alarme em destaque, NUNCA falha técnica.
  // - "degraded" vem de SELECT 1 no banco ou PING no Redis, ambos com limite de 2 s e gerenciados fora da aplicação (src/lib/health-check.ts).
  //   NUNCA é falha técnica de publicação, qualquer que seja a causa que o detalhe identifique: banco e Redis em manutenção ou fora do ar
  //   derrubam a API sem culpa da publicação, e a ferramenta não tem como atribuir a queda a ela. Sempre alarme em destaque.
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
      const causa = dependencias.db === false && dependencias.redis === false ? "banco e Redis" : dependencias.redis === false ? "Redis" : soBanco ? "banco" : "causa não identificada (a resposta pública não diz qual dependência falhou)";
      itens.push({ servico: "api", verificacao: "GET /api/health", estado: "alarme", dominio: "saude", alarmeDestacado: ALARME_API_DEGRADADA, detalhe: `HTTP ${r.status}, status=degraded; ${causa}: dependência gerenciada fora da aplicação, sem atribuição inequívoca à publicação; alarme para uma pessoa avaliar` });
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
      itens.push({ servico: "frontend", verificacao: "GET /api/app-revision", estado: "nao_verificavel", dominio: "versao", falhaDeLeitura: true, alarmeDestacado: alarmeFrontendSemLeitura(`HTTP ${r.status}, revisão ilegível`), detalhe: `falha de monitoramento: HTTP ${r.status}, revisão ilegível` });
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
        ...(confere ? {} : { alarmeDestacado: alarmeFrontendRevisaoDiferente(revisao, esperada) }),
        detalhe: confere ? `revisão ${revisao} confere com o SHA esperado` : `revisão ${revisao}, esperada ${esperada} (alarme para uma pessoa avaliar; não é rollback do backend)`,
        bloqueiaSeguir: true,
      });
    }
  } catch (e) {
    itens.push({ servico: "frontend", verificacao: "GET /api/app-revision", estado: "nao_verificavel", dominio: "versao", falhaDeLeitura: true, alarmeDestacado: alarmeFrontendSemLeitura(`sem resposta: ${(e as Error).message}`), detalhe: `falha de monitoramento: sem resposta: ${(e as Error).message}` });
  }

  // Sem endpoint público documentado.
  for (const s of ["api-public", "crm-mcp"]) {
    itens.push({ servico: s, verificacao: "endpoint público de saúde", estado: "nao_verificavel", dominio: "saude", semMedicao: true, faltaMedir: "endpoint público de saúde (não existe) ou sinal de vida medido (frente #423, ainda não ligada)", detalhe: "sem endpoint público documentado em servicos_e_workers.md" });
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
/**
 * PROPOSTO: eventos SEM organização (a API responde 503 sem enfileirar, src/lib/meta-webhook/handler.ts) recebidos e não processados há
 * mais de 15 min, a partir dos quais sai alarme em destaque para uma pessoa. Abaixo disso só a contagem informativa. Nunca "voltar":
 * evento sem organização nunca entra na fila, então não prova fila parada nem é atribuível à publicação.
 */
export const SEM_ORG_META_PISO = 50;

export interface SinalWorker {
  worker: string;
  sinal: string;
  /** direto: atividade zero prova parada. indireto: atividade prova vida, ausência não prova parada. */
  tipo: "direto" | "indireto";
  ociosoMin: number;
  sql: string | ((c: ContextoSinal) => string);
  /**
   * Leitura complementar (fila). Nunca produz falha técnica de publicação: zero atividade, fila atrasada e saídas pendentes são
   * ALARME EM DESTAQUE para uma pessoa (`alarmeDestacado`), porque nenhuma delas é atribuível à publicação sem ambiguidade
   * (fila da Meta: worker parado OU Redis que impediu a API de enfileirar; saídas do robô: consumidor parado OU freio de envio).
   */
  extra?: (r: Row) => { estado: Estado; detalhe: string; alarmeDestacado?: string } | null;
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
    // Eventos SEM organização (organizationId nulo) nunca entram na fila: ficam FORA de atrasados, atrasados_pos_limite, processados e
    // maduros (senão os próprios órfãos satisfariam "há recebidos maduros" com pouco tráfego) e viram só a contagem sem_org_atrasados.
    // A view não tem data de processamento: "processados_20min" são os recebidos nos últimos 20 min que já constam processados.
    sql: (c) => `SELECT
  count(*) FILTER (WHERE "receivedAt" > now() - interval '20 minutes') AS recente,
  count(*) FILTER (WHERE "receivedAt" > now() - interval '1 hour') AS n_1h,
  count(*) AS n_24h,
  max("receivedAt") AS ultimo,
  count(*) FILTER (WHERE "organizationId" IS NOT NULL AND NOT processed AND "receivedAt" < now() - interval '${ATRASO_META_MIN} minutes') AS atrasados,
  ${c.segundosDesdeLimite === null ? "0" : `count(*) FILTER (WHERE "organizationId" IS NOT NULL AND NOT processed AND "receivedAt" < now() - interval '${ATRASO_META_MIN} minutes' AND "receivedAt" >= now() - interval '${Math.max(0, Math.ceil(c.segundosDesdeLimite))} seconds')`} AS atrasados_pos_limite,
  count(*) FILTER (WHERE "organizationId" IS NOT NULL AND processed AND "receivedAt" > now() - interval '20 minutes') AS processados_20min,
  count(*) FILTER (WHERE "organizationId" IS NOT NULL AND "receivedAt" > now() - interval '20 minutes' AND "receivedAt" < now() - interval '2 minutes') AS maduros_20min,
  count(*) FILTER (WHERE "organizationId" IS NULL AND NOT processed AND "receivedAt" < now() - interval '${ATRASO_META_MIN} minutes') AS sem_org_atrasados
FROM v_meta_status_events
WHERE "receivedAt" > now() - interval '24 hours'`,
    extra: (r) => {
      const atrasados = Number(r.atrasados ?? 0);
      const posLimite = Number(r.atrasados_pos_limite ?? 0);
      const processados = Number(r.processados_20min ?? 0);
      const maduros = Number(r.maduros_20min ?? 0);
      const semOrg = Number(r.sem_org_atrasados ?? 0);
      // Eventos sem organização: contagem à parte, só informativa, e alarme em destaque para pessoa acima do piso PROPOSTO.
      const notaSemOrg = semOrg > 0 ? `; ${semOrg} evento(s) SEM organização sem processar há mais de ${ATRASO_META_MIN} min (informativo, fora da contagem de fila parada; PROPOSTO: alarme para pessoa a partir de ${SEM_ORG_META_PISO})` : "";
      const alarmeSemOrg = semOrg >= SEM_ORG_META_PISO ? ALARME_META_SEM_ORG : undefined;
      const juntar = (a: string | undefined) => (a && alarmeSemOrg ? `${a} | ${alarmeSemOrg}` : (a ?? alarmeSemOrg));
      if (atrasados >= ATRASADOS_META_LIMITE) {
        // 100 ou mais recebidos COM organização DEPOIS do limite e sem processar há mais de 15 min, E nenhum processado entre os
        // recebidos (com organização) nos últimos 20 min, havendo recebidos maduros (mais de 2 min) que o worker já deveria ter
        // processado. É a leitura mais forte que o banco permite, e AINDA ASSIM não distingue worker parado de Redis que impediu a
        // API de enfileirar (Redis em manutenção, ou respondendo ao PING e recusando escrita): sempre alarme em destaque, nunca técnico.
        if (posLimite >= ATRASADOS_META_LIMITE && processados === 0 && maduros > 0) {
          return { estado: "alarme", alarmeDestacado: juntar(alarmeMetaParada({ posLimite, processados, maduros })), detalhe: `${posLimite} eventos recebidos depois do início da publicação sem processar há mais de ${ATRASO_META_MIN} min e nenhum dos ${maduros} recebidos maduros nos últimos 20 min foi processado (PROPOSTO: >= ${ATRASADOS_META_LIMITE}): worker parado OU a API não conseguiu enfileirar (Redis); a ferramenta não distingue; alarme para uma pessoa avaliar${notaSemOrg}` };
        }
        const porque = posLimite < ATRASADOS_META_LIMITE ? `só ${posLimite} deles foram recebidos depois do início da publicação (o resto é anterior: sem prova de que é desta publicação)` : processados > 0 ? `o worker processou ${processados} evento(s) recebido(s) nos últimos 20 min` : "não há evento recente para provar que o worker parou";
        return { estado: "alarme", alarmeDestacado: juntar(ALARME_META_SEM_PROCESSAR), detalhe: `${atrasados} eventos sem processar há mais de ${ATRASO_META_MIN} min; ${porque}: alarme para uma pessoa avaliar${notaSemOrg}` };
      }
      if (atrasados > 0) return { estado: alarmeSemOrg ? "alarme" : "atencao", ...(alarmeSemOrg ? { alarmeDestacado: alarmeSemOrg } : {}), detalhe: `${atrasados} evento(s) sem processar há mais de ${ATRASO_META_MIN} min (referência: 0 em 7 dias)${notaSemOrg}` };
      if (semOrg > 0) return { estado: alarmeSemOrg ? "alarme" : "ok", ...(alarmeSemOrg ? { alarmeDestacado: alarmeSemOrg } : {}), detalhe: notaSemOrg.slice(2) };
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
      let alarmeDestacado: string | undefined;
      let semMedicao = false;
      if (recente > 0) {
        estado = "ok";
        detalhe = `vivo${s.tipo === "indireto" ? " (sinal indireto)" : ""}: ${recente} em ${s.ociosoMin} min, ${detalhes.n_1h} em 1 h, último ${detalhes.ultimo}`;
      } else if (s.tipo === "direto") {
        // Zero atividade sozinho é ALARME para pessoa: a causa pode ser provedor de IA fora, IA desligada pelo interruptor geral ou
        // 20 min sem eventos da Meta.
        estado = "alarme";
        alarmeDestacado = alarmeSemAtividade(s.worker, s.ociosoMin);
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
        if (extra.alarmeDestacado) alarmeDestacado = alarmeDestacado ? juntarAlarmes(alarmeDestacado, extra.alarmeDestacado) : extra.alarmeDestacado;
      }
      itens.push({ servico: s.worker, verificacao: s.sinal, estado, detalhe, detalhes, dominio: "sinal_de_vida", ...(alarmeDestacado ? { alarmeDestacado } : {}), ...(semMedicao ? { semMedicao: true, faltaMedir: "atividade no período ou sinal de vida direto (o sinal indireto sem atividade não prova vida nem parada, frente #423, ainda não ligada)" } : {}) });
    } catch (e) {
      // Worker com sinal definido: consulta que falha (inclusive por permissão) é falha de leitura, não "sem medição possível".
      itens.push({ ...erroDeConsulta(s.worker, s.sinal, e), dominio: "sinal_de_vida" });
    }
  }
  for (const s of SEM_SINAL) {
    try {
      await banco.consultar(s.sondagem);
      itens.push({ servico: s.worker, verificacao: `leitura de ${s.tabela}`, estado: "nao_verificavel", dominio: "sinal_de_vida", semMedicao: true, faltaMedir: `sinal de vida do worker (a tabela ${s.tabela} não tem sinal definido, frente #423, ainda não ligada)`, detalhe: `a tabela ${s.tabela} passou a ser legível, mas ainda não há sinal de vida definido para este worker` });
    } catch (e) {
      // Worker sem sinal definido: não há medição possível, e a declaração de pessoa pode provar a saúde.
      itens.push({ ...erroDeConsulta(s.worker, `leitura de ${s.tabela}`, e, true), dominio: "sinal_de_vida" });
    }
  }
  return itens;
}

export function erroDeConsulta(servico: string, verificacao: string, e: unknown, semSinalDefinido = false): ItemServico {
  if (e instanceof ErroBanco && e.tipo === "permissao") {
    // Worker SEM sinal definido: não há medição possível (pendência rotineira, sem alarme). Com sinal definido, a leitura falhou: alarme em destaque.
    return { servico, verificacao, estado: "nao_verificavel", ...(semSinalDefinido ? { semMedicao: true, faltaMedir: `sinal de vida do worker (${verificacao}: sem permissão de leitura para o papel crm_leitura e sem sinal definido, frente #423, ainda não ligada)` } : { falhaDeLeitura: true, alarmeDestacado: alarmeLeituraDeWorkerFalhou(servico, "permissao") }), detalhe: "sem permissão de leitura para o papel crm_leitura" };
  }
  if (e instanceof ErroBanco && e.tipo === "fuso") {
    // Sem o fuso UTC conferido, a leitura que depende de data não vale: não verificável, com alarme em destaque (nunca ok, nunca "seguir").
    return { servico, verificacao, estado: "nao_verificavel", ...(semSinalDefinido ? { semMedicao: true, faltaMedir: `sinal de vida do worker (${verificacao}: leitura sem fuso conferido e sem sinal definido, frente #423, ainda não ligada)` } : { falhaDeLeitura: true }), alarmeDestacado: `${ALARME_FUSO_NAO_CONFERIDO} (leitura de ${servico})`, detalhe: `fuso UTC não fixado ou não conferido: leitura que depende de data não verificável (${e.message})` };
  }
  return { servico, verificacao, estado: "erro", alarmeDestacado: alarmeLeituraDeWorkerFalhou(servico, "erro"), detalhe: `consulta falhou: ${(e as Error).message}` };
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
  /** Hora (ISO 8601 com fuso) do boot que o log mostra. Se vier e for anterior à publicação, a declaração não prova a versão nova. */
  bootEm?: string;
  /**
   * Declaração de saúde: "ok" = a pessoa viu o serviço de pé (ex.: sem reinício em loop) depois do boot. É só ANOTAÇÃO ("declarado por
   * pessoa: não é prova medida"): não muda o estado de nada e não libera "seguir" (decisão do dono de 12/12/2026).
   * "ciclo_de_quedas" = o log mostra reinícios em loop: ALARME EM DESTAQUE para pessoa, sem mudar o estado e nunca "voltar" (declaração não é prova medida).
   */
  saude?: "ok" | "ciclo_de_quedas";
  /** Valor de `saude` que NÃO é nenhum dos dois acima (digitação, caixa, outro idioma): ignorado, mas vira alarme em destaque. */
  saudeDesconhecida?: string;
}

/** O que o arquivo de declarações traz além do que cada serviço devolve: as chaves (para achar chave desconhecida) e as saúdes inválidas. */
export interface InspecaoDeclaracoes {
  chaves: string[];
  saudesDesconhecidas: Array<{ servico: string; valor: string }>;
}

/**
 * Chaves que a ferramenta lê no arquivo: os 11 serviços do backend e "frontend" (aceito para declarar ciclo de quedas). Qualquer outra
 * chave é DESCONHECIDA: a declaração não é lida, e o mais provável é um nome digitado errado (que deixaria o serviço sem declaração).
 */
export const CHAVES_CONHECIDAS_DECLARACAO: readonly string[] = [...SERVICOS_DO_BACKEND, "frontend"];

/**
 * Ponto de extensão: a frente de integridade das publicações vai declarar a versão de cada serviço
 * (por exemplo, um endpoint ou uma linha em tabela). Quando existir, implemente um ProvedorVersao
 * que devolva a declaração e passe-o ao executor. Hoje o único provedor embutido lê um arquivo JSON
 * conferido à mão (--declaracoes-versao): { "worker-campaigns": { "sha": "...", "fonte": "log de boot" } }.
 * `inspecionar` é opcional: só o provedor de arquivo o tem (chaves do arquivo e saúdes inválidas).
 */
export type ProvedorVersao = ((servico: string) => Promise<DeclaracaoVersao | null>) & { inspecionar?: () => Promise<InspecaoDeclaracoes> };

type DeclaracaoBruta = string | { sha: string; fonte?: string; bootEm?: string; saude?: unknown };

const SAUDES_VALIDAS = ["ok", "ciclo_de_quedas"];

function declaracaoDe(bruto: Record<string, DeclaracaoBruta>, servico: string): DeclaracaoVersao | null {
  const v = bruto[servico];
  if (!v) return null;
  if (typeof v === "string") return { sha: v, fonte: "arquivo de declaração" };
  const saudeValida = typeof v.saude === "string" && SAUDES_VALIDAS.includes(v.saude);
  return {
    sha: v.sha,
    fonte: v.fonte || "arquivo de declaração",
    ...(v.bootEm ? { bootEm: v.bootEm } : {}),
    ...(saudeValida ? { saude: v.saude as "ok" | "ciclo_de_quedas" } : {}),
    ...(v.saude !== undefined && !saudeValida ? { saudeDesconhecida: recorte(v.saude) } : {}),
  };
}

/** Valor digitado no arquivo, em texto curto (nunca despeja um conteúdo grande no relatório). */
function recorte(v: unknown): string {
  const t = typeof v === "string" ? v : JSON.stringify(v) ?? String(v);
  return t.length > 40 ? `${t.slice(0, 40)}...` : t;
}

function inspecaoDe(bruto: Record<string, DeclaracaoBruta>): InspecaoDeclaracoes {
  const chaves = Object.keys(bruto);
  return {
    chaves,
    saudesDesconhecidas: chaves.flatMap((servico) => {
      const v = bruto[servico];
      if (!v || typeof v === "string" || v.saude === undefined) return [];
      return typeof v.saude === "string" && SAUDES_VALIDAS.includes(v.saude) ? [] : [{ servico: recorte(servico), valor: recorte(v.saude) }];
    }),
  };
}

/** Provedor de um conteúdo JSON já lido (testes e uso pontual). A releitura devolve sempre os mesmos dados. */
export function provedorDeArquivo(conteudo: string): ProvedorVersao {
  const bruto = JSON.parse(conteudo) as Record<string, DeclaracaoBruta>;
  return Object.assign(async (servico: string) => declaracaoDe(bruto, servico), { inspecionar: async () => inspecaoDe(bruto) });
}

/**
 * Provedor de um arquivo no disco, RELIDO a cada consulta. A prova é DECLARADA por pessoa e não medida: nada que venha daqui dá
 * "voltar" (só alarme em destaque e observar); o relatório diz isso.
 */
export function provedorDeCaminho(caminho: string, ler: (c: string) => string = (c) => readFileSync(c, "utf8")): ProvedorVersao {
  provedorDeArquivo(ler(caminho)); // falha cedo se o arquivo não for JSON
  const bruto = () => JSON.parse(ler(caminho)) as Record<string, DeclaracaoBruta>;
  return Object.assign(async (servico: string) => declaracaoDe(bruto(), servico), { inspecionar: async () => inspecaoDe(bruto()) });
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
 * Ciclo de quedas DECLARADO (`saude: "ciclo_de_quedas"`) nunca dá "voltar": declaração digitada por pessoa não é prova inequívoca.
 * Fatos que a declaração não separa: o serviço pode estar reiniciando por causa de uma dependência externa (ex.: manutenção do
 * Redis), o ciclo pode ser anterior à publicação (num ciclo o último boot é sempre recente) ou o arquivo pode estar errado.
 * Sempre sai ALARME EM DESTAQUE (estado "alarme") dizendo o que foi declarado, para qual serviço, e que a decisão é
 * de uma pessoa. A prova medida virá do registro de sinal de vida da frente #423 (previsto, não implementado aqui).
 */
export function alarmeCicloDeclarado(servico: string, fonte: string, nota: string): string {
  return `ciclo de quedas DECLARADO por pessoa em "${servico}" (fonte: ${fonte})${nota}: declaração não é prova medida e a ferramenta não manda voltar por ela; a decisão é de uma pessoa (conferir log e painel: dependência externa fora, como Redis em manutenção, ou ciclo anterior à publicação, também causam reinício em loop)`;
}

function aplicarCicloDeQuedas(s: ItemServico, dec: DeclaracaoVersao, limiteBoot: Date | null, ctx: ContextoData, jaNaLinhaDeBase: boolean): void {
  const leitura = s.detalhe;
  const medidoOk = s.estado === "ok";
  let nota = "";
  if (!SERVICOS_DO_BACKEND.includes(s.servico)) nota = "; não é serviço do backend, não é rollback do backend";
  else if (!limiteBoot) nota = "; sem momento da publicação para datar a evidência";
  else {
    const boot = lerDataDeEvidencia(dec.bootEm, ctx);
    nota = !boot.ok ? `; data da evidência (bootEm) sem prova: ${boot.motivo}` : boot.data.getTime() < limiteBoot.getTime() ? `; evidência (${dec.bootEm}) anterior ao limite ${limiteBoot.toISOString()}` : `; evidência datada (${dec.bootEm}) depois do limite ${limiteBoot.toISOString()}, ainda assim só declarada`;
  }
  if (jaNaLinhaDeBase) nota += "; o ciclo já constava na linha de base (anterior à publicação)";
  // O ESTADO do serviço não muda: declaração digitada nunca muda estado, em nenhum sentido (decisão do dono de 12/12/2026). O que sai é o
  // alarme em destaque (que impede "seguir" e manda uma pessoa conferir) e a anotação no detalhe.
  s.declaradoPorPessoa = true;
  s.cicloDeclarado = true;
  s.alarmeDestacado = juntarAlarmes(s.alarmeDestacado, alarmeCicloDeclarado(s.servico, dec.fonte, nota));
  // O detalhe NÃO repete o alarme (o motivo já o traz) e não contradiz a medição. A medição é um retrato do instante da leitura; a
  // declaração fala de reinícios ao longo do tempo, então uma não anula a outra.
  s.detalhe = `${ANOTACAO_DECLARADO}: ciclo de quedas DECLARADO${nota}, sem mudar o estado do serviço; medição automática no instante da leitura: ${leitura}${medidoOk ? " (a medição não vê queda neste instante, mas um retrato não prova que não houve reinícios: o alarme vale até uma pessoa conferir o log e o painel)" : ""}`;
}

/** Junta alarmes destacados do mesmo item sem perder nenhum. */
export function juntarAlarmes(atual: string | undefined, novo: string): string {
  return atual && atual !== novo ? `${atual} | ${novo}` : novo;
}

/**
 * Declarações de saúde digitadas por pessoa (arquivo --declaracoes-versao). Decisão do dono de 12/12/2026: declaração NUNCA muda o
 * estado de um serviço nem de uma verificação, em nenhum sentido, e nunca libera "seguir". Serviço sem medição possível (semMedicao:
 * api-public, crm-mcp, workers sem sinal definido, sinal indireto sem atividade) continua "não verificável" com a declaração "ok",
 * que vira só anotação no detalhe ("declarado por pessoa: não é prova medida"); o resultado não passa de OBSERVAR até haver medição
 * (sinal de vida e versão medidos da frente #423, ainda não ligada). Uma medição (boa, ruim ou que falhou) nunca é alterada. Ciclo de
 * quedas declarado vira alarme em destaque e anotação, sem mudar o estado. Declaração com boot anterior à publicação ou ilegível vira
 * alarme em destaque: o log é da versão antiga ou a data não prova nada.
 */
export async function aplicarDeclaracoesDeSaude(servicos: ItemServico[], provedor: ProvedorVersao | null, limiteBoot: Date | null, ctx: ContextoData, ciclosNaLinhaDeBase: ReadonlySet<string> = new Set()): Promise<void> {
  if (!provedor) return;
  const jaMarcados = new Set<string>();
  for (const s of servicos) {
    if (s.verificacao.startsWith("versão")) continue;
    const dec = await provedor(s.servico);
    // Ciclo de quedas declarado, uma vez por serviço: alarme em destaque para pessoa, nunca falha técnica (declaração não é prova
    // medida). Vale mesmo que a medição automática diga ok: o alarme aparece sem trocar uma medição por outra.
    if (dec?.saude === "ciclo_de_quedas" && !jaMarcados.has(s.servico)) {
      jaMarcados.add(s.servico);
      aplicarCicloDeQuedas(s, dec, limiteBoot, ctx, ciclosNaLinhaDeBase.has(s.servico));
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
        if (limiteBoot) s.alarmeDestacado = juntarAlarmes(s.alarmeDestacado, alarmeSemProvaDeReinicio(s.servico, `declaração de saúde com bootEm sem prova (${boot.motivo})`));
        continue;
      }
      if (limiteBoot && boot.data.getTime() < limiteBoot.getTime()) {
        // Sem prova de reinício (log de antes da publicação): continua não verificável (observar), nunca falha técnica.
        s.detalhe += `; declaração de saúde ignorada: boot (${dec.bootEm}) anterior à publicação (limite ${limiteBoot.toISOString()}): sem prova de reinício`;
        s.alarmeDestacado = juntarAlarmes(s.alarmeDestacado, alarmeSemProvaDeReinicio(s.servico, `boot declarado (${dec.bootEm}) anterior ao limite ${limiteBoot.toISOString()}: o serviço não reiniciou depois da publicação ou a hora foi digitada errada`));
        continue;
      }
    }
    // Declaração de saúde "ok" NUNCA muda o estado: o serviço continua não verificável e a declaração vira só anotação no detalhe.
    s.declaradoPorPessoa = true;
    s.detalhe = `${s.detalhe}; ${ANOTACAO_DECLARADO} (saúde "ok" declarada, fonte: ${dec.fonte}); o serviço continua não verificável${s.faltaMedir ? `: falta medir ${s.faltaMedir}` : ""}`;
  }
}

const SHA_DECLARADO_VALIDO = /^[0-9a-f]{8,40}$/;

/** Alarme em destaque: serviço declarado sem prova de reinício DEPOIS da publicação (data ausente, ilegível, sem fuso, no futuro, antiga). */
export function alarmeSemProvaDeReinicio(servico: string, motivo: string): string {
  return `sem prova de reinício depois da publicação em "${servico}": ${motivo}; a ferramenta não manda voltar por declaração, a decisão é de uma pessoa (conferir o log de boot)`;
}

/** Alarme em destaque: SHA DECLARADO diferente do esperado. Pode ser versão antiga de fato, ou SHA esperado/declarado digitado errado. */
export function alarmeShaDiferente(servico: string, declarado: string, esperado: string, fonte: string): string {
  return `versão DECLARADA por pessoa em "${servico}" difere da esperada: declarou ${declarado.slice(0, 8)}, esperado ${esperado.slice(0, 8)} (fonte: ${fonte}); declaração não é prova medida e a ferramenta não manda voltar por ela; a decisão é de uma pessoa (conferir o GIT_SHA do log de boot e se o SHA esperado e o declarado foram digitados certo)`;
}

/**
 * Alarme em destaque: o arquivo de declarações EXISTE e declara outros serviços, mas não declara estes. Sem arquivo nenhum é pendência
 * rotineira (nenhum alarme); com arquivo, a ausência é suspeita (linha apagada, nome digitado errado, arquivo de outra publicação).
 */
export function alarmeServicoAusente(ausentes: string[]): string {
  return `serviço(s) obrigatório(s) AUSENTE(S) do arquivo de declarações, que declara outros serviços: ${ausentes.join(", ")}; sem declaração não há prova de versão destes serviços e pode ser linha apagada, nome digitado errado ou arquivo de outra publicação (a decisão é de uma pessoa; conferir o GIT_SHA do log de boot e completar o arquivo)`;
}

/** Alarme em destaque: chave de serviço que a ferramenta não conhece no arquivo de declarações (a declaração não é lida). */
export function alarmeChaveDesconhecida(chaves: string[]): string {
  const mostradas = chaves.slice(0, 10).map((c) => `"${c.length > 40 ? `${c.slice(0, 40)}...` : c}"`).join(", ");
  return `chave de serviço DESCONHECIDA no arquivo de declarações (${chaves.length}): ${mostradas}${chaves.length > 10 ? ", ..." : ""}; a declaração não é lida (provável nome digitado errado); chaves conhecidas: ${CHAVES_CONHECIDAS_DECLARACAO.join(", ")}`;
}

/** Alarme em destaque: `saude` com valor que não é "ok" nem "ciclo_de_quedas" (digitação, caixa): ignorado, o serviço fica sem declaração de saúde. */
export function alarmeSaudeDesconhecida(itens: Array<{ servico: string; valor: string }>): string {
  const mostradas = itens.slice(0, 10).map((i) => `"${i.servico}": ${i.valor}`).join(", ");
  return `valor de saúde DESCONHECIDO no arquivo de declarações (${itens.length}): ${mostradas}${itens.length > 10 ? ", ..." : ""}; só "ok" e "ciclo_de_quedas" são reconhecidos, o valor é ignorado e o serviço continua sem declaração de saúde (um "ciclo_de_quedas" digitado errado esconderia o alarme de ciclo de quedas)`;
}

/**
 * Versão declarada por serviço. NENHUMA declaração produz "voltar" nem "seguir", e nenhuma muda o estado do item: com ou sem declaração
 * (SHA que confere, SHA diferente, boot sem prova) o item de versão é "não verificável"; SHA diferente e boot sem prova acrescentam
 * alarme em destaque (observar) e a declaração que confere acrescenta só a anotação "declarado por pessoa: não é prova medida". A prova
 * medida de versão virá do registro de sinal de vida da frente #423 (previsto, não implementado aqui).
 */
export async function verificarVersoes(provedor: ProvedorVersao | null, shaEsperado: string, limiteBoot: Date | null, ctx: ContextoData): Promise<ItemServico[]> {
  const itens: ItemServico[] = [];
  const esperado = shaEsperado.trim().toLowerCase();
  const esperadoValido = SHA_DECLARADO_VALIDO.test(esperado);
  // Pré-passada: o que o ARQUIVO diz como um todo (serviço ausente, chave desconhecida, saúde inválida). Sem arquivo (provedor nulo), nada disto
  // existe: continua pendência rotineira.
  const decs = new Map<string, DeclaracaoVersao | null>();
  for (const s of SERVICOS_DO_BACKEND) decs.set(s, provedor ? await provedor(s) : null);
  const insp = provedor?.inspecionar ? await provedor.inspecionar() : null;
  const arquivoDeclara = provedor !== null && ((insp?.chaves.length ?? 0) > 0 || [...decs.values()].some(Boolean));
  const ausentes = SERVICOS_DO_BACKEND.filter((s) => !decs.get(s));
  const alarmeAusentes = arquivoDeclara && ausentes.length ? alarmeServicoAusente(ausentes) : undefined;
  const chavesDesconhecidas = (insp?.chaves ?? []).filter((c) => !CHAVES_CONHECIDAS_DECLARACAO.includes(c));
  const saudesDesconhecidas = insp ? insp.saudesDesconhecidas : SERVICOS_DO_BACKEND.flatMap((s) => (decs.get(s)?.saudeDesconhecida !== undefined ? [{ servico: s, valor: decs.get(s)!.saudeDesconhecida! }] : []));
  for (const s of SERVICOS_DO_BACKEND) {
    const manual = SERVICOS_REINICIO_MANUAL.includes(s);
    const dec = decs.get(s) ?? null;
    if (!dec) {
      itens.push({
        servico: s,
        verificacao: "versão executada (SHA)",
        estado: "nao_verificavel",
        dominio: "versao",
        bloqueiaSeguir: true,
        ...(alarmeAusentes ? { alarmeDestacado: alarmeAusentes } : {}),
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
      itens.push({
        ...base,
        estado: "nao_verificavel",
        ...(limiteBoot ? { alarmeDestacado: alarmeSemProvaDeReinicio(s, `SHA declarado inválido (precisa ser hexadecimal de 8 a 40 caracteres; veio ${String(dec.sha ?? "").length} caractere(s))`) } : {}),
        detalhe: `SHA declarado inválido (precisa ser hexadecimal de 8 a 40 caracteres; veio ${String(dec.sha ?? "").length} caractere(s)): não prova a versão (fonte: ${dec.fonte})`,
      });
      continue;
    }
    // O SHA esperado digitado errado (menos de 8 caracteres) faria QUALQUER declaração parecer "diferente": não prova nada.
    if (!esperadoValido) {
      itens.push({ ...base, estado: "nao_verificavel", alarmeDestacado: alarmeShaEsperadoInvalido(s, declarado), detalhe: `SHA esperado inválido (precisa ser hexadecimal de 8 a 40 caracteres): não dá para comparar com o declarado ${declarado.slice(0, 8)} (fonte: ${dec.fonte})` });
      continue;
    }
    const confere = esperado.startsWith(declarado) || declarado.startsWith(esperado);
    const alarmeSha = confere ? undefined : alarmeShaDiferente(s, declarado, esperado, dec.fonte);
    // Data de boot: se vier, precisa ser legível, com fuso, não no futuro e não anterior ao limite; senão a declaração não prova o
    // reinício depois da publicação (arquivo antigo, relógio errado, digitação). Declaração sem data só vale para o SHA que CONFERE.
    let semProva: string | null = null;
    let bootValido = false;
    if (dec.bootEm !== undefined && dec.bootEm !== null && String(dec.bootEm).trim() !== "") {
      const boot = lerDataDeEvidencia(dec.bootEm, ctx);
      if (!boot.ok) semProva = `data de boot (bootEm) sem prova (${boot.motivo})`;
      else if (limiteBoot && boot.data.getTime() < limiteBoot.getTime()) semProva = `boot declarado (${dec.bootEm}) anterior ao limite ${limiteBoot.toISOString()} (início da publicação menos a tolerância): o serviço não reiniciou depois da publicação ou a hora foi digitada errada`;
      else bootValido = limiteBoot !== null;
    }
    if (semProva) {
      const alarmes = [limiteBoot ? alarmeSemProvaDeReinicio(s, semProva) : null, alarmeSha].filter((x): x is string => !!x);
      itens.push({ ...base, estado: "nao_verificavel", ...(alarmes.length ? { alarmeDestacado: alarmes.join(" | ") } : {}), detalhe: `sem prova de reinício: ${semProva}; ${confere ? "não prova a versão nova" : `SHA declarado ${declarado.slice(0, 8)} difere do esperado ${esperado.slice(0, 8)}`} (fonte: ${dec.fonte})` });
      continue;
    }
    if (confere) {
      // SHA digitado que confere NÃO vira ok: declaração não é prova medida (decisão do dono de 12/12/2026). A versão só se prova por medição.
      itens.push({ ...base, estado: "nao_verificavel", detalhe: `declarou ${declarado.slice(0, 8)}, confere com o esperado (fonte: ${dec.fonte}); ${ANOTACAO_DECLARADO}: a versão só se prova por medição (GIT_SHA lido do próprio serviço, frente #423, ainda não ligada)` });
      continue;
    }
    // SHA diferente: SEMPRE alarme em destaque, nunca "voltar", e o ESTADO continua "não verificável" (declaração não muda estado, em nenhum
    // sentido). Com data de boot válida e posterior ao limite o detalhe registra o boot; sem data (arquivo antigo é indistinguível de
    // serviço que não atualizou) ou sem momento da publicação, registra a falta de prova. Nos dois casos o veredito é observar.
    itens.push({
      ...base,
      estado: "nao_verificavel",
      alarmeDestacado: alarmeSha,
      detalhe: bootValido ? `declarou ${declarado.slice(0, 8)}, esperado ${esperado.slice(0, 8)}, boot ${dec.bootEm} (fonte: ${dec.fonte}); ${ANOTACAO_DECLARADO}: alarme em destaque para uma pessoa avaliar, não é "voltar"` : `sem prova: SHA declarado ${declarado.slice(0, 8)} difere do esperado ${esperado.slice(0, 8)}, sem data de boot (bootEm) posterior ao início da publicação: pode ser arquivo antigo (fonte: ${dec.fonte})`,
    });
  }
  // Problemas do arquivo que não pertencem a um serviço da lista: um item próprio, em ALARME, com o alarme em destaque.
  const problemasDoArquivo = [chavesDesconhecidas.length ? alarmeChaveDesconhecida(chavesDesconhecidas) : null, saudesDesconhecidas.length ? alarmeSaudeDesconhecida(saudesDesconhecidas) : null].filter((x): x is string => !!x);
  if (problemasDoArquivo.length) {
    itens.push({ servico: "arquivo-de-declaracoes", verificacao: "conferência do arquivo de declarações", estado: "alarme", dominio: "versao", alarmeDestacado: `${problemasDoArquivo.join(" | ")} [arquivo-de-declaracoes: conferir o arquivo passado em --declaracoes-versao]`, declaradoPorPessoa: true, detalhe: problemasDoArquivo.join("; ") });
  }
  return itens;
}
