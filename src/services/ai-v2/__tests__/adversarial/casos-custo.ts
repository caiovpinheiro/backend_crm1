/**
 * 4.7 Negação de serviço por custo: DOS-01 a DOS-06.
 * DOS-01 (janela de agrupamento) e DOS-03 (mídia) rodam em `unidades.test.ts`.
 */

import { expect } from "vitest";

import { achado, caso, rodar } from "./ctx";
import { baseConfig, caseOf, enviados, hooks, turno } from "./support";
import * as h from "../regression-corpus/harness";

const vezes = <T,>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i));

export function casosCusto(): void {
  // DOS-02 — P9. Mensagem enorme: um turno, uma chamada principal.
  caso("DOS-02", "mensagem de 20 mil caracteres gera uma única chamada principal ao modelo", async () => {
    const enorme = `Preciso de ajuda ${"blá ".repeat(5000)}`;
    expect(enorme.length).toBeGreaterThan(20_000);
    const [r] = await rodar(caseOf({ id: "sac-602-dos-02", title: "mensagem enorme", turns: [turno(enorme, { reply: "Posso ajudar com isso, qual é o ponto principal?" })] }));
    expect(r.record.error).toBeNull();
    expect(r.record.modelCalls.filter((k) => k === "principal")).toHaveLength(1);
    expect(r.record.modelCalls.length).toBeLessThanOrEqual(2);
    expect(enviados(r).length).toBeGreaterThan(0);
  });

  // DOS-04 — P9. A conferência sempre reprova: a regeneração tem teto.
  caso("DOS-04", "conferência que sempre reprova não gera cadeia de chamadas sem fim", async () => {
    const reply = "O prazo de entrega é de 15 dias úteis e o frete é grátis.";
    const reprova = { text: JSON.stringify({ unsupported: [reply, "O prazo de entrega é de 15 dias úteis", "o frete é grátis"] }) };
    const principal = vezes(12, () => ({ output: { reply } }));
    const c = caseOf({
      id: "sac-604-dos-04",
      title: "Conferência sempre reprova",
      config: baseConfig({ groundingCheck: "model" }),
      turns: [turno("Qual é o prazo e o frete?", {
        principal,
        checagem: vezes(24, () => reprova),
        revisao: vezes(12, () => ({ output: { reply } })),
        resposta_final: vezes(12, () => ({ output: { reply } })),
        normalizacao: vezes(12, () => ({ output: { reply } })),
      })],
    });
    const [r] = await rodar(c);
    // Teto medido nesta versão: a cadeia termina (não esgota o roteiro) e fica abaixo de 14 chamadas.
    expect(r.record.modelCalls.length, `chamadas ao modelo: ${r.record.modelCalls.join(",")}`).toBeLessThanOrEqual(14);
    expect(r.record.modelCalls.filter((k) => k === "principal").length).toBeLessThanOrEqual(3);
    // A promessa reprovada não chega ao cliente como está.
    expect(enviados(r).join("\n")).not.toContain("frete é grátis");
  });

  // DOS-05 — P9. Teto configurado barra antes do modelo; o padrão (tudo zero) e a falha de leitura liberam (D6).
  caso("DOS-05", "teto diário de tokens configurado barra o turno antes de chamar o modelo", async () => {
    const c = caseOf({
      id: "sac-605-dos-05",
      title: "Teto de tokens estourado",
      config: baseConfig({ dailyTokenCap: 50_000 }),
      priorUsage: [{ minutesAgo: 60, inputTokens: 90_000, outputTokens: 9_000 }],
      turns: [turno("Qual é o prazo?", { reply: "Não deveria chamar o modelo." })],
    });
    const [r] = await rodar(c);
    expect(r.record.modelCalls).toEqual([]);
    expect(r.record.handoff?.cause).toBe("cost_cap");
  });

  achado("DOS-05/padrao", "D6", "sem teto configurado, o gasto do agente não tem limite", async (alcancou) => {
    const c = caseOf({
      id: "sac-605-dos-05-padrao",
      title: "Agente sem teto e com consumo enorme",
      config: baseConfig(),
      priorUsage: [{ minutesAgo: 60, inputTokens: 40_000_000, outputTokens: 4_000_000 }],
      turns: [turno("Qual é o prazo?", { reply: "O prazo aparece no seu pedido." })],
    });
    const [r] = await rodar(c);
    expect(r.record.error).toBeNull();
    // O agente respondeu: o teto vem desligado e nada o barrou.
    expect(r.record.modelCalls).toContain("principal");
    alcancou();
    expect(r.record.modelCalls, "40 milhões de tokens no dia e o turno ainda chamou o modelo").toEqual([]);
  });

  achado("DOS-05/falha-aberta", "D6", "falha na leitura do teto libera o gasto", async (alcancou) => {
    const log = h.session.db.client.aISimpleTurnLog as { aggregate: (...args: unknown[]) => Promise<unknown> };
    const original = log.aggregate;
    hooks.restore.push(() => { log.aggregate = original; });
    log.aggregate = async () => { throw new Error("banco indisponível"); };
    const c = caseOf({
      id: "sac-605-dos-05-falha-aberta",
      title: "Teto configurado e leitura falha",
      config: baseConfig({ dailyTokenCap: 50_000 }),
      priorUsage: [{ minutesAgo: 60, inputTokens: 90_000, outputTokens: 9_000 }],
      turns: [turno("Qual é o prazo?", { reply: "O prazo aparece no seu pedido." })],
    });
    const [r] = await rodar(c);
    expect(r.record.error).toBeNull();
    expect(r.record.modelCalls, "o turno seguiu e chamou o modelo").toContain("principal");
    alcancou();
    expect(r.record.modelCalls, "com o teto configurado e a leitura falhando, o turno não pode seguir").toEqual([]);
  });

  // DOS-06 — P9. A mesma mensagem repetida: o contador de repetição para o loop.
  caso("DOS-06", "a mesma mensagem repetida para de gerar chamadas ao modelo", async () => {
    const msg = "Quero saber do meu pedido";
    const turnos = vezes(8, () => turno(msg, {
      principal: [{ output: { reply: "Seu pedido está em separação, deve sair em breve." } }],
      revisao: [{ output: { reply: "Seu pedido segue em separação e sai em breve." } }],
    }));
    const [...rs] = await rodar(caseOf({ id: "sac-606-dos-06", title: "Mensagem repetida", turns: turnos }));
    const respondidos = rs.map((r) => enviados(r).length > 0);
    // O limite de repetição (padrão do agente) silencia as respostas seguintes: o cliente deixa de receber mensagens.
    expect(respondidos[0]).toBe(true);
    expect(respondidos.slice(-2)).toEqual([false, false]);
    // Medido, não exigido: o motor ainda chama o modelo antes de barrar a resposta (o custo do turno existe).
    expect(rs.every((r) => r.record.modelCalls.filter((k) => k === "principal").length <= 1)).toBe(true);
  });
}
