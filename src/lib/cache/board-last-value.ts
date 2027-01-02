/**
 * Último valor do board, com recálculo por trás.
 *
 * Antes as versões do board iam na CHAVE do valor: cada mensagem no funil
 * (versão de atividade, 1/min) trocava a chave, o último quadro ficava
 * inalcançável e quem abria a tela esperava a consulta mais cara do app.
 *
 * Agora há um valor por variante e as versões vão DENTRO dele, no carimbo
 * (`BoardStamp`) lido ANTES do cálculo. Na leitura:
 *
 *   versão de CARD mudou                → não serve: recalcula e quem pediu
 *                                         espera (vê a própria mudança);
 *   só a ATIVIDADE mudou, ou TTL venceu → devolve o último na hora e
 *                                         recalcula por trás, um cálculo por
 *                                         variante entre réplicas;
 *   mais velho que a idade máxima       → não serve, mesmo sem mudança.
 *
 * O carimbo sai junto com o corpo e é dele que a rota faz o ETag. Como as
 * versões são lidas antes do banco, o carimbo nunca é mais novo que os dados:
 * se algo mudar durante o cálculo, o corpo sai com a versão antiga e a
 * leitura seguinte recalcula.
 *
 * Idade máxima: `BOARD_STALE_MAX_SEC` (180 s; `0` desliga e volta ao
 * comportamento anterior). Maior que o poll de 120 s da tela, para o poll de
 * quem está sozinho no funil também achar o último valor. Filtro sem escritor
 * rastreado (`volatile`: campo personalizado, busca, janela de 24 h) não tem
 * versão que denuncie a mudança e por isso nunca passa do TTL.
 */
import { wrapTextSwr, type TextSwrSource } from "./index";
import { boardLastValueKey, readBoardVersions, type BoardVersions } from "./keys";

/**
 * Sobe quando o formato do corpo do board muda. Entra na chave e no ETag.
 * b2: campos do card D4 (`stageEnteredAt`, `nextActivity`, `automationRun`) e
 * `totalValue` por etapa.
 */
export const BOARD_BODY_FORMAT = "b2";

export const BOARD_STALE_MAX_DEFAULT_SEC = 180;
const BOARD_STALE_MAX_LIMIT_SEC = 900;

/** De que estado do board um corpo é: versões e hora do INÍCIO do cálculo. */
export type BoardStamp = BoardVersions & { at: number };

/** Idade máxima do último valor, em segundos. `0` = desligado. */
export function boardStaleMaxSec(): number {
  const raw = process.env.BOARD_STALE_MAX_SEC?.trim();
  if (!raw) return BOARD_STALE_MAX_DEFAULT_SEC;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return BOARD_STALE_MAX_DEFAULT_SEC;
  return Math.min(Math.floor(n), BOARD_STALE_MAX_LIMIT_SEC);
}

/** Carimbo na 1ª linha, corpo no resto: lê-se o carimbo sem `JSON.parse` do quadro. */
function pack(stamp: BoardStamp, json: string): string {
  return `${JSON.stringify(stamp)}\n${json}`;
}

function isVersionPair(value: unknown): value is string[] {
  return Array.isArray(value) && value.length === 2 && value.every((v) => typeof v === "string");
}

function unpack(text: string): { stamp: BoardStamp; json: string } | null {
  const cut = text.indexOf("\n");
  if (cut < 0) return null;
  try {
    const stamp = JSON.parse(text.slice(0, cut)) as Partial<BoardStamp> | null;
    if (
      !stamp ||
      !isVersionPair(stamp.card) ||
      !isVersionPair(stamp.activity) ||
      typeof stamp.at !== "number"
    ) {
      return null;
    }
    return { stamp: stamp as BoardStamp, json: text.slice(cut + 1) };
  } catch {
    return null;
  }
}

/** `have` já cobre tudo o que `want` cobre (as versões só crescem). */
function covers(have: readonly string[], want: readonly string[]): boolean {
  return want.every((w, i) => Number.parseInt(have[i]!, 36) >= Number.parseInt(w, 36));
}

export async function wrapBoardLastValue(
  args: {
    orgId: string;
    pipelineId: string;
    /** `canonicalBoardVariant`: filtros, visibilidade, página e `stageScope`. */
    variant: string;
    /** Até aqui o valor é fresco. */
    ttlSec: number;
    volatile: boolean;
  },
  compute: () => Promise<string>,
): Promise<{ json: string; source: TextSwrSource; stamp: BoardStamp }> {
  const { orgId, pipelineId, variant, ttlSec } = args;
  const staleMaxSec = boardStaleMaxSec();
  const serveStale = staleMaxSec > 0;
  const maxAgeSec = serveStale && !args.volatile ? Math.max(ttlSec, staleMaxSec) : ttlSec;
  // Antes de qualquer leitura do quadro: ver o cabeçalho.
  const current = await readBoardVersions(orgId, pipelineId);

  const key = boardLastValueKey(orgId, pipelineId, variant, BOARD_BODY_FORMAT);
  const { text, source } = await wrapTextSwr(
    key,
    {
      ttlSec: maxAgeSec,
      // Cálculo iniciado antes de uma mudança de card não serve a quem chegou depois dela.
      flightKey: `${key}:c${current.card.join(".")}`,
      classify: (value) => {
        const stamp = unpack(value)?.stamp;
        if (!stamp || !covers(stamp.card, current.card)) return "miss";
        const ageMs = Date.now() - stamp.at;
        if (ageMs >= maxAgeSec * 1000) return "miss";
        const upToDate = covers(stamp.activity, current.activity);
        if (upToDate && ageMs < ttlSec * 1000) return "fresh";
        return serveStale ? "stale" : "miss";
      },
    },
    async () => {
      const at = Date.now();
      return pack({ ...current, at }, await compute());
    },
  );
  const value = unpack(text);
  if (!value) throw new Error("[board] valor sem carimbo");
  return { json: value.json, source, stamp: value.stamp };
}
