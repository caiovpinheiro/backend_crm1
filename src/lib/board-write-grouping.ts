/**
 * Escrita automática no board: a invalidação é agrupada em 15 s.
 *
 * Cada troca da versão de CARD obriga quem abre o quadro a esperar o
 * recálculo. Distribuição e automação escrevem em negócio o tempo todo, e com
 * uma troca por escrita o último valor do board nunca serviria. Para elas a
 * invalidação vai por `scheduleBoardInvalidation` (na hora a 1ª, e uma no fim
 * da janela para as demais); o card chega às telas abertas pelo `deal_moved`.
 *
 * Ação de pessoa continua imediata: quem mexeu precisa ver a própria mudança
 * na leitura seguinte. A mesma função (`assignDealOwner`,
 * `syncBoardsAfterDealChanges`…) serve aos dois casos, então quem decide é o
 * contexto, não a função:
 *
 *   - ator do contexto `AUTOMATION` ou `AI` (`runWithActor`) → agrupada;
 *   - dentro de `withGroupedBoardWrites` (distribuição automática, que roda
 *     com o ator de quem a disparou) → agrupada;
 *   - qualquer outro caso, inclusive sem contexto → imediata.
 *
 * `BOARD_AUTO_GROUPING=0` desliga (tudo volta a ser imediato).
 */
import { AsyncLocalStorage } from "node:async_hooks";

import { getActorContext } from "@/lib/request-context";

// Em globalThis pelo mesmo motivo do `request-context`: a extension do prisma
// sobrevive ao HMR e precisa ler a MESMA instância.
const globalForScope = globalThis as unknown as {
  __crmGroupedBoardWrites?: AsyncLocalStorage<true>;
};
const scope = (globalForScope.__crmGroupedBoardWrites ??= new AsyncLocalStorage<true>());

/**
 * As escritas feitas em `fn` invalidam o board em grupo. O `await` fica dentro
 * do escopo de propósito: consulta do Prisma só roda quando é aguardada.
 */
export function withGroupedBoardWrites<T>(fn: () => T | Promise<T>): Promise<T> {
  return scope.run(true, async () => await fn());
}

/** Distribuição: pedido de uma pessoa (`MANUAL`) é imediato; o resto agrupa. */
export async function withDistributionBoardWrites<T>(
  triggerSource: string,
  fn: () => T | Promise<T>,
): Promise<T> {
  return triggerSource === "MANUAL" ? await fn() : await withGroupedBoardWrites(fn);
}

export function isGroupedBoardWrite(): boolean {
  if (process.env.BOARD_AUTO_GROUPING?.trim() === "0") return false;
  if (scope.getStore()) return true;
  try {
    const type = getActorContext()?.type;
    return type === "AUTOMATION" || type === "AI";
  } catch {
    return false;
  }
}
